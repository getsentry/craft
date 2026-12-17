import {
  getActiveWorkspace,
  getConfiguration,
  getWorkspaceNames,
  setActiveWorkspace,
} from '../config';
import { logger } from '../logger';
import type { CraftProjectConfig } from '../schemas/project_config';
import { getAllTargetNames } from '../targets';
import { BaseTarget } from '../targets/base';
import { handleGlobalError } from '../utils/errors';
import { stringToRegexp } from '../utils/filters';

export const command = ['validate'];
export const description =
  'Check .craft.yml, including mistakes that craft publish only finds late';

function checkRegex(pattern: string, where: string): string | undefined {
  try {
    stringToRegexp(pattern);
    return undefined;
  } catch {
    return `${where}: "${pattern}" is not a /regex/ string.`;
  }
}

/**
 * Finds mistakes that loading the configuration accepts, but that make
 * `craft publish` skip a target or fail after it starts.
 */
export function findConfigProblems(config: CraftProjectConfig): string[] {
  const problems: (string | undefined)[] = [];
  const knownTargets = new Set(getAllTargetNames());
  const seenIds = new Set<string>();

  for (const target of config.targets ?? []) {
    const id = BaseTarget.getId(target);
    if (!knownTargets.has(target.name)) {
      problems.push(`Unknown target "${target.name}". craft publish skips it.`);
    }
    if (seenIds.has(id)) {
      problems.push(`Duplicate target "${id}". Give each one a unique "id".`);
    }
    seenIds.add(id);
    for (const field of ['includeNames', 'excludeNames'] as const) {
      const pattern = target[field];
      if (pattern !== undefined) {
        problems.push(checkRegex(pattern, `Target "${id}" ${field}`));
      }
    }
  }

  for (const pattern of config.requireNames ?? []) {
    problems.push(checkRegex(pattern, 'requireNames'));
  }

  return problems.filter((problem): problem is string => !!problem);
}

export function validateMain(): string[] {
  const selected = getActiveWorkspace();
  // Without a selection, check every workspace, since each resolves to its
  // own targets.
  const workspaces = selected ? [selected] : getWorkspaceNames();
  if (workspaces.length === 0) {
    return findConfigProblems(getConfiguration());
  }

  const problems: string[] = [];
  try {
    for (const workspace of workspaces) {
      setActiveWorkspace(workspace);
      problems.push(
        ...findConfigProblems(getConfiguration()).map(
          problem => `Workspace "${workspace}": ${problem}`,
        ),
      );
    }
  } finally {
    setActiveWorkspace(selected);
  }
  return problems;
}

export function handler(): void {
  try {
    const problems = validateMain();
    for (const problem of problems) {
      logger.error(problem);
    }
    if (problems.length > 0) {
      process.exitCode = 1;
    } else {
      logger.info('The configuration is valid.');
    }
  } catch (e) {
    handleGlobalError(e);
  }
}
