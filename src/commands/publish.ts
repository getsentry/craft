import { Arguments, Argv, CommandBuilder } from 'yargs';
import chalk from 'chalk';
import { existsSync, mkdirSync, readFileSync } from 'fs';

import { safeFs } from '../utils/dryRun';
import { dirname, join } from 'path';
import * as semver from 'semver';
import * as shellQuote from 'shell-quote';
import stringLength from 'string-length';

import {
  getConfiguration,
  getStatusProviderFromConfig,
  getArtifactProviderFromConfig,
  DEFAULT_RELEASE_BRANCH_NAME,
  getGlobalGitHubConfig,
  expandWorkspaceTargets,
  getNoMergeConfig,
  getActiveWorkspace,
  getReleaseUnitDir,
} from '../config';
import { formatTable, logger } from '../logger';
import {
  type CraftProjectConfig,
  type GitHubGlobalConfig,
  type PostReleaseBumpConfig,
  TargetConfig,
  VersioningPolicy,
} from '../schemas/project_config';
import { getAllTargetNames, getTargetByName, SpecialTarget } from '../targets';
import { BaseTarget } from '../targets/base';
import {
  ConfigurationError,
  handleGlobalError,
  reportError,
} from '../utils/errors';
import { withTempDir } from '../utils/files';
import { stringToRegexp } from '../utils/filters';
import { isDryRun, promptConfirmation } from '../utils/helpers';
import { formatArtifactConfigForError, formatSize } from '../utils/strings';
import {
  catchKeyboardInterrupt,
  hasExecutable,
  spawnProcess,
} from '../utils/system';
import { isValidVersion } from '../utils/version';
import { BaseStatusProvider } from '../status_providers/base';
import { BaseArtifactProvider } from '../artifact_providers/base';
import { captureException } from '@sentry/node';
import { SimpleGit } from 'simple-git';
import {
  getGitClient,
  getDefaultBranch,
  isRepoDirty,
  findReleaseBranches,
} from '../utils/git';
import { withTracing } from '../utils/tracing';
import { buildReleaseCommandEnv } from '../utils/releaseCommandEnv';
import { getPublishStatePath } from '../utils/publishState';
import { DEFAULT_CALVER_CONFIG, getNextCalVerPeriod } from '../utils/calver';
import { runPreReleaseCommand } from '../utils/preReleaseCommand';
import { resolveVersionBumpMergeConflicts } from '../utils/versionConflicts';

/** Default path to post-release script, relative to project root */
const DEFAULT_POST_RELEASE_SCRIPT_PATH = join('scripts', 'post-release.sh');

export const command = ['publish NEW-VERSION'];
export const aliases = ['pp', 'publish'];
export const description = '🛫 Publish artifacts';

export const builder: CommandBuilder = (yargs: Argv) => {
  // Compute the allowed --target choices from the (workspace-resolved) config.
  // The active workspace is selected before parsing (see index.ts), so this
  // reflects the selected workspace's targets. If the config can't be resolved
  // at parse time (e.g. missing/invalid file, or a workspaces config with no
  // selection yet during shell completion), fall back to all known target
  // names rather than aborting argument parsing.
  let allowedTargetNames: string[];
  try {
    const definedTargets = getConfiguration().targets || [];
    const possibleTargetNames = new Set(getAllTargetNames());
    allowedTargetNames = definedTargets
      .filter(target => target.name && possibleTargetNames.has(target.name))
      .map(BaseTarget.getId);
  } catch {
    allowedTargetNames = getAllTargetNames();
  }

  return yargs
    .positional('NEW-VERSION', {
      description: 'Version to publish',
      type: 'string',
    })
    .option('target', {
      alias: 't',
      choices: allowedTargetNames.concat([
        SpecialTarget.All,
        SpecialTarget.None,
      ]),
      default: SpecialTarget.All,
      description: 'Publish to this target',
      type: 'string',
    })
    .option('rev', {
      alias: 'r',
      description:
        'Source revision (git SHA or tag) to publish (if not release branch head)',
      type: 'string',
    })
    .option('merge-target', {
      alias: 'm',
      description:
        'Target branch to merge into. Uses the default branch from GitHub as a fallback',
      type: 'string',
    })
    .option('remote', {
      default: 'origin',
      description: 'The git remote to use when pushing',
      type: 'string',
    })
    .option('no-merge', {
      default: false,
      description: 'Do not merge the release branch after publishing',
      type: 'boolean',
    })
    .option('keep-branch', {
      default: false,
      description: 'Do not remove release branch after merging it',
      type: 'boolean',
    })
    .option('keep-downloads', {
      default: false,
      description: 'Keep all downloaded files',
      type: 'boolean',
    })
    .option('no-status-check', {
      default: false,
      description: 'Do not check for build status',
      type: 'boolean',
    })
    .option('no-git-checks', {
      default: false,
      description: 'Ignore local git changes and unsynchronized remotes',
      type: 'boolean',
    })
    .check(checkVersion)
    .demandOption('new-version', 'Please specify the version to publish');
};

