import { existsSync, lstatSync, readFileSync, realpathSync } from 'fs';
import path from 'path';
import { globSync, hasMagic } from 'glob';

import { load } from 'js-yaml';
import GitUrlParse from 'git-url-parse';
import { createGitClient } from './utils/git';
import { safeParse, type BaseIssue } from 'valibot';

import { logger } from './logger';
import {
  CraftProjectConfig,
  CraftProjectConfigSchema,
  GitHubGlobalConfig,
  ArtifactProviderName,
  StatusProviderName,
  TargetConfig,
  ChangelogPolicy,
  VersioningPolicy,
  Workspace,
  type AiSummaryConfig,
  type UnownedPathsPolicy,
} from './schemas/project_config';
import { ConfigurationError } from './utils/errors';
import { isCompiledGitHubAction } from './utils/detection';
import {
  getPackageVersion,
  parseVersion,
  versionGreaterOrEqualThan,
  SemVer,
} from './utils/version';
// Note: We import getTargetByName lazily in expandWorkspaceTargets to avoid
// circular dependency: config -> targets -> registry -> utils/registry -> symlink -> version -> config
import { BaseArtifactProvider } from './artifact_providers/base';
import { GitHubArtifactProvider } from './artifact_providers/github';
import { NoneArtifactProvider } from './artifact_providers/none';
import { GCSArtifactProvider } from './artifact_providers/gcs';

import { GitHubStatusProvider } from './status_providers/github';
import {
  BaseStatusProvider,
  StatusProviderConfig,
} from './status_providers/base';

// TODO support multiple configuration files (one per configuration)
export const CONFIG_FILE_NAME = '.craft.yml';

/**
 * The default prefix for the release branch.
 */
export const DEFAULT_RELEASE_BRANCH_NAME = 'release';

/**
 * Cached path to the configuration file, and the working directory it was
 * found from. A dry run moves into a temporary worktree, which must resolve
 * its own configuration file rather than the original checkout's.
 */
let _configPathCache: string;
let _configPathCacheCwd: string | undefined;

/**
 * Cached configuration
 */
let _configCache: CraftProjectConfig;

/**
 * The minimum craft version required to use the top-level `workspaces` config.
 *
 * This is the release the workspaces feature ships in. A dev build of that
 * release (e.g. `2.29.0-dev.0`) satisfies it via the pre-release relaxation in
 * `checkMinimalConfigVersion`.
 */
export const WORKSPACES_MIN_VERSION = '2.29.0';

/** Minimum craft version required for `versioning.files`. */
export const VERSION_FILES_MIN_VERSION = '3.8.0';

/**
 * The name of the currently-selected workspace, or undefined for the default
 * (single implicit release unit). Set once via `setActiveWorkspace` from the
 * `--workspace` CLI option / `CRAFT_WORKSPACE` env before any config access.
 */
let _activeWorkspaceName: string | undefined;

/**
 * Selects the active workspace for subsequent configuration reads.
 *
 * Passing `undefined` (or omitting) clears the selection (default behavior).
 * Must be called before the configuration is first resolved/cached; it clears
 * the caches so a later read re-resolves against the new selection.
 */
export function setActiveWorkspace(name: string | undefined): void {
  _activeWorkspaceName = name;
  // Invalidate resolved caches so the next read applies the new selection.
  _configCache = undefined as unknown as CraftProjectConfig;
  _globalGitHubConfigCache = undefined;
  _configPathCache = undefined as unknown as string;
}

/**
 * Returns the name of the currently-selected workspace, if any.
 */
export function getActiveWorkspace(): string | undefined {
  return _activeWorkspaceName;
}

/**
 * Merges a workspace's overrides onto the top-level (base) config, producing a
 * flat `CraftProjectConfig` that the rest of craft consumes unchanged.
 *
 * Resolution rules:
 * - Every release-relevant field defined on the workspace replaces the
 *   top-level value (shallow override; a workspace either declares a field or
 *   inherits it wholesale — we do not deep-merge arrays/objects, to keep
 *   behavior predictable).
 * - `github` is shallow-merged (owner/repo) so a workspace can override either
 *   value while inheriting the other.
 * - `minVersion` and `workspaces` themselves are stripped from the result.
 * - Workspace placeholders (see `WORKSPACE_PLACEHOLDERS`) in any string
 *   setting expand for the selected workspace, so one glob key can give each
 *   matched directory its own tags, branches, and artifact names.
 */
