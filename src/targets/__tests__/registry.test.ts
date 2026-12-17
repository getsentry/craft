import { vi, type Mock, type MockedFunction } from 'vitest';
vi.mock('../../utils/githubApi.ts');
vi.mock('../../utils/async.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../utils/async')>();
  return { ...actual, sleep: vi.fn().mockResolvedValue(undefined) };
});
vi.mock('../../config', async importOriginal => {
  const actual = await importOriginal<typeof import('../../config')>();
  return { ...actual, getConfigFileDir: () => '/repo' };
});
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getGitHubClient } from '../../utils/githubApi';
import { ConfigurationError } from '../../utils/errors';
import { RegistryConfig, RegistryTarget } from '../registry';
import { NoneArtifactProvider } from '../../artifact_providers/none';
import { RegistryPackageType } from '../../utils/registry';

describe('getUpdatedManifest', () => {
  let mockClient: Mock;

  beforeEach(() => {
    vi.resetAllMocks();
    mockClient = vi.fn();
    (getGitHubClient as MockedFunction<typeof getGitHubClient>)
      // @ts-ignore -- we only need to mock a subset
      .mockReturnValue({ graphql: mockClient });
  });

  const target = new RegistryTarget(
    { name: 'pypi' },
    new NoneArtifactProvider(),
    { owner: 'testSourceOwner', repo: 'testSourceRepo' },
  );

  it('check if created_at exists', async () => {
    const registryConfig: RegistryConfig = {
      type: RegistryPackageType.SDK,
      canonicalName: 'example-package',
    };
    const packageManifest = {
      canonical: 'example-package',
    };
    const canonical = 'example-package';
    const version = '1.2.3';
    const revision = 'abc123';

    const updatedManifest = await target.getUpdatedManifest(
      registryConfig,
      packageManifest,
      canonical,
      version,
      revision,
    );

    // check if property created_at exists
    expect(updatedManifest).toHaveProperty('created_at');
  });

  it('always sets repo_url from githubRepo config', async () => {
    const registryConfig: RegistryConfig = {
      type: RegistryPackageType.SDK,
      canonicalName: 'example-package',
    };
    const packageManifest = {
      canonical: 'example-package',
      repo_url: 'https://github.com/old/repo',
    };

    const updatedManifest = await target.getUpdatedManifest(
      registryConfig,
      packageManifest,
      'example-package',
      '1.0.0',
      'abc123',
    );

    expect(updatedManifest.repo_url).toBe(
      'https://github.com/testSourceOwner/testSourceRepo',
    );
  });

  it('applies config metadata fields to manifest', async () => {
    const registryConfig: RegistryConfig = {
      type: RegistryPackageType.SDK,
      canonicalName: 'example-package',
      name: 'Example Package',
      packageUrl: 'https://npmjs.com/package/example',
      mainDocsUrl: 'https://docs.example.com',
      apiDocsUrl: 'https://api.example.com/docs',
    };
    const packageManifest = {
      canonical: 'example-package',
    };

    const updatedManifest = await target.getUpdatedManifest(
      registryConfig,
      packageManifest,
      'example-package',
      '1.0.0',
      'abc123',
    );

    expect(updatedManifest.name).toBe('Example Package');
    expect(updatedManifest.package_url).toBe(
      'https://npmjs.com/package/example',
    );
    expect(updatedManifest.main_docs_url).toBe('https://docs.example.com');
    expect(updatedManifest.api_docs_url).toBe('https://api.example.com/docs');
  });

  it('config metadata fields override existing manifest values', async () => {
    const registryConfig: RegistryConfig = {
      type: RegistryPackageType.SDK,
      canonicalName: 'example-package',
      name: 'New Name',
      mainDocsUrl: 'https://new-docs.example.com',
    };
    const packageManifest = {
      canonical: 'example-package',
      name: 'Old Name',
      main_docs_url: 'https://old-docs.example.com',
      package_url: 'https://npmjs.com/package/example',
    };

    const updatedManifest = await target.getUpdatedManifest(
      registryConfig,
      packageManifest,
      'example-package',
      '1.0.0',
      'abc123',
    );

    // Config values should override
    expect(updatedManifest.name).toBe('New Name');
    expect(updatedManifest.main_docs_url).toBe('https://new-docs.example.com');
    // Existing value not in config should be preserved
    expect(updatedManifest.package_url).toBe(
      'https://npmjs.com/package/example',
    );
  });

  it('does not set optional fields when not specified in config', async () => {
    const registryConfig: RegistryConfig = {
      type: RegistryPackageType.SDK,
      canonicalName: 'example-package',
    };
    const packageManifest = {
      canonical: 'example-package',
    };

    const updatedManifest = await target.getUpdatedManifest(
      registryConfig,
      packageManifest,
      'example-package',
      '1.0.0',
      'abc123',
    );

    expect(updatedManifest.name).toBeUndefined();
    expect(updatedManifest.package_url).toBeUndefined();
    expect(updatedManifest.main_docs_url).toBeUndefined();
    expect(updatedManifest.api_docs_url).toBeUndefined();
  });
});

