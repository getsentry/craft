import { existsSync, promises as fsPromises } from 'fs';
import { relative } from 'path';

import * as semver from 'semver';
import type { SimpleGit, StatusResult } from 'simple-git';
import type { Arguments, Argv, CommandBuilder } from 'yargs';
import { createDryRunIsolation, safeFs } from '../utils/dryRun';

import {
  CONFIG_FILE_NAME,
  DEFAULT_RELEASE_BRANCH_NAME,
  getChangelogConfig,
  getConfiguration,
  getGitTagPrefix,
  getGlobalGitHubConfig,
  getReleaseUnitDir,
  getVersioningPolicy,
  loadConfigurationFromString,
  requiresMinVersion,
} from '../config';
import { logger } from '../logger';
import { ChangelogPolicy, VersioningPolicy } from '../schemas/project_config';
import { sleep } from '../utils/async';
import {
  type BumpType,
  calculatePrerelease,
  calculateNextVersion,
  getChangelogWithBumpType,
  isBumpType,
  validateBumpType,
} from '../utils/autoVersion';
import { DEFAULT_CALVER_CONFIG, calculateCalVer } from '../utils/calver';
import {
  DEFAULT_CHANGELOG_PATH,
  DEFAULT_UNRELEASED_TITLE,
  findChangeset,
  generateChangesetFromGit,
  prependChangeset,
  removeChangeset,
} from '../utils/changelog';
import {
  ConfigurationError,
  handleGlobalError,
  NothingToReleaseError,
  reportError,
} from '../utils/errors';
import {
  getDefaultBranch,
  getGitClient,
  getChangelogBaseTag,
  getLatestStableTag,
  getLatestTag,
  isRepoDirty,
} from '../utils/git';
import {
  disableChangelogMentions,
  isDryRun,
  promptConfirmation,
  setGitHubActionsOutput,
  truncateForOutput,
  writeGitHubActionsFile,
} from '../utils/helpers';
import { formatJson } from '../utils/strings';
import { runPreReleaseCommand } from '../utils/preReleaseCommand';
import { withTracing } from '../utils/tracing';
import {
  getVersion,
  isValidVersion,
  parseVersion,
  semVerToString,
} from '../utils/version';
import { readProjectVersion } from '../utils/versionBump';

import { type PublishOptions, handler as publishMainHandler } from './publish';
import { getTargetIds } from './targets';

export const command = ['prepare [NEW-VERSION]'];
export const aliases = ['p', 'prerelease', 'prepublish', 'prepare', 'release'];
export const description = '🚢 Prepare a new release branch';

/** Minimum craft version required for auto-versioning */
const AUTO_VERSION_MIN_VERSION = '2.14.0';

/** Minimum craft version required for the `pre` version */
const PRERELEASE_VERSION_MIN_VERSION = '3.9.0';

export const builder: CommandBuilder = (yargs: Argv) =>
  yargs
    .positional('NEW-VERSION', {
      description:
        'The new version to release. Can be: a semver string (e.g., "1.2.3"), ' +
        'a bump type ("major", "minor", or "patch"), "auto" to determine automatically ' +
        'from conventional commits, "pre" for the next prerelease, or "calver" ' +
        'for calendar versioning. ' +
        'If omitted, uses the versioning.policy from .craft.yml',
      type: 'string',
    })
    .option('rev', {
      alias: 'r',
      description:
        'Source revision (git SHA or tag) to prepare from (if not branch head)',
      type: 'string',
    })
    .option('no-push', {
      default: false,
      description: 'Do not push the release branch',
      type: 'boolean',
    })
    .option('no-git-checks', {
      default: false,
      description: 'Ignore local git changes and unsynchronized remotes',
      type: 'boolean',
    })
    .option('no-changelog', {
      default: false,
      description: 'Do not check for changelog entries',
      type: 'boolean',
    })
    .option('publish', {
      default: false,
      description: 'Run "publish" right after "release"',
      type: 'boolean',
    })
    .option('remote', {
      default: 'origin',
      description: 'The git remote to use when pushing',
      type: 'string',
    })
    .option('config-from', {
      description:
        'Load .craft.yml from the specified remote branch instead of local file',
      type: 'string',
    })
    .option('skip-if-pending', {
      default: false,
      description:
        'Exit successfully without preparing when another release is pending, ' +
        'the new version is already released, or "auto" finds no commits ' +
        'since the last release',
      type: 'boolean',
    })
    .option('calver-offset', {
      description:
        'Days to go back for CalVer date calculation (overrides config)',
      type: 'number',
    })
    .check(checkVersionOrPart);