function resolveWorkspaceConfig(
  base: CraftProjectConfig,
  workspaceName: string,
  workspaceDirectory: string,
): CraftProjectConfig {
  const workspaces = base.workspaces || {};
  const workspace = getWorkspaceConfig(
    workspaces,
    workspaceName,
    workspaceDirectory,
  );
  if (!workspace) {
    const available = getWorkspaceNamesFromConfig(base, workspaceDirectory);
    throw new ConfigurationError(
      `Unknown workspace "${workspaceName}". ` +
        (available.length
          ? `Available workspaces: ${available.join(', ')}.`
          : 'No workspaces are defined in the configuration.'),
    );
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { workspaces: _ignoredWorkspaces, ...baseWithoutWorkspaces } = base;

  const resolved: CraftProjectConfig = { ...baseWithoutWorkspaces };
  for (const [key, value] of Object.entries(workspace) as [
    keyof Workspace,
    unknown,
  ][]) {
    if (value === undefined) {
      continue;
    }
    if (key === 'github') {
      // Shallow-merge github so a workspace can override owner or repo while
      // inheriting the other value from the base configuration.
      const mergedGithub = {
        ...(base.github as GitHubGlobalConfig | undefined),
        ...(value as Partial<GitHubGlobalConfig>),
      };
      // Only adopt the merged github if it is complete (has owner + repo).
      // Otherwise leave `github` unset so getGlobalGitHubConfig() can still
      // fall back to git-remote detection instead of seeing a truthy-but-
      // incomplete object and skipping the fallback.
      if (mergedGithub.owner && mergedGithub.repo) {
        resolved.github = mergedGithub as GitHubGlobalConfig;
      } else {
        delete (resolved as { github?: unknown }).github;
      }
    } else {
      (resolved as Record<string, unknown>)[key] = value;
    }
  }

  return expandWorkspacePlaceholders(
    resolved,
    getWorkspacePlaceholderResolver(workspaceName, workspaceDirectory),
  );
}

/**
 * Placeholders that expand to the selected workspace in its settings. Other
 * `{{...}}` markers, such as the npm target's `{{name}}`, `{{simpleName}}`,
 * and `{{version}}` artifact template fields, stay untouched.
 */
const WORKSPACE_PLACEHOLDERS = [
  'workspace',
  'workspaceName',
  'packageName',
  'packageSimpleName',
] as const;

type WorkspacePlaceholder = (typeof WORKSPACE_PLACEHOLDERS)[number];

const WORKSPACE_PLACEHOLDER_REGEX = new RegExp(
  `\\{\\{(${WORKSPACE_PLACEHOLDERS.join('|')})\\}\\}`,
  'g',
);

function getWorkspacePlaceholderResolver(
  workspaceName: string,
  workspaceDirectory: string,
): (placeholder: WorkspacePlaceholder) => string {
  let packageName: string | undefined;
  const readPackageName = (placeholder: WorkspacePlaceholder): string => {
    if (packageName !== undefined) {
      return packageName;
    }
    const packageJsonPath = path.posix.join(workspaceName, 'package.json');
    let name: unknown;
    try {
      name = JSON.parse(
        readFileSync(path.join(workspaceDirectory, packageJsonPath), 'utf-8'),
      )?.name;
    } catch (error) {
      throw new ConfigurationError(
        `Workspace "${workspaceName}" uses {{${placeholder}}}, but ` +
          `${packageJsonPath} could not be read: ${(error as Error).message}`,
      );
    }
    if (typeof name !== 'string' || name === '') {
      throw new ConfigurationError(
        `Workspace "${workspaceName}" uses {{${placeholder}}}, but ` +
          `${packageJsonPath} has no "name".`,
      );
    }
    packageName = name;
    return name;
  };

  return placeholder => {
    switch (placeholder) {
      case 'workspace':
        return workspaceName;
      case 'workspaceName':
        return path.posix.basename(workspaceName);
      case 'packageName':
        return readPackageName(placeholder);
      case 'packageSimpleName':
        return readPackageName(placeholder)
          .replace(/^@/, '')
          .replace(/\//g, '-');
    }
  };
}

function expandWorkspacePlaceholders<T>(
  value: T,
  resolve: (placeholder: WorkspacePlaceholder) => string,
): T {
  if (typeof value === 'string') {
    return value.replace(WORKSPACE_PLACEHOLDER_REGEX, (_match, placeholder) =>
      resolve(placeholder as WorkspacePlaceholder),
    ) as T;
  }
  if (Array.isArray(value)) {
    return value.map(item => expandWorkspacePlaceholders(item, resolve)) as T;
  }
  // Only plain objects: YAML may also produce values such as Dates.
  if (
    value !== null &&
    typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        expandWorkspacePlaceholders(item, resolve),
      ]),
    ) as T;
  }
  return value;
}

function getWorkspaceConfig(
  workspaces: NonNullable<CraftProjectConfig['workspaces']>,
  workspaceName: string,
  workspaceDirectory: string,
): Workspace | undefined {
  if (isWorkspacePattern(workspaceName)) {
    return undefined;
  }
  const matchingKeys = Object.keys(workspaces).filter(key =>
    workspaceKeyMatches(key, workspaceName, workspaceDirectory),
  );
  if (matchingKeys.length === 1) {
    return workspaces[matchingKeys[0]];
  }
  if (matchingKeys.length > 1) {
    throw new ConfigurationError(
      `Workspace "${workspaceName}" matches multiple workspace patterns: ` +
        `${matchingKeys.join(', ')}.`,
    );
  }
  return undefined;
}

function workspaceKeyMatches(
  key: string,
  workspaceName: string,
  workspaceDirectory: string,
): boolean {
  return isWorkspacePattern(key)
    ? getWorkspaceGlobMatches(key, workspaceDirectory).includes(workspaceName)
    : key === workspaceName;
}

function getWorkspaceNamesFromConfig(
  config: CraftProjectConfig,
  workspaceDirectory: string,
): string[] {
  const workspaces = config.workspaces || {};
  const keysByWorkspaceName = new Map<string, string[]>();

  for (const key of Object.keys(workspaces)) {
    const workspaceNames = isWorkspacePattern(key)
      ? getWorkspaceGlobMatches(key, workspaceDirectory)
      : [key];
    for (const workspaceName of workspaceNames) {
      const matchingKeys = keysByWorkspaceName.get(workspaceName) || [];
      matchingKeys.push(key);
      keysByWorkspaceName.set(workspaceName, matchingKeys);
    }
  }

  for (const [workspaceName, matchingKeys] of keysByWorkspaceName) {
    if (matchingKeys.length > 1) {
      throw new ConfigurationError(
        `Workspace "${workspaceName}" matches multiple workspace patterns: ` +
          `${matchingKeys.join(', ')}.`,
      );
    }
  }

  return Array.from(keysByWorkspaceName.keys()).sort();
}