describe('SDK metadata', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    (getGitHubClient as MockedFunction<typeof getGitHubClient>)
      // @ts-ignore -- we only need to mock a subset
      .mockReturnValue({ graphql: vi.fn() });
  });

  /** A trimmed copy of the registry's schemas/sdk-metadata.schema.json */
  const schema = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    required: ['name', 'main_docs_url'],
    additionalProperties: false,
    properties: {
      $schema: { type: 'string' },
      name: { type: 'string' },
      main_docs_url: { type: 'string' },
      api_docs_url: { type: 'string' },
      platforms: { type: 'array', items: { type: 'string' } },
    },
  };

  let dir: string;
  let registryDir: string;
  let metadataPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'craft-registry-'));
    registryDir = join(dir, 'registry');
    mkdirSync(join(registryDir, 'schemas'), { recursive: true });
    writeFileSync(
      join(registryDir, 'schemas', 'sdk-metadata.schema.json'),
      JSON.stringify(schema),
    );
    metadataPath = join(dir, 'sentry-registry.json');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function makeTarget(sdkConfig: Record<string, unknown>, key = 'sdks') {
    return new RegistryTarget(
      { name: 'registry', [key]: { 'pypi:sentry-sdk': sdkConfig } },
      new NoneArtifactProvider(),
      { owner: 'getsentry', repo: 'sentry-python' },
    );
  }

  it('resolves the metadata path against the repository root', () => {
    const target = makeTarget({ metadata: 'sentry-registry.json' });

    expect(target.registryConfig[0].metadata).toBe(
      '/repo/sentry-registry.json',
    );
  });

  it('rejects metadata next to the fields it replaces', () => {
    expect(() =>
      makeTarget({ metadata: 'sentry-registry.json', name: 'Python' }),
    ).toThrow(ConfigurationError);
  });

  it('rejects metadata for apps', () => {
    expect(() =>
      makeTarget({ metadata: 'sentry-registry.json' }, 'apps'),
    ).toThrow(ConfigurationError);
  });

  it('reads metadata that matches the registry schema', () => {
    writeFileSync(
      metadataPath,
      JSON.stringify({
        $schema: 'https://example.com/schema.json',
        name: 'Python',
        main_docs_url: 'https://docs.sentry.io/platforms/python/',
        platforms: ['python', 'python-django'],
      }),
    );
    const target = makeTarget({});

    expect(target.loadSdkMetadata(metadataPath, registryDir)).toEqual({
      fields: {
        name: 'Python',
        main_docs_url: 'https://docs.sentry.io/platforms/python/',
        platforms: ['python', 'python-django'],
      },
      ownedFields: ['name', 'main_docs_url', 'api_docs_url', 'platforms'],
    });
  });

  it('rejects metadata that does not match the registry schema', () => {
    writeFileSync(
      metadataPath,
      JSON.stringify({ name: 'Python', platforms: 'python' }),
    );
    const target = makeTarget({});

    expect(() => target.loadSdkMetadata(metadataPath, registryDir)).toThrow(
      /main_docs_url[\s\S]*metadata\/platforms must be array/,
    );
  });

  it('fails when the registry has no metadata schema', () => {
    writeFileSync(metadataPath, JSON.stringify({ name: 'Python' }));
    const target = makeTarget({});

    expect(() => target.loadSdkMetadata(metadataPath, dir)).toThrow(
      /SDK metadata schema/,
    );
  });

  it('replaces every owned field of the manifest with the file', async () => {
    const target = makeTarget({});
    const packageManifest = {
      canonical: 'pypi:sentry-sdk',
      name: 'Old Name',
      api_docs_url: 'https://old.example.com',
      platforms: ['python'],
      package_url: 'https://pypi.org/project/sentry-sdk',
    };

    const updatedManifest = await target.getUpdatedManifest(
      target.registryConfig[0],
      packageManifest,
      'pypi:sentry-sdk',
      '2.0.0',
      'abc123',
      {
        fields: { name: 'Python', platforms: ['python', 'python-django'] },
        ownedFields: ['name', 'api_docs_url', 'platforms'],
      },
    );

    expect(updatedManifest.name).toBe('Python');
    expect(updatedManifest.platforms).toEqual(['python', 'python-django']);
    // Owned by the file, which leaves it out
    expect(updatedManifest).not.toHaveProperty('api_docs_url');
    // Not owned by the file
    expect(updatedManifest.package_url).toBe(
      'https://pypi.org/project/sentry-sdk',
    );
  });
});