/** Command line options. */
export interface PublishOptions {
  /** The git remote to use when pushing */
  remote: string;
  /** Revision to publish (can be commit, tag, etc.) */
  rev?: string;
  /** Target branch to merge the release into, auto detected when empty */
  mergeTarget?: string;
  /** One or more targets we want to publish */
  target?: string | string[];
  /** The new version to publish */
  newVersion: string;
  /** Do not perform merge after publishing */
  noMerge: boolean;
  /** Do not remove downloads after publishing */
  keepDownloads: boolean;
  /** Do not perform build status check */
  noStatusCheck: boolean;
  /** Do not remove release branch after publishing */
  keepBranch: boolean;
  /** Do not perform basic git checks */
  noGitChecks: boolean;
}

export interface PublishState {
  published: {
    [targetId: string]: boolean;
  };
}

/**
 * The Publish controller prepopulates a secure state file using the issue's
 * checkout repository. That can differ from a workspace's release GitHub
 * configuration, so this override is deliberately limited to state identity.
 */
export function getPublishStateGitHubConfig(
  githubConfig: GitHubGlobalConfig | null,
  stateRepository: string | undefined = process.env
    .CRAFT_PUBLISH_STATE_GITHUB_REPO,
): GitHubGlobalConfig | null {
  if (!stateRepository) {
    return githubConfig;
  }

  const match = stateRepository.match(
    /^(?<owner>[A-Za-z0-9_.-]+)\/(?<repo>[A-Za-z0-9_.-]+)$/,
  );
  if (!match?.groups) {
    throw new ConfigurationError(
      'CRAFT_PUBLISH_STATE_GITHUB_REPO must be a GitHub owner/repository pair.',
    );
  }

  return { owner: match.groups.owner, repo: match.groups.repo };
}

/**
 * Checks that the passed version is a valid version string
 *
 * @param argv Parsed yargs arguments
 * @param _opt A list of options and aliases
 */
function checkVersion(argv: Arguments<any>, _opt: any): any {
  const version = argv.newVersion;
  if (isValidVersion(version)) {
    return true;
  } else {
    throw Error(`Invalid version provided: "${version}"`);
  }
}

/**
 * Publishes artifacts to the provided target
 *
 * @param target The target instance to publish
 * @param version New version to be released
 * @param revision Git commit SHA of the commit to be published
 */
async function publishToTarget(
  target: BaseTarget,
  version: string,
  revision: string,
): Promise<void> {
  const publishMessage = `=== Publishing to target: ${chalk.bold.cyan(
    target.id,
  )} ===`;
  const delim = Array(stringLength(publishMessage) + 1).join('=');
  logger.info(' ');
  logger.info(delim);
  logger.info(publishMessage);
  logger.info(delim);
  await withTracing(
    async () => {
      await target.publish(version, revision);
    },
    {
      name: `craft.target.${target.id}`,
      op: 'craft.target.publish',
      attributes: {
        'target.id': target.id,
        'target.name': target.config.name,
        version,
        revision,
      },
    },
  )();
}

/**
 * Prints summary for the revision, including available artifacts
 *
 * @param artifactProvider Artifact provider instance
 * @param revision Git revision SHA
 */
async function printRevisionSummary(
  artifactProvider: BaseArtifactProvider,
  revision: string,
): Promise<void> {
  const artifacts = await artifactProvider.listArtifactsForRevision(revision);
  if (artifacts.length > 0) {
    const artifactData = artifacts.map(ar => [
      ar.filename,
      formatSize(ar.storedFile.size),
      ar.storedFile.lastUpdated || '',

      // sometimes mimeTypes are stored with the encoding included, e.g.
      // `application/javascript; charset=utf-8`, but we only really care about
      // the first part
      (ar.mimeType && ar.mimeType.split(';')[0]) || '',
    ]);
    // sort alphabetically by filename
    artifactData.sort((a1, a2) => (a1[0] < a2[0] ? -1 : a1[0] > a2[0] ? 1 : 0));
    const table = formatTable(
      {
        head: ['File Name', 'Size', 'Updated', 'ContentType'],
        style: { head: ['cyan'] },
      },
      artifactData,
    );
    logger.info(' ');
    logger.info(`Available artifacts: \n${table.toString()}\n`);
  } else {
    const config = getConfiguration();
    const artifactsConfig = config?.artifactProvider?.config?.artifacts;
    if (artifactsConfig) {
      const configSnippet = formatArtifactConfigForError(artifactsConfig);
      reportError(
        `No artifacts found for the revision, but your .craft.yml defines artifact patterns.\n\n` +
          `Check that:\n` +
          `  1. Your CI workflow has completed successfully for this commit\n` +
          `  2. The artifact names in your CI match your .craft.yml configuration` +
          configSnippet,
      );
    } else {
      logger.warn('No artifacts found for the revision.');
    }
  }
}

