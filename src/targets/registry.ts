import { existsSync, readFileSync } from 'fs';
import { join, resolve } from 'path';
import { mapLimit } from 'async';
import { Octokit } from '@octokit/rest';
import Ajv from 'ajv';
import type { SimpleGit } from 'simple-git';

import { getConfigFileDir } from '../config';
import {
  GitHubGlobalConfig,
  TargetConfig,
  TypedTargetConfig,
} from '../schemas/project_config';
import { ConfigurationError, reportError } from '../utils/errors';
import { withTempDir } from '../utils/files';
import {
  getGitHubApiToken,
  getGitHubClient,
  GitHubRemote,
} from '../utils/githubApi';
import { renderTemplateSafe } from '../utils/strings';
import { isPreviewRelease } from '../utils/version';
import { stringToRegexp } from '../utils/filters';
import { BaseTarget } from './base';
import {
  RemoteArtifact,
  BaseArtifactProvider,
  MAX_DOWNLOAD_CONCURRENCY,
} from '../artifact_providers/base';
import {
  castChecksums,
  ChecksumEntry,
  getArtifactChecksums,
} from '../utils/checksum';
import {
  DEFAULT_REGISTRY_REMOTE,
  getPackageManifest,
  updateManifestSymlinks,
  RegistryPackageType,
  InitialManifestData,
} from '../utils/registry';
import { cloneRepo } from '../utils/git';
import { getPackageDirPath } from '../utils/packagePath';
import { readPackageDependencies } from '../utils/sdkDependencies';
import { filterAsync, sleep, withRetry } from '../utils/async';

/** Fields on the registry target config accessed at runtime */
interface RegistryTargetConfigFields extends Record<string, unknown> {
  remote?: string;
  type?: RegistryPackageType;
  urlTemplate?: string;
  config?: { canonical?: string };
  linkPrereleases?: boolean;
  checksums?: unknown[];
  onlyIfPresent?: string;
  sdks?: Record<string, unknown>;
  apps?: Record<string, unknown>;
}

/** Schema of the SDK metadata, in the release registry's repository */
const SDK_METADATA_SCHEMA_PATH = 'schemas/sdk-metadata.schema.json';

/** Metadata fields, and the registry config options they can't be set next to */
const SDK_METADATA_CONFIG_FIELDS = {
  name: 'name',
  main_docs_url: 'mainDocsUrl',
  api_docs_url: 'apiDocsUrl',
} as const;

/** Parses a JSON file, failing with a configuration error naming `description` */
function readJsonFile(path: string, description: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch (err) {
    throw new ConfigurationError(
      `Cannot read ${description} (${path}): ` +
        (err instanceof Error ? err.message : String(err)),
    );
  }
}

/**
 * An SDK's metadata fields, as they go into the package manifest. The
 * registry's schema defines them, so Craft doesn't list them here.
 */
type SdkMetadata = Record<string, unknown>;

/** "registry" target options */
export interface RegistryConfig {
  /** Type of the registry package */
  type: RegistryPackageType;
  /** Unique package cannonical name, including type and/or registry name */
  canonicalName: string;
  /** Should we create registry entries for pre-releases? */
  linkPrereleases?: boolean;
  /** URL template for file assets */
  urlTemplate?: string;
  /** Types of checksums to compute for artifacts */
  checksums?: ChecksumEntry[];
  /** Pattern that allows to skip the target if there's no matching file */
  onlyIfPresent?: RegExp;
  /** Human-readable name for new packages */
  name?: string;
  /** SDK identifier used in the `sdk_info.name` field of the event (e.g. "sentry.javascript.react"). Used to create an entry in the registry's sdks/ directory. */
  sdkName?: string;
  /** Link to package registry (PyPI, npm, etc.) */
  packageUrl?: string;
  /** Link to main documentation */
  mainDocsUrl?: string;
  /** Link to API documentation */
  apiDocsUrl?: string;
  /**
   * The SDK's metadata: its fields, or the path of a JSON file with them,
   * relative to the repository root. Each field it sets replaces the one in
   * the registry on every release.
   */
  metadata?: string | SdkMetadata;
}

