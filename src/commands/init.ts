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

// What `craft publish` needs for each target that `craft init` proposes.
const TARGET_CREDENTIALS: Record<string, string> = {
  npm: 'NPM_TOKEN, or npm trusted publishing (OIDC)',
  pypi: 'TWINE_USERNAME and TWINE_PASSWORD',
  crates: 'CRATES_IO_TOKEN',
  gem: 'RubyGems credentials from `gem login`',
  'pub-dev': 'PUBDEV_ACCESS_TOKEN and PUBDEV_REFRESH_TOKEN',
  hex: 'HEX_API_KEY',
  docker: 'GITHUB_TOKEN with the packages: write permission',
  github: 'GITHUB_TOKEN',
};

/**
 * Lists the credentials that `craft publish` needs for each target, with a
 * link to the target's docs.
 */
export function describeCredentials(targets: TargetConfig[]): string {
  return [...new Set(targets.map(target => target.name))]
    .map(
      name =>
        `  ${name}: ${TARGET_CREDENTIALS[name]} ` +
        `(https://craft.sentry.dev/targets/${name}/)`,
    )
    .join('\n');
}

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
    targets,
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

  const github = await getGitHubConfigFromGit(rootDir);
  if (!github) {
    logger.warn(
      'No GitHub remote found. Craft needs one, or a "github" section in the config.',
    );
    if (existsSync(join(rootDir, 'Dockerfile'))) {
      logger.warn(
        'Found a Dockerfile, but no GitHub repo to name its image. Add a docker target by hand.',
      );
    }
  }

  const targets = await detectTargets(rootDir, github);
  if (targets.length === 0) {
    logger.warn(
      'No package registry detected. Add targets to the config by hand.',
    );
  }
  targets.push({ name: 'github' });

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
    `Give craft publish these credentials:\n${describeCredentials(targets)}`,
  );
  logger.info(
    'Next: build and upload release artifacts in CI. See ' +
      'https://craft.sentry.dev/getting-started/. Then run `craft validate`.',
  );
}

export async function handler(args: InitArgs): Promise<void> {
  try {
    await initMain(args);
  } catch (e) {
    handleGlobalError(e);
  }
}