async function getTargetList(
  targetConfigList: TargetConfig[],
  artifactProvider: BaseArtifactProvider,
): Promise<BaseTarget[]> {
  logger.trace('Initializing targets');
  const githubRepo = await getGlobalGitHubConfig();
  const targetList: BaseTarget[] = [];
  for (const targetConfig of targetConfigList) {
    const targetClass = getTargetByName(targetConfig.name);
    const targetDescriptor = BaseTarget.getId(targetConfig);
    if (!targetClass) {
      logger.warn(`Target implementation for "${targetDescriptor}" not found.`);
      continue;
    }
    try {
      logger.debug(`Creating target ${targetDescriptor}`);
      logger.trace(targetConfig);
      const target = new targetClass(
        targetConfig,
        artifactProvider,
        githubRepo,
      );
      targetList.push(target);
    } catch (err) {
      logger.error(`Error creating target instance for ${targetDescriptor}!`);
      throw err;
    }
  }

  return targetList;
}

/**
 * Check that for every provided pattern there's an artifact for the revision
 *
 * This helps to catch cases when there are several independent providers (e.g. Travis,
 * Appveyor), and there's no clear indication when ALL of those providers have
 * finished their builds.
 * Using the "requiredNames", we can introduce artifact patterns/names that *have* to
 * be present before starting the publishing process.
 *
 * @param artifactProvider Artifact provider instance
 * @param revision Git revision SHA
 * @param requiredNames A list of patterns that all have to match
 */
async function checkRequiredArtifacts(
  artifactProvider: BaseArtifactProvider,
  revision: string,
  requiredNames?: string[],
): Promise<void> {
  if (!requiredNames || requiredNames.length === 0) {
    return;
  }
  logger.debug('Checking that the required artifact names are present...');
  const artifacts = await artifactProvider.listArtifactsForRevision(revision);

  // innocent until proven guilty...
  let checkPassed = true;

  for (const requiredNameRegexString of requiredNames) {
    const requiredNameRegex = stringToRegexp(requiredNameRegexString);
    const matchedArtifacts = artifacts.filter(artifact =>
      requiredNameRegex.test(artifact.filename),
    );
    if (matchedArtifacts.length === 0) {
      checkPassed = false;
      reportError(
        `No matching artifact found for the required pattern: ${requiredNameRegexString}`,
      );
    } else {
      logger.debug(
        `Artifact "${matchedArtifacts[0].filename}" matches pattern ${requiredNameRegexString}`,
      );
    }
  }

  // only in dry-run mode might we fail the overall test but still get here
  if (checkPassed) {
    logger.debug('Check for "requiredNames" passed.');
  } else {
    logger.error('Check for "requiredNames" failed.');
  }
}

/**
 * Checks statuses of all builds on the status provider for the provided revision
 *
 * @param statusProvider Status provider instance
 * @param revision Git commit SHA to check
 * @param skipStatusCheckFlag A flag to enable/disable this check
 */
async function checkRevisionStatus(
  statusProvider: BaseStatusProvider,
  revision: string,
  skipStatusCheckFlag = false,
): Promise<void> {
  if (skipStatusCheckFlag) {
    logger.warn(`Skipping build status checks for revision ${revision}`);
    return;
  }

  try {
    logger.debug('Fetching repository information...');
    // This will additionally check that the user has proper permissions
    const repositoryInfo = await statusProvider.getRepositoryInfo();
    logger.debug('Repository info received');
    logger.trace(repositoryInfo);
  } catch (e) {
    logger.error(
      `Cannot get repository information from ${statusProvider.config.name}. Check your configuration and credentials.`,
    );
    reportError(e);
  }

  await statusProvider.waitForTheBuildToSucceed(revision);
}

/**
 * Error thrown when the release branch merge fails due to conflicts.
 * Contains the list of conflicting file paths and a unified diff for diagnostics.
 */
export class MergeConflictError extends Error {
  public __proto__: Error;

  public constructor(
    message: string,
    public readonly conflictedFiles: string[],
    public readonly diff: string,
  ) {
    const trueProto = new.target.prototype;
    super(message);
    this.__proto__ = trueProto;
  }
}

/**
 * Error thrown when the post-merge push fails (e.g., expired token, or the
 * merge target kept moving).
 * The merge itself succeeded — only the push to the remote failed.
 */
export class PushError extends Error {
  public __proto__: Error;

  public constructor(message: string) {
    const trueProto = new.target.prototype;
    super(message);
    this.__proto__ = trueProto;
  }
}

/**
 * Error thrown when release branch cleanup fails after the merge was pushed.
 */
export class BranchCleanupError extends Error {
  public __proto__: Error;
  public readonly remoteDeleted: boolean;

  public constructor(message: string, remoteDeleted: boolean) {
    const trueProto = new.target.prototype;
    super(message);
    this.__proto__ = trueProto;
    this.remoteDeleted = remoteDeleted;
  }
}

/**
 * Error thrown when every target published but the release branch could not
 * be merged into the merge target. Retrying the publish skips the published
 * targets and only merges.
 */
export class ReleaseBranchMergeError extends Error {
  public __proto__: Error;

  public constructor(message: string, options?: ErrorOptions) {
    const trueProto = new.target.prototype;
    super(message, options);
    this.__proto__ = trueProto;
  }
}

/**
 * Explains why the release branch merge failed and how to recover.
 */