interface LocalRegistry {
  dir: string;
  git: SimpleGit;
}

interface ArtifactData {
  url?: string;
  checksums?: {
    [key: string]: string;
  };
}

const BATCH_KEYS = {
  sdks: RegistryPackageType.SDK,
  apps: RegistryPackageType.APP,
};

/** Maximum number of attempts when pushing to the registry remote */
const PUSH_MAX_ATTEMPTS = 5;

/** Initial delay between registry push retries, in seconds */
const PUSH_RETRY_DELAY_SECS = 3;

/** Exponential backoff factor applied to the registry push retry delay */
const PUSH_RETRY_EXP_FACTOR = 2;

/**
 * Target responsible for publishing to Sentry's release registry: https://github.com/getsentry/sentry-release-registry/
 */
export class RegistryTarget extends BaseTarget {
  /** Target name */
  public readonly name = 'registry';
  /** Git remote of the release registry */
  public readonly remote: GitHubRemote;
  /** Target options */
  public readonly registryConfig: RegistryConfig[];
  /** GitHub client */
  public readonly github: Octokit;
  /** GitHub repo configuration */
  public readonly githubRepo: GitHubGlobalConfig;

  public constructor(
    config: TargetConfig,
    artifactProvider: BaseArtifactProvider,
    githubRepo: GitHubGlobalConfig,
  ) {
    super(config, artifactProvider, githubRepo);
    const typedConfig = this
      .config as TypedTargetConfig<RegistryTargetConfigFields>;
    const remote = typedConfig.remote;
    if (remote) {
      const [owner, repo] = remote.split('/', 2);
      this.remote = new GitHubRemote(owner, repo);
    } else {
      this.remote = DEFAULT_REGISTRY_REMOTE;
    }
    this.github = getGitHubClient();
    this.githubRepo = githubRepo;
    this.registryConfig = this.getRegistryConfig();
  }

  /**
   * Extracts Registry target options from the raw configuration.
   */
  public getRegistryConfig(): RegistryConfig[] {
    const typedConfig = this
      .config as TypedTargetConfig<RegistryTargetConfigFields>;
    const items = Object.entries(BATCH_KEYS).flatMap(([key, type]) =>
      Object.entries(
        (typedConfig[key as keyof RegistryTargetConfigFields] as
          | Record<string, unknown>
          | undefined) || {},
      ).map(([canonicalName, conf]) => {
        const config = conf as RegistryConfig | null;
        const result = Object.assign(Object.create(null), config, {
          type,
          canonicalName,
        });

        if (typeof config?.onlyIfPresent === 'string') {
          result.onlyIfPresent = stringToRegexp(config.onlyIfPresent);
        }
        if (config?.metadata !== undefined) {
          result.metadata = this.resolveMetadata(result);
        }

        return result;
      }),
    );

    if (items.length === 0 && typedConfig.type) {
      this.logger.warn(
        'You are using a deprecated registry target config, please update.',
      );
      return [this.getLegacyRegistryConfig()];
    } else {
      return items;
    }
  }

  /**
   * Checks the `metadata` option of an SDK. Resolves a file path against the
   * repository root, like other repository paths in .craft.yml.
   */
  private resolveMetadata(config: RegistryConfig): string | SdkMetadata {
    const { canonicalName, metadata } = config;
    if (config.type !== RegistryPackageType.SDK) {
      throw new ConfigurationError(
        `"metadata" is only supported for SDKs, not app "${canonicalName}"`,
      );
    }
    if (
      !metadata ||
      Array.isArray(metadata) ||
      !['string', 'object'].includes(typeof metadata)
    ) {
      throw new ConfigurationError(
        `"metadata" of "${canonicalName}" must be a file path or a mapping of metadata fields`,
      );
    }
    for (const [field, option] of Object.entries(SDK_METADATA_CONFIG_FIELDS)) {
      if (config[option] !== undefined) {
        throw new ConfigurationError(
          `"${canonicalName}" sets "${option}" next to "metadata". ` +
            `Set "${field}" in its metadata instead.`,
        );
      }
    }
    return typeof metadata === 'string'
      ? resolve(getConfigFileDir() || process.cwd(), metadata)
      : metadata;
  }