function getWorkspaceGlobMatches(
  workspaceGlob: string,
  workspaceDirectory: string,
): string[] {
  if (!isSafeWorkspaceGlob(workspaceGlob)) {
    throw new ConfigurationError(
      `Workspace glob "${workspaceGlob}" must remain inside the repository root.`,
    );
  }

  const root = path.resolve(workspaceDirectory);
  const realRoot = realpathSync(root);
  return globSync(workspaceGlob, {
    absolute: false,
    cwd: root,
    dot: true,
    ignore: ['**/node_modules/**'],
    posix: true,
  })
    .filter(match => {
      const resolvedMatch = path.resolve(root, match);
      let realMatch: string;
      try {
        realMatch = realpathSync(resolvedMatch);
      } catch (error) {
        // Glob candidates may disappear or be broken symlinks before resolution.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return false;
        }
        throw error;
      }
      return (
        isSafeWorkspacePath(match) &&
        (resolvedMatch === root ||
          resolvedMatch.startsWith(`${root}${path.sep}`)) &&
        (realMatch === realRoot ||
          realMatch.startsWith(`${realRoot}${path.sep}`)) &&
        lstatSync(resolvedMatch).isDirectory()
      );
    })
    .sort();
}

function isWorkspacePattern(name: string): boolean {
  return hasMagic(name, { magicalBraces: true });
}

function isSafeWorkspacePath(name: string): boolean {
  return (
    !path.isAbsolute(name) &&
    !name.includes('\\') &&
    name
      .split('/')
      .every(
        segment =>
          /^[A-Za-z0-9_.-]+$/.test(segment) &&
          segment !== '' &&
          segment !== '.' &&
          segment !== '..' &&
          segment !== '__proto__' &&
          !segment.startsWith('-'),
      )
  );
}

function isSafeWorkspaceGlob(name: string): boolean {
  const alternatives = expandBraceAlternatives(name);
  return (
    !path.isAbsolute(name) &&
    !name.includes('\\') &&
    alternatives !== undefined &&
    alternatives.length > 0 &&
    alternatives.every(expanded =>
      expanded.split('/').every(isSafeWorkspaceGlobSegment),
    )
  );
}

/**
 * Checks that a `versioning.files` path or glob stays inside the repository.
 * Unlike workspace paths, segments may use any character, such as the `@` in
 * `packages/@scope/pkg/package.json`, since these paths are only matched
 * against files.
 */
function isSafeVersionFilePath(name: string): boolean {
  const alternatives = expandBraceAlternatives(name);
  return (
    !path.isAbsolute(name) &&
    !name.includes('\\') &&
    alternatives !== undefined &&
    alternatives.length > 0 &&
    alternatives.every(expanded =>
      expanded
        .split('/')
        .every(
          segment => segment !== '' && segment !== '.' && segment !== '..',
        ),
    )
  );
}

function isSafeWorkspaceGlobSegment(segment: string): boolean {
  if (
    segment === '' ||
    segment === '.' ||
    segment === '..' ||
    segment === '__proto__' ||
    segment.startsWith('-')
  ) {
    return false;
  }

  return isSafeWorkspaceGlobPattern(segment);
}

function isSafeWorkspaceGlobPattern(segment: string): boolean {
  if (
    segment === '' ||
    segment === '.' ||
    segment === '..' ||
    segment === '__proto__' ||
    segment.startsWith('-')
  ) {
    return false;
  }

  return hasMagic(segment, { magicalBraces: true })
    ? /^[A-Za-z0-9_.?*[\]!^-]+$/.test(segment)
    : /^[A-Za-z0-9_.-]+$/.test(segment);
}

function expandBraceAlternatives(pattern: string): string[] | undefined {
  const opening = pattern.indexOf('{');
  if (opening === -1) {
    return [pattern];
  }

  let depth = 0;
  let closing = -1;
  for (let index = opening; index < pattern.length; index++) {
    if (pattern[index] === '{') {
      depth++;
    } else if (pattern[index] === '}' && --depth === 0) {
      closing = index;
      break;
    }
  }
  if (closing === -1) {
    return undefined;
  }

  const choices = splitBraceAlternatives(pattern.slice(opening + 1, closing));
  if (!choices) {
    return undefined;
  }

  const prefix = pattern.slice(0, opening);
  const suffix = pattern.slice(closing + 1);
  const alternatives: string[] = [];
  for (const choice of choices) {
    const expanded = expandBraceAlternatives(`${prefix}${choice}${suffix}`);
    if (!expanded) {
      return undefined;
    }
    alternatives.push(...expanded);
  }
  return alternatives;
}

function splitBraceAlternatives(content: string): string[] | undefined {
  const choices: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < content.length; index++) {
    if (content[index] === '{') {
      depth++;
    } else if (content[index] === '}') {
      if (depth === 0) {
        return undefined;
      }
      depth--;
    } else if (content[index] === ',' && depth === 0) {
      choices.push(content.slice(start, index));
      start = index + 1;
    }
  }
  if (depth !== 0) {
    return undefined;
  }
  choices.push(content.slice(start));
  return choices.length > 1 ? choices : undefined;
}

/**
 * Pure check: is `minVersionRaw` (a configured minVersion) >= `requiredVersion`?
 *
 * Unlike `requiresMinVersion`, this does not read the (possibly not-yet-resolved)
 * global configuration, so it is safe to call during config resolution.
 */
