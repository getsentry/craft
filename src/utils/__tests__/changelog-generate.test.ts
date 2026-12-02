import { vi, type Mock, type MockedFunction } from 'vitest';
/**
 * Tests for generateChangesetFromGit - the main changelog generation function.
 * Uses snapshot testing for output validation to reduce test file size.
 */

vi.mock('../githubApi.ts');
import { getGitHubClient } from '../githubApi';
vi.mock('../git');
import { getChangesSince, getWorkspaceChangeFilter } from '../git';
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
    getChangelogConfig: vi.fn(),
  };
});
import * as config from '../../config';
import { readFileSync } from 'fs';
import type { SummaryRequest } from '../ai-provider';
const { modelRequest } = vi.hoisted(() => ({
  modelRequest: vi.fn<(request: SummaryRequest) => Promise<unknown>>(),
}));
vi.mock('../ai-provider', () => ({
  createSummaryProvider: () => ({
    request: modelRequest,
    close: async () => {},
  }),
}));
import { ChangelogPolicy } from '../../schemas/project_config';
import type { SimpleGit } from 'simple-git';

import {
  generateChangesetFromGit,
  generateChangelogWithHighlight,
  clearChangesetCache,
  clearReleaseConfigCache,
} from '../changelog';
import { type TestCommit } from './fixtures/changelog';
import { ConfigurationError } from '../errors';

/** Mocks `Commit.authors`: the git author first, then `Co-authored-by` logins. */
function commitAuthors(coAuthors: string[] = []) {
  return {
    nodes: [{ user: null }, ...coAuthors.map(login => ({ user: { login } }))],
  };
}

const getConfigFileDirMock = config.getConfigFileDir as MockedFunction<
  typeof config.getConfigFileDir
>;
const getGlobalGitHubConfigMock =
  config.getGlobalGitHubConfig as MockedFunction<
    typeof config.getGlobalGitHubConfig
  >;
const readFileSyncMock = readFileSync as MockedFunction<typeof readFileSync>;