describe('pushToRegistry', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    (getGitHubClient as MockedFunction<typeof getGitHubClient>)
      // @ts-ignore -- we only need to mock a subset
      .mockReturnValue({ graphql: vi.fn() });
  });

  const target = new RegistryTarget(
    { name: 'pypi' },
    new NoneArtifactProvider(),
    { owner: 'testSourceOwner', repo: 'testSourceRepo' },
  );

  function mockGit(push: Mock) {
    const git = {
      pull: vi.fn(() => git),
      push,
    };
    return git;
  }

  it('retries the push when the remote has advanced', async () => {
    const push = vi
      .fn()
      .mockRejectedValueOnce(new Error('failed to push some refs'))
      .mockRejectedValueOnce(new Error('failed to push some refs'))
      .mockResolvedValueOnce(undefined);
    const git = mockGit(push);

    // @ts-ignore -- pushToRegistry is private
    await target.pushToRegistry(git);

    expect(git.pull).toHaveBeenCalledTimes(3);
    expect(push).toHaveBeenCalledTimes(3);
  });

  it('re-pulls before each retry to integrate remote changes', async () => {
    const push = vi
      .fn()
      .mockRejectedValueOnce(new Error('failed to push some refs'))
      .mockResolvedValueOnce(undefined);
    const git = mockGit(push);

    // @ts-ignore -- pushToRegistry is private
    await target.pushToRegistry(git);

    expect(git.pull).toHaveBeenCalledWith('origin', 'master', ['--rebase']);
    expect(git.pull).toHaveBeenCalledTimes(2);
  });

  it('throws after exhausting all attempts', async () => {
    const push = vi
      .fn()
      .mockRejectedValue(new Error('failed to push some refs'));
    const git = mockGit(push);

    // @ts-ignore -- pushToRegistry is private
    await expect(target.pushToRegistry(git)).rejects.toThrow();
    expect(push).toHaveBeenCalledTimes(5);
  });
});

describe('addDependencies', () => {
  const target = new RegistryTarget(
    { name: 'registry' },
    new NoneArtifactProvider(),
    { owner: 'getsentry', repo: 'sentry-javascript' },
  );

  let registryDir: string;

  beforeEach(() => {
    registryDir = mkdtempSync(join(tmpdir(), 'craft-registry-'));
    for (const name of ['nextjs', 'node', 'react']) {
      mkdirSync(join(registryDir, 'packages', 'npm', '@sentry', name), {
        recursive: true,
      });
    }
  });

  afterEach(() => {
    rmSync(registryDir, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });

  function mockNpm(response: Response) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response),
    );
  }

  it('keeps the registry packages the package depends on', async () => {
    mockNpm(
      Response.json({
        dependencies: {
          '@sentry/react': '11.0.0',
          '@sentry/core': '11.0.0',
          '@sentry/node': '11.0.0',
        },
      }),
    );
    const manifest: Record<string, unknown> = {};

    await target.addDependencies(
      manifest,
      'npm:@sentry/nextjs',
      '11.0.0',
      registryDir,
    );

    expect(manifest.dependencies).toEqual([
      'npm:@sentry/node',
      'npm:@sentry/react',
    ]);
  });

  it('keeps the previous dependencies when it cannot read them', async () => {
    mockNpm(new Response('Not Found', { status: 404 }));
    const manifest = { dependencies: ['npm:@sentry/node'] };

    await target.addDependencies(
      manifest,
      'npm:@sentry/nextjs',
      '11.0.0',
      registryDir,
    );

    expect(manifest.dependencies).toEqual(['npm:@sentry/node']);
  });
});
