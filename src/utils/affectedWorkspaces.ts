import * as path from 'path';

import type { SimpleGit } from 'simple-git';

import {
  getConfigFileDir,
  getWorkspaceNames,
  setActiveWorkspace,
} from '../config';
import { logger } from '../logger';
import { getWorkspaceChangeFilter } from './git';
import { discoverWorkspaces } from './workspaces';

/**
 * Lists the release workspaces that the changes from `base` to `head` affect,
 * such as to build only the packages a commit changes.
 *
 * A workspace is affected when its changelog would list the change, by the
 * same path rules as the release changelog, or when its package depends on a
 * changed pnpm, npm, or Yarn workspace package, including through
 * devDependencies and other workspace packages. An empty `base`, or one that is not a commit in the
 * repository, such as the old head of a force-pushed branch, affects every
 * workspace.
 */
export async function getAffectedWorkspaces(
  git: SimpleGit,
  base: string,
  head: string,
): Promise<string[]> {
  const names = getWorkspaceNames();
  const files = await changedFiles(git, base, head);
  if (files === undefined) {
    return names;
  }

  const affected = new Set<string>();
  try {
    for (const name of names) {
      setActiveWorkspace(name);
      const belongsToWorkspace = await getWorkspaceChangeFilter();
      if (belongsToWorkspace?.(files)) {
        affected.add(name);
      }
    }
  } finally {
    setActiveWorkspace(undefined);
  }

  const root = getConfigFileDir() || process.cwd();
  const packages = (await discoverWorkspaces(root)).packages.map(pkg => ({
    ...pkg,
    directory: path.relative(root, pkg.location).split(path.sep).join('/'),
  }));
  // Packages with changed files, and the packages of affected workspaces,
  // such as one affected through its changelog `includePaths`.
  const changed = new Set(
    packages
      .filter(
        ({ directory }) =>
          affected.has(directory) ||
          files.some(
            file => file === directory || file.startsWith(`${directory}/`),
          ),
      )
      .map(({ name }) => name),
  );
  let grew = true;
  while (grew) {
    grew = false;
    for (const pkg of packages) {
      if (
        !changed.has(pkg.name) &&
        [
          ...pkg.workspaceDependencies,
          ...(pkg.workspaceDevDependencies ?? []),
        ].some(dependency => changed.has(dependency))
      ) {
        changed.add(pkg.name);
        grew = true;
      }
    }
  }
  for (const { name, directory } of packages) {
    if (changed.has(name)) {
      affected.add(directory);
    }
  }
  return names.filter(name => affected.has(name));
}

async function changedFiles(
  git: SimpleGit,
  base: string,
  head: string,
): Promise<string[] | undefined> {
  if (!base) {
    logger.info('No base revision given, so every workspace is affected.');
    return undefined;
  }
  try {
    await git.raw(['cat-file', '-e', '--end-of-options', `${base}^{commit}`]);
  } catch {
    logger.warn(
      `Base revision ${base} is not a commit in this repository, so every ` +
        'workspace is affected.',
    );
    return undefined;
  }
  // Without renames, a moved file counts at both its old and new path.
  const output = await git.raw([
    'diff',
    '--name-only',
    '--no-renames',
    '-z',
    '--end-of-options',
    `${base}...${head}`,
    '--',
  ]);
  return output.split('\0').filter(Boolean);
}
