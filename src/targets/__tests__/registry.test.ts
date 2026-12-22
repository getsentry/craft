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

  it('keeps inline metadata as it is', () => {
    const metadata = { platforms: ['python'] };
    const target = makeTarget({ metadata });

    expect(target.registryConfig[0].metadata).toEqual(metadata);
  });

  it.each([null, '', true, ['python']])('rejects %j as metadata', metadata => {
    expect(() => makeTarget({ metadata })).toThrow(
      '"metadata" of "pypi:sentry-sdk" must be a file path or a mapping',
    );
  });

  it.each(['sentry-registry.json', { platforms: ['python'] }])(
    'rejects metadata %j next to an option it replaces',
    metadata => {
      expect(() =>
        makeTarget({ metadata, mainDocsUrl: 'https://docs.sentry.io/' }),
      ).toThrow(
        '"pypi:sentry-sdk" sets "mainDocsUrl" next to "metadata". Set "main_docs_url"',
      );
    },
  );

  it('rejects metadata for apps', () => {
    expect(() =>
      makeTarget({ metadata: 'sentry-registry.json' }, 'apps'),
    ).toThrow(ConfigurationError);
  });

  it('loads the same fields from a file and from .craft.yml', () => {
    const fields = { platforms: ['python', 'python-django'] };
    writeFileSync(
      metadataPath,
      JSON.stringify({ $schema: 'https://example.com/schema.json', ...fields }),
    );
    const target = makeTarget({});

    for (const metadata of [metadataPath, fields]) {
      expect(
        target.loadSdkMetadata('pypi:sentry-sdk', metadata, registryDir),
      ).toEqual(fields);
    }
  });

  it('names the package and each field that breaks the registry schema', () => {
    const fields = {
      mainDocsUrl: 'https://docs.sentry.io/',
      platforms: 'python',
    };
    writeFileSync(metadataPath, JSON.stringify(fields));
    const target = makeTarget({});

    for (const [metadata, source] of [
      [metadataPath, metadataPath],
      [fields, '.craft.yml'],
    ] as const) {
      expect(() =>
        target.loadSdkMetadata('pypi:sentry-sdk', metadata, registryDir),
      ).toThrow(
        `Metadata of "pypi:sentry-sdk" in ${source} does not match the release registry's schema: ` +
          'metadata must NOT have additional properties ("mainDocsUrl"), ' +
          'metadata/platforms must be array',
      );
    }
  });

  it('fails when the registry has no metadata schema', () => {
    const target = makeTarget({});

    expect(() =>
      target.loadSdkMetadata('pypi:sentry-sdk', { name: 'Python' }, dir),
    ).toThrow(/SDK metadata schema/);
  });

  it('replaces the fields the metadata sets and keeps the others', async () => {
    const target = makeTarget({});
    const packageManifest = {
      canonical: 'pypi:sentry-sdk',
      name: 'Python',
      main_docs_url: 'https://docs.sentry.io/platforms/python/',
      platforms: ['python'],
    };

    const updatedManifest = await target.getUpdatedManifest(
      target.registryConfig[0],
      packageManifest,
      'pypi:sentry-sdk',
      '2.0.0',
      'abc123',
      { platforms: ['python', 'python-django'] },
    );

    expect(updatedManifest).toMatchObject({
      ...packageManifest,
      platforms: ['python', 'python-django'],
    });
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