/** Command line options. */
interface PrepareOptions {
  /** The new version to release (optional if versioning.policy is configured) */
  newVersion?: string;
  /** The base revision to release */
  rev: string;
  /** The git remote to use when pushing */
  remote: string;
  /** Do not perform basic git checks */
  noGitChecks: boolean;
  /** Do not check for changelog */
  noChangelog: boolean;
  /** Do not push the newly created release branch */
  noPush: boolean;
  /** Run publish right after */
  publish: boolean;
  /** Load config from specified remote branch */
  configFrom?: string;
  /** Override CalVer offset (days to go back) */
  calverOffset?: number;
  /** Skip, without failing, when a release is pending or already done */
  skipIfPending?: boolean;
}

/**
 * Wait for this number of seconds before publishing, if the corresponding
 * flag was specified
 */
const SLEEP_BEFORE_PUBLISH_SECONDS = 30;

/**
 * Checks the provided version argument for validity
 *
 * We check that the argument is either a valid version string, 'auto' for
 * automatic version detection, 'pre' for the next prerelease, 'calver' for
 * calendar versioning, a version
 * bump type (major/minor/patch), or a valid semantic version.
 * Empty/undefined is also allowed (will use versioning.policy from config).
 *
 * @param argv Parsed yargs arguments
 * @param _opt A list of options and aliases
 */
export function checkVersionOrPart(argv: Arguments<any>, _opt: any): boolean {
  const version = argv.newVersion;

  // Allow empty version (will use versioning.policy from config)
  if (!version) {
    return true;
  }

  // Allow 'auto' for automatic version detection
  if (version === 'auto') {
    return true;
  }

  // Allow 'pre' for the next prerelease
  if (version === 'pre') {
    return true;
  }

  // Allow 'calver' for calendar versioning
  if (version === 'calver') {
    return true;
  }

  // Allow version bump types (major, minor, patch)
  if (isBumpType(version)) {
    return true;
  }

  if (isValidVersion(version)) {
    return true;
  } else {
    let errMsg = `Invalid version or version part specified: "${version}"`;
    if (version.startsWith('v')) {
      errMsg += '. Removing the "v" prefix will likely fix the issue';
    }
    throw Error(errMsg);
  }
}

/**
 * Checks on every push destination that no release is pending and that the
 * new version was not released yet.
 *
 * A release branch is the release lock: prepare pushes it with an
 * expected-absent lease, and publish deletes it after the merge. A release
 * branch whose version has a tag is a finished release whose branch was kept,
 * so only untagged ones are pending. Publish pushes the tag before it deletes
 * the branch, so this lists branches before tags: a release that finishes
 * between the two reads shows up as tagged, never as missing.
 *
 * The local checkout's tags can be stale, so both reads are live.
 *
 * @param git Local git client
 * @param remoteName Git remote used for the release
 * @param branchPrefix Prefix of release branch names
 * @param tagPrefix Prefix of release tag names
 * @param newVersion Version we are releasing
 * @returns Why the version can't be prepared, or undefined when it can
 * @throws ConfigurationError When a push destination can't be inspected
 */
async function findReleaseBlocker(
  git: SimpleGit,
  remoteName: string,
  branchPrefix: string,
  tagPrefix: string,
  newVersion: string,
): Promise<string | undefined> {
  const inspectionError = `Failed to inspect push destinations for remote "${remoteName}".`;
  const pushUrlOutput = await git
    .raw('remote', 'get-url', '--push', '--all', '--', remoteName)
    .catch(() => {
      throw new ConfigurationError(inspectionError);
    });
  const pushUrls = pushUrlOutput.split(/\r?\n/).filter(Boolean);

  if (pushUrls.length === 0) {
    throw new ConfigurationError(inspectionError);
  }

  // Returns what follows `refPrefix` in the names of the matching refs.
  const listRefSuffixes = async (
    pushUrl: string,
    kind: '--heads' | '--tags',
    refPrefix: string,
  ): Promise<string[]> => {
    const output = await git
      .listRemote([kind, '--', pushUrl, `${refPrefix}*`])
      .catch(() => {
        throw new ConfigurationError(inspectionError);
      });
    return output
      .split(/\r?\n/)
      .map(line => line.split('\t')[1] || '')
      .filter(ref => ref.startsWith(refPrefix))
      .map(ref => ref.slice(refPrefix.length).replace(/\^\{\}$/, ''));
  };

  for (const pushUrl of pushUrls) {
    const branchVersions = (
      await listRefSuffixes(pushUrl, '--heads', `refs/heads/${branchPrefix}/`)
    ).filter(isValidVersion);
    const releasedVersions = new Set(
      await listRefSuffixes(pushUrl, '--tags', `refs/tags/${tagPrefix}`),
    );

    if (releasedVersions.has(newVersion)) {
      return (
        `Tag "${tagPrefix}${newVersion}" already exists on remote "${remoteName}". ` +
        `Version ${newVersion} is already released. ` +
        'Prepare a newer version from a revision that includes it.'
      );
    }

    const pending = branchVersions.filter(
      version => !releasedVersions.has(version),
    );
    if (pending.includes(newVersion)) {
      return (
        `Release branch "${branchPrefix}/${newVersion}" already exists on remote "${remoteName}". ` +
        `A release for version ${newVersion} is already pending. ` +
        'Resume and publish it before preparing another release.'
      );
    }
    if (pending.length > 0) {
      const branches = pending
        .map(version => `"${branchPrefix}/${version}"`)
        .join(', ');
      return (
        `Another release is already pending on remote "${remoteName}": ` +
        `${branches} has no release tag. ` +
        'Publish it before preparing another release.'
      );
    }
  }
  return undefined;
}

