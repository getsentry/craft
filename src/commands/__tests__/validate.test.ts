import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../config', async importOriginal => ({
  ...(await importOriginal<typeof import('../../config')>()),
  getConfiguration: vi.fn(),
  getWorkspaceNames: vi.fn(() => []),
}));

import { getConfiguration, getWorkspaceNames } from '../../config';
import {
  findConfigProblems,
  findWorkflowProblems,
  handler,
  validateMain,
} from '../validate';

describe('findConfigProblems', () => {
  test('accepts a valid configuration', () => {
    expect(
      findConfigProblems({
        targets: [
          { name: 'npm', includeNames: '/\\.tgz$/' },
          { name: 'github' },
        ],
        requireNames: ['/^pkg-.*$/'],
      }),
    ).toEqual([]);
  });

  test('reports unknown targets', () => {
    expect(findConfigProblems({ targets: [{ name: 'nmp' }] })).toEqual([
      'Unknown target "nmp". craft publish skips it.',
    ]);
  });

  test('reports duplicate target IDs, but not distinct ones', () => {
    expect(
      findConfigProblems({
        targets: [
          { name: 'docker', id: 'a' },
          { name: 'docker', id: 'b' },
          { name: 'docker', id: 'a' },
        ],
      }),
    ).toEqual(['Duplicate target "docker[a]". Give each one a unique "id".']);
  });

  test('reports patterns that are not regex strings', () => {
    expect(
      findConfigProblems({
        targets: [{ name: 'npm', excludeNames: '*.tgz' }],
        requireNames: ['pkg'],
      }),
    ).toEqual([
      'Target "npm" excludeNames: "*.tgz" is not a /regex/ string.',
      'requireNames: "pkg" is not a /regex/ string.',
    ]);
  });
});

describe('validateMain', () => {
  test('checks every workspace when none is selected', () => {
    vi.mocked(getWorkspaceNames).mockReturnValueOnce(['a', 'b']);
    vi.mocked(getConfiguration)
      .mockReturnValueOnce({ targets: [{ name: 'github' }] })
      .mockReturnValueOnce({ targets: [{ name: 'nmp' }] });

    expect(validateMain(tmpdir())).toEqual([
      'Workspace "b": Unknown target "nmp". craft publish skips it.',
    ]);
  });
});

describe('handler', () => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  test('fails when the configuration has problems', () => {
    vi.mocked(getConfiguration).mockReturnValueOnce({
      targets: [{ name: 'nmp' }],
    });
    handler();
    expect(process.exitCode).toBe(1);
  });

  test('fails when the configuration does not load', () => {
    vi.mocked(getConfiguration).mockImplementationOnce(() => {
      throw new Error('Cannot parse configuration file');
    });
    handler();
    expect(process.exitCode).toBe(1);
  });

  test('passes a valid configuration', () => {
    vi.mocked(getConfiguration).mockReturnValueOnce({
      targets: [{ name: 'github' }],
    });
    handler();
    expect(process.exitCode).toBeUndefined();
  });
});

describe('findWorkflowProblems', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'craft-validate-'));
    mkdirSync(join(rootDir, '.github/workflows'), { recursive: true });
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  const write = (file: string, content: string) =>
    writeFileSync(join(rootDir, '.github/workflows', file), content);

  test('accepts the workflows from the docs and ignores other workflows', () => {
    write(
      'changelog-preview.yml',
      `on:
  pull_request_target:
permissions:
  contents: read
  pull-requests: write
  statuses: write
jobs:
  changelog-preview:
    uses: getsentry/craft/.github/workflows/changelog-preview.yml@v3
`,
    );
    write(
      'release.yml',
      `on: workflow_dispatch
jobs:
  release:
    permissions:
      contents: write
    uses: getsentry/craft/.github/workflows/release.yml@v3
`,
    );
    write('ci.yml', 'on: push\npermissions: {}\njobs: {}\n');

    expect(findWorkflowProblems(rootDir)).toEqual([]);
  });

  test('accepts permissions left to the repository default', () => {
    write(
      'release.yml',
      `on: workflow_dispatch
jobs:
  release:
    uses: getsentry/craft/.github/workflows/release.yml@v3
`,
    );

    expect(findWorkflowProblems(rootDir)).toEqual([]);
  });

  test('reports a changelog preview on pull_request without permissions', () => {
    write(
      'preview.yml',
      `on: [pull_request]
permissions:
  contents: read
  pull-requests: write
jobs:
  preview:
    uses: getsentry/craft/.github/workflows/changelog-preview.yml@v3
`,
    );

    expect(findWorkflowProblems(rootDir)).toEqual([
      '.github/workflows/preview.yml: job "preview" runs on pull_request, which cannot comment on pull requests from forks. Use pull_request_target.',
      '.github/workflows/preview.yml: job "preview" must grant "statuses: write".',
    ]);
  });

  test('reports a release without contents: write', () => {
    write(
      'release.yml',
      `on: workflow_dispatch
permissions: read-all
jobs:
  release:
    uses: getsentry/craft/.github/workflows/release.yml@v3
`,
    );

    expect(findWorkflowProblems(rootDir)).toEqual([
      '.github/workflows/release.yml: job "release" must grant "contents: write".',
    ]);
  });

  test('reports a shallow checkout before the Craft action', () => {
    write(
      'release.yml',
      `on: workflow_dispatch
jobs:
  release:
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - uses: actions/checkout@v6
      - uses: getsentry/craft@v3
`,
    );

    expect(findWorkflowProblems(rootDir)).toEqual([
      '.github/workflows/release.yml: job "release" must check out with "fetch-depth: 0", so Craft sees the tags and history.',
    ]);
  });

  test('reports a Craft workflow that is not valid YAML', () => {
    write('release.yml', 'uses: getsentry/craft@v3\n  bad: [\n');

    expect(findWorkflowProblems(rootDir)).toEqual([
      '.github/workflows/release.yml is not valid YAML.',
    ]);
  });
});