function describeMergeFailure(
  mergeError: unknown,
  branchName: string,
  remoteName: string,
): string {
  const lines = [
    `Failed to merge release branch "${branchName}" into the target branch.`,
    `All publish targets completed successfully. Retrying the publish skips them and only merges the release branch.`,
  ];
  if (mergeError instanceof MergeConflictError) {
    lines.push(`Merge conflict — both ort and resolve strategies failed.`);
    if (mergeError.conflictedFiles.length > 0) {
      lines.push(``, `Conflicting files:`);
      for (const file of mergeError.conflictedFiles) {
        lines.push(`  - ${file}`);
      }
    }
    if (mergeError.diff) {
      lines.push(``, `Diff:`, mergeError.diff);
    }
    lines.push(
      ``,
      `To recover, do one of these, then retry the publish:`,
      `  - Merge the target branch into "${branchName}", resolve the conflicts, and push it. The retry merges the new release branch head.`,
      `  - Merge "${branchName}" into the target branch yourself with a merge commit (not a squash), resolving the conflicts.`,
    );
  } else if (
    mergeError instanceof PushError &&
    isTargetMovedError(mergeError.message)
  ) {
    lines.push(
      `The merge succeeded locally, but the target branch kept getting new commits while Craft pushed it.`,
      ``,
      `Retry the publish.`,
    );
  } else if (mergeError instanceof PushError) {
    lines.push(
      `The merge succeeded locally but pushing to the remote failed.`,
      `This is likely due to an expired authentication token (common for long-running publishes > 1 hour).`,
      ``,
      `Retry the publish with valid credentials.`,
    );
  } else {
    lines.push(
      ``,
      `Fix the cause below and retry the publish, or merge the release branch into the target branch and delete it yourself: git push ${remoteName} --delete ${branchName}`,
    );
  }
  lines.push(
    ``,
    `Error: ${mergeError instanceof Error ? mergeError.message : String(mergeError)}`,
  );
  return lines.join('\n');
}

/** Times to merge and push again when the merge target moves during the push */
const MAX_MERGE_PUSH_ATTEMPTS = 3;

/**
 * Whether a push failed because the remote branch moved after Craft pulled
 * it, such as a busy default branch getting a new commit. Merging again on
 * top of the new remote head fixes it.
 */
function isTargetMovedError(message: string): boolean {
  return /\(fetch first\)|non-fast-forward|cannot lock ref|incorrect old value/i.test(
    message,
  );
}

/**
 * Merges the release into the checked-out merge target with a merge commit,
 * falling back to the resolve strategy and to resolving version bump
 * conflicts. Throws MergeConflictError when the merge can't be done.
 */
async function mergeReleaseBranch(
  git: SimpleGit,
  mergeSource: string,
  releaseVersion?: string,
): Promise<void> {
  logger.debug(`Merging ${mergeSource} into the merge target`);
  try {
    await git.merge(['--no-ff', '--no-edit', mergeSource]);
  } catch (mergeError) {
    // Default strategy (ort) failed — abort and retry with resolve strategy
    logger.warn(
      `Merge with default strategy failed (${mergeError instanceof Error ? mergeError.message : mergeError}), retrying with "resolve" strategy...`,
    );
    try {
      await git.merge(['--abort']);
    } catch {
      // merge --abort can fail if no merge in progress (e.g. pull failed)
      logger.trace('git merge --abort failed (may be no merge in progress)');
    }

    // Retry with the resolve strategy which handles criss-cross ambiguities
    // differently and often succeeds where ort fails on files like CHANGELOG.md
    try {
      try {
        await git.merge(['-s', 'resolve', '--no-ff', '--no-edit', mergeSource]);
      } catch (resolveError) {
        // The target branch may have changed lines next to the version
        // strings the release branch bumped. Those conflicts have an obvious
        // resolution.
        if (!(await tryResolveVersionBumpConflicts(git, releaseVersion))) {
          throw resolveError;
        }
      }
    } catch (resolveError) {
      // Resolve also failed — capture conflict details before aborting
      let conflictedFiles: string[] = [];
      let conflictDiff = '';
      try {
        const status = await git.status();
        conflictedFiles = status.conflicted;
      } catch {
        logger.trace('git status failed while collecting conflict info');
      }
      if (conflictedFiles.length > 0) {
        try {
          conflictDiff = await git.diff(conflictedFiles);
        } catch {
          logger.trace('git diff failed while collecting conflict diff');
        }
      }
      try {
        await git.merge(['--abort']);
      } catch {
        logger.trace('git merge --abort failed after resolve strategy');
      }
      throw new MergeConflictError(
        resolveError instanceof Error
          ? resolveError.message
          : String(resolveError),
        conflictedFiles,
        conflictDiff,
      );
    }
  }
}

/**
 * Deals with the release branch after publishing is done
 *
 * Leave the release branch unmerged, or merge it but preserve it if the
 * corresponding flags are set.
 *
 * @param git Git client
 * @param remoteName The git remote name to interact with
 * @param branch Name of the release branch
 * @param releaseRevision Expected release branch revision
 * @param [mergeTarget] Branch name to merge the release branch into
 * @param keepBranch If set to "true", the branch will not be deleted
 * @param mergeSource Revision to merge, defaults to the release branch
 * @param releaseVersion Released version, used to resolve conflicts that
 *   only come from the release branch's version bump
 */