/**
 * Creates a new local release branch.
 *
 * Throws an error if the branch already exists locally.
 *
 * @param git Local git client
 * @param rev Revision from which to create the branch
 * @param branchName Release branch to create
 */
async function createReleaseBranch(
  git: SimpleGit,
  rev: string,
  branchName: string,
): Promise<void> {
  const branchHead = await git.raw('show-ref', '--heads', branchName);

  // in case `show-ref` can't find a branch it returns `null`
  if (branchHead) {
    let errorMsg = `Branch already exists: ${branchName}. `;
    errorMsg +=
      'Run the following command to delete the local branch, and then rerun "prepare":\n';
    errorMsg += `    git branch -D ${branchName}\n`;
    reportError(new ConfigurationError(errorMsg), logger);
  }

  await git.checkoutBranch(branchName, rev);
  logger.info(`Created a new release branch: "${branchName}"`);
  logger.info(`Switched to branch "${branchName}"`);
}

/**
 * Pushes the release branch to the remote
 *
 * @param git Local git client
 * @param branchName Release branch to push
 * @param remoteName Git remote used for the release
 * @param pushFlag If "true", push the release branch
 */
async function pushReleaseBranch(
  git: SimpleGit,
  branchName: string,
  remoteName: string,
  pushFlag = true,
): Promise<any> {
  const branchRef = `refs/heads/${branchName}`;
  if (pushFlag) {
    logger.info(`Pushing the release branch "${branchName}"...`);
    await git.push(remoteName, `${branchRef}:${branchRef}`, [
      '--set-upstream',
      `--force-with-lease=${branchRef}:`,
    ]);
  } else {
    logger.info('Not pushing the release branch.');
    logger.info(
      'You can push this branch later using the following command:',
      `  $ git push --set-upstream --force-with-lease=${branchRef}: ${remoteName} ${branchRef}:${branchRef}`,
    );
  }
}

/**
 * Commits pending changes (from changelog and/or version bumping) if any exist.
 *
 * When a pre-release command ran, we use `--all` to stage and commit any files
 * it may have touched (version files, lock files, etc.).  When no pre-release
 * command ran, we only commit explicitly staged files (e.g. the changelog) so
 * that stray working-tree changes are never swept in by accident.
 *
 * @param git Local git client
 * @param newVersion The version we are releasing
 * @param preReleaseCommandRan Whether a pre-release command or auto-bump produced changes
 */
async function commitChanges(
  git: SimpleGit,
  newVersion: string,
  preReleaseCommandRan: boolean,
): Promise<void> {
  const message = `release: ${newVersion}`;

  if (preReleaseCommandRan) {
    // Pre-release command can modify arbitrary files; stage + commit all changes.
    // Also check staged — the changelog may already be explicitly staged.
    const repoStatus = await git.status();
    if (
      !(
        repoStatus.created.length ||
        repoStatus.modified.length ||
        repoStatus.staged.length
      )
    ) {
      reportError(
        new ConfigurationError(
          'Nothing to commit: has the pre-release command done its job?',
        ),
      );
    }
    logger.debug('Committing the release changes...');
    logger.trace(`Commit message: "${message}"`);
    await git.commit(message, ['--all']);
    return;
  }

  // No pre-release command ran — only commit explicitly staged changes (e.g. changelog).
  const repoStatus = await git.status();
  if (!(repoStatus.staged.length || repoStatus.created.length)) {
    logger.debug(
      'Nothing to commit: no changelog changes and no version bumping occurred.',
    );
    return;
  }

  logger.debug('Committing the release changes...');
  logger.trace(`Commit message: "${message}"`);
  await git.commit(message);
}