function isVersionGteMinVersion(
  minVersionRaw: string | undefined,
  requiredVersion: string,
): boolean {
  if (!minVersionRaw) {
    return false;
  }
  const configuredMinVersion = parseVersion(minVersionRaw);
  const required = parseVersion(requiredVersion);
  if (!configuredMinVersion || !required) {
    return false;
  }
  return versionGreaterOrEqualThan(
    withoutBuildMetadata(configuredMinVersion),
    withoutBuildMetadata(required),
  );
}

function checkWorkspacesMinVersion(config: CraftProjectConfig): void {
  if (!isVersionGteMinVersion(config.minVersion, WORKSPACES_MIN_VERSION)) {
    throw new ConfigurationError(
      `Using "workspaces" requires minVersion >= ${WORKSPACES_MIN_VERSION} ` +
        'in the configuration file.',
    );
  }
}

/**
 * Validates `versioning.files` on the config of the selected release unit,
 * after workspace inheritance, so a workspace cannot pick up files and a
 * `preReleaseCommand` from different levels.
 */
function checkVersionFiles(config: CraftProjectConfig): void {
  const files = config.versioning?.files;
  if (!files?.length) {
    return;
  }
  if (config.preReleaseCommand !== undefined) {
    throw new ConfigurationError(
      '"versioning.files" cannot be combined with "preReleaseCommand": the ' +
        'files are only updated by automatic version bumping, which a ' +
        'pre-release command replaces. Remove one of them.',
    );
  }
  if (!isVersionGteMinVersion(config.minVersion, VERSION_FILES_MIN_VERSION)) {
    throw new ConfigurationError(
      `Using "versioning.files" requires minVersion >= ` +
        `${VERSION_FILES_MIN_VERSION} in the configuration file.`,
    );
  }
  for (const file of files) {
    if (!isSafeVersionFilePath(file.path)) {
      throw new ConfigurationError(
        `versioning.files path "${file.path}" must be relative to the ` +
          'repository root, without "." or ".." segments.',
      );
    }
  }
}

/**
 * SemVer build metadata does not affect precedence, but the comparison helper
 * intentionally rejects versions carrying it. Strip it before compatibility
 * checks so config values such as `2.29.0+linux` remain valid.
 */
function withoutBuildMetadata(version: SemVer): SemVer {
  return version.build ? { ...version, build: undefined } : version;
}

/**
 * Applies workspace selection + validation to a freshly-parsed config.
 *
 * - No `workspaces` in config, no active selection → returns the config as-is.
 * - `workspaces` present but no selection → error (must pick one explicitly).
 * - Selection present but no `workspaces` in config → error.
 * - Both present → returns the resolved (merged) config for the selection and
 *   enforces the `WORKSPACES_MIN_VERSION` gate.
 */
function applyWorkspaceSelection(
  config: CraftProjectConfig,
  workspaceDirectory: string,
): CraftProjectConfig {
  const hasWorkspaces =
    !!config.workspaces && Object.keys(config.workspaces).length > 0;

  if (!hasWorkspaces) {
    if (_activeWorkspaceName) {
      throw new ConfigurationError(
        `--workspace "${_activeWorkspaceName}" was given but no "workspaces" ` +
          'are defined in the configuration file.',
      );
    }
    return config;
  }

  // Workspaces are defined: require an explicit selection (no implicit first).
  if (!_activeWorkspaceName) {
    const available = getWorkspaceNamesFromConfig(
      config,
      workspaceDirectory,
    ).join(', ');
    throw new ConfigurationError(
      'This configuration defines workspaces; select one with ' +
        `--workspace <name> (or the CRAFT_WORKSPACE env var). ` +
        `Available workspaces: ${available}.`,
    );
  }

  // Gate the feature behind minVersion, mirroring auto-versioning.
  checkWorkspacesMinVersion(config);

  return resolveWorkspaceConfig(
    config,
    _activeWorkspaceName,
    workspaceDirectory,
  );
}

/**
 * Searches the current and parent directories for the configuration file
 *
 * Returns "undefined" if no file was found.
 */
export function findConfigFile(): string | undefined {
  const cwd = process.cwd();
  if (
    _configPathCache &&
    _configPathCacheCwd === cwd &&
    existsSync(_configPathCache)
  ) {
    return _configPathCache;
  }
  _configPathCache = undefined as unknown as string;
  _configPathCacheCwd = cwd;

  const MAX_DEPTH = 1024;
  let depth = 0;
  let currentDir = cwd;
  while (depth <= MAX_DEPTH) {
    const probePath = path.join(currentDir, CONFIG_FILE_NAME);
    if (existsSync(probePath) && lstatSync(probePath).isFile()) {
      _configPathCache = probePath;
      return _configPathCache;
    }
    const parentDir = path.dirname(currentDir);
    if (currentDir === parentDir) {
      // Reached root directory
      return undefined;
    }
    currentDir = parentDir;
    depth += 1;
  }
  logger.warn('findConfigFile: Reached maximum allowed directory depth');
  return undefined;
}

/**
 * Returns project configuration (.craft.yml) file path
 *
 * Throws an error if the file cannot be found.
 */
export function getConfigFilePath(): string {
  const configFilePath = findConfigFile();
  if (!configFilePath) {
    throw new ConfigurationError(
      `Cannot find Craft configuration file. Have you added "${CONFIG_FILE_NAME}" to your project?`,
    );
  }
  return configFilePath;
}