export async function handleReleaseBranch(
  git: SimpleGit,
  remoteName: string,
  branch: string,
  releaseRevision: string,
  mergeTarget?: string,
  keepBranch = false,
  mergeSource = branch,
  releaseVersion?: string,
): Promise<void> {
  if (!mergeTarget) {
    mergeTarget = await getDefaultBranch(git, remoteName);
  }
  logger.debug(`Checking out merge target branch:`, mergeTarget);
  await git.checkout(mergeTarget);

  for (let attempt = 1; ; attempt++) {
    await pullWithRebase(git, remoteName, mergeTarget);
    await mergeReleaseBranch(git, mergeSource, releaseVersion);

    try {
      await git.push(remoteName, mergeTarget);
      break;
    } catch (pushError) {
      const message =
        pushError instanceof Error ? pushError.message : String(pushError);
      if (attempt >= MAX_MERGE_PUSH_ATTEMPTS || !isTargetMovedError(message)) {
        throw new PushError(message);
      }
      logger.warn(
        `${remoteName}/${mergeTarget} moved while pushing the merge. Merging again on top of it (attempt ${attempt + 1} of ${MAX_MERGE_PUSH_ATTEMPTS})...`,
      );
      // Drop the local merge commit so the next pull fast-forwards to the
      // new remote head.
      await git.reset(['--hard', 'HEAD^1']);
    }
  }

  if (keepBranch) {
    logger.info('Not deleting the release branch.');
  } else {
    logger.debug(`Deleting the remote release branch: ${branch}`);
    const branchRef = `refs/heads/${branch}`;
    try {
      await git.push(remoteName, `:${branchRef}`, [
        `--force-with-lease=${branchRef}:${releaseRevision}`,
      ]);
    } catch (cleanupError) {
      throw new BranchCleanupError(
        cleanupError instanceof Error
          ? cleanupError.message
          : String(cleanupError),
        false,
      );
    }
    logger.info(`Removed the remote branch: "${branch}"`);

    try {
      const localBranches = await git.branchLocal();
      if (localBranches.all.includes(branch)) {
        const localRevision = (await git.revparse(branchRef)).trim();
        if (localRevision !== releaseRevision) {
          throw new Error(
            `Local release branch is at ${localRevision}, expected ${releaseRevision}`,
          );
        }
        await git.branch(['-d', '--', branch]);
        logger.info(`Removed the local branch: "${branch}"`);
      }
    } catch (cleanupError) {
      throw new BranchCleanupError(
        cleanupError instanceof Error
          ? cleanupError.message
          : String(cleanupError),
        true,
      );
    }
  }
}

/**
 * Commits the merge resolution when every conflict of the in-progress merge
 * only comes from the release version bump.
 *
 * @returns Whether the merge was resolved and committed
 */
async function tryResolveVersionBumpConflicts(
  git: SimpleGit,
  releaseVersion: string | undefined,
): Promise<boolean> {
  if (!releaseVersion) {
    return false;
  }
  try {
    const resolvedFiles = await resolveVersionBumpMergeConflicts(
      git,
      releaseVersion,
    );
    if (!resolvedFiles) {
      return false;
    }
    logger.info(
      `Resolved conflicts caused only by the ${releaseVersion} version bump in: ${resolvedFiles.join(', ')}`,
    );
    return true;
  } catch (resolutionError) {
    logger.debug(
      'Could not auto-resolve the version bump conflicts:',
      resolutionError,
    );
    return false;
  }
}

/**
 * Pull with `--rebase`, aborting the rebase if the pull fails so the
 * repository isn't left mid-rebase.
 */
async function pullWithRebase(
  git: SimpleGit,
  remoteName: string,
  branch: string,
): Promise<void> {
  logger.debug(`Pulling latest changes from ${remoteName}/${branch}`);
  try {
    await git.pull(remoteName, branch, ['--rebase']);
  } catch (pullError) {
    try {
      await git.raw(['rebase', '--abort']);
    } catch {
      logger.trace('git rebase --abort failed (may be no rebase in progress)');
    }
    throw pullError;
  }
}

/** Default `postReleaseBump.version` template */
const DEFAULT_DEVELOPMENT_VERSION_TEMPLATE = '{{version}}-dev.0';

/**
 * Bump the release unit to the next development version on the merge target,
 * then commit and push the change.
 *
 * The version is written by the same step `craft prepare` uses: the
 * `preReleaseCommand`, or the automatic target bumps when there is none.
 *
 * @param git Git client, with the merge target checked out
 * @param remoteName The git remote to push to
 * @param mergeTarget Branch the release was merged into
 * @param releasedVersion Version that was just published
 * @param bumpConfig The `postReleaseBump` configuration
 * @param config The release unit's configuration
 */