/**
 * Checks that it is safe to perform the release right now
 *
 * @param repoStatus Result of git.status()
 * @param rev Revision to prepare the relese from
 */
function checkGitStatus(repoStatus: StatusResult, rev: string) {
  logger.info('Checking the local repository status...');

  logger.debug('Repository status:', formatJson(repoStatus));

  if (isRepoDirty(repoStatus)) {
    reportError(
      new ConfigurationError(
        'Your repository is in a dirty state. ' +
          'Please stash or commit the pending changes.',
      ),
      logger,
    );
  }

  if (repoStatus.current !== rev) {
    logger.warn(
      `You are releasing from '${rev}', not '${repoStatus.current}' which you are currently on.`,
    );
  }
}

/**
 * Run the "publish" step and terminate the process.
 *
 * This function will never return: it terminates the process with the
 * corresponding error code after publishing is done.
 *
 * @param remote The git remote to use when pushing
 * @param newVersion Version to publish
 * @param noGitChecks If true, skip git status checks
 */
async function execPublish(
  remote: string,
  newVersion: string,
  noGitChecks: boolean,
): Promise<never> {
  logger.info('Running the "publish" command...');
  const publishOptions: PublishOptions = {
    remote,
    newVersion,
    keepBranch: false,
    keepDownloads: false,
    noMerge: false,
    noStatusCheck: false,
    noGitChecks,
  };
  logger.info(
    `Sleeping for ${SLEEP_BEFORE_PUBLISH_SECONDS} seconds before publishing...`,
  );
  if (!isDryRun()) {
    await sleep(SLEEP_BEFORE_PUBLISH_SECONDS * 1000);
  } else {
    logger.info('[dry-run] Not wasting time on sleep');
  }

  try {
    await publishMainHandler(publishOptions);
    process.exit(0);
  } catch (e) {
    logger.error(e);
    logger.error(
      'There was an error running "publish". Fix the issue and run the command manually:',
      `  $ craft publish ${newVersion}`,
    );
    throw e;
  }
}

/**
 * Checks changelog entries in accordance with the provided changelog policy.
 *
 * @param git Local git client
 * @param oldVersion The previous version to start the change list
 * @param newVersion The new version we are releasing
 * @param changelogPolicy One of the changelog policies, such as "none", "simple", etc.
 * @param changelogPath Path to the changelog file
 * @returns The changelog body for this version, or undefined if no changelog
 */
async function prepareChangelog(
  git: SimpleGit,
  oldVersion: string,
  newVersion: string,
  changelogPolicy: ChangelogPolicy = ChangelogPolicy.None,
  changelogPath: string = DEFAULT_CHANGELOG_PATH,
): Promise<string | undefined> {
  if (changelogPolicy === ChangelogPolicy.None) {
    logger.debug(
      `Changelog policy is set to "${changelogPolicy}", nothing to do.`,
    );
    return undefined;
  }

  if (
    changelogPolicy !== ChangelogPolicy.Auto &&
    changelogPolicy !== ChangelogPolicy.Simple
  ) {
    throw new ConfigurationError(
      `Invalid changelog policy: "${changelogPolicy}"`,
    );
  }

  logger.info('Checking the changelog...');
  logger.debug(`Changelog policy: "${changelogPolicy}".`);

  const relativePath = relative('', changelogPath);
  logger.debug(`Changelog path: ${relativePath}`);
  if (relativePath.startsWith('.')) {
    throw new ConfigurationError(`Invalid changelog path: "${changelogPath}"`);
  }

  if (!existsSync(relativePath)) {
    if (changelogPolicy === ChangelogPolicy.Auto) {
      logger.info(`Creating changelog file: ${relativePath}`);
      await safeFs.writeFile(relativePath, '# Changelog\n');
    } else {
      throw new ConfigurationError(
        `Changelog does not exist: "${changelogPath}"`,
      );
    }
  }

  let changelogString = (await fsPromises.readFile(relativePath)).toString();
  let changeset = findChangeset(
    changelogString,
    newVersion,
    changelogPolicy === ChangelogPolicy.Auto,
  );
  switch (changelogPolicy) {
    case ChangelogPolicy.Auto:
      // eslint-disable-next-line no-case-declarations
      let replaceSection;
      if (!changeset) {
        changeset = { name: newVersion, body: '' };
      }
      if (!changeset.body) {
        replaceSection = changeset.name;
        // generateChangesetFromGit is memoized, so this won't duplicate API calls
        const result = await generateChangesetFromGit(git, oldVersion);
        changeset.body = result.changelog;
      }
      if (changeset.name === DEFAULT_UNRELEASED_TITLE) {
        replaceSection = changeset.name;
        changeset.name = newVersion;
      }
      logger.debug(
        `Updating the changelog file for the new version: ${newVersion}`,
      );

      if (replaceSection) {
        changelogString = removeChangeset(changelogString, replaceSection);
        changelogString = prependChangeset(changelogString, changeset);
      }

      await safeFs.writeFile(relativePath, changelogString);

      break;
    default:
      if (!changeset?.body) {
        throw new ConfigurationError(
          `No changelog entry found for version "${newVersion}"`,
        );
      }
  }

  logger.debug('Changelog entry found:', changeset.name);
  logger.trace(changeset.body);
  return changeset?.body;
}