  /**
   * Loads an SDK's metadata and validates it against the schema in the release
   * registry checkout.
   *
   * The schema's required fields may be missing: the package's registry entry
   * has them already, or `getPackageManifest` asks for them when it's new.
   *
   * @param canonicalName The package's canonical name
   * @param metadata The metadata fields, or the absolute path of their file
   * @param registryDir Local checkout of the release registry
   */
  public loadSdkMetadata(
    canonicalName: string,
    metadata: string | SdkMetadata,
    registryDir: string,
  ): SdkMetadata {
    const schema = readJsonFile(
      join(registryDir, SDK_METADATA_SCHEMA_PATH),
      'the SDK metadata schema from the release registry',
    ) as Record<string, unknown>;
    const isFile = typeof metadata === 'string';
    const fields = isFile
      ? readJsonFile(metadata, `metadata of "${canonicalName}"`)
      : metadata;
    const ajv = new Ajv({ allErrors: true });
    if (!ajv.validate({ ...schema, required: [] }, fields)) {
      const problems = (ajv.errors ?? []).map(
        ({ instancePath, message, params }) =>
          `metadata${instancePath} ${message}` +
          (params.additionalProperty
            ? ` ("${params.additionalProperty}")`
            : ''),
      );
      throw new ConfigurationError(
        `Metadata of "${canonicalName}" in ${isFile ? metadata : '.craft.yml'} ` +
          `does not match the release registry's schema: ${problems.join(', ')}`,
      );
    }
    const sdkMetadata = { ...(fields as SdkMetadata) };
    delete sdkMetadata.$schema;
    return sdkMetadata;
  }

  private getLegacyRegistryConfig(): RegistryConfig {
    const typedConfig = this
      .config as TypedTargetConfig<RegistryTargetConfigFields>;
    const registryType = typedConfig.type;
    if (
      !registryType ||
      [RegistryPackageType.APP, RegistryPackageType.SDK].indexOf(
        registryType,
      ) === -1
    ) {
      throw new ConfigurationError(
        `Invalid registry type specified: "${registryType}"`,
      );
    }

    let urlTemplate: string | undefined;
    if (registryType === RegistryPackageType.APP) {
      urlTemplate = typedConfig.urlTemplate;
      if (urlTemplate && typeof urlTemplate !== 'string') {
        throw new ConfigurationError(
          `Invalid "urlTemplate" specified: ${urlTemplate}`,
        );
      }
    }

    const releaseConfig = typedConfig.config;
    if (!releaseConfig) {
      throw new ConfigurationError(
        'Cannot find configuration dictionary for release registry',
      );
    }
    const canonicalName = releaseConfig.canonical;
    if (!canonicalName) {
      throw new ConfigurationError(
        'Canonical name not found in the configuration',
      );
    }

    const linkPrereleases = typedConfig.linkPrereleases || false;
    if (typeof linkPrereleases !== 'boolean') {
      throw new ConfigurationError('Invlaid type of "linkPrereleases"');
    }

    const checksums = castChecksums(typedConfig.checksums as unknown[]);

    const onlyIfPresentStr = typedConfig.onlyIfPresent || undefined;
    let onlyIfPresent;
    if (onlyIfPresentStr) {
      if (typeof onlyIfPresentStr !== 'string') {
        throw new ConfigurationError('Invalid type of "onlyIfPresent"');
      }
      onlyIfPresent = stringToRegexp(onlyIfPresentStr);
    }

    return {
      canonicalName,
      checksums,
      linkPrereleases,
      onlyIfPresent,
      type: registryType,
      urlTemplate,
    };
  }