async function runPostReleaseBump(
  git: SimpleGit,
  remoteName: string,
  mergeTarget: string,
  releasedVersion: string,
  bumpConfig: PostReleaseBumpConfig,
  config: CraftProjectConfig,
): Promise<void> {
  if (semver.prerelease(releasedVersion)) {
    // A development version derived from a pre-release would sort above the
    // stable release that hasn't shipped yet.
    logger.info(
      `Not bumping the development version after pre-release ${releasedVersion}.`,
    );
    return;
  }
  const bump =
    bumpConfig.bump ??
    (config.versioning?.policy === VersioningPolicy.CalVer
      ? 'calver'
      : 'minor');
  const nextVersion =
    bump === 'calver'
      ? getNextCalVerPeriod(
          releasedVersion,
          config.versioning?.calver?.format ?? DEFAULT_CALVER_CONFIG.format,
        )
      : semver.inc(releasedVersion, bump);
  if (!nextVersion) {
    throw new Error(
      `Cannot derive the next ${bump} version from "${releasedVersion}".`,
    );
  }
  const devVersion = (
    bumpConfig.version ?? DEFAULT_DEVELOPMENT_VERSION_TEMPLATE
  ).replaceAll('{{version}}', nextVersion);

  if (isDryRun()) {
    logger.info(
      `[dry-run] Would bump the development version to ${devVersion} and push it to ${remoteName}/${mergeTarget}.`,
    );
    return;
  }

  logger.info(`Bumping the development version to ${devVersion}...`);
  const bumped = await runPreReleaseCommand({
    oldVersion: releasedVersion,
    newVersion: devVersion,
    preReleaseCommand: config.preReleaseCommand,
    targets: config.targets,
    rootDir: getReleaseUnitDir(),
    versionFiles: config.versioning?.files,
    repoRoot: await git.revparse(['--show-toplevel']),
  });
  if (!bumped) {
    logger.warn(
      'Not bumping the development version: nothing wrote a version.',
    );
    return;
  }

  const repoStatus = await git.status();
  if (repoStatus.files.length === 0) {
    logger.info(`The development version is already ${devVersion}.`);
    return;
  }
  await git.commit('meta: Bump new development version\n\n#skip-changelog', [
    '--all',
  ]);
  await pullWithRebase(git, remoteName, mergeTarget);
  await git.push(remoteName, mergeTarget);
  logger.info(
    `Pushed development version ${devVersion} to ${remoteName}/${mergeTarget}.`,
  );
}

/**
 * Run an external post-release command
 *
 * The command is usually for bumping the development version on master or
 * cleanup tasks.
 *
 * @param newVersion Version being released
 * @param postReleaseCommand Custom post-release command
 */
export async function runPostReleaseCommand(
  newVersion: string,
  postReleaseCommand?: string,
): Promise<boolean> {
  let sysCommand: shellQuote.ParseEntry;
  let args: shellQuote.ParseEntry[];
  if (postReleaseCommand !== undefined && postReleaseCommand.length === 0) {
    // Not running post-release command
    logger.debug('Not running the post-release command: no command specified');
    return false;
  } else if (postReleaseCommand) {
    [sysCommand, ...args] = shellQuote.parse(postReleaseCommand);
  } else if (hasExecutable(DEFAULT_POST_RELEASE_SCRIPT_PATH)) {
    sysCommand = '/bin/bash';
    args = [DEFAULT_POST_RELEASE_SCRIPT_PATH];
  } else {
    // Not running post-release command
    logger.info(
      `Not running the optional post-release command: '${DEFAULT_POST_RELEASE_SCRIPT_PATH}' not found`,
    );
    return false;
  }
  args = [...args, '', newVersion];
  logger.info(`Running the post-release command...`);
  await spawnProcess(sysCommand as string, args as string[], {
    env: buildReleaseCommandEnv({ CRAFT_RELEASED_VERSION: newVersion }),
  });
  return true;
}

/**
 * Body of 'publish' command
 *
 * @param argv Command-line arguments
 */
