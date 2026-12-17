import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { dump } from 'js-yaml';
import type { Argv } from 'yargs';

import { CONFIG_FILE_NAME, getGitHubConfigFromGit } from '../config';
import { logger } from '../logger';
import type { TargetConfig } from '../schemas/project_config';
import { detectTargets } from '../utils/detection';
import { safeFs } from '../utils/dryRun';
import { ConfigurationError, handleGlobalError } from '../utils/errors';
import { isDryRun, promptConfirmation } from '../utils/helpers';
import { getPackageVersion, parseVersion } from '../utils/version';

export const command = ['init'];
export const description =
  'Create .craft.yml and GitHub release workflows for the current project';

interface InitArgs {
  force?: boolean;
  skipWorkflows?: boolean;
}

export const builder = (yargs: Argv) =>
  yargs
    .option('force', {
      type: 'boolean',
      default: false,
      description: 'Overwrite existing files',
    })
    .option('skip-workflows', {
      type: 'boolean',
      default: false,
      description: 'Do not create GitHub Actions workflows',
    });

// External callers follow the v3 major on purpose, like the reusable workflow
// itself does: a commit pin would freeze them at one Craft version.
const RELEASE_WORKFLOW = `name: Release
on:
  workflow_dispatch:
    inputs:
      version:
        description: Version to release, a bump type, or "auto" (empty uses the versioning policy)
        required: false

jobs:
  release:
    permissions:
      contents: write
    uses: getsentry/craft/.github/workflows/release.yml@v3
    with:
      version: \${{ inputs.version }}
`;

// The reusable workflow gets GITHUB_TOKEN on its own, so no secrets are passed
// to a workflow that runs on pull_request_target.
const CHANGELOG_PREVIEW_WORKFLOW = `name: Changelog Preview
on:
  pull_request_target:
    types: [opened, synchronize, reopened, edited, labeled, unlabeled]

permissions:
  contents: read
  pull-requests: write
  statuses: write

jobs:
  changelog-preview:
    uses: getsentry/craft/.github/workflows/changelog-preview.yml@v3
`;

/**
 * Renders the proposed `.craft.yml`, pinned to the running Craft minor so
 * every default of this version applies.
 */
export function renderCraftConfig(targets: TargetConfig[]): string {
  // Release builds append the build SHA, so extract the version from it.
  const version = parseVersion(getPackageVersion());
  const config = {
    ...(version && { minVersion: `${version.major}.${version.minor}.0` }),
    changelog: { policy: 'auto' },
    targets: [...targets, { name: 'github' }],
  };
  return dump(config, { lineWidth: -1 });
}

export async function initMain(
  { force = false, skipWorkflows = false }: InitArgs,
  rootDir = process.cwd(),
): Promise<void> {
  const configPath = join(rootDir, CONFIG_FILE_NAME);
  if (existsSync(configPath) && !force) {
    throw new ConfigurationError(
      `${configPath} already exists. Use --force to overwrite it.`,
    );
  }

  if (!(await getGitHubConfigFromGit(rootDir))) {
    logger.warn(
      'No GitHub remote found. Craft needs one, or a "github" section in the config.',
    );
  }

  const targets = await detectTargets(rootDir);
  if (targets.length === 0) {
    logger.warn(
      'No package registry detected. Add targets to the config by hand.',
    );
  }

  const files = new Map([[configPath, renderCraftConfig(targets)]]);
  if (!skipWorkflows) {
    const workflowsDir = join(rootDir, '.github', 'workflows');
    for (const [name, content] of [
      ['release.yml', RELEASE_WORKFLOW],
      ['changelog-preview.yml', CHANGELOG_PREVIEW_WORKFLOW],
    ]) {
      const path = join(workflowsDir, name);
      if (existsSync(path) && !force) {
        logger.info(`Skipping ${path}, which already exists.`);
      } else {
        files.set(path, content);
      }
    }
  }

  logger.info(`Proposed ${CONFIG_FILE_NAME}:\n\n${files.get(configPath)}`);
  logger.info(`Files to write:\n${[...files.keys()].join('\n')}`);
  if (!isDryRun()) {
    await promptConfirmation();
  }

  for (const [path, content] of files) {
    await safeFs.mkdir(dirname(path), { recursive: true });
    await safeFs.writeFile(path, content);
  }

  logger.info(
    'Next: build and upload release artifacts in CI, and give each target its ' +
      'credentials. See https://craft.sentry.dev/getting-started/. ' +
      'Then run `craft validate`.',
  );
}

export async function handler(args: InitArgs): Promise<void> {
  try {
    await initMain(args);
  } catch (e) {
    handleGlobalError(e);
  }
}