  /**
   * Adds file URLs to the manifest
   *
   * URL template is taken from "urlTemplate" configuration argument
   *
   * FIXME(tonyo): LEGACY function, left for compatibility, replaced by addFilesData
   *
   * @param manifest Package manifest
   * @param version The new version
   * @param revision Git commit SHA to be published
   */
  public async addFileLinks(
    registryConfig: RegistryConfig,
    manifest: { [key: string]: any },
    version: string,
    revision: string,
  ): Promise<void> {
    if (!registryConfig.urlTemplate) {
      return;
    }

    const artifacts = await this.getArtifactsForRevision(revision);
    if (artifacts.length === 0) {
      this.logger.warn(
        'No artifacts found, not adding any links to the manifest',
      );
      return;
    }

    const fileUrls: { [_: string]: string } = {};
    for (const artifact of artifacts) {
      fileUrls[artifact.filename] = renderTemplateSafe(
        registryConfig.urlTemplate,
        {
          file: artifact.filename,
          revision,
          version,
        },
      );
    }
    this.logger.debug(
      `Writing file urls to the manifest, files found: ${artifacts.length}`,
    );
    manifest.file_urls = fileUrls;
  }

  /**
   * Extends the artifact entry with additional URL and checksum information.
   *
   * The URL information is a string with the artifact filename, revision and
   * version, according to the template of the registry config. If no template
   * has been provided, no URL data is extended.
   *
   * Checksum information maps from the algorithm and format (following the
   * pattern `<algorithm>-<format>`) to the checksum of the provided artifact.
   * There must be at least one checksum to extend this information.
   *
   * @param artifact Artifact
   * @param version The new version
   * @param revision Git commit SHA to be published
   */
  public async getArtifactData(
    registryConfig: RegistryConfig,
    artifact: RemoteArtifact,
    version: string,
    revision: string,
  ): Promise<ArtifactData> {
    const artifactData: ArtifactData = {};

    if (registryConfig.urlTemplate) {
      artifactData.url = renderTemplateSafe(registryConfig.urlTemplate, {
        file: artifact.filename,
        revision,
        version,
      });
    }

    if (registryConfig.checksums && registryConfig.checksums.length > 0) {
      artifactData.checksums = await getArtifactChecksums(
        registryConfig.checksums,
        artifact,
        this.artifactProvider,
      );
    }

    return artifactData;
  }

  /**
   * Extends the artifact entries with additional information.
   *
   * Replaces the current file data on the package manifest with a new mapping
   * from artifact filenames to the artifact data. Note that this information
   * will be empty if no artifacts are found for the given revision.
   *
   * The artifact data contains URL and checksum information about the
   * artifact, provided by `getArtifactData`.
   *
   * @param packageManifest Package manifest
   * @param version The new version
   * @param revision Git commit SHA to be published
   */
  public async addFilesData(
    registryConfig: RegistryConfig,
    packageManifest: { [key: string]: any },
    version: string,
    revision: string,
  ): Promise<void> {
    // Clear existing data
    delete packageManifest.files;

    if (
      !registryConfig.urlTemplate &&
      !(registryConfig.checksums && registryConfig.checksums.length > 0)
    ) {
      this.logger.warn(
        'No URL template or checksums, not adding any file data',
      );
      return;
    }

    const artifacts = await this.getArtifactsForRevision(revision);
    if (artifacts.length === 0) {
      this.logger.warn('No artifacts found, not adding any file data');
      return;
    }

    this.logger.info(
      'Adding extra data (checksums, download links) for available artifacts...',
    );

    const files: { [key: string]: any } = {};
    await mapLimit(
      artifacts,
      MAX_DOWNLOAD_CONCURRENCY,
      async (artifact: RemoteArtifact) => {
        const fileData = await this.getArtifactData(
          registryConfig,
          artifact,
          version,
          revision,
        );
        files[artifact.filename] = fileData;
      },
    );

    packageManifest.files = files;
  }

