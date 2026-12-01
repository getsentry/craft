import { vi, type Mock, type MockedFunction } from 'vitest';

vi.mock('../githubApi.ts');
vi.mock('../git');
vi.mock('fs', async importOriginal => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    readFileSync: vi.fn(),
  };
});
vi.mock('../../config', async importOriginal => {
  const actual = await importOriginal<typeof import('../../config')>();
  return {
    ...actual,
    getConfigFileDir: vi.fn(),
    getGlobalGitHubConfig: vi.fn(),
  };
});

import { readFileSync } from 'fs';
import type { SimpleGit } from 'simple-git';

import * as config from '../../config';
import { getChangesSince } from '../git';
import { getGitHubClient } from '../githubApi';
import {
  calculatePrerelease,
  calculateNextVersion,
  getChangelogWithBumpType,
  validateBumpType,
} from '../autoVersion';
import { clearChangesetCache } from '../changelog';
import { ConfigurationError } from '../errors';

const getConfigFileDirMock = config.getConfigFileDir as MockedFunction<
  typeof config.getConfigFileDir
>;
const getGlobalGitHubConfigMock =
  config.getGlobalGitHubConfig as MockedFunction<
    typeof config.getGlobalGitHubConfig
  >;
const readFileSyncMock = readFileSync as MockedFunction<typeof readFileSync>;
const getChangesSinceMock = getChangesSince as MockedFunction<
  typeof getChangesSince
>;

describe('calculateNextVersion', () => {
  test('increments major version', () => {
    expect(calculateNextVersion('1.2.3', 'major')).toBe('2.0.0');
  });

  test('increments minor version', () => {
    expect(calculateNextVersion('1.2.3', 'minor')).toBe('1.3.0');
  });

  test('increments patch version', () => {
    expect(calculateNextVersion('1.2.3', 'patch')).toBe('1.2.4');
  });

  test('handles empty version as 0.0.0', () => {
    expect(calculateNextVersion('', 'patch')).toBe('0.0.1');
    expect(calculateNextVersion('', 'minor')).toBe('0.1.0');
    expect(calculateNextVersion('', 'major')).toBe('1.0.0');
  });

  test('handles prerelease versions', () => {
    // Semver patch on prerelease "releases" it (removes prerelease suffix)
    expect(calculateNextVersion('1.2.3-beta.1', 'patch')).toBe('1.2.3');
    // Minor bump on prerelease increments minor and removes prerelease
    expect(calculateNextVersion('1.2.3-rc.0', 'minor')).toBe('1.3.0');
  });
});

describe('calculatePrerelease', () => {
  test('cuts the first prerelease of the version after a stable release', () => {
    expect(calculatePrerelease('1.9.1', '1.9.0')).toBe('1.9.1-alpha.0');
    expect(calculatePrerelease('1.10.0', '1.9.0')).toBe('1.10.0-alpha.0');
    expect(calculatePrerelease('2.0.0', '1.9.0')).toBe('2.0.0-alpha.0');
  });

  test('cuts the next prerelease after a prerelease of the same version', () => {
    expect(calculatePrerelease('2.0.0', '2.0.0-alpha.3')).toBe('2.0.0-alpha.4');
    expect(calculatePrerelease('2.0.0', '2.0.0-rc.1')).toBe('2.0.0-rc.2');
  });

  test('cuts the first prerelease of the version after a prerelease of another version', () => {
    expect(calculatePrerelease('3.0.0', '2.1.0-alpha.0')).toBe('3.0.0-alpha.0');
  });
});

describe('validateBumpType', () => {
  test('throws error when no commits found', () => {
    const result = {
      changelog: '',
      bumpType: null,
      totalCommits: 0,
      matchedCommitsWithSemver: 0,
    };

    expect(() => validateBumpType(result)).toThrow(
      'Cannot determine version automatically: no commits found since the last release.',
    );
  });

  test('throws error when no commits match semver categories', () => {
    const result = {
      changelog: '',
      bumpType: null,
      totalCommits: 5,
      matchedCommitsWithSemver: 0,
    };

    expect(() => validateBumpType(result)).toThrow(
      'Cannot determine version automatically',
    );
    expect(() => validateBumpType(result)).toThrow(ConfigurationError);
  });

  test('does not throw when bumpType is present', () => {
    const result = {
      changelog: '### Features\n- feat: new feature',
      bumpType: 'minor' as const,
      totalCommits: 1,
      matchedCommitsWithSemver: 1,
    };

    expect(() => validateBumpType(result)).not.toThrow();
  });
});