/**
 * Reads the committed changelog file and returns a `#L{start}-L{end}` fragment
 * covering the section for `version`.  Returns `''` on any failure so the
 * caller can safely concatenate the result onto a URL.
 */
async function getChangelogLineRange(
  git: SimpleGit,
  changelogPath: string,
  version: string,
): Promise<string> {
  try {
    const content = await git.show([`HEAD:${changelogPath}`]);
    const lines = content.split('\n');

    // The version header is "## {version}" (atx style) or "{version}\n---"
    // (setext).  Match both.
    const startIdx = lines.findIndex(
      l => l.trimEnd() === `## ${version}` || l.trimEnd() === version,
    );
    if (startIdx < 0) {
      return '';
    }

    // End = next level-2 heading (ATX: "## ..." or setext: line followed by
    // "---" or "==="), or EOF.
    let endIdx = -1;
    for (let i = startIdx + 1; i < lines.length; i++) {
      if (/^## /.test(lines[i])) {
        endIdx = i;
        break;
      }
      // Setext heading: a non-blank line followed by a line of only dashes or
      // equals signs (at least 3 characters long).
      if (
        i + 1 < lines.length &&
        lines[i].trim() !== '' &&
        /^(-{3,}|={3,})\s*$/.test(lines[i + 1])
      ) {
        endIdx = i;
        break;
      }
    }
    if (endIdx < 0) {
      endIdx = lines.length;
    }

    // Trim trailing blank lines
    while (endIdx > startIdx + 1 && lines[endIdx - 1].trim() === '') {
      endIdx--;
    }

    return `#L${startIdx + 1}-L${endIdx}`;
  } catch {
    return '';
  }
}

/**
 * Switches to the default branch of the repo
 *
 * @param git Local git client
 * @param defaultBranch Default branch of the remote repository
 */
async function switchToDefaultBranch(
  git: SimpleGit,
  defaultBranch: string,
): Promise<void> {
  const repoStatus = await git.status();
  if (repoStatus.current === defaultBranch) {
    return;
  }
  logger.info(`Switching back to the default branch (${defaultBranch})...`);
  await git.checkout(defaultBranch);
}

interface ResolveVersionOptions {
  /** The raw version input from CLI (may be undefined, 'auto', 'pre', 'calver', bump type, or semver) */
  versionArg?: string;
  /** Override for CalVer offset (days to go back) */
  calverOffset?: number;
}

/**
 * Resolves the final semver version string from various input types.
 *
 * Handles:
 * - No input: uses versioning.policy from config
 * - 'calver': calculates calendar version
 * - 'auto': analyzes commits to determine bump type
 * - 'pre': analyzes commits to determine the next prerelease
 * - 'major'/'minor'/'patch': applies bump to latest tag
 * - Explicit semver: returns as-is
 *
 * Before the first tag, 'auto', 'pre', and bump types start from the version in the
 * release unit's project files, read by its targets (see readProjectVersion).
 *
 * @param git Local git client
 * @param options Version resolution options
 * @returns The resolved semver version string
 */