/**
 * Returns the path to the directory that contains the configuration file
 *
 * Returns "undefined" if no configuration file can be found.
 */
export function getConfigFileDir(): string | undefined {
  const configFilePath = findConfigFile();
  if (!configFilePath) {
    return undefined;
  }
  return path.dirname(configFilePath);
}

/**
 * Valibot reports a failed union once at the union's path and keeps each
 * option's issues, relative to that path, under `issue.issues`. Report the
 * nested field issues instead so users see which setting is wrong.
 */
function formatIssues(
  issues: readonly BaseIssue<unknown>[],
  prefix: string[] = [],
): string[] {
  return issues.flatMap(issue => {
    const path = [
      ...prefix,
      ...(issue.path ?? []).map(item => String(item.key)),
    ];
    const nested = issue.issues?.filter(child => child.path?.length);
    return nested?.length
      ? formatIssues(nested, path)
      : [`${path.join('.')}: ${issue.message}`];
  });
}

/**
 * Parses and validate passed configuration object
 *
 * Throw an error is the object cannot be properly parsed as configuration.
 *
 * @param rawConfig Raw project configuration object
 */
export function validateConfiguration(
  rawConfig: Record<string, any>,
): CraftProjectConfig {
  logger.debug('Parsing and validating the configuration file...');
  const result = safeParse(CraftProjectConfigSchema, rawConfig);
  if (!result.success) {
    const messages = formatIssues(result.issues).join('\n');
    throw new ConfigurationError(
      `Cannot parse configuration file:\n${messages}`,
    );
  }
  return result.output;
}

/**
 * Returns the parsed configuration file contents
 */
export function getConfiguration(clearCache = false): CraftProjectConfig {
  if (!clearCache && _configCache) {
    return _configCache;
  }

  const configPath = getConfigFilePath();
  logger.debug('Configuration file found: ', configPath);
  const rawConfig = load(readFileSync(configPath, 'utf-8')) as Record<
    string,
    any
  >;
  const parsed = validateConfiguration(rawConfig);
  checkMinimalConfigVersion(parsed);
  const resolved = applyWorkspaceSelection(parsed, path.dirname(configPath));
  checkVersionFiles(resolved);
  _configCache = resolved;
  return _configCache;
}

/**
 * Loads and caches configuration from a YAML string.
 *
 * This is used by --config-from to load config from a remote branch.
 *
 * @param configContent The raw YAML configuration content
 */
export function loadConfigurationFromString(
  configContent: string,
  workspaceDirectory = process.cwd(),
): CraftProjectConfig {
  logger.debug('Loading configuration from provided content...');
  const rawConfig = load(configContent) as Record<string, any>;
  const parsed = validateConfiguration(rawConfig);
  checkMinimalConfigVersion(parsed);
  const resolved = applyWorkspaceSelection(parsed, workspaceDirectory);
  checkVersionFiles(resolved);
  _configCache = resolved;
  return _configCache;
}

/**
 * Lists concrete workspace names from the validated configuration without
 * applying a selection. Glob patterns expand relative to the configuration
 * file, allowing external controllers to discover valid release paths.
 */
export function getWorkspaceNames(): string[] {
  const { config, directory } = loadUnselectedConfiguration();
  const workspaceNames = getWorkspaceNamesFromConfig(config, directory);
  if (workspaceNames.length > 0) {
    checkWorkspacesMinVersion(config);
  }
  return workspaceNames;
}

/**
 * Returns the `.craft.yml` key that defines a workspace: the name itself, or
 * the glob pattern it expands from.
 */
export function getWorkspaceConfigKey(
  workspaceName: string,
): string | undefined {
  const { config, directory } = loadUnselectedConfiguration();
  return Object.keys(config.workspaces || {}).find(key =>
    workspaceKeyMatches(key, workspaceName, directory),
  );
}

/**
 * Returns the workspace that owns files outside every workspace
 * (`changelog.unownedPaths: own`), if one is configured.
 */
export function getUnownedPathsOwner(): string | undefined {
  const { config, directory } = loadUnselectedConfiguration();
  const owners: string[] = [];
  for (const [key, workspace] of Object.entries(config.workspaces || {})) {
    // Workspaces without their own changelog block inherit the top-level one.
    const changelog = workspace.changelog ?? config.changelog;
    if (typeof changelog !== 'object' || changelog.unownedPaths !== 'own') {
      continue;
    }
    owners.push(
      ...(isWorkspacePattern(key)
        ? getWorkspaceGlobMatches(key, directory)
        : [key]),
    );
  }
  if (owners.length > 1) {
    throw new ConfigurationError(
      'Only one workspace can set changelog.unownedPaths to "own". ' +
        `Found: ${owners.join(', ')}.`,
    );
  }
  return owners[0];
}

/**
 * Reads and validates the configuration file without applying the active
 * workspace selection.
 */
function loadUnselectedConfiguration(): {
  config: CraftProjectConfig;
  directory: string;
} {
  const configPath = getConfigFilePath();
  const rawConfig = load(readFileSync(configPath, 'utf-8')) as Record<
    string,
    any
  >;
  const config = validateConfiguration(rawConfig);
  checkMinimalConfigVersion(config);
  return { config, directory: path.dirname(configPath) };
}

/**
 * Checks that the current "craft" version is compatible with the configuration
 *
 * "minVersion" configuration parameter specifies the minimal version of "craft"
 * that can work with the given configuration.
 */