describe('getChangelogWithBumpType', () => {
  const mockGit = {} as SimpleGit;

  beforeEach(() => {
    vi.clearAllMocks();
    clearChangesetCache(); // Clear memoization cache between tests
    getConfigFileDirMock.mockReturnValue('/test/repo');
    readFileSyncMock.mockImplementation(() => {
      const error: NodeJS.ErrnoException = new Error('ENOENT');
      error.code = 'ENOENT';
      throw error;
    });
    getGlobalGitHubConfigMock.mockResolvedValue({
      owner: 'testowner',
      repo: 'testrepo',
    });
  });

  test('returns changelog and minor bump type for feature commits', async () => {
    getChangesSinceMock.mockResolvedValue([
      { hash: 'abc123', title: 'feat: new feature', body: '', pr: '123' },
    ]);
    (getGitHubClient as Mock).mockReturnValue({
      graphql: vi.fn().mockResolvedValue({
        repository: {
          Cabc123: {
            author: { user: { login: 'testuser' } },
            associatedPullRequests: {
              nodes: [
                {
                  number: '123',
                  title: 'feat: new feature',
                  body: '',
                  labels: { nodes: [] },
                },
              ],
            },
          },
        },
      }),
    });

    const result = await getChangelogWithBumpType(mockGit, 'v1.0.0');

    expect(result.bumpType).toBe('minor');
    expect(result.changelog).toBeDefined();
    expect(result.totalCommits).toBe(1);
  });

  test('returns null bumpType when no commits found', async () => {
    getChangesSinceMock.mockResolvedValue([]);

    const result = await getChangelogWithBumpType(mockGit, 'v1.0.0');

    expect(result.bumpType).toBeNull();
    expect(result.totalCommits).toBe(0);
  });

  test('returns null bumpType when no commits match semver categories', async () => {
    getChangesSinceMock.mockResolvedValue([
      {
        hash: 'abc123',
        title: 'random commit without conventional format',
        body: '',
        pr: null,
      },
    ]);
    (getGitHubClient as Mock).mockReturnValue({
      graphql: vi.fn().mockResolvedValue({
        repository: {
          Cabc123: {
            author: { user: { login: 'testuser' } },
            associatedPullRequests: { nodes: [] },
          },
        },
      }),
    });

    const result = await getChangelogWithBumpType(mockGit, 'v1.0.0');

    expect(result.bumpType).toBeNull();
    expect(result.totalCommits).toBe(1);
    expect(result.matchedCommitsWithSemver).toBe(0);
  });

  test('returns patch bump type for fix commits', async () => {
    getChangesSinceMock.mockResolvedValue([
      { hash: 'abc123', title: 'fix: bug fix', body: '', pr: '456' },
    ]);
    (getGitHubClient as Mock).mockReturnValue({
      graphql: vi.fn().mockResolvedValue({
        repository: {
          Cabc123: {
            author: { user: { login: 'testuser' } },
            associatedPullRequests: {
              nodes: [
                {
                  number: '456',
                  title: 'fix: bug fix',
                  body: '',
                  labels: { nodes: [] },
                },
              ],
            },
          },
        },
      }),
    });

    const result = await getChangelogWithBumpType(mockGit, 'v2.0.0');

    expect(result.bumpType).toBe('patch');
  });

  test('returns major bump type for breaking changes', async () => {
    getChangesSinceMock.mockResolvedValue([
      { hash: 'abc123', title: 'feat!: breaking change', body: '', pr: '789' },
    ]);
    (getGitHubClient as Mock).mockReturnValue({
      graphql: vi.fn().mockResolvedValue({
        repository: {
          Cabc123: {
            author: { user: { login: 'testuser' } },
            associatedPullRequests: {
              nodes: [
                {
                  number: '789',
                  title: 'feat!: breaking change',
                  body: '',
                  labels: { nodes: [] },
                },
              ],
            },
          },
        },
      }),
    });

    const result = await getChangelogWithBumpType(mockGit, '');

    expect(result.bumpType).toBe('major');
  });
});