async function resolveVersion(
  git: SimpleGit,
  options: ResolveVersionOptions,
): Promise<string> {
  const config = getConfiguration();
  let version = options.versionArg;

  // If no version specified, use the versioning policy from config
  if (!version) {
    const policy = getVersioningPolicy();
    logger.debug(`No version specified, using versioning policy: ${policy}`);

    if (policy === VersioningPolicy.Manual) {
      throw new ConfigurationError(
        'Version is required. Either specify a version argument or set ' +
          'versioning.policy to "auto" or "calver" in .craft.yml',
      );
    }

    // Use the policy as the version type
    version = policy;
  }

  // Handle CalVer versioning
  if (version === 'calver') {
    if (!requiresMinVersion(AUTO_VERSION_MIN_VERSION)) {
      throw new ConfigurationError(
        `CalVer versioning requires minVersion >= ${AUTO_VERSION_MIN_VERSION} in .craft.yml. ` +
          'Please update your configuration or specify the version explicitly.',
      );
    }

    // Build CalVer config with overrides
    const calverOffset =
      options.calverOffset ??
      (process.env.CRAFT_CALVER_OFFSET
        ? Number.parseInt(process.env.CRAFT_CALVER_OFFSET, 10)
        : undefined) ??
      config.versioning?.calver?.offset ??
      DEFAULT_CALVER_CONFIG.offset;

    const calverFormat =
      config.versioning?.calver?.format ?? DEFAULT_CALVER_CONFIG.format;

    return calculateCalVer(git, {
      offset: calverOffset,
      format: calverFormat,
    });
  }

  // Handle automatic version detection or version bump types
  if (version === 'auto' || version === 'pre' || isBumpType(version)) {
    if (!requiresMinVersion(AUTO_VERSION_MIN_VERSION)) {
      const featureName = isBumpType(version)
        ? 'Version bump types'
        : 'Auto-versioning';
      throw new ConfigurationError(
        `${featureName} requires minVersion >= ${AUTO_VERSION_MIN_VERSION} in .craft.yml. ` +
          'Please update your configuration or specify the version explicitly.',
      );
    }

    if (
      version === 'pre' &&
      !requiresMinVersion(PRERELEASE_VERSION_MIN_VERSION)
    ) {
      throw new ConfigurationError(
        `The "pre" version requires minVersion >= ${PRERELEASE_VERSION_MIN_VERSION} in .craft.yml. ` +
          'Please update your configuration or specify the version explicitly.',
      );
    }

    const latestTag = await getLatestTag(git, getGitTagPrefix());

    // Calculate new version from the latest tag. Before the first tag, start
    // from the version in the release unit's project files, so a workspace at
    // `1.0.0-dev.0` releases `1.0.0` instead of a bump of `0.0.0`. Bumping a
    // prerelease promotes it, so `2.0.0-alpha.3` releases `2.0.0`.
    const latestVersion =
      (latestTag && getVersion(latestTag)) ||
      (await readProjectVersion(config.targets || [], getReleaseUnitDir())) ||
      '0.0.0';
    // Craft accepts Python-style prereleases such as `0.2.1a1`, but `semver`
    // needs the `-` before the prerelease.
    const parsedVersion = parseVersion(latestVersion);
    const currentVersion = parsedVersion
      ? semVerToString(parsedVersion)
      : latestVersion;

    // Determine bump type - either from arg or from commit analysis
    let bumpType: BumpType;
    if (version === 'auto' || version === 'pre') {
      // The next release ships every change since the last stable release,
      // including those already in prereleases.
      const changelogResult = await getChangelogWithBumpType(
        git,
        await getLatestStableTag(git, getGitTagPrefix()),
      );
      validateBumpType(changelogResult);
      bumpType = changelogResult.bumpType;
      if (bumpType === 'major' && semver.major(currentVersion) === 0) {
        // Before 1.0.0, breaking changes bump the minor version. Releasing
        // 1.0.0 is a decision, so it takes an explicit `major` or version.
        logger.info(
          `${currentVersion} is below 1.0.0, so the breaking changes bump ` +
            'the minor version. Pass "major" to release 1.0.0.',
        );
        bumpType = 'minor';
      }
    } else {
      bumpType = version as BumpType;
    }

    let newVersion = calculateNextVersion(currentVersion, bumpType);
    if (version === 'pre') {
      // `pre` cuts a prerelease of the version `auto` would release.
      newVersion = calculatePrerelease(newVersion, currentVersion);
    } else if (
      version === 'auto' &&
      latestTag &&
      parseVersion(currentVersion)?.pre &&
      semver.minor(newVersion) === 0 &&
      semver.patch(newVersion) === 0
    ) {
      // A major release after prereleases is cut explicitly, so `auto` keeps
      // cutting prereleases until someone asks for the stable release.
      const prerelease = calculatePrerelease(newVersion, currentVersion);
      logger.info(
        `The latest release ${currentVersion} is a prerelease and ${newVersion} ` +
          `is a major release, so releasing ${prerelease} instead. ` +
          `Run "craft prepare ${newVersion}" to release ${newVersion}.`,
      );
      newVersion = prerelease;
    }
    logger.info(
      `Version bump: ${currentVersion} -> ${newVersion} (${bumpType} bump)`,
    );
    return newVersion;
  }

  // Explicit semver version - return as-is
  return version;
}