function checkMinimalConfigVersion(config: CraftProjectConfig): void {
  const minVersionRaw = config.minVersion;
  if (!minVersionRaw) {
    logger.debug(
      'No minimal version specified in the configuration, skpipping the check',
    );
    return;
  }

  const currentVersionRaw = getPackageVersion();
  if (!currentVersionRaw) {
    throw new Error('Cannot get the current craft version');
  }

  const minVersion = parseVersion(minVersionRaw);
  if (!minVersion) {
    throw new Error(`Cannot parse the minimal version: "${minVersionRaw}"`);
  }
  const currentVersion = parseVersion(currentVersionRaw);
  if (!currentVersion) {
    throw new Error(`Cannot parse the current version: "${currentVersionRaw}"`);
  }

  // A dev/pre-release build of X.Y.Z (e.g. "2.29.0-dev.0") already contains the
  // features slated for X.Y.Z, so treat it as satisfying a minVersion of up to
  // X.Y.Z. Without this, running a local dev build would reject any config
  // whose minVersion targets the very release that build is heading toward,
  // making it impossible to dogfood a new feature before its release is cut.
  // We only relax the CURRENT side (never the configured minVersion side).
  const effectiveCurrentVersion: SemVer = currentVersion.pre
    ? { ...currentVersion, pre: undefined, build: undefined }
    : withoutBuildMetadata(currentVersion);

  if (
    versionGreaterOrEqualThan(
      effectiveCurrentVersion,
      withoutBuildMetadata(minVersion),
    )
  ) {
    logger.debug(
      `"craft" version is compatible with the minimal version from the configuration file.`,
    );
  } else {
    throw new ConfigurationError(
      `Incompatible "craft" versions. Current version: ${currentVersionRaw},  minimal version: ${minVersionRaw} (taken from .craft.yml).`,
    );
  }
}

/**
 * Checks if the project's minVersion configuration meets a required minimum.
 *
 * This is used to gate features that require a certain version of craft.
 * For example, auto-versioning requires minVersion >= 2.14.0.
 *
 * @param requiredVersion The minimum version required for the feature
 * @returns true if the project's minVersion is >= requiredVersion, false otherwise
 */
export function requiresMinVersion(requiredVersion: string): boolean {
  const config = getConfiguration();
  return isVersionGteMinVersion(config.minVersion, requiredVersion);
}

/** Minimum craft version required for auto-versioning and CalVer */
const AUTO_VERSION_MIN_VERSION = '2.14.0';

/**
 * Returns the effective versioning policy for the project.
 *
 * The policy determines how versions are resolved when no explicit version
 * is provided to `craft prepare`:
 * - 'auto': Analyze commits to determine the bump type
 * - 'manual': Require an explicit version argument
 * - 'calver': Use calendar versioning
 *
 * If not explicitly configured, defaults to:
 * - 'auto' if minVersion >= 2.14.0
 * - 'manual' otherwise (for backward compatibility)
 *
 * @returns The versioning policy
 */
export function getVersioningPolicy(): VersioningPolicy {
  const config = getConfiguration();

  // Use explicitly configured policy if available
  if (config.versioning?.policy) {
    return config.versioning.policy as VersioningPolicy;
  }

  // Default based on minVersion
  return requiresMinVersion(AUTO_VERSION_MIN_VERSION)
    ? VersioningPolicy.Auto
    : VersioningPolicy.Manual;
}

/**
 * Return the parsed global GitHub configuration
 */
let _globalGitHubConfigCache: GitHubGlobalConfig | null | undefined;
export async function getGlobalGitHubConfig(
  clearCache = false,
): Promise<GitHubGlobalConfig> {
  if (!clearCache && _globalGitHubConfigCache !== undefined) {
    if (_globalGitHubConfigCache === null) {
      throw new ConfigurationError(
        'GitHub configuration not found in the config file and cannot be determined from Git',
      );
    }

    return _globalGitHubConfigCache;
  }

  // We extract global GitHub configuration (owner/repo) from top-level
  // configuration
  let repoGitHubConfig = getConfiguration(clearCache).github || null;

  if (!repoGitHubConfig) {
    repoGitHubConfig = await getGitHubConfigFromGit(getConfigFileDir() || '.');
  }

  _globalGitHubConfigCache = Object.freeze(repoGitHubConfig);

  return getGlobalGitHubConfig();
}

/**
 * Infers the GitHub owner and repo from the `origin` remote (or the first
 * remote) of the Git repository at `directory`.
 *
 * @returns The owner and repo, or null when no remote points to github.com
 */
export async function getGitHubConfigFromGit(
  directory: string,
): Promise<GitHubGlobalConfig | null> {
  const git = createGitClient(directory);
  let remoteUrl;
  try {
    const remotes = await git.getRemotes(true);
    const defaultRemote =
      remotes.find(remote => remote.name === 'origin') || remotes[0];
    remoteUrl =
      defaultRemote &&
      GitUrlParse(defaultRemote.refs.push || defaultRemote.refs.fetch);
  } catch (error) {
    logger.warn('Error when trying to get git remotes: ', error);
  }

  return remoteUrl?.source === 'github.com'
    ? { owner: remoteUrl.owner, repo: remoteUrl.name }
    : null;
}

/**
 * Gets git tag prefix from configuration
 *
 * Returns the `tagPrefix` of the first `github` target of the *active*
 * configuration. When a `--workspace` is selected, the configuration has
 * already been narrowed to that workspace's targets, so this resolves the
 * correct per-product prefix. Without workspaces, a repo may still use a
 * separate `.craft.yml` per product. If the active config declares multiple
 * `github` targets with *differing* prefixes, it is ambiguous: the first prefix
 * is returned and a warning is emitted.
 */