describe('generateChangesetFromGit', () => {
  let mockClient: Mock;
  const mockGetChangesSince = getChangesSince as MockedFunction<
    typeof getChangesSince
  >;
  const dummyGit = {} as SimpleGit;

  beforeEach(() => {
    vi.resetAllMocks();
    clearChangesetCache();
    clearReleaseConfigCache();
    mockClient = vi.fn();
    (getGitHubClient as MockedFunction<typeof getGitHubClient>).mockReturnValue(
      {
        graphql: mockClient,
      } as any,
    );
    getConfigFileDirMock.mockReturnValue(undefined);
    getGlobalGitHubConfigMock.mockResolvedValue({
      repo: 'test-repo',
      owner: 'test-owner',
    });
    readFileSyncMock.mockImplementation(() => {
      const error: any = new Error('ENOENT');
      error.code = 'ENOENT';
      throw error;
    });
  });

  function setup(commits: TestCommit[], releaseConfig?: string | null): void {
    mockGetChangesSince.mockResolvedValueOnce(
      commits.map(commit => ({
        hash: commit.hash,
        title: commit.title,
        body: commit.body,
        pr: commit.pr?.local || null,
        outsideWorkspace: commit.outsideWorkspace,
      })),
    );

    mockClient.mockResolvedValueOnce({
      repository: Object.fromEntries(
        commits.map(({ hash, author, coAuthors, title, pr }: TestCommit) => [
          `C${hash}`,
          {
            author: { user: author },
            authors: commitAuthors(coAuthors),
            associatedPullRequests: {
              nodes: pr?.remote
                ? [
                    {
                      author: pr.remote.author,
                      number: pr.remote.number,
                      title: pr.remote.title ?? title,
                      body: pr.remote.body || '',
                      labels: {
                        nodes: (pr.remote.labels || []).map(label => ({
                          name: label,
                        })),
                      },
                    },
                  ]
                : [],
            },
          },
        ]),
      ),
    });

    if (releaseConfig !== undefined) {
      if (releaseConfig === null) {
        getConfigFileDirMock.mockReturnValue(undefined);
        readFileSyncMock.mockImplementation(() => {
          const error: any = new Error('ENOENT');
          error.code = 'ENOENT';
          throw error;
        });
      } else {
        getConfigFileDirMock.mockReturnValue('/workspace');
        readFileSyncMock.mockImplementation((path: any) => {
          if (
            typeof path === 'string' &&
            path.includes('.github/release.yml')
          ) {
            return releaseConfig;
          }
          const error: any = new Error('ENOENT');
          error.code = 'ENOENT';
          throw error;
        });
      }
    }
  }

  it('keeps cached changelogs separate for each selected workspace', async () => {
    try {
      config.setActiveWorkspace('packages/cli');
      setup([{ hash: 'abcdef1234567890', title: 'fix: CLI', body: '' }], null);
      const cli = await generateChangesetFromGit(dummyGit, '1.0.0');

      config.setActiveWorkspace('packages/mcp');
      setup([{ hash: 'bcdef1234567890a', title: 'fix: MCP', body: '' }], null);
      const mcp = await generateChangesetFromGit(dummyGit, '1.0.0');

      expect(cli.changelog).toContain('CLI');
      expect(mcp.changelog).toContain('MCP');
      expect(mockGetChangesSince).toHaveBeenCalledTimes(2);
    } finally {
      config.setActiveWorkspace(undefined);
    }
  });

  it('generates a changelog up to an end revision', async () => {
    setup([{ hash: 'abcdef1234567890', title: 'fix: Old', body: '' }], null);
    const old = await generateChangesetFromGit(
      dummyGit,
      '1.0.0',
      undefined,
      undefined,
      '1.1.0',
    );
    setup([{ hash: 'bcdef1234567890a', title: 'fix: New', body: '' }], null);
    const latest = await generateChangesetFromGit(dummyGit, '1.0.0');

    expect(mockGetChangesSince).toHaveBeenNthCalledWith(
      1,
      dummyGit,
      '1.0.0',
      '1.1.0',
    );
    expect(old.changelog).toContain('Old');
    expect(latest.changelog).toContain('New');
  });

  it('counts a commit that only quotes the skip magic word in code', async () => {
    // Squash-merged feature commit that documents the magic word, wrapped
    // across lines as git does, next to a real skipped bump commit.
    setup(
      [
        {
          hash: 'abcdef1234567890',
          title: 'feat(publish): Add development version bump',
          body:
            'It then commits `meta: Bump new\n' +
            'development version` + `#skip-changelog` with `--all`.',
        },
        {
          hash: 'bcdef1234567890a',
          title: 'meta: Bump new development version',
          body: '#skip-changelog',
        },
      ],
      null,
    );

    const result = await generateChangesetFromGit(dummyGit, '1.0.0');

    expect(result.totalCommits).toBe(1);
    expect(result.bumpType).toBe('minor');
    expect(result.changelog).toContain('Add development version bump');
    expect(result.changelog).not.toContain('Bump new development version');
  });

  // ============================================================================
  // Basic output formatting tests - use snapshots
  // ============================================================================

  describe('AI summaries in the real generator', () => {
    const commits = Array.from({ length: 6 }, (_, i) => ({
      hash: `abcdef${i}1234567890`,
      title: `feat(cli): Add command ${i + 1}`,
      body: '',
    }));
    const summaryConfig = {
      filePath: 'CHANGELOG.md',
      policy: ChangelogPolicy.Auto,
      scopeGrouping: true,
      includePaths: [],
      includeLabels: [],
      unownedPaths: 'include' as const,
      aiSummary: {
        llm: {
          endpoint: 'https://api.githubcopilot.com/responses',
          model: 'gpt-5.4-nano',
          apiKeyEnv: 'AI_SUMMARY_TOKEN',
        },
        minItems: 5,
        timeout: 120,
        levels: ['release', 'category', 'scope'] as (
          | 'release'
          | 'category'
          | 'scope'
        )[],
      },
    };
    const provider = modelRequest;
    beforeEach(() => {
      provider.mockImplementation(async request => {
        const input = JSON.parse(request.input);
        return {
          summaries: Object.fromEntries(
            input.nodes
              .map((node: any) => ({
                id: node.id,
                ...(input.level === 'release'
                  ? { coveredPartIds: node.parts.map((part: any) => part.id) }
                  : {}),
                summary:
                  input.level === 'release'
                    ? 'One concise overview of release capabilities.'
                    : `${input.level} summary for ${node.title} changes.`,
                importantChanges: [],
              }))
              .reverse()
              .map(({ id, ...digest }: any) => [id, digest]),
          ),
        };
      });
    });
    beforeEach(() => {
      vi.mocked(config.getChangelogConfig).mockReturnValue(summaryConfig);
      provider.mockClear();
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });

    it.each([
      [
        'feat(cli)!: remove old API',
        '## Changelog Entry\n- Remove legacy endpoint',
      ],
      ['security: patch XSS', ''],
      [
        'fix(api): patch CVE-2026-1234',
        '## Changelog Entry\n- Improve request handling',
      ],
      [
        'fix: address a security vulnerability',
        '## Changelog Entry\n- Improve request handling',
      ],
      [
        'security(api): patch XSS',
        '## Changelog Entry\n- Patch request handling',
      ],
    ])(
      'retains critical source metadata before formatting %s',
      async (title, body) => {
        vi.mocked(config.getChangelogConfig).mockReturnValue({
          ...summaryConfig,
          aiSummary: {
            ...summaryConfig.aiSummary,
            minItems: 0,
            levels: ['release'],
          },
        });
        setup(
          [
            {
              hash: 'abcdef1234567890',
              title,
              body: '',
              pr: {
                local: '1',
                remote: { number: '1', title, body },
              },
            },
          ],
          null,
        );
        const result = await generateChangesetFromGit(dummyGit, '1.0.0');
        const input = JSON.parse(provider.mock.calls[0][0].input);
        expect(input.nodes[0].parts[0].important).toBe(true);
        expect(
          input.nodes[0].parts.map((part: any) => part.text).join(''),
        ).toContain(title);
        // Our simulated model omits all critical facts: reject the whole attempt.
        expect(result.changelog).not.toContain(
          'One concise overview of release capabilities.',
        );
        expect(result.changelog).not.toContain('<details>');
        expect(result.bumpType).toBe(title.includes('!') ? 'major' : 'patch');
      },
    );

    it('gives the model condensed PR descriptions without rendering them', async () => {
      vi.mocked(config.getChangelogConfig).mockReturnValue({
        ...summaryConfig,
        aiSummary: {
          ...summaryConfig.aiSummary,
          minItems: 0,
          levels: ['release'],
        },
      });
      setup(
        [
          {
            hash: 'abcdef1234567890',
            title: 'feat(nuget): Add workspaces',
            body: '',
            pr: {
              local: '1',
              remote: {
                number: '1',
                title: 'feat(nuget): Add workspaces',
                body: '<!-- template -->\nPublishes   projects\nin dependency order.',
              },
            },
          },
          {
            hash: 'bcdef12345678901',
            title: 'fix: Custom entry',
            body: '',
            pr: {
              local: '2',
              remote: {
                number: '2',
                title: 'fix: Custom entry',
                body: 'Context.\n\n## Changelog Entry\n- Curated fix',
              },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0');
      const texts = provider.mock.calls
        .map(([request]) => JSON.parse(request.input))
        .filter(input => input.level === 'scope')
        .flatMap(input => input.nodes)
        .flatMap(node => node.parts.map((part: any) => part.text));
      expect(texts).toContainEqual(
        expect.stringMatching(
          /Add workspaces.*\nPR description: Publishes projects in dependency order\.$/,
        ),
      );
      const custom = texts.find(text => text.includes('Curated fix'));
      expect(custom).not.toContain('PR description');
      expect(result.changelog).not.toContain('dependency order');
    });

    it('carries a valid critical digest through every reduction and keeps custom originals', async () => {
      vi.mocked(config.getChangelogConfig).mockReturnValue({
        ...summaryConfig,
        aiSummary: { ...summaryConfig.aiSummary, minItems: 0 },
      });
      provider.mockImplementation(async request => {
        const input = JSON.parse(request.input);
        return {
          summaries: Object.fromEntries(
            input.nodes
              .map((node: any) => ({
                id: node.id,
                ...(input.level === 'release'
                  ? { coveredPartIds: node.parts.map((part: any) => part.id) }
                  : {}),
                summary:
                  input.level === 'release'
                    ? 'The API drops an obsolete endpoint.'
                    : 'Removed the legacy endpoint in a breaking API change.',
                importantChanges: node.parts.flatMap((part: any) => [
                  ...(part.importantChanges || []),
                  ...(part.important
                    ? [
                        {
                          id: part.sourceId,
                          summary: 'Breaking change: legacy endpoint removed.',
                        },
                      ]
                    : []),
                ]),
              }))
              .map(({ id, ...digest }: any) => [id, digest]),
          ),
        };
      });
      setup(
        [
          {
            hash: 'abcdef1234567890',
            title: 'feat(cli)!: remove old API',
            body: '',
            pr: {
              local: '1',
              remote: {
                number: '1',
                title: 'feat(cli)!: remove old API',
                body: '## Changelog Entry\n- Remove legacy endpoint',
              },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0');
      expect(provider).toHaveBeenCalledTimes(3);
      expect(result.changelog.split('### Breaking Changes')[0]).toContain(
        'The API drops an obsolete endpoint.',
      );
      expect(result.changelog).toContain('- Remove legacy endpoint');
      expect(result.changelog).not.toContain('<details>');
      expect(result.bumpType).toBe('major');
    });

    it('keeps category and scope prose visible while preserving every original entry and semver', async () => {
      setup(commits, null);
      const result = await generateChangesetFromGit(dummyGit, '1.0.0');
      expect(result.changelog).toContain(
        'One concise overview of release capabilities.',
      );
      expect(result.changelog).toContain(
        '### New Features ✨\n\ncategory summary for New Features ✨ changes.\n\n#### CLI',
      );
      expect(result.changelog).toContain(
        '#### CLI\n\nscope summary for New Features ✨ / CLI changes.\n\n- Add command 1',
      );
      expect(result.changelog).not.toContain('<details>');
      expect(result.changelog).not.toContain('<summary>Show');
      for (let i = 1; i <= 6; i++)
        expect(
          result.changelog.match(
            new RegExp(`^- Add command ${i}(?: by| in|$)`, 'gm'),
          ),
        ).toHaveLength(1);
      expect(result.bumpType).toBe('minor');
      expect(result.totalCommits).toBe(6);
    });

    it.each([
      [['release']],
      [['category']],
      [['scope']],
      [['release', 'category']],
      [['release', 'scope']],
      [['category', 'scope']],
      [['release', 'category', 'scope']],
    ])('renders only selected levels %j', async levels => {
      vi.mocked(config.getChangelogConfig).mockReturnValue({
        ...summaryConfig,
        aiSummary: {
          ...summaryConfig.aiSummary,
          levels: levels as typeof summaryConfig.aiSummary.levels,
        },
      });
      setup(commits, null);
      const result = await generateChangesetFromGit(dummyGit, '1.0.0');
      expect(
        result.changelog.includes(
          'One concise overview of release capabilities.',
        ),
      ).toBe(levels.includes('release'));
      expect(result.changelog.includes('category summary')).toBe(
        levels.includes('category'),
      );
      expect(result.changelog.includes('scope summary')).toBe(
        levels.includes('scope'),
      );
      expect(result.changelog).toContain('#### CLI');
      expect(result.changelog).not.toContain('<details>');
      for (let i = 1; i <= 6; i++)
        expect(result.changelog).toContain(`- Add command ${i}`);
    });

    it('renders one AI synthesis over all category digests without stitching paragraphs', async () => {
      vi.mocked(config.getChangelogConfig).mockReturnValue({
        ...summaryConfig,
        aiSummary: {
          ...summaryConfig.aiSummary,
          levels: ['release'],
          minItems: 0,
        },
      });
      setup(
        Array.from({ length: 10 }, (_, i) => ({
          hash: `category${i}`,
          title: `change${i}: Add capability ${i}`,
          body: '',
        })),
        `changelog:\n  categories:\n${Array.from(
          { length: 10 },
          (_, i) =>
            `    - title: Category ${i}\n      commit_patterns: ['^change${i}:']`,
        ).join('\n')}`,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0');
      const overview = result.changelog.split('### ')[0].trim();
      expect(overview).toBe('One concise overview of release capabilities.');
      expect(overview).not.toMatch(/\*\*|^[-#]/m);
      for (let i = 0; i < 10; i++) {
        expect(result.changelog).toContain(`Add capability ${i}`);
      }
      const releaseInput = provider.mock.calls
        .map(([request]) => JSON.parse(request.input))
        .find(input => input.level === 'release');
      expect(releaseInput.nodes).toHaveLength(1);
      expect(
        releaseInput.nodes[0].parts.map((part: any) => part.title),
      ).toEqual(Array.from({ length: 10 }, (_, i) => `Category ${i}`));
      expect(result.changelog).not.toContain('<details>');
    });

    it('keeps unsummarized scopes and unscoped entries expanded beneath category prose', async () => {
      setup(
        [
          ...commits,
          { hash: 'api1', title: 'feat(api): Add endpoint 1', body: '' },
          { hash: 'api2', title: 'feat(api): Add endpoint 2', body: '' },
          { hash: 'other', title: 'feat: Add other feature', body: '' },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0');
      expect(result.changelog).toContain(
        'category summary for New Features ✨ changes.\n\n#### API\n\n- Add endpoint 1',
      );
      expect(result.changelog).toContain(
        '#### CLI\n\nscope summary for New Features ✨ / CLI changes.\n\n- Add command 1',
      );
      expect(result.changelog).not.toContain(
        'scope summary for New Features ✨ / API',
      );
      expect(result.changelog).not.toContain('<details>');
      for (const title of [
        'Add endpoint 1',
        'Add endpoint 2',
        'Add other feature',
      ])
        expect(result.changelog.split(title)).toHaveLength(2);
      expect(result.totalCommits).toBe(9);
      expect(result.bumpType).toBe('minor');
    });

    it('preserves author-provided details without adding AI accordion wrappers', async () => {
      vi.mocked(config.getChangelogConfig).mockReturnValue({
        ...summaryConfig,
        aiSummary: { ...summaryConfig.aiSummary, minItems: 0 },
      });
      setup(
        [
          {
            hash: 'abcdef1234567890',
            title: 'feat(cli): Add command',
            body: '',
            pr: {
              local: '1',
              remote: {
                number: '1',
                title: 'feat(cli): Add command',
                body: '## Changelog Entry\n\n- Add command\n\n<details>\n<summary>Author notes</summary>\n\nKeep this original text.\n\n</details>',
              },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0');
      expect(result.changelog.match(/<details>/g)).toHaveLength(1);
      expect(result.changelog).toContain('<summary>Author notes</summary>');
      expect(result.changelog).toContain('Keep this original text.');
      expect(result.changelog).not.toContain('<summary>Show');
      expect(result.changelog).toContain('category summary');
    });

    it('keeps byte-for-byte original output when a later generation stage fails', async () => {
      vi.mocked(config.getChangelogConfig).mockReturnValue({
        ...summaryConfig,
        aiSummary: false,
      });
      setup(commits, null);
      const original = await generateChangesetFromGit(dummyGit, '1.0.0');
      clearChangesetCache();
      vi.mocked(config.getChangelogConfig).mockReturnValue(summaryConfig);
      setup(commits, null);
      provider
        .mockResolvedValueOnce({
          summaries: Object.fromEntries(
            [
              { id: 'group:0/r0/b0', summary: 'scope.', importantChanges: [] },
            ].map(({ id, ...digest }: any) => [id, digest]),
          ),
        })
        .mockRejectedValueOnce(new Error('Unavailable'));
      expect(await generateChangesetFromGit(dummyGit, '1.0.0')).toEqual(
        original,
      );
      provider.mockReset();
    });

    it('keeps version analysis AI-free and caches raw data for later rendering', async () => {
      setup(commits, null);
      const analyzed = await generateChangesetFromGit(
        dummyGit,
        '1.0.0',
        100,
        false,
      );
      expect(analyzed.bumpType).toBe('minor');
      expect(analyzed.changelog).not.toContain('<details>');
      expect(provider).not.toHaveBeenCalled();
      const rendered = await generateChangesetFromGit(
        dummyGit,
        '1.0.0',
        100,
        true,
      );
      expect(rendered.changelog).toContain(
        'One concise overview of release capabilities.',
      );
      expect(mockGetChangesSince).toHaveBeenCalledTimes(1);
    });

    it('keeps independent Git clients and revisions out of each other’s caches', async () => {
      setup(commits, null);
      await generateChangesetFromGit(dummyGit, '1.0.0');
      setup(
        [
          {
            hash: 'dddd123456789012',
            title: 'fix: Different checkout',
            body: '',
          },
        ],
        null,
      );
      const other = await generateChangesetFromGit({} as SimpleGit, '1.0.0');
      expect(other.changelog).toContain('Different checkout');
      expect(other.changelog).not.toContain('Add command');
    });

    it('adds category summaries without inventing scopes when grouping is disabled', async () => {
      vi.mocked(config.getChangelogConfig).mockReturnValue({
        ...summaryConfig,
        scopeGrouping: false,
      });
      setup(commits, null);
      const result = await generateChangesetFromGit(dummyGit, '1.0.0');
      expect(result.changelog).toContain('category summary');
      expect(result.changelog).not.toContain('#### CLI');
      expect(result.changelog).not.toContain('scope summary');
      expect(result.changelog).not.toContain('<details>');
    });

    it('leaves highlighted PR previews expanded and makes no model request', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      (
        getGitHubClient as MockedFunction<typeof getGitHubClient>
      ).mockReturnValue({
        graphql: mockClient,
        pulls: {
          get: vi.fn().mockResolvedValue({
            data: {
              number: 777,
              title: 'feat(cli): Add preview command',
              body: '',
              user: { login: 'author' },
              base: { ref: 'master' },
              head: { sha: 'bbbbbbb1234567890' },
            },
          }),
        },
        issues: { listLabelsOnIssue: vi.fn().mockResolvedValue({ data: [] }) },
      } as any);
      setup(commits, null);
      const result = await generateChangelogWithHighlight(
        { fetch: vi.fn().mockResolvedValue(undefined) } as unknown as SimpleGit,
        '1.0.0',
        777,
      );
      expect(result.changelog).toContain('> - Add preview command');
      expect(result.changelog).not.toContain('<details>');
      expect(result.bumpType).toBe('minor');
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('output formatting', () => {
    it('returns empty string for empty changeset', async () => {
      setup([], null);
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toBe('');
    });

    it('formats local commit with short SHA', async () => {
      setup(
        [{ hash: 'abcdef1234567890', title: 'Upgraded the kernel', body: '' }],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toMatchSnapshot();
    });

    it('uses PR number when available locally', async () => {
      setup(
        [
          {
            hash: 'abcdef1234567890',
            title: 'Upgraded the kernel (#123)',
            body: '',
            pr: { local: '123' },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toMatchSnapshot();
    });

    it('uses PR number and author from remote', async () => {
      setup(
        [
          {
            hash: 'abcdef1234567890',
            title: 'Upgraded the kernel',
            body: '',
            pr: { remote: { number: '123', author: { login: 'sentry' } } },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toMatchSnapshot();
    });

    it('handles null PR author gracefully', async () => {
      setup(
        [
          {
            hash: 'abcdef1234567890',
            title: 'Upgraded the kernel',
            body: '',
            pr: { remote: { number: '123' } },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toMatchSnapshot();
    });

    it('uses PR title from GitHub instead of commit message', async () => {
      setup(
        [
          {
            hash: 'abcdef1234567890',
            title: 'fix: quick fix for issue',
            body: '',
            pr: {
              remote: {
                number: '123',
                title: 'feat: A much better PR title with more context',
                author: { login: 'sentry' },
              },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toMatchSnapshot();
    });

    it('handles multiple commits', async () => {
      setup(
        [
          { hash: 'abcdef1234567890', title: 'Upgraded the kernel', body: '' },
          {
            hash: 'bcdef1234567890a',
            title: 'Upgraded the manifold (#123)',
            body: '',
            pr: {
              local: '123',
              remote: { number: '123', author: { login: 'alice' } },
            },
          },
          {
            hash: 'cdef1234567890ab',
            title: 'Refactored the crankshaft',
            body: '',
            pr: { remote: { number: '456', author: { login: 'bob' } } },
          },
          {
            hash: 'cdef1234567890ad',
            title: 'Refactored the crankshaft again',
            body: '',
            pr: { remote: { number: '458', author: { login: 'bob' } } },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toMatchSnapshot();
    });

    it('escapes underscores in titles', async () => {
      setup(
        [
          {
            hash: 'abcdef1234567890',
            title: 'Serialized _meta',
            body: '',
            pr: { remote: { number: '123' } },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toMatchSnapshot();
    });
  });

  describe('author credits', () => {
    function junior(coAuthors: string[]): TestCommit {
      return {
        hash: 'abcdef1234567890',
        title: 'Upgraded the kernel',
        body: '',
        coAuthors,
        pr: {
          remote: {
            number: '123',
            author: { login: 'sentry-junior', __typename: 'Bot' },
          },
        },
      };
    }

    it('credits co-authors after the PR author without duplicates', async () => {
      setup(
        [
          {
            hash: 'abcdef1234567890',
            title: 'Upgraded the kernel',
            body: '',
            coAuthors: ['bob', 'Alice', 'carol'],
            pr: { remote: { number: '123', author: { login: 'alice' } } },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toContain(
        'Upgraded the kernel by @alice, @bob and @carol in [#123]',
      );
    });

    it('credits co-authors from every commit of a rebase-merged PR', async () => {
      setup(
        [
          {
            hash: 'abcdef1234567890',
            title: 'Upgraded the kernel',
            body: '',
            coAuthors: ['bob'],
            pr: { remote: { number: '123', author: { login: 'alice' } } },
          },
          {
            hash: 'bcdef1234567890a',
            title: 'Prepared the kernel',
            body: '',
            coAuthors: ['carol'],
            pr: { remote: { number: '123', author: { login: 'alice' } } },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toContain(
        'Upgraded the kernel by @alice, @bob and @carol in [#123]',
      );
    });

    it('credits PR commit co-authors when the merged commit has none', async () => {
      const commit = junior([]);
      // GraphQL returns PR numbers as numbers
      commit.pr!.remote!.number = 123 as unknown as string;
      setup([commit], null);
      mockClient.mockResolvedValueOnce({
        repository: {
          P123: {
            commits: {
              nodes: [
                {
                  commit: {
                    authors: commitAuthors(['sentry-junior[bot]', 'BYK']),
                  },
                },
                { commit: { authors: commitAuthors(['thomasjiangcy']) } },
              ],
            },
          },
        },
      });
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toContain(
        'Upgraded the kernel by @BYK and @thomasjiangcy with @sentry-junior in [#123]',
      );
    });

    it('credits AI agents as bots by their commit email', async () => {
      setup(
        [
          {
            hash: 'abcdef1234567890',
            title: 'Allowed sentry-sdk 3.x',
            body: '',
            pr: { remote: { number: '123', author: { login: 'alice' } } },
          },
        ],
        null,
      );
      mockClient.mockResolvedValueOnce({
        repository: {
          P123: {
            commits: {
              nodes: [
                {
                  commit: {
                    authors: {
                      nodes: [
                        {
                          email: 'alice@example.com',
                          user: { login: 'alice' },
                        },
                        // Resolves to a regular GitHub user, not a bot account
                        {
                          email: 'noreply@anthropic.com',
                          user: { login: 'claude' },
                        },
                      ],
                    },
                  },
                },
                {
                  commit: {
                    authors: commitAuthors(['sentry-junior[bot]', 'bob']),
                  },
                },
              ],
            },
          },
        },
      });
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toContain(
        'Allowed sentry-sdk 3.x by @alice and @bob with @claude and @sentry-junior in [#123]',
      );
    });

    it('credits an AI agent that authored a commit without a PR as a bot', async () => {
      mockGetChangesSince.mockResolvedValueOnce([
        {
          hash: 'abcdef1234567890',
          title: 'Fixed the kernel',
          body: '',
          pr: null,
        },
      ]);
      mockClient.mockResolvedValueOnce({
        repository: {
          Cabcdef1234567890: {
            author: {
              email: 'noreply@anthropic.com',
              user: { login: 'claude' },
            },
            authors: commitAuthors(['bob']),
            associatedPullRequests: { nodes: [] },
          },
        },
      });
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toContain(
        'Fixed the kernel by @bob with @claude in',
      );
    });

    it('keeps PR co-authors that load when another PR number fails', async () => {
      setup(
        [
          junior([]),
          {
            hash: 'bcdef1234567890a',
            title: 'Fixed the kernel',
            body: '',
            pr: { local: '999' },
          },
        ],
        null,
      );
      mockClient.mockRejectedValueOnce(
        Object.assign(new Error('Could not resolve to a PullRequest'), {
          data: {
            repository: {
              P123: {
                commits: {
                  nodes: [{ commit: { authors: commitAuthors(['BYK']) } }],
                },
              },
              P999: null,
            },
          },
        }),
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toContain(
        'Upgraded the kernel by @BYK with @sentry-junior in [#123]',
      );
    });

    it('does not read the PR when the merged commit has co-authors', async () => {
      setup([junior(['jan-auer'])], null);
      await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(mockClient).toHaveBeenCalledTimes(1);
    });

    it('collapses long author lists', async () => {
      setup(
        [
          {
            hash: 'abcdef1234567890',
            title: 'Upgraded the kernel',
            body: '',
            coAuthors: ['bob', 'carol', 'dave'],
            pr: { remote: { number: '123', author: { login: 'alice' } } },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toContain(
        'Upgraded the kernel by @alice, @bob and 2 others in [#123]',
      );
    });

    it('credits people before bots', async () => {
      setup([junior(['sentry-junior[bot]', 'jan-auer'])], null);
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toContain(
        'Upgraded the kernel by @jan-auer with @sentry-junior in [#123]',
      );
    });

    it('credits bot co-authors after people', async () => {
      setup(
        [
          {
            hash: 'abcdef1234567890',
            title: 'Upgraded the kernel',
            body: '',
            coAuthors: ['some-bot[bot]'],
            pr: { remote: { number: '123', author: { login: 'alice' } } },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toContain(
        'Upgraded the kernel by @alice with @some-bot in [#123]',
      );
    });

    it('credits a bot alone when it is the sole author', async () => {
      setup(
        [
          {
            hash: 'abcdef1234567890',
            title: 'Bumped the kernel',
            body: '',
            pr: {
              remote: {
                number: '123',
                author: { login: 'dependabot', __typename: 'Bot' },
              },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toContain(
        'Bumped the kernel by @dependabot in [#123]',
      );
    });

    it('hides authors listed in hide_authors but keeps their PRs', async () => {
      setup(
        [junior(['sentry-junior[bot]', 'jan-auer'])],
        `
changelog:
  hide_authors:
    - sentry-junior[bot]
`,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toContain(
        'Upgraded the kernel by @jan-auer in [#123]',
      );
      expect(result.changelog).not.toContain('sentry-junior');
    });

    it('omits the credit when every author is hidden', async () => {
      setup(
        [junior([])],
        `
changelog:
  hide_authors:
    - sentry-junior
`,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toContain('- Upgraded the kernel in [#123]');
    });
  });

  // ============================================================================
  // Category matching tests
  // ============================================================================

  describe('category matching', () => {
    const BASIC_CONFIG = `
changelog:
  categories:
    - title: Features
      labels:
        - enhancement
    - title: Bug Fixes
      labels:
        - bug
`;

    it('matches PRs to categories based on labels', async () => {
      setup(
        [
          {
            hash: 'abc123',
            title: 'Feature PR',
            body: '',
            pr: {
              local: '1',
              remote: {
                number: '1',
                author: { login: 'alice' },
                labels: ['enhancement'],
              },
            },
          },
          {
            hash: 'def456',
            title: 'Bug fix PR',
            body: '',
            pr: {
              local: '2',
              remote: {
                number: '2',
                author: { login: 'bob' },
                labels: ['bug'],
              },
            },
          },
        ],
        BASIC_CONFIG,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toMatchSnapshot();
    });

    it('applies global exclusions', async () => {
      const configWithExclusions = `
changelog:
  exclude:
    labels:
      - skip-changelog
    authors:
      - dependabot
  categories:
    - title: Features
      labels:
        - enhancement
`;
      setup(
        [
          {
            hash: 'abc123',
            title: 'Normal feature',
            body: '',
            pr: {
              local: '1',
              remote: {
                number: '1',
                author: { login: 'alice' },
                labels: ['enhancement'],
              },
            },
          },
          {
            hash: 'def456',
            title: 'Should be excluded by label',
            body: '',
            pr: {
              local: '2',
              remote: {
                number: '2',
                author: { login: 'bob' },
                labels: ['enhancement', 'skip-changelog'],
              },
            },
          },
          {
            hash: 'ghi789',
            title: 'Should be excluded by author',
            body: '',
            pr: {
              local: '3',
              remote: {
                number: '3',
                author: { login: 'dependabot' },
                labels: ['enhancement'],
              },
            },
          },
        ],
        configWithExclusions,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      expect(result.changelog).toMatchSnapshot();
    });

    it('supports wildcard category matching', async () => {
      const wildcardConfig = `
changelog:
  categories:
    - title: Changes
      labels:
        - "*"
`;
      setup(
        [
          {
            hash: 'abc123',
            title: 'Any PR',
            body: '',
            pr: {
              local: '1',
              remote: {
                number: '1',
                author: { login: 'alice' },
                labels: ['random-label'],
              },
            },
          },
        ],
        wildcardConfig,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toMatchSnapshot();
    });
  });

  // ============================================================================
  // Commit patterns matching tests
  // ============================================================================

  describe('commit patterns', () => {
    const PATTERN_CONFIG = `
changelog:
  categories:
    - title: Features
      commit_patterns:
        - "^feat(\\\\([^)]+\\\\))?:"
    - title: Bug Fixes
      commit_patterns:
        - "^fix(\\\\([^)]+\\\\))?:"
`;

    it('matches PRs based on commit_patterns', async () => {
      setup(
        [
          {
            hash: 'abc123',
            title: 'feat: add new feature',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
          {
            hash: 'def456',
            title: 'fix: fix bug',
            body: '',
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
        ],
        PATTERN_CONFIG,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toMatchSnapshot();
    });

    it('labels take precedence over commit_patterns', async () => {
      const mixedConfig = `
changelog:
  categories:
    - title: Labeled Features
      labels:
        - enhancement
    - title: Pattern Features
      commit_patterns:
        - "^feat:"
`;
      setup(
        [
          {
            hash: 'abc123',
            title: 'feat: labeled feature',
            body: '',
            pr: {
              local: '1',
              remote: {
                number: '1',
                author: { login: 'alice' },
                labels: ['enhancement'],
              },
            },
          },
          {
            hash: 'def456',
            title: 'feat: pattern-only feature',
            body: '',
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
        ],
        mixedConfig,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toMatchSnapshot();
    });

    it('categorizes direct commits (no PR) by commit_patterns', async () => {
      // Commits pushed directly without a PR should be grouped into categories
      // if their title matches commit_patterns, not dumped into leftovers.
      setup(
        [
          {
            hash: 'abc123',
            title: 'feat: add new feature directly',
            body: '',
            // No PR association
          },
          {
            hash: 'def456',
            title: 'fix: patch a bug directly',
            body: '',
            // No PR association
          },
          {
            hash: 'ghi789',
            title: 'some unrecognized commit',
            body: '',
            // No PR association, no pattern match -> leftovers
          },
        ],
        PATTERN_CONFIG,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      // Categorized commits should appear under their category headers
      expect(result.changelog).toContain('Features');
      expect(result.changelog).toContain('add new feature directly');
      expect(result.changelog).toContain('Bug Fixes');
      expect(result.changelog).toContain('patch a bug directly');
      // Unrecognized commit goes to Other
      expect(result.changelog).toContain('some unrecognized commit');
    });

    it('mixes direct commits and PR commits in the same category', async () => {
      setup(
        [
          {
            hash: 'abc123',
            title: 'feat: direct feature commit',
            body: '',
            // No PR
          },
          {
            hash: 'def456',
            title: 'feat: feature via PR',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
        ],
        PATTERN_CONFIG,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      // Both should be under Features, not just the PR one
      expect(result.changelog).toContain('Features');
      expect(result.changelog).toContain('direct feature commit');
      expect(result.changelog).toContain('feature via PR');
      // Should NOT have an "Other" section for the direct commit
      expect(result.changelog).not.toContain('Other');
    });

    it('uses default conventional commits config when no config exists', async () => {
      setup(
        [
          {
            hash: 'abc123',
            title: 'feat: new feature',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
          {
            hash: 'def456',
            title: 'fix: bug fix',
            body: '',
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
          {
            hash: 'ghi789',
            title: 'docs: update readme',
            body: '',
            pr: {
              local: '3',
              remote: { number: '3', author: { login: 'charlie' } },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      expect(result.changelog).toMatchSnapshot();
    });

    it('categorizes security commits under Security section with patch bump', async () => {
      setup(
        [
          {
            hash: 'abc123',
            title: 'security: patch XSS in renderer',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
          {
            hash: 'def456',
            title: 'security(auth): fix login bypass',
            body: '',
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      expect(result.changelog).toContain('### Security 🔒');
      expect(result.changelog).toContain('Patch XSS in renderer');
      expect(result.changelog).toContain('Fix login bypass');
      expect(result.bumpType).toBe('patch');
    });

    it('renders Security section above New Features and Bug Fixes', async () => {
      setup(
        [
          {
            hash: 'aaa111',
            title: 'feat: new widget',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
          {
            hash: 'bbb222',
            title: 'security: patch XSS',
            body: '',
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
          {
            hash: 'ccc333',
            title: 'fix: off-by-one',
            body: '',
            pr: {
              local: '3',
              remote: { number: '3', author: { login: 'charlie' } },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      const securityIdx = result.changelog.indexOf('### Security 🔒');
      const featuresIdx = result.changelog.indexOf('### New Features ✨');
      const fixesIdx = result.changelog.indexOf('### Bug Fixes 🐛');
      expect(securityIdx).toBeGreaterThanOrEqual(0);
      expect(featuresIdx).toBeGreaterThanOrEqual(0);
      expect(fixesIdx).toBeGreaterThanOrEqual(0);
      expect(securityIdx).toBeLessThan(featuresIdx);
      expect(featuresIdx).toBeLessThan(fixesIdx);
      // A feat: commit dominates aggregation: security is patch, feat is minor.
      // If Security were accidentally tagged as minor, this would still be minor
      // so we test that separately below.
      expect(result.bumpType).toBe('minor');
    });

    it('security alone does not escalate above patch when mixed with docs', async () => {
      // Guards against accidentally setting semver: 'minor' on the Security category.
      // docs: is patch, security: is patch -> aggregate must be patch.
      setup(
        [
          {
            hash: 'aaa111',
            title: 'security: patch XSS',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
          {
            hash: 'bbb222',
            title: 'docs: update readme',
            body: '',
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      expect(result.bumpType).toBe('patch');
    });

    it('escalates breaking security commits to major via Breaking Changes', async () => {
      setup(
        [
          {
            hash: 'abc123',
            title: 'security!: rotate signing keys',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      expect(result.changelog).toContain('### Breaking Changes 🛠');
      expect(result.changelog).not.toContain('### Security 🔒');
      expect(result.bumpType).toBe('major');
    });
  });

  // ============================================================================
  // Scope grouping tests
  // ============================================================================

  describe('scope grouping', () => {
    const SCOPE_CONFIG = `
changelog:
  scopeGrouping: true
  categories:
    - title: Features
      commit_patterns:
        - "^feat(\\\\([^)]+\\\\))?:"
`;

    it('groups PRs by scope when multiple entries exist', async () => {
      setup(
        [
          {
            hash: 'abc123',
            title: 'feat(api): add endpoint 1',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
          {
            hash: 'def456',
            title: 'feat(api): add endpoint 2',
            body: '',
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
          {
            hash: 'ghi789',
            title: 'feat(ui): add button',
            body: '',
            pr: {
              local: '3',
              remote: { number: '3', author: { login: 'charlie' } },
            },
          },
        ],
        SCOPE_CONFIG,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      expect(result.changelog).toMatchSnapshot();
    });

    it('places scopeless entries at bottom', async () => {
      setup(
        [
          {
            hash: 'abc123',
            title: 'feat(api): scoped feature 1',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
          {
            hash: 'def456',
            title: 'feat(api): scoped feature 2',
            body: '',
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
          {
            hash: 'ghi789',
            title: 'feat: scopeless feature',
            body: '',
            pr: {
              local: '3',
              remote: { number: '3', author: { login: 'charlie' } },
            },
          },
        ],
        SCOPE_CONFIG,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      expect(result.changelog).toMatchSnapshot();
    });

    it('shows Other header for single-scope entries when scope groups exist', async () => {
      setup(
        [
          {
            hash: 'abc123',
            title: 'feat(api): api feature 1',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
          {
            hash: 'def456',
            title: 'feat(api): api feature 2',
            body: '',
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
          {
            hash: 'ghi789',
            title: 'feat(ui): single ui feature',
            body: '',
            pr: {
              local: '3',
              remote: { number: '3', author: { login: 'charlie' } },
            },
          },
        ],
        SCOPE_CONFIG,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      // Single-scope entry should be under "Other" header
      expect(result.changelog).toContain('#### API');
      expect(result.changelog).toContain('#### Other');
      expect(result.changelog).toContain('feat(ui): single ui feature');
    });

    it('does not show Other header when scope grouping is disabled', async () => {
      vi.mocked(config.getChangelogConfig).mockReturnValue({
        filePath: 'CHANGELOG.md',
        policy: ChangelogPolicy.Auto,
        scopeGrouping: false,
        includePaths: [],
        includeLabels: [],
        unownedPaths: 'include',
        aiSummary: false,
      });
      setup(
        [
          {
            hash: 'abc123',
            title: 'feat(api): api feature 1',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
          {
            hash: 'def456',
            title: 'feat(api): api feature 2',
            body: '',
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
        ],
        SCOPE_CONFIG,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      expect(result.changelog).not.toContain('#### API');
      expect(result.changelog).not.toContain('#### Other');
      expect(result.changelog).toContain('feat(api): api feature 1');
      expect(result.changelog).toContain('feat(api): api feature 2');
    });

    it('does not show Other header when only scopeless entries exist', async () => {
      setup(
        [
          {
            hash: 'abc123',
            title: 'feat: feature 1',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
          {
            hash: 'def456',
            title: 'feat: feature 2',
            body: '',
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
        ],
        SCOPE_CONFIG,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      // No scope headers, so no "Other" header needed
      expect(result.changelog).not.toContain('#### API');
      expect(result.changelog).not.toContain('#### Other');
      expect(result.changelog).toContain('feat: feature 1');
      expect(result.changelog).toContain('feat: feature 2');
    });

    it('does not show Other header when all scopes are single-entry', async () => {
      setup(
        [
          {
            hash: 'abc123',
            title: 'feat(api): single api feature',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
          {
            hash: 'def456',
            title: 'feat(ui): single ui feature',
            body: '',
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
        ],
        SCOPE_CONFIG,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      // No scope gets 2+ entries, so no headers at all
      expect(result.changelog).not.toContain('#### API');
      expect(result.changelog).not.toContain('#### UI');
      expect(result.changelog).not.toContain('#### Other');
      expect(result.changelog).toContain('feat(api): single api feature');
      expect(result.changelog).toContain('feat(ui): single ui feature');
    });
  });

  // ============================================================================
  // Custom changelog entries tests
  // ============================================================================

  describe('custom changelog entries', () => {
    it('uses custom entry from PR body', async () => {
      setup(
        [
          {
            hash: 'abc123',
            title: 'feat: original title',
            body: '',
            pr: {
              local: '1',
              remote: {
                number: '1',
                author: { login: 'alice' },
                body: '## Changelog Entry\n\n- Custom changelog entry',
              },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 3);
      expect(result.changelog).toMatchSnapshot();
    });

    it('handles multiple bullets in changelog entry', async () => {
      setup(
        [
          {
            hash: 'abc123',
            title: 'feat: original title',
            body: '',
            pr: {
              local: '1',
              remote: {
                number: '1',
                author: { login: 'alice' },
                body: '## Changelog Entry\n\n- First entry\n- Second entry\n- Third entry',
              },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      expect(result.changelog).toMatchSnapshot();
    });

    it('handles nested bullets in changelog entry', async () => {
      setup(
        [
          {
            hash: 'abc123',
            title: 'feat: original title',
            body: '',
            pr: {
              local: '1',
              remote: {
                number: '1',
                author: { login: 'alice' },
                body: '## Changelog Entry\n\n- Main entry\n  - Nested item 1\n  - Nested item 2',
              },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      expect(result.changelog).toMatchSnapshot();
    });
  });

  describe('release notes', () => {
    it('places GitHub alerts above the categories', async () => {
      setup(
        [
          {
            hash: 'abc123',
            title: 'feat: Bump Sentry CLI to v3',
            body: '',
            pr: {
              local: '1',
              remote: {
                number: '1',
                author: { login: 'alice' },
                body: '## Changelog Entry\n\n> [!IMPORTANT]\n> Self-hosted users need Sentry 24.11.1 or newer.\n\n- Bump Sentry CLI to v3',
              },
            },
          },
          {
            hash: 'def456',
            title: 'fix: Handle empty config',
            body: '',
            pr: {
              local: '2',
              remote: {
                number: '2',
                author: { login: 'bob' },
                body: '## Changelog Entry\n\n> [!NOTE]\n> Configs are validated now.',
              },
            },
          },
          {
            hash: 'ghi789',
            title: 'chore: Internal cleanup',
            body: '',
            pr: {
              local: '3',
              remote: {
                number: '3',
                author: { login: 'carol' },
                body: '## Changelog Entry\n\n> [!WARNING]\n> Skipped PRs add no notes.',
                labels: ['skip-changelog'],
              },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      expect(result.changelog).toBe(
        [
          '> [!IMPORTANT]\n> Self-hosted users need Sentry 24.11.1 or newer.',
          '> [!NOTE]\n> Configs are validated now.',
          '### New Features ✨',
          '- Bump Sentry CLI to v3 by @alice in [#1](https://github.com/test-owner/test-repo/pull/1)',
          '### Bug Fixes 🐛',
          '- Handle empty config by @bob in [#2](https://github.com/test-owner/test-repo/pull/2)',
        ].join('\n\n'),
      );
    });
  });

  // ============================================================================
  // Revert commit handling tests
  // ============================================================================

  describe('revert handling', () => {
    it('cancels out a simple revert via SHA match', async () => {
      // Commit A and Revert A should cancel each other out
      // Commits in newest-first order (git log order)
      setup(
        [
          {
            hash: 'def456',
            title: 'Revert "feat: add new feature"',
            body: 'This reverts commit abc123.',
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
          {
            hash: 'abc123',
            title: 'feat: add new feature',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      // Both commits should cancel out, resulting in empty changelog
      expect(result.changelog).toBe('');
      expect(result.bumpType).toBeNull();
    });

    it('cancels out a simple revert via title fallback', async () => {
      // When no SHA in body, fall back to title matching
      // Commits in newest-first order (git log order)
      setup(
        [
          {
            hash: 'def456',
            title: 'Revert "feat: add new feature"',
            body: '', // No SHA in body
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
          {
            hash: 'abc123',
            title: 'feat: add new feature',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      expect(result.changelog).toBe('');
      expect(result.bumpType).toBeNull();
    });

    it('keeps standalone revert when original is not in changelog', async () => {
      // Revert without corresponding original commit stays as bug fix
      setup(
        [
          {
            hash: 'def456',
            title: 'Revert "feat: add feature from previous release"',
            body: 'This reverts commit oldsha123.',
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      // Revert should appear in Bug Fixes category with full title
      expect(result.changelog).toContain('Bug Fixes');
      expect(result.changelog).toContain(
        'Revert "feat: add feature from previous release"',
      );
      expect(result.bumpType).toBe('patch');
    });

    it('handles double revert correctly (A -> Revert A -> Revert Revert A)', async () => {
      // A -> B (Revert A) -> C (Revert B)
      // Expected: C cancels B, A remains
      // Commits in newest-first order (git log order)
      setup(
        [
          {
            hash: 'ccc333',
            title: 'Revert "Revert "feat: add feature""',
            body: 'This reverts commit bbb222.',
            pr: {
              local: '3',
              remote: { number: '3', author: { login: 'charlie' } },
            },
          },
          {
            hash: 'bbb222',
            title: 'Revert "feat: add feature"',
            body: 'This reverts commit aaa111.',
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
          {
            hash: 'aaa111',
            title: 'feat: add feature',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      // B and C cancel out, A remains
      expect(result.changelog).toContain('New Features');
      expect(result.changelog).toContain('Add feature');
      expect(result.changelog).not.toContain('Revert');
      expect(result.bumpType).toBe('minor');
    });

    it('handles triple revert correctly (all cancel out)', async () => {
      // A -> B (Revert A) -> C (Revert B) -> D (Revert C)
      // Processing newest first:
      // D cancels C, B cancels A -> nothing remains
      // Commits in newest-first order (git log order)
      setup(
        [
          {
            hash: 'ddd444',
            title: 'Revert "Revert "Revert "feat: add feature"""',
            body: 'This reverts commit ccc333.',
            pr: {
              local: '4',
              remote: { number: '4', author: { login: 'dave' } },
            },
          },
          {
            hash: 'ccc333',
            title: 'Revert "Revert "feat: add feature""',
            body: 'This reverts commit bbb222.',
            pr: {
              local: '3',
              remote: { number: '3', author: { login: 'charlie' } },
            },
          },
          {
            hash: 'bbb222',
            title: 'Revert "feat: add feature"',
            body: 'This reverts commit aaa111.',
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
          {
            hash: 'aaa111',
            title: 'feat: add feature',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      // D cancels C, B cancels A -> empty
      expect(result.changelog).toBe('');
      expect(result.bumpType).toBeNull();
    });

    it('handles quadruple revert correctly (original remains)', async () => {
      // A -> B -> C -> D -> E (each reverts previous)
      // Processing newest first:
      // E cancels D, C cancels B, A remains
      // Commits in newest-first order (git log order)
      setup(
        [
          {
            hash: 'eee555',
            title: 'Revert "Revert "Revert "Revert "feat: add feature""""',
            body: 'This reverts commit ddd444.',
            pr: {
              local: '5',
              remote: { number: '5', author: { login: 'eve' } },
            },
          },
          {
            hash: 'ddd444',
            title: 'Revert "Revert "Revert "feat: add feature"""',
            body: 'This reverts commit ccc333.',
            pr: {
              local: '4',
              remote: { number: '4', author: { login: 'dave' } },
            },
          },
          {
            hash: 'ccc333',
            title: 'Revert "Revert "feat: add feature""',
            body: 'This reverts commit bbb222.',
            pr: {
              local: '3',
              remote: { number: '3', author: { login: 'charlie' } },
            },
          },
          {
            hash: 'bbb222',
            title: 'Revert "feat: add feature"',
            body: 'This reverts commit aaa111.',
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
          {
            hash: 'aaa111',
            title: 'feat: add feature',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      // E cancels D, C cancels B, A remains
      expect(result.changelog).toContain('New Features');
      expect(result.changelog).toContain('Add feature');
      expect(result.changelog).not.toContain('Revert');
      expect(result.bumpType).toBe('minor');
    });

    it('SHA matching takes precedence over title matching', async () => {
      // Two commits with same title, revert SHA points to first one
      // Only first one should be canceled, second remains
      // Commits in newest-first order (git log order)
      setup(
        [
          {
            hash: 'ccc333',
            title: 'Revert "feat: add feature"',
            body: 'This reverts commit aaa111.', // SHA points to first
            pr: {
              local: '3',
              remote: { number: '3', author: { login: 'charlie' } },
            },
          },
          {
            hash: 'bbb222',
            title: 'feat: add feature', // Same title as first
            body: '',
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
          {
            hash: 'aaa111',
            title: 'feat: add feature',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      // First feat and revert cancel, second feat remains
      expect(result.changelog).toContain('Add feature');
      expect(result.changelog).not.toContain('Revert');
      expect(result.bumpType).toBe('minor');
    });

    it('handles revert with PR number suffix in title', async () => {
      // GitHub often includes PR number in title like: Revert "feat: add feature (#1)"
      // Commits in newest-first order (git log order)
      setup(
        [
          {
            hash: 'def456',
            title: 'Revert "feat: add feature (#1)" (#2)',
            body: 'This reverts commit abc123.',
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
          {
            hash: 'abc123',
            title: 'feat: add feature (#1)',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      expect(result.changelog).toBe('');
    });

    it('uses PR title for matching when available', async () => {
      // PR title differs from commit title, should use PR title for matching
      // Commits in newest-first order (git log order)
      setup(
        [
          {
            hash: 'def456',
            title: 'Revert "feat: add feature"', // Matches PR title, not commit title
            body: '',
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
          {
            hash: 'abc123',
            title: 'wip commit message',
            body: '',
            pr: {
              local: '1',
              remote: {
                number: '1',
                author: { login: 'alice' },
                title: 'feat: add feature', // PR title is different
              },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      expect(result.changelog).toBe('');
    });

    it('extracts SHA from body with additional explanation text', async () => {
      // Revert body often contains explanation in addition to the "This reverts commit" line
      // Commits in newest-first order (git log order)
      setup(
        [
          {
            hash: 'def456abc123',
            title: 'Revert "feat: add new feature"',
            body: `This reverts commit abc123def456.

The feature caused performance issues in production.
We need to investigate further before re-enabling.

See incident report: https://example.com/incident/123`,
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
          {
            hash: 'abc123def456',
            title: 'feat: add new feature',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      // Both should cancel out despite the additional text in the body
      expect(result.changelog).toBe('');
      expect(result.bumpType).toBeNull();
    });

    it('detects revert from body when title does not follow standard format', async () => {
      // Sometimes the title may not follow the "Revert "..."" format,
      // but the body still contains "This reverts commit <sha>"
      // Commits in newest-first order (git log order)
      setup(
        [
          {
            hash: 'def456abc123',
            title: 'fix: undo the new feature due to issues', // Non-standard revert title
            body: '',
            pr: {
              local: '2',
              remote: {
                number: '2',
                author: { login: 'bob' },
                body: 'This reverts commit abc123def456.\n\nThe feature caused problems.',
              },
            },
          },
          {
            hash: 'abc123def456',
            title: 'feat: add new feature',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
        ],
        null,
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      // Both should cancel out because body contains the revert magic string with SHA
      expect(result.changelog).toBe('');
      expect(result.bumpType).toBeNull();
    });
  });

  describe('PR deduplication', () => {
    it('deduplicates commits with same PR number from rebase-merge workflows', async () => {
      // When using rebase-merge, all individual commits from a PR are added to
      // the base branch and each gets associated with the same PR number.
      // We should only show the PR once in the changelog.
      setup(
        [
          {
            hash: 'commit1',
            title: 'feat(ui): add button component',
            body: '',
            pr: {
              local: '42',
              remote: {
                number: '42',
                title: 'feat(ui): add button component',
                author: { login: 'alice' },
              },
            },
          },
          {
            hash: 'commit2',
            title: 'feat(ui): add button styles',
            body: '',
            pr: {
              local: '42',
              remote: {
                number: '42',
                title: 'feat(ui): add button component', // Same PR, same title from API
                author: { login: 'alice' },
              },
            },
          },
          {
            hash: 'commit3',
            title: 'feat(ui): add button tests',
            body: '',
            pr: {
              local: '42',
              remote: {
                number: '42',
                title: 'feat(ui): add button component', // Same PR, same title from API
                author: { login: 'alice' },
              },
            },
          },
        ],
        null,
      );

      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);

      // PR #42 should appear only once, not three times
      const matches = result.changelog.match(/#42/g);
      expect(matches).toHaveLength(1);
      expect(result.changelog).toContain('Add button component');
    });

    it('keeps commits without PR association even if they share hashes', async () => {
      // Commits without PR association should all be kept
      setup(
        [
          {
            hash: 'commit1',
            title: 'chore: update dependencies',
            body: '',
            // No PR association
          },
          {
            hash: 'commit2',
            title: 'chore: fix typo',
            body: '',
            // No PR association
          },
        ],
        null,
      );

      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);

      // Both commits should appear, categorized under Internal Changes via the chore: pattern
      expect(result.changelog).toContain('Update dependencies');
      expect(result.changelog).toContain('Fix typo');
    });
  });

  describe('included labels', () => {
    it('keeps commits outside the workspace only when their PR has an included label', async () => {
      vi.mocked(config.getChangelogConfig).mockReturnValue({
        filePath: 'CHANGELOG.md',
        policy: ChangelogPolicy.Auto,
        scopeGrouping: true,
        includePaths: [],
        includeLabels: ['changelog: @sentry/api'],
        unownedPaths: 'include',
      });
      const pr = (number: string, labels: string[] = []) => ({
        local: number,
        remote: { number, author: { login: 'alice' }, labels },
      });
      setup(
        [
          {
            hash: 'abc123',
            title: 'feat(api): Add a client option (#1)',
            body: '',
            pr: pr('1'),
          },
          {
            hash: 'def456',
            title: 'feat(issues): Add an endpoint field (#2)',
            body: '',
            outsideWorkspace: true,
            pr: pr('2', ['changelog: @sentry/api']),
          },
          {
            hash: 'ghi789',
            title: 'fix(ui): Fix a button (#3)',
            body: '',
            outsideWorkspace: true,
            pr: pr('3', ['changelog: @sentry/other']),
          },
        ],
        null,
      );

      const { changelog } = await generateChangesetFromGit(
        dummyGit,
        '1.0.0',
        10,
      );

      expect(changelog).toContain('Add a client option');
      expect(changelog).toContain('Add an endpoint field');
      expect(changelog).not.toContain('Fix a button');
    });
  });

  describe('GitHub lookup failures', () => {
    const commits: TestCommit[] = [
      {
        hash: 'abcdef1234567890',
        title: 'feat: Add the button',
        body: '',
        coAuthors: ['bob'],
        pr: { remote: { number: '1', author: { login: 'alice' } } },
      },
      {
        hash: 'bcdef1234567890a',
        title: 'fix: Fix the button',
        body: '',
        coAuthors: ['bob'],
        pr: { remote: { number: '2', author: { login: 'carol' } } },
      },
    ];

    /** Answers a commit lookup for the commits it names, or fails it. */
    function lookup(fails: (hashes: string[]) => boolean) {
      setup(commits, null);
      mockClient.mockReset();
      mockClient.mockImplementation(async (query: string) => {
        const requested = commits.filter(({ hash }) =>
          query.includes(`C${hash}:`),
        );
        if (fails(requested.map(({ hash }) => hash))) {
          throw Object.assign(new Error('Bad Gateway'), { status: 502 });
        }
        return {
          repository: Object.fromEntries(
            requested.map(({ hash, coAuthors, title, pr }) => [
              `C${hash}`,
              {
                author: { user: null },
                authors: commitAuthors(coAuthors),
                associatedPullRequests: {
                  nodes: [
                    {
                      author: pr!.remote!.author,
                      number: pr!.remote!.number,
                      title,
                      body: '',
                      labels: { nodes: [] },
                    },
                  ],
                },
              },
            ]),
          ),
        };
      });
    }

    it('retries a failed chunk in smaller chunks', async () => {
      lookup(hashes => hashes.length > 1);
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      expect(result.changelog).toContain('Add the button by @alice and @bob');
      expect(result.changelog).toContain('Fix the button by @carol and @bob');
      expect(mockClient).toHaveBeenCalledTimes(3);
    });

    it('times out chunk lookups and leaves single commits to the client', async () => {
      lookup(hashes => hashes.length > 1);
      await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      const [chunkOptions, ...commitOptions] = mockClient.mock.calls.map(
        ([, options]) => options,
      );
      expect(chunkOptions.request.retries).toBe(0);
      expect(chunkOptions.request.signal).toBeInstanceOf(AbortSignal);
      expect(commitOptions).toEqual([{}, {}]);
    });

    it('skips only the commit whose lookup keeps failing', async () => {
      lookup(hashes => hashes.includes('abcdef1234567890'));
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      expect(result.changelog).not.toContain('by @alice');
      expect(result.changelog).toContain('Fix the button by @carol and @bob');
    });

    it('stops looking up commits when the GitHub token is missing', async () => {
      lookup(() => false);
      mockClient.mockRejectedValue(
        new ConfigurationError('GITHUB_TOKEN not found.'),
      );
      const result = await generateChangesetFromGit(dummyGit, '1.0.0', 10);
      expect(result.changelog).toContain('Add the button');
      expect(result.changelog).toContain('Fix the button');
      expect(result.changelog).not.toContain('by @');
      expect(mockClient).toHaveBeenCalledTimes(1);
    });
  });
});

describe('generateChangelogWithHighlight', () => {
  let mockGraphqlClient: Mock;
  let mockRestClient: {
    pulls: { get: Mock; listFiles: Mock };
    issues: { listLabelsOnIssue: Mock };
  };
  const mockGetChangesSince = getChangesSince as MockedFunction<
    typeof getChangesSince
  >;
  const dummyGit = {
    fetch: vi.fn().mockResolvedValue(undefined),
  } as unknown as SimpleGit;

  beforeEach(() => {
    vi.resetAllMocks();
    clearChangesetCache();
    clearReleaseConfigCache();
    mockGraphqlClient = vi.fn();
    mockRestClient = {
      pulls: { get: vi.fn(), listFiles: vi.fn() },
      issues: { listLabelsOnIssue: vi.fn() },
    };
    (getGitHubClient as MockedFunction<typeof getGitHubClient>).mockReturnValue(
      {
        graphql: mockGraphqlClient,
        ...mockRestClient,
      } as any,
    );
    getConfigFileDirMock.mockReturnValue(undefined);
    getGlobalGitHubConfigMock.mockResolvedValue({
      repo: 'test-repo',
      owner: 'test-owner',
    });
    readFileSyncMock.mockImplementation(() => {
      const error: any = new Error('ENOENT');
      error.code = 'ENOENT';
      throw error;
    });
  });

  interface HighlightSetupOptions {
    currentPR: {
      number: number;
      title: string;
      body?: string;
      author?: string;
      labels?: string[];
      baseRef?: string;
      headSha?: string;
    };
    existingCommits: TestCommit[];
    releaseConfig?: string | null;
  }

  function setup(options: HighlightSetupOptions): void {
    const { currentPR, existingCommits, releaseConfig } = options;

    // Mock GitHub API for current PR
    mockRestClient.pulls.get.mockResolvedValueOnce({
      data: {
        title: currentPR.title,
        body: currentPR.body ?? '',
        user: { login: currentPR.author ?? 'testuser' },
        base: { ref: currentPR.baseRef ?? 'main' },
        head: { sha: currentPR.headSha ?? 'pr-head-sha' },
      },
    });
    mockRestClient.issues.listLabelsOnIssue.mockResolvedValueOnce({
      data: (currentPR.labels ?? []).map(name => ({ name })),
    });

    // Mock git changes (existing commits in base branch)
    mockGetChangesSince.mockResolvedValueOnce(
      existingCommits.map(commit => ({
        hash: commit.hash,
        title: commit.title,
        body: commit.body,
        pr: commit.pr?.local || null,
      })),
    );

    // Mock GraphQL for commit info
    mockGraphqlClient.mockResolvedValueOnce({
      repository: Object.fromEntries(
        existingCommits.map(
          ({ hash, author, coAuthors, title, pr }: TestCommit) => [
            `C${hash}`,
            {
              author: { user: author },
              authors: commitAuthors(coAuthors),
              associatedPullRequests: {
                nodes: pr?.remote
                  ? [
                      {
                        author: pr.remote.author,
                        number: pr.remote.number,
                        title: pr.remote.title ?? title,
                        body: pr.remote.body || '',
                        labels: {
                          nodes: (pr.remote.labels || []).map(label => ({
                            name: label,
                          })),
                        },
                      },
                    ]
                  : [],
              },
            },
          ],
        ),
      ),
    });

    if (releaseConfig !== undefined) {
      if (releaseConfig === null) {
        getConfigFileDirMock.mockReturnValue(undefined);
      } else {
        getConfigFileDirMock.mockReturnValue('/workspace');
        readFileSyncMock.mockImplementation((path: any) => {
          if (
            typeof path === 'string' &&
            path.includes('.github/release.yml')
          ) {
            return releaseConfig;
          }
          const error: any = new Error('ENOENT');
          error.code = 'ENOENT';
          throw error;
        });
      }
    }
  }

  it('credits co-authors of the current PR', async () => {
    setup({
      currentPR: { number: 7, title: 'feat: Add thing', author: 'alice' },
      existingCommits: [{ hash: 'abc123', title: 'fix: Older fix', body: '' }],
    });
    mockGraphqlClient.mockResolvedValueOnce({
      repository: {
        P7: {
          commits: {
            nodes: [
              { commit: { authors: commitAuthors(['bob']) } },
              { commit: { authors: commitAuthors(['carol']) } },
            ],
          },
        },
      },
    });

    const result = await generateChangelogWithHighlight(dummyGit, '1.0.0', 7);

    expect(result.changelog).toContain(
      'Add thing by **alice**, **bob** and **carol** in',
    );
  });

  it('uses the local base branch when it cannot fetch it', async () => {
    setup({
      currentPR: { number: 7, title: 'feat: Add thing', author: 'alice' },
      existingCommits: [{ hash: 'abc123', title: 'fix: Older fix', body: '' }],
    });
    const git = {
      fetch: vi
        .fn()
        .mockRejectedValue(new Error('fatal: could not read Username')),
      revparse: vi.fn().mockResolvedValue('abc123'),
    } as unknown as SimpleGit;

    const result = await generateChangelogWithHighlight(git, '1.0.0', 7);

    expect(git.revparse).toHaveBeenCalledWith([
      '--verify',
      '--quiet',
      'refs/remotes/origin/main',
    ]);
    expect(result.changelog).toContain('Add thing by **alice** in');
  });

  it('fails when it can neither fetch nor find the base branch', async () => {
    setup({
      currentPR: { number: 7, title: 'feat: Add thing', author: 'alice' },
      existingCommits: [],
    });
    const git = {
      fetch: vi
        .fn()
        .mockRejectedValue(new Error('fatal: could not read Username')),
      revparse: vi.fn().mockRejectedValue(new Error('exit code 1')),
    } as unknown as SimpleGit;

    await expect(
      generateChangelogWithHighlight(git, '1.0.0', 7),
    ).rejects.toThrow('could not read Username');
  });

  it('shows release notes of the current PR without highlighting them', async () => {
    setup({
      currentPR: {
        number: 7,
        title: 'feat: Bump Sentry CLI to v3',
        body: '## Changelog Entry\n\n> [!IMPORTANT]\n> Self-hosted users need Sentry 24.11.1 or newer.',
        author: 'alice',
      },
      existingCommits: [{ hash: 'abc123', title: 'fix: Older fix', body: '' }],
    });

    const result = await generateChangelogWithHighlight(dummyGit, '1.0.0', 7);

    const note =
      '> [!IMPORTANT]\n> Self-hosted users need Sentry 24.11.1 or newer.';
    expect(result.changelog.startsWith(`${note}\n\n`)).toBe(true);
    expect(result.changelog).toContain(
      '> - Bump Sentry CLI to v3 by **alice**',
    );
    expect(result.prEntry).toBe(
      `${note}\n\n### New Features ✨\n\n> - Bump Sentry CLI to v3 by **alice** in \`#7\``,
    );
  });

  describe('revert handling in PR preview', () => {
    it('cancels out revert PR with its target commit', async () => {
      setup({
        currentPR: {
          number: 2,
          title: 'Revert "feat: add feature"',
          body: 'This reverts commit abc123.\n\nReverting due to issues.',
          author: 'bob',
        },
        existingCommits: [
          {
            hash: 'abc123',
            title: 'feat: add feature',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
        ],
      });

      const result = await generateChangelogWithHighlight(dummyGit, '1.0.0', 2);

      // Both should cancel out
      expect(result.changelog).toBe('');
      expect(result.bumpType).toBeNull();
      expect(result.prSkipped).toBe(false);
    });

    it('returns correct bump type when revert cancels and other commits remain', async () => {
      setup({
        currentPR: {
          number: 3,
          title: 'Revert "feat: add feature"',
          body: 'This reverts commit abc123.',
          author: 'charlie',
        },
        existingCommits: [
          {
            hash: 'abc123',
            title: 'feat: add feature',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
          {
            hash: 'def456',
            title: 'fix: bug fix',
            body: '',
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
        ],
      });

      const result = await generateChangelogWithHighlight(dummyGit, '1.0.0', 3);

      // Revert and feat cancel out, only fix remains
      expect(result.changelog).toContain('Bug Fixes');
      expect(result.changelog).toContain('Bug fix');
      expect(result.changelog).not.toContain('Add feature');
      expect(result.changelog).not.toContain('Revert');
      // Bump type should be patch (from fix), not minor (from cancelled feat)
      expect(result.bumpType).toBe('patch');
    });

    it('returns remaining commits bump type when revert PR cancels (PR 676 interaction)', async () => {
      // This test verifies the interaction between PR 676 fix and revert handling:
      // When a revert PR cancels another commit, the bump type should come from
      // the REMAINING commits (not the revert PR's own bump type which would be 'patch').
      setup({
        currentPR: {
          number: 3,
          title: 'Revert "fix: bug fix"', // Revert's own bump type would be 'patch'
          body: 'This reverts commit def456.',
          author: 'charlie',
        },
        existingCommits: [
          {
            hash: 'def456',
            title: 'fix: bug fix', // This gets cancelled
            body: '',
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
          {
            hash: 'abc123',
            title: 'feat: new feature', // This remains -> minor bump
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
        ],
      });

      const result = await generateChangelogWithHighlight(dummyGit, '1.0.0', 3);

      // Revert and fix cancel out, feat remains
      expect(result.changelog).toContain('New Features');
      expect(result.changelog).toContain('New feature');
      expect(result.changelog).not.toContain('Bug fix');
      expect(result.changelog).not.toContain('Revert');
      // Bump type should be 'minor' (from remaining feat), NOT 'patch' (revert's own bump type)
      expect(result.bumpType).toBe('minor');
    });

    it('handles double revert PR correctly', async () => {
      // existingCommits are in git log order (newest first)
      // Current PR is prepended, so final order is: [currentPR, def456, abc123]
      // Processing newest first: currentPR reverts def456 -> remove both -> abc123 remains
      setup({
        currentPR: {
          number: 3,
          title: 'Revert "Revert "feat: add feature""',
          body: 'This reverts commit def456.',
          author: 'charlie',
        },
        existingCommits: [
          // Newest first (git log order)
          {
            hash: 'def456',
            title: 'Revert "feat: add feature"',
            body: 'This reverts commit abc123.',
            pr: {
              local: '2',
              remote: { number: '2', author: { login: 'bob' } },
            },
          },
          {
            hash: 'abc123',
            title: 'feat: add feature',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
        ],
      });

      const result = await generateChangelogWithHighlight(dummyGit, '1.0.0', 3);

      // Current PR cancels def456, abc123 remains
      expect(result.changelog).toContain('New Features');
      expect(result.changelog).toContain('Add feature');
      expect(result.changelog).not.toContain('Revert');
      expect(result.bumpType).toBe('minor');
    });

    it('keeps standalone revert PR when target not in commits', async () => {
      setup({
        currentPR: {
          number: 2,
          title: 'Revert "feat: old feature"',
          body: 'This reverts commit oldsha123.',
          author: 'bob',
        },
        existingCommits: [
          {
            hash: 'abc123',
            title: 'fix: unrelated fix',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
        ],
      });

      const result = await generateChangelogWithHighlight(dummyGit, '1.0.0', 2);

      // Revert stays (target not in list), fix also stays
      expect(result.changelog).toContain('Bug Fixes');
      expect(result.changelog).toContain('Revert "feat: old feature"');
      expect(result.changelog).toContain('Unrelated fix');
      expect(result.bumpType).toBe('patch');
    });

    it('highlights current PR entry in changelog', async () => {
      setup({
        currentPR: {
          number: 2,
          title: 'feat: new feature',
          body: 'Adding a great new feature.',
          author: 'bob',
        },
        existingCommits: [
          {
            hash: 'abc123',
            title: 'fix: bug fix',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
        ],
      });

      const result = await generateChangelogWithHighlight(dummyGit, '1.0.0', 2);

      // Current PR should be highlighted with blockquote
      expect(result.changelog).toContain('> - New feature');
      expect(result.changelog).toContain('Bug fix');
      expect(result.bumpType).toBe('minor');
    });

    it('returns PR-specific bump type, not aggregated bump from all commits (PR 676 fix)', async () => {
      // This test verifies the fix from PR 676: the bump type should reflect
      // THIS PR's contribution, not the aggregated bump from all commits.
      setup({
        currentPR: {
          number: 2,
          title: 'fix: small bug fix', // patch-level change
          body: 'Fixing a minor bug.',
          author: 'bob',
        },
        existingCommits: [
          {
            hash: 'abc123',
            title: 'feat: major new feature', // minor-level change in history
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
        ],
      });

      const result = await generateChangelogWithHighlight(dummyGit, '1.0.0', 2);

      // Both entries should appear in changelog
      expect(result.changelog).toContain('Small bug fix');
      expect(result.changelog).toContain('Major new feature');
      // Bump type should be 'patch' (this PR's contribution), NOT 'minor' (from aggregated)
      expect(result.bumpType).toBe('patch');
    });

    it('uses bold formatting instead of @ mentions to avoid pinging', async () => {
      setup({
        currentPR: {
          number: 2,
          title: 'feat: new feature',
          body: '',
          author: 'bob',
        },
        existingCommits: [
          {
            hash: 'abc123',
            title: 'fix: bug fix',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
        ],
      });

      const result = await generateChangelogWithHighlight(dummyGit, '1.0.0', 2);

      // Authors should use bold formatting, NOT @ mentions
      expect(result.changelog).toContain('by **bob**');
      expect(result.changelog).toContain('by **alice**');
      expect(result.changelog).not.toContain('@bob');
      expect(result.changelog).not.toContain('@alice');
    });

    it('deduplicates already-merged PRs to avoid duplicate entries (PR 648 fix)', async () => {
      // When a PR is already merged but its title/description is updated,
      // the changelog preview would show the PR twice:
      // 1. From git history (via fetchRawCommitInfo)
      // 2. From the current PR fetch (with highlight: true)
      // This test verifies the deduplication fix.
      setup({
        currentPR: {
          number: 2,
          title: 'feat: updated title after merge', // Title updated after merge
          body: 'Updated description.',
          author: 'bob',
          headSha: 'def456', // Same SHA as in existingCommits
        },
        existingCommits: [
          {
            hash: 'abc123',
            title: 'fix: other bug fix',
            body: '',
            pr: {
              local: '1',
              remote: { number: '1', author: { login: 'alice' } },
            },
          },
          {
            hash: 'def456', // Same PR, appears in git history
            title: 'feat: original title before merge',
            body: '',
            pr: {
              local: '2',
              remote: {
                number: '2',
                title: 'feat: original title before merge',
                author: { login: 'bob' },
              },
            },
          },
        ],
      });

      const result = await generateChangelogWithHighlight(dummyGit, '1.0.0', 2);

      // PR #2 should appear only once (with the updated title from current PR fetch)
      expect(result.changelog).toContain('Updated title after merge');
      expect(result.changelog).not.toContain('Original title before merge');
      // The highlighted entry should use the fresh PR data
      expect(result.changelog).toContain('> - Updated title after merge');
      // Other PRs should still appear normally
      expect(result.changelog).toContain('Other bug fix');
    });
  });

  describe('skip-changelog handling', () => {
    it('returns empty changelog when PR has skip label', async () => {
      setup({
        currentPR: {
          number: 2,
          title: 'feat: skip this',
          body: '',
          author: 'bob',
          labels: ['skip-changelog'],
        },
        existingCommits: [],
      });

      const result = await generateChangelogWithHighlight(dummyGit, '1.0.0', 2);

      expect(result.changelog).toBe('');
      expect(result.prSkipped).toBe(true);
      // Even skipped PRs contribute to version bump based on title
      expect(result.bumpType).toBe('minor');
    });

    it('returns empty changelog when PR body has skip magic word', async () => {
      setup({
        currentPR: {
          number: 2,
          title: 'fix: internal change',
          body: 'This is internal.\n\n#skip-changelog',
          author: 'bob',
        },
        existingCommits: [],
      });

      const result = await generateChangelogWithHighlight(dummyGit, '1.0.0', 2);

      expect(result.changelog).toBe('');
      expect(result.prSkipped).toBe(true);
      expect(result.bumpType).toBe('patch');
    });
  });

  describe('with a workspace selected', () => {
    const mockFilter = getWorkspaceChangeFilter as MockedFunction<
      typeof getWorkspaceChangeFilter
    >;

    const labelConfig = (includeLabels: string[]) =>
      vi.mocked(config.getChangelogConfig).mockReturnValue({
        filePath: 'CHANGELOG.md',
        policy: ChangelogPolicy.Auto,
        scopeGrouping: true,
        includePaths: [],
        includeLabels,
        unownedPaths: 'include',
      });

    it('leaves out a PR that changes no workspace files', async () => {
      labelConfig(['changelog: @sentry/api']);
      setup({
        currentPR: {
          number: 5,
          title: 'feat(server): Add endpoint',
          labels: ['changelog: @sentry/other'],
        },
        existingCommits: [],
      });
      const belongsToWorkspace = vi.fn(() => false);
      mockFilter.mockResolvedValue(belongsToWorkspace);
      mockRestClient.pulls.listFiles.mockResolvedValueOnce({
        data: [{ filename: 'server/src/main.rs' }],
      });

      const result = await generateChangelogWithHighlight(dummyGit, '1.0.0', 5);

      expect(result).toMatchObject({
        changelog: '',
        bumpType: null,
        prOutsideWorkspace: true,
      });
      expect(belongsToWorkspace).toHaveBeenCalledWith(['server/src/main.rs']);
      expect(dummyGit.fetch).not.toHaveBeenCalled();
    });

    it('keeps a PR outside the workspace that has an included label', async () => {
      labelConfig(['changelog: @sentry/api']);
      setup({
        currentPR: {
          number: 5,
          title: 'feat(server): Add endpoint',
          labels: ['changelog: @sentry/api'],
        },
        existingCommits: [],
      });
      mockFilter.mockResolvedValue(vi.fn(() => false));
      mockRestClient.pulls.listFiles.mockResolvedValueOnce({
        data: [{ filename: 'server/src/main.rs' }],
      });

      const result = await generateChangelogWithHighlight(dummyGit, '1.0.0', 5);

      expect(result.prOutsideWorkspace).toBeUndefined();
      expect(result.changelog).toContain('Add endpoint');
    });

    it('checks every page of changed files, including renamed paths', async () => {
      setup({
        currentPR: { number: 5, title: 'feat(py): Add client option' },
        existingCommits: [
          { hash: 'abc123', title: 'fix(py): Older fix (#4)', body: '' },
        ],
      });
      const belongsToWorkspace = vi.fn(() => true);
      mockFilter.mockResolvedValue(belongsToWorkspace);
      const firstPage = Array.from({ length: 100 }, (_, i) => ({
        filename: `docs/${i}.md`,
      }));
      mockRestClient.pulls.listFiles
        .mockResolvedValueOnce({ data: firstPage })
        .mockResolvedValueOnce({
          data: [
            {
              filename: 'clients/python/new.py',
              previous_filename: 'clients/rust/old.rs',
            },
          ],
        });

      const result = await generateChangelogWithHighlight(dummyGit, '1.0.0', 5);

      expect(mockRestClient.pulls.listFiles).toHaveBeenCalledTimes(2);
      expect(mockRestClient.pulls.listFiles).toHaveBeenLastCalledWith(
        expect.objectContaining({ pull_number: 5, page: 2 }),
      );
      expect(belongsToWorkspace).toHaveBeenCalledWith([
        ...firstPage.map(({ filename }) => filename),
        'clients/python/new.py',
        'clients/rust/old.rs',
      ]);
      expect(result.prOutsideWorkspace).toBeUndefined();
      expect(result.bumpType).toBe('minor');
      expect(result.changelog).toContain('Older fix');
      // The PR's own entry leaves out the rest of the changelog
      expect(result.prEntry).toContain('Add client option');
      expect(result.prEntry).not.toContain('Older fix');
    });
  });
});