  /**
   * Updates the local copy of the release registry by adding file data
   * (see `addFilesData`).
   *
   * Also, if it's a generic app, adds file links (note: legacy).
   *
   * @param packageManifest The package's manifest object
   * @param canonical The package's canonical name
   * @param version The new version
   * @param revision Git commit SHA to be published
   * @param sdkMetadata The SDK's metadata, if it sets any
   */
  public async getUpdatedManifest(
    registryConfig: RegistryConfig,
    packageManifest: { [key: string]: any },
    canonical: string,
    version: string,
    revision: string,
    sdkMetadata?: SdkMetadata,
  ): Promise<any> {
    // Additional check
    if (canonical !== packageManifest.canonical) {
      reportError(
        `Canonical name in "craft" config ("${canonical}") is inconsistent with ` +
          `the one in package manifest ("${packageManifest.canonical}")`,
      );
    }
    // Update the manifest
    const updatedManifest: {
      version: string;
      created_at: string;
      [key: string]: any;
    } = {
      ...packageManifest,
      version,
      created_at: new Date().toISOString(),
    };

    // Apply config fields - these always override existing values when specified
    // This allows repo maintainers to update metadata in their config
    const { owner, repo } = this.githubRepo;
    updatedManifest.repo_url = `https://github.com/${owner}/${repo}`;
    if (registryConfig.name !== undefined) {
      updatedManifest.name = registryConfig.name;
    }
    if (registryConfig.packageUrl !== undefined) {
      updatedManifest.package_url = registryConfig.packageUrl;
    }
    if (registryConfig.mainDocsUrl !== undefined) {
      updatedManifest.main_docs_url = registryConfig.mainDocsUrl;
    }
    if (registryConfig.apiDocsUrl !== undefined) {
      updatedManifest.api_docs_url = registryConfig.apiDocsUrl;
    }
    Object.assign(updatedManifest, sdkMetadata);

    // Add file links if it's a generic app (legacy)
    if (registryConfig.type === RegistryPackageType.APP) {
      await this.addFileLinks(
        registryConfig,
        updatedManifest,
        version,
        revision,
      );
    }

    // Add various file-related data
    await this.addFilesData(registryConfig, updatedManifest, version, revision);

    return updatedManifest;
  }

  /**
   * Sets the manifest's `dependencies` to the registry packages that the
   * published package depends on. The registry derives the SDKs a package
   * ships from them. When the package's registry hasn't indexed the version
   * yet, or Craft can't read that registry, the previous release's value
   * stays.
   *
   * @param manifest The new version's manifest
   * @param canonical The package's canonical name
   * @param version The published version
   * @param registryDir The local checkout of the release registry
   */
  public async addDependencies(
    manifest: { [key: string]: any },
    canonical: string,
    version: string,
    registryDir: string,
  ): Promise<void> {
    let dependencies: string[] | undefined;
    try {
      dependencies = await readPackageDependencies(canonical, version);
    } catch (error) {
      this.logger.warn(
        `Could not read the dependencies of ${canonical} ${version}, keeping the previous ones:`,
        error,
      );
      return;
    }
    if (dependencies === undefined) {
      return;
    }
    manifest.dependencies = [...new Set(dependencies)]
      .filter(
        dependency =>
          dependency !== canonical &&
          existsSync(
            join(
              registryDir,
              getPackageDirPath(RegistryPackageType.SDK, dependency),
            ),
          ),
      )
      .sort();
  }

  /**
   * Builds the initial manifest data for creating a new package in the registry.
   *
   * @param registryConfig The registry configuration
   * @param sdkMetadata The SDK's metadata, if it sets any
   * @returns The initial manifest data
   */
  private buildInitialManifestData(
    registryConfig: RegistryConfig,
    sdkMetadata?: SdkMetadata,
  ): InitialManifestData {
    const { owner, repo } = this.githubRepo;
    const metadata = (sdkMetadata ?? {}) as Record<string, string | undefined>;
    return {
      canonical: registryConfig.canonicalName,
      repoUrl: `https://github.com/${owner}/${repo}`,
      name: metadata.name ?? registryConfig.name,
      sdkName: registryConfig.sdkName,
      packageUrl: registryConfig.packageUrl,
      mainDocsUrl: metadata.main_docs_url ?? registryConfig.mainDocsUrl,
      apiDocsUrl: metadata.api_docs_url ?? registryConfig.apiDocsUrl,
    };
  }