export function getGitTagPrefix(): string {
  const targets = getConfiguration().targets || [];
  const githubTargets = targets.filter(target => target.name === 'github');
  const firstPrefix = (githubTargets[0]?.tagPrefix as string | undefined) || '';

  const hasConflictingPrefix = githubTargets.some(
    target => ((target.tagPrefix as string | undefined) || '') !== firstPrefix,
  );
  if (hasConflictingPrefix) {
    logger.warn(
      'Multiple "github" targets with different "tagPrefix" values found. ' +
        `Using "${firstPrefix}". For independently-versioned products in a ` +
        'monorepo, use a top-level "workspaces" entry per product (or a ' +
        'separate .craft.yml), each with a single "github" target and its own ' +
        '"tagPrefix".',
    );
  }

  return firstPrefix;
}

/**
 * Create an artifact provider instance from the spec in the configuration file
 *
 * @returns An instance of artifact provider (which may be the dummy
 * NoneArtifactProvider if artifact storage is disabled).
 */
export async function getArtifactProviderFromConfig(): Promise<BaseArtifactProvider> {
  const projectConfig = getConfiguration();

  let artifactProviderName = projectConfig.artifactProvider?.name;
  if (artifactProviderName == null) {
    artifactProviderName = ArtifactProviderName.GitHub;
  }

  const githubRepo = await getGlobalGitHubConfig();
  const artifactProviderConfig = {
    name: artifactProviderName,
    ...projectConfig.artifactProvider?.config,
    repoName: githubRepo.repo,
    repoOwner: githubRepo.owner,
  };

  logger.debug(`Using "${artifactProviderName}" for artifacts`);
  switch (artifactProviderName) {
    case ArtifactProviderName.None:
      return new NoneArtifactProvider();
    case ArtifactProviderName.GCS:
      return new GCSArtifactProvider(artifactProviderConfig);
    case ArtifactProviderName.GitHub:
      return new GitHubArtifactProvider(artifactProviderConfig);
    default: {
      throw new ConfigurationError('Invalid artifact provider');
    }
  }
}

/**
 * Create a status provider instance from the spec in the configuration file
 *
 * @returns An instance of status provider
 */
export async function getStatusProviderFromConfig(): Promise<BaseStatusProvider> {
  const config = getConfiguration();
  const githubConfig = await getGlobalGitHubConfig();

  const rawStatusProvider = config.statusProvider || {
    config: undefined,
    name: undefined,
  };

  let statusProviderName = rawStatusProvider.name;
  if (statusProviderName == null) {
    statusProviderName = StatusProviderName.GitHub;
  }

  const statusProviderConfig: StatusProviderConfig = {
    ...rawStatusProvider.config,
    name: statusProviderName,
  };

  logger.debug(`Using "${statusProviderName}" for status checks`);
  switch (statusProviderName) {
    case StatusProviderName.GitHub:
      return new GitHubStatusProvider(statusProviderConfig, githubConfig);
    default: {
      throw new ConfigurationError('Invalid status provider');
    }
  }
}

/**
 * Normalized changelog configuration with all fields resolved
 */
export interface NormalizedChangelogConfig {
  /** Path to the changelog file */
  filePath: string;
  /** Changelog management policy */
  policy: ChangelogPolicy;
  /** Whether to group entries by conventional commit scope */
  scopeGrouping: boolean;
  /** Additional workspace paths to include in automatic changelogs */
  includePaths: string[];
  /** PR labels that include a change in automatic changelogs, wherever it is */
  includeLabels: string[];
  /** How automatic changelogs treat files outside every workspace */
  unownedPaths: UnownedPathsPolicy;
  /** Optional summaries; omitted unless configured explicitly. */
  aiSummary?: AiSummaryConfig | false;
}

const DEFAULT_CHANGELOG_FILE_PATH = 'CHANGELOG.md';

/**
 * Returns the selected workspace's path relative to the configuration file,
 * or undefined when no workspace is selected or the workspace is not a
 * directory (an alias such as `cli`).
 */
function getActiveWorkspaceDirectory(): string | undefined {
  const workspace = getActiveWorkspace();
  if (!workspace) {
    return undefined;
  }

  if (!isSafeWorkspacePath(workspace)) {
    throw new ConfigurationError(`Invalid workspace path: "${workspace}"`);
  }

  const root = getConfigFileDir() || process.cwd();
  const directory = path.resolve(root, workspace);
  if (!existsSync(directory) || !lstatSync(directory).isDirectory()) {
    return undefined;
  }

  const realRoot = realpathSync(root);
  const realDirectory = realpathSync(directory);
  if (!realDirectory.startsWith(`${realRoot}${path.sep}`)) {
    throw new ConfigurationError(
      `Workspace directory escapes the repository: "${workspace}"`,
    );
  }

  return workspace;
}

/**
 * Returns the directory that holds the selected release unit's project files:
 * the selected workspace's directory, or the configuration file's directory
 * when no directory workspace is selected.
 *
 * Automatic version bumps read project files (e.g. `package.json`,
 * `pnpm-workspace.yaml`) from here, and NuGet workspace expansion keeps only
 * projects inside it, so a workspace release only touches that workspace's
 * packages.
 */
export function getReleaseUnitDir(): string {
  const root = getConfigFileDir() || process.cwd();
  const workspaceDirectory = getActiveWorkspaceDirectory();
  return workspaceDirectory ? path.resolve(root, workspaceDirectory) : root;
}