/**
 * Body of 'prepare' command
 *
 * @param argv Command-line arguments
 */
export async function prepareMain(argv: PrepareOptions): Promise<any> {
  let git = await getGitClient();

  // Handle --config-from: load config from remote branch. The caller
  // is responsible for ensuring the branch is trusted — the remote
  // config's preReleaseCommand will be executed by Craft.
  if (argv.configFrom) {
    logger.warn(
      `Loading .craft.yml from remote branch "${argv.configFrom}". ` +
        `Its preReleaseCommand will be executed by Craft — ensure the ` +
        `branch is trusted.`,
    );
    try {
      await git.fetch([argv.remote, argv.configFrom]);
      const configContent = await git.show([
        `${argv.remote}/${argv.configFrom}:${CONFIG_FILE_NAME}`,
      ]);
      const repositoryRoot = await git.revparse(['--show-toplevel']);
      loadConfigurationFromString(configContent, repositoryRoot.trim());
    } catch (error: any) {
      throw new ConfigurationError(
        `Failed to load ${CONFIG_FILE_NAME} from branch "${argv.configFrom}": ${error.message}`,
      );
    }
  }

  // Get repo configuration
  const config = getConfiguration();
  const githubConfig = await getGlobalGitHubConfig();

  const defaultBranch = await getDefaultBranch(git, argv.remote);
  logger.debug(`Default branch for the repo:`, defaultBranch);
  const repoStatus = await git.status();
  const rev = argv.rev || repoStatus.current || defaultBranch;

  if (argv.noGitChecks) {
    logger.info('Not checking the status of the local repository');
  } else {
    // Check that we're in an acceptable state for the release
    checkGitStatus(repoStatus, rev);
  }

  const skipRelease = (reason: string): void => {
    logger.info(`Skipping the release: ${reason}`);
    setGitHubActionsOutput('skipped', 'true');
  };

  // Resolve version from input, policy, or automatic detection
  let newVersion: string;
  try {
    newVersion = await resolveVersion(git, {
      versionArg: argv.newVersion,
      calverOffset: argv.calverOffset,
    });
  } catch (error) {
    if (argv.skipIfPending && error instanceof NothingToReleaseError) {
      skipRelease(error.message);
      return;
    }
    throw error;
  }
  const branchPrefix =
    config.releaseBranchPrefix || DEFAULT_RELEASE_BRANCH_NAME;
  const branchName = `${branchPrefix}/${newVersion}`;

  const blocker = await findReleaseBlocker(
    git,
    argv.remote,
    branchPrefix,
    getGitTagPrefix(),
    newVersion,
  );
  if (blocker) {
    if (!argv.skipIfPending) {
      throw new ConfigurationError(blocker);
    }
    skipRelease(blocker);
    return;
  }

  // Emit resolved version for GitHub Actions
  setGitHubActionsOutput('version', newVersion);

  logger.info(`Releasing version ${newVersion} from ${rev}`);
  if (!argv.rev && rev !== defaultBranch) {
    logger.warn("You're not on your default branch, so I have to ask...");
    await promptConfirmation();
  }

  logger.info(`Preparing to release the version: ${newVersion}`);

  // Create isolation context (worktree in dry-run mode, passthrough otherwise)
  const isolation = await createDryRunIsolation(git, rev);
  git = isolation.git;

  try {
    // Create a new release branch and check it out. Fail if it already exists.
    await createReleaseBranch(git, rev, branchName);

    // Do this once we are on the release branch as we might be releasing from
    // a custom revision and it is harder to tell git to give us the tag right
    // before a specific revision.
    // TL;DR - WARNING:
    // The order matters here, do not move this command above createReleaseBranch!
    const oldVersion = await getLatestTag(git, getGitTagPrefix());
    const changelogBase = await getChangelogBaseTag(
      git,
      newVersion,
      getGitTagPrefix(),
    );

    // Check & update the changelog with the selected workspace's default path.
    const { filePath: changelogPath, policy: changelogPolicy } =
      getChangelogConfig();
    const changelogBody = await prepareChangelog(
      git,
      changelogBase,
      newVersion,
      argv.noChangelog ? ChangelogPolicy.None : changelogPolicy,
      changelogPath,
    );

    // Explicitly stage the changelog file so it is committed even when no
    // pre-release command runs.  git-add on an unmodified file is a no-op.
    if (changelogBody) {
      const resolvedChangelogPath = relative('', changelogPath);
      await git.add(resolvedChangelogPath);
    }

    // Run a pre-release script (e.g. for version bumping). Automatic bumps
    // run in the selected workspace's directory so other workspaces keep
    // their own versions.
    const preReleaseCommandRan = await runPreReleaseCommand({
      oldVersion,
      newVersion,
      preReleaseCommand: config.preReleaseCommand,
      targets: config.targets,
      rootDir: getReleaseUnitDir(),
      versionFiles: config.versioning?.files,
      repoRoot: await git.revparse(['--show-toplevel']),
    });

    // Commit staged changelog and/or version bump changes
    await commitChanges(git, newVersion, preReleaseCommandRan);

    // Show diff preview (no-op in non-dry-run mode)
    await isolation.showDiff();

    // List the targets while the release branch is still checked out: we
    // switch back to the default branch at the end, which can define
    // different targets than a release cut from another merge target.
    const targetIds = await getTargetIds();

    // Push the release branch (blocked in dry-run mode)
    await pushReleaseBranch(git, branchName, argv.remote, !argv.noPush);

    // Emit GitHub Actions outputs for downstream steps
    const releaseSha = await git.revparse(['HEAD']);
    setGitHubActionsOutput('branch', branchName);
    setGitHubActionsOutput('sha', releaseSha);
    setGitHubActionsOutput('previous_tag', changelogBase || '');
    setGitHubActionsOutput('targets', JSON.stringify(targetIds));
    if (changelogBody) {
      // For CalVer releases, replace @-mentions with bold formatting in the
      // changelog destined for publish issues, to avoid pinging many
      // contributors on regular-cadence releases.  The committed CHANGELOG.md
      // keeps the original @-mentions (they don't create notifications).
      const isCalVer =
        argv.newVersion === 'calver' ||
        getVersioningPolicy() === VersioningPolicy.CalVer;
      const issueChangelog = isCalVer
        ? disableChangelogMentions(changelogBody)
        : changelogBody;

      // Write full changelog to a file to avoid E2BIG when the action.yml
      // "Request publish" step expands it into an environment variable.
      // Repos with large changelogs (e.g. sentry's monthly releases) can
      // exceed the ~2 MB Linux ARG_MAX limit.
      writeGitHubActionsFile('changelog', issueChangelog);

      // Build a GitHub permalink to the changelog entry on the release
      // branch, including line numbers so GitHub renders it inline when
      // pasted into an issue body.
      const resolvedChangelogPath = changelogPath;
      const lineRange = await getChangelogLineRange(
        git,
        resolvedChangelogPath,
        newVersion,
      );
      const changelogFileUrl =
        `https://github.com/${githubConfig.owner}/${githubConfig.repo}/blob/${branchName}/${resolvedChangelogPath}` +
        lineRange;

      // Also set the step output, but truncated so older action.yml versions
      // that read it via env var don't hit E2BIG.
      setGitHubActionsOutput(
        'changelog',
        truncateForOutput(issueChangelog, changelogFileUrl),
      );
    }

    logger.info(
      `View diff at: https://github.com/${githubConfig.owner}/${githubConfig.repo}/compare/${branchName}`,
    );

    if (argv.publish) {
      if (isolation.isIsolated) {
        logger.info(`[dry-run] Would run: craft publish ${newVersion}`);
      } else {
        logger.success(`Release branch "${branchName}" has been pushed.`);
        await execPublish(argv.remote, newVersion, argv.noGitChecks);
      }
    } else {
      logger.success(
        'Done. Do not forget to run "craft publish" to publish the artifacts:',
        `  $ craft publish ${newVersion}`,
      );
    }

    if (!argv.rev && !isolation.isIsolated) {
      await switchToDefaultBranch(git, defaultBranch);
    }
  } finally {
    // Clean up (no-op in non-dry-run mode)
    await isolation.cleanup();
  }
}

export const handler = async (args: {
  [argName: string]: any;
}): Promise<void> => {
  try {
    return await withTracing(prepareMain, {
      name: 'craft.prepare',
      op: 'craft.prepare',
    })(args as PrepareOptions);
  } catch (e) {
    handleGlobalError(e);
  }
};