  /**
   * Commits the new version of the package to the release registry.
   *
   * @param localRepo The local checkout of the registry
   * @param version The new version
   * @param revision Git commit SHA to be published
   */
  private async updateVersionInRegistry(
    registryConfig: RegistryConfig,
    localRepo: LocalRegistry,
    version: string,
    revision: string,
  ): Promise<void> {
    const canonicalName = registryConfig.canonicalName;
    const sdkMetadata = registryConfig.metadata
      ? this.loadSdkMetadata(
          canonicalName,
          registryConfig.metadata,
          localRepo.dir,
        )
      : undefined;
    const initialManifestData = this.buildInitialManifestData(
      registryConfig,
      sdkMetadata,
    );
    const { versionFilePath, packageManifest } = await getPackageManifest(
      localRepo.dir,
      registryConfig.type,
      canonicalName,
      version,
      initialManifestData,
    );

    const newManifest = await this.getUpdatedManifest(
      registryConfig,
      packageManifest,
      canonicalName,
      version,
      revision,
      sdkMetadata,
    );
    if (registryConfig.type === RegistryPackageType.SDK) {
      await this.addDependencies(
        newManifest,
        canonicalName,
        version,
        localRepo.dir,
      );
    }

    await updateManifestSymlinks(
      newManifest,
      version,
      versionFilePath,
      packageManifest.version || undefined,
    );
  }

  private async cloneRegistry(directory: string): Promise<SimpleGit> {
    const remote = this.remote;
    remote.setAuth(getGitHubApiToken());

    this.logger.info(
      `Cloning "${remote.getRemoteString()}" to "${directory}"...`,
    );
    return cloneRepo(remote.getRemoteStringWithAuth(), directory, [
      '--filter=tree:0',
      '--single-branch',
    ]);
  }

  public async getValidItems(
    version: string,
    revision: string,
  ): Promise<RegistryConfig[]> {
    return filterAsync(this.registryConfig, async registryConfig => {
      if (!registryConfig.linkPrereleases && isPreviewRelease(version)) {
        this.logger.info(
          `Preview release detected, skipping ${registryConfig.canonicalName}`,
        );
        return false;
      }

      // If we have onlyIfPresent specified, check that we have any of matched files
      const onlyIfPresentPattern = registryConfig.onlyIfPresent;
      if (onlyIfPresentPattern) {
        const artifacts =
          await this.artifactProvider.filterArtifactsForRevision(revision, {
            includeNames: onlyIfPresentPattern,
          });
        if (artifacts.length === 0) {
          this.logger.warn(
            `No files found that match "${onlyIfPresentPattern.toString()}", skipping the target.`,
          );
          return false;
        }
      }
      return true;
    });
  }

  /**
   * Modifies/adds meta information regarding the package we are publishing
   */
  public async publish(version: string, revision: string): Promise<any> {
    const items = await this.getValidItems(version, revision);

    if (items.length === 0) {
      this.logger.warn('No suitable items found, bailing');
      return;
    }

    await withTempDir(
      async dir => {
        const localRepo = {
          dir,
          git: await this.cloneRegistry(dir),
        };
        await Promise.all(
          items.map(registryConfig =>
            this.updateVersionInRegistry(
              registryConfig,
              localRepo,
              version,
              revision,
            ),
          ),
        );

        await localRepo.git
          .add(['.'])
          .commit(
            `craft: release "${this.githubRepo.repo}", version "${version}"`,
          );
        this.logger.info(`Pushing the changes...`);
        await this.pushToRegistry(localRepo.git);
      },
      true,
      'craft-release-registry-',
    );

    this.logger.info('Release registry updated.');
  }

  /**
   * Pushes the committed changes to the registry's master branch.
   *
   * Concurrent releases can push to the registry's master between our pull and
   * push, causing a non-fast-forward rejection. Retry with exponential
   * backoff, re-pulling each time, so a burst of concurrent pushes has time to
   * settle.
   *
   * @param git The git client for the local registry clone
   */
  private async pushToRegistry(git: SimpleGit): Promise<void> {
    let pushDelay = PUSH_RETRY_DELAY_SECS;
    await withRetry(
      () => git.pull('origin', 'master', ['--rebase']).push('origin', 'master'),
      PUSH_MAX_ATTEMPTS,
      async () => {
        this.logger.warn(
          `Pushing to the registry failed, trying again in ${pushDelay}s...`,
        );
        await sleep(pushDelay * 1000);
        pushDelay *= PUSH_RETRY_EXP_FACTOR;
        return true;
      },
    );
  }
}