function getDefaultChangelogFilePath(): string {
  const workspaceDirectory = getActiveWorkspaceDirectory();
  return workspaceDirectory
    ? path.posix.join(workspaceDirectory, DEFAULT_CHANGELOG_FILE_PATH)
    : DEFAULT_CHANGELOG_FILE_PATH;
}

/**
 * Returns the normalized changelog configuration from .craft.yml
 *
 * Handles both legacy `changelogPolicy` and new `changelog` object format.
 * Emits deprecation warning when using `changelogPolicy`.
 */
export function getChangelogConfig(): NormalizedChangelogConfig {
  const config = getConfiguration();

  // Default values
  let filePath: string | undefined;
  let policy = ChangelogPolicy.None;
  let scopeGrouping = true;
  let includePaths: string[] = [];
  let includeLabels: string[] = [];
  let unownedPaths: UnownedPathsPolicy = 'include';

  // Handle legacy changelogPolicy (deprecated)
  if (config.changelogPolicy !== undefined) {
    logger.warn(
      'The "changelogPolicy" option is deprecated. Please use "changelog.policy" instead.',
    );
    policy = config.changelogPolicy as ChangelogPolicy;
  }

  // Handle changelog config
  if (config.changelog !== undefined) {
    if (typeof config.changelog === 'string') {
      // Legacy string format - just the file path
      filePath = config.changelog;
    } else {
      // New object format
      if (config.changelog.filePath !== undefined) {
        filePath = config.changelog.filePath;
      }
      if (config.changelog.policy !== undefined) {
        policy = config.changelog.policy as ChangelogPolicy;
      }
      if (config.changelog.scopeGrouping !== undefined) {
        scopeGrouping = config.changelog.scopeGrouping;
      }
      if (config.changelog.includePaths !== undefined) {
        includePaths = config.changelog.includePaths;
      }
      if (config.changelog.includeLabels !== undefined) {
        includeLabels = config.changelog.includeLabels;
      }
      if (config.changelog.unownedPaths !== undefined) {
        unownedPaths = config.changelog.unownedPaths;
      }
    }
  }

  return {
    filePath: filePath ?? getDefaultChangelogFilePath(),
    policy,
    scopeGrouping,
    includePaths,
    includeLabels,
    unownedPaths,
    aiSummary:
      typeof config.changelog === 'object'
        ? config.changelog.aiSummary
        : undefined,
  };
}

/**
 * Result of noMerge configuration resolution
 */
export interface NoMergeConfig {
  /** Whether to skip merging the release branch */
  noMerge: boolean;
  /** The source of the noMerge value */
  source: 'config' | 'auto-detected' | 'default';
}

/**
 * Returns whether the release branch should be merged after publishing.
 *
 * Resolution order:
 * 1. Explicit `noMerge` value in .craft.yml takes precedence
 * 2. Auto-detect compiled GitHub Actions (Node.js actions with dist/ folder)
 * 3. Default to false (merge the branch)
 *
 * Compiled GitHub Actions typically have their `dist/` folder gitignored on
 * main/master but need it in release branches for the action to work. Merging
 * the release branch back would overwrite the clean main branch with compiled
 * artifacts.
 *
 * @returns Configuration object with noMerge value and its source
 */
export function getNoMergeConfig(): NoMergeConfig {
  const config = getConfiguration();

  // Explicit config takes precedence
  if (config.noMerge !== undefined) {
    return {
      noMerge: config.noMerge,
      source: 'config',
    };
  }

  // Auto-detect compiled GitHub Action
  const rootDir = getConfigFileDir() || process.cwd();
  if (isCompiledGitHubAction(rootDir)) {
    logger.debug(
      'Detected compiled GitHub Action (Node.js action with dist/ folder), defaulting noMerge to true',
    );
    return {
      noMerge: true,
      source: 'auto-detected',
    };
  }

  // Default: merge the branch
  return {
    noMerge: false,
    source: 'default',
  };
}

/**
 * Type for target classes that support expansion
 */
interface ExpandableTargetClass {
  expand(
    config: TargetConfig,
    rootDir: string,
    releaseUnitDir: string,
  ): Promise<TargetConfig[]>;
}

/**
 * Check if a target class has an expand method
 */
function isExpandableTarget(
  targetClass: unknown,
): targetClass is ExpandableTargetClass {
  return (
    typeof targetClass === 'function' &&
    'expand' in targetClass &&
    typeof targetClass.expand === 'function'
  );
}

/**
 * Expand all expandable targets in the target list
 *
 * This function takes a list of target configs and expands any targets
 * whose target class has an `expand` static method. This allows targets
 * to implement their own expansion logic (e.g., npm workspace expansion).
 *
 * @param targets The original list of target configs
 * @returns The expanded list of target configs
 */
export async function expandWorkspaceTargets(
  targets: TargetConfig[],
): Promise<TargetConfig[]> {
  // Lazy import to avoid circular dependency

  const { getTargetByName } = require('./targets');

  const rootDir = getConfigFileDir() || process.cwd();
  const releaseUnitDir = getReleaseUnitDir();
  const expandedTargets: TargetConfig[] = [];

  for (const target of targets) {
    const targetClass = getTargetByName(target.name);

    if (targetClass && isExpandableTarget(targetClass)) {
      const expanded = await targetClass.expand(
        target,
        rootDir,
        releaseUnitDir,
      );
      expandedTargets.push(...expanded);
    } else {
      expandedTargets.push(target);
    }
  }

  return expandedTargets;
}