export async function publishMain(argv: PublishOptions): Promise<any> {
  // Get publishing configuration
  const config = getConfiguration() || {};

  const newVersion = argv.newVersion;

  logger.info(`Publishing version: "${newVersion}"`);

  const git = await getGitClient();

  // Check for dirty repository state before any git operations
  if (argv.noGitChecks) {
    logger.info('Not checking the status of the local repository');
  } else {
    const repoStatus = await git.status();
    if (isRepoDirty(repoStatus)) {
      reportError(
        new ConfigurationError(
          'Your repository is in a dirty state. ' +
            'Please stash or commit the pending changes.',
        ),
        logger,
      );
    }
  }

  const branchPrefix =
    config.releaseBranchPrefix || DEFAULT_RELEASE_BRANCH_NAME;

  const rev = argv.rev;
  const branchName = `${branchPrefix}/${newVersion}`;
  if (rev) {
    logger.debug('Checking out revision', rev);
    await git.checkout(rev);
  } else {
    // Find the remote branch
    try {
      logger.debug('Checking out release branch', branchName);
      await git.checkout(branchName);
    } catch (err) {
      const { exactMatches, fuzzyMatches } = await findReleaseBranches(
        git,
        branchPrefix,
      );

      let message =
        `Could not find the release branch "${branchName}".\n\n` +
        `Have you run \`craft prepare\` for version ${newVersion}?\n\n` +
        `Release branch prefix: "${branchPrefix}"` +
        (config.releaseBranchPrefix ? '' : ' (default)');

      if (exactMatches.length > 0) {
        message +=
          `\n\nExisting release branches:\n` +
          exactMatches.map(b => `  - ${b}`).join('\n');
      }

      if (fuzzyMatches.length > 0) {
        message +=
          `\n\nDid you mean one of these? (similar branch prefix):\n` +
          fuzzyMatches.map(b => `  - ${b}`).join('\n');
      }

      if (exactMatches.length === 0 && fuzzyMatches.length === 0) {
        message += `\n\nNo release branches found on the remote.`;
      }

      message += `\n\nOriginal error: ${err instanceof Error ? err.message : String(err)}`;

      throw new ConfigurationError(message);
    }
  }

  const revision = (await git.revparse('HEAD')).trim();
  logger.debug('Revision to publish: ', revision);

  const statusProvider = await getStatusProviderFromConfig();
  const artifactProvider = await getArtifactProviderFromConfig();

  // Check status of all CI builds linked to the revision
  await checkRevisionStatus(statusProvider, revision, argv.noStatusCheck);

  await printRevisionSummary(artifactProvider, revision);

  await checkRequiredArtifacts(artifactProvider, revision, config.requireNames);

  // Find targets
  let targetsToPublish: Set<string> = new Set(
    (typeof argv.target === 'string' ? [argv.target] : argv.target) || [
      SpecialTarget.All,
    ],
  );

  // Treat "all"/"none" specially
  for (const specialTarget of [SpecialTarget.All, SpecialTarget.None]) {
    if (targetsToPublish.size > 1 && targetsToPublish.has(specialTarget)) {
      logger.error(
        `Target "${specialTarget}" specified together with other targets. Exiting.`,
      );
      return undefined;
    }
  }

  // Expand any npm workspace targets into individual package targets
  let targetConfigList = await expandWorkspaceTargets(config.targets || []);

  // Resolve the GitHub config up front so we can key the publish-state
  // file by owner/repo. `getGlobalGitHubConfig()` returns cached data on
  // subsequent calls, so this is effectively free.
  let publishStateGithubConfig = null;
  try {
    publishStateGithubConfig = await getGlobalGitHubConfig();
  } catch {
    // Fall through with null — getPublishStatePath() handles this by
    // falling back to a cwd-hash-only filename, keeping the file in
    // $XDG_STATE_HOME/craft/ rather than the repo.
  }
  const publishStateFile = getPublishStatePath(
    newVersion,
    getPublishStateGitHubConfig(publishStateGithubConfig),
    process.cwd(),
    getActiveWorkspace(),
  );

  logger.info(`Looking for publish state file for ${newVersion}...`);
  logger.debug(`Publish state file path: ${publishStateFile}`);

  // Warn when a file at the legacy cwd location is detected. We never
  // read it (see security/move-publish-state-to-xdg): repo-contents are
  // attacker-influenceable via PRs and could pre-populate the "already
  // published" set. Users / workflows that were writing to the legacy
  // path need to migrate to $XDG_STATE_HOME/craft/.
  const legacyStateFile = `.craft-publish-${newVersion}.json`;
  if (existsSync(legacyStateFile)) {
    logger.warn(
      `Found legacy publish state file at "${legacyStateFile}" in the project directory. ` +
        `This file is no longer read for security reasons. ` +
        `Craft now stores publish state at "${publishStateFile}". ` +
        `If you were pre-seeding published targets, update your workflow to write to the new location.`,
    );
  }

  const earlierStateExists = existsSync(publishStateFile);
  let publishState: PublishState;
  if (earlierStateExists) {
    logger.info(`Found publish state file, resuming from there...`);
    publishState = JSON.parse(readFileSync(publishStateFile).toString());
    targetsToPublish = new Set(targetConfigList.map(BaseTarget.getId));
  } else {
    publishState = { published: Object.create(null) };
  }

  for (const published of Object.keys(publishState.published)) {
    logger.info(
      `Skipping target ${published} as it is marked as successful in state file.`,
    );
    targetsToPublish.delete(published);
  }

  if (!targetsToPublish.has(SpecialTarget.All)) {
    targetConfigList = targetConfigList.filter(targetConf =>
      targetsToPublish.has(BaseTarget.getId(targetConf)),
    );
  }

  if (
    !targetsToPublish.has(SpecialTarget.None) &&
    !earlierStateExists &&
    targetConfigList.length === 0
  ) {
    logger.warn('No valid targets detected! Exiting.');
    return undefined;
  }

  const targetList = await getTargetList(targetConfigList, artifactProvider);
  if (targetList.length > 0) {
    logger.info('Publishing to targets:');

    logger.info(targetList.map(target => `  - ${target.id}`).join('\n'));
    logger.info(' ');
    await promptConfirmation();

    await withTempDir(async (downloadDirectory: string) => {
      artifactProvider.setDownloadDirectory(downloadDirectory);

      // Ensure the state directory exists. `mkdirSync` with
      // `recursive: true` is idempotent, so this is safe on resumed
      // runs where the directory was already created.
      mkdirSync(dirname(publishStateFile), { recursive: true });

      // Publish to all targets
      for (const target of targetList) {
        await publishToTarget(target, newVersion, revision);
        publishState.published[BaseTarget.getId(target.config)] = true;
        safeFs.writeFileSync(publishStateFile, JSON.stringify(publishState));
      }

      if (argv.keepDownloads) {
        logger.info(
          'Directory with the downloaded artifacts will not be removed',
          `Path: ${downloadDirectory}`,
        );
      }
    }, !argv.keepDownloads);

    logger.info(' ');
  }

  // Check both CLI flag and config option for noMerge
  const noMergeConfig = getNoMergeConfig();
  const noMerge = argv.noMerge || noMergeConfig.noMerge;

  // Warn if --merge-target was specified but noMerge is true from config
  if (noMergeConfig.noMerge && !argv.noMerge && argv.mergeTarget) {
    logger.warn(
      `The --merge-target option will be ignored because noMerge is enabled via ${noMergeConfig.source === 'auto-detected' ? 'auto-detection (compiled GitHub Action)' : 'config'}.`,
    );
  }

  let mergedInto: string | undefined;
  if (noMerge) {
    const source = argv.noMerge
      ? 'CLI option'
      : noMergeConfig.source === 'auto-detected'
        ? 'auto-detection (compiled GitHub Action with dist/ folder)'
        : 'config';
    logger.info(`Not merging the release branch (${source}).`);
  } else if (
    targetsToPublish.has(SpecialTarget.All) ||
    targetsToPublish.has(SpecialTarget.None) ||
    earlierStateExists
  ) {
    // Publishing done, MERGE DAT BRANCH!
    let mergeTarget = argv.mergeTarget;
    try {
      mergeTarget ||= await getDefaultBranch(git, argv.remote);
      await handleReleaseBranch(
        git,
        argv.remote,
        branchName,
        revision,
        mergeTarget,
        argv.keepBranch,
        rev ? revision : branchName,
        newVersion,
      );
      mergedInto = mergeTarget;
    } catch (mergeError) {
      if (!(mergeError instanceof BranchCleanupError)) {
        // Every target published, but the release didn't make it back into
        // the merge target, which also skips the post-release steps. Fail
        // loudly so the release can be fixed and retried. The publish state
        // file stays, so the retry skips the published targets.
        throw new ReleaseBranchMergeError(
          describeMergeFailure(mergeError, branchName, argv.remote),
          { cause: mergeError },
        );
      }

      // The merge itself was pushed; only the branch cleanup failed.
      captureException(mergeError);
      mergedInto = mergeTarget;
      const lines = [
        `Failed to clean up release branch "${branchName}" after merging it into the target branch.`,
      ];
      if (mergeError.remoteDeleted) {
        lines.push(
          `The merge was pushed and the remote release branch was deleted, but deleting the local branch failed.`,
          `Inspect the local branch before deleting it.`,
          ``,
          `To retry safely: git branch -d -- ${branchName}`,
        );
      } else {
        lines.push(
          `The merge was pushed, but deleting the remote release branch failed.`,
          `The branch may have advanced beyond the expected release revision ${revision}. Inspect it before cleanup.`,
          ``,
          `To retry safely: git push --force-with-lease=refs/heads/${branchName}:${revision} ${argv.remote} :refs/heads/${branchName}`,
        );
      }
      lines.push(``, `Error: ${mergeError.message}`);
      logger.warn(lines.join('\n'));
    }

    // XXX(BYK): intentionally DO NOT await unlinking as we do not want
    // to block (both in terms of waiting for IO and the success of the
    // operation) finishing the publish flow on the removal of a temporary
    // file. If unlinking fails, we honestly don't care, at least to fail
    // the final steps. And it doesn't make sense to wait until this op
    // finishes then as nothing relies on the removal of this file.
    safeFs
      .unlink(publishStateFile)
      .catch((err: unknown) =>
        logger.trace("Couldn't remove publish state file: ", err),
      );
    logger.success(`Version ${newVersion} has been published!`);
  } else {
    const msg = [
      'The release branch was not merged because you published only to specific targets.',
      'After all the targets are published, run the following command to merge the release branch:',
      `  $ craft publish ${newVersion} --target none\n`,
    ];
    logger.warn(msg.join('\n'));
  }

  if (config.postReleaseBump) {
    if (mergedInto) {
      try {
        await runPostReleaseBump(
          git,
          argv.remote,
          mergedInto,
          newVersion,
          config.postReleaseBump,
          config,
        );
      } catch (bumpError) {
        // Like the merge, the bump runs after every target has published, so
        // it must not fail the release.
        captureException(bumpError);
        logger.warn(
          [
            `Failed to bump the development version after ${newVersion}.`,
            `All publish targets completed successfully — bump the version on ${mergedInto} manually.`,
            ``,
            `Error: ${bumpError instanceof Error ? bumpError.message : String(bumpError)}`,
          ].join('\n'),
        );
      }
    } else {
      logger.info(
        'Not bumping the development version: the release branch was not merged.',
      );
    }
  }

  // Run the post-release script
  await runPostReleaseCommand(newVersion, config.postReleaseCommand);
}

export const handler = async (args: {
  [argName: string]: any;
}): Promise<any> => {
  try {
    catchKeyboardInterrupt();
    return await withTracing(publishMain, {
      name: 'craft.publish',
      op: 'craft.publish',
    })(args as PublishOptions);
  } catch (e) {
    handleGlobalError(e);
  }
};
