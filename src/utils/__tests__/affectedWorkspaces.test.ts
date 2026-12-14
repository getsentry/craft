import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getActiveWorkspace, setActiveWorkspace } from '../../config';
import { getAffectedWorkspaces } from '../affectedWorkspaces';
import { createGitClient } from '../git';

vi.mock('../../logger');

describe('getAffectedWorkspaces', () => {
  let dir: string;
  let previousDirectory: string;
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    }).trim();
  const commit = (files: Record<string, string>) => {
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(join(dir, file, '..'), { recursive: true });
      writeFileSync(join(dir, file), content);
      git('add', '--', file);
    }
    git('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'change');
    return git('rev-parse', 'HEAD');
  };
  const affectedBy = (files: Record<string, string>) => {
    const base = git('rev-parse', 'HEAD');
    commit(files);
    return getAffectedWorkspaces(createGitClient(dir), base, 'HEAD');
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'craft-affected-workspaces-'));
    previousDirectory = process.cwd();
    git('init', '--quiet');
    git('config', 'user.name', 'Craft Test');
    git('config', 'user.email', 'craft-test@example.com');
    process.chdir(dir);
    // `cli` depends on the unreleased `core`, which depends on `logger`.
    // `mcp` stands alone.
    commit({
      '.craft.yml': [
        'minVersion: 2.29.0',
        'workspaces:',
        '  packages/cli:',
        '    changelog:',
        '      includePaths: [apps/docs]',
        '  packages/logger: {}',
        '  packages/mcp:',
        '    changelog:',
        '      unownedPaths: exclude',
        '',
      ].join('\n'),
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n  - apps/*\n',
      'packages/cli/package.json':
        '{"name":"cli","dependencies":{"core":"workspace:*"}}',
      'packages/core/package.json':
        '{"name":"core","private":true,"devDependencies":{"logger":"workspace:*"}}',
      'packages/logger/package.json': '{"name":"logger"}',
      'packages/mcp/package.json': '{"name":"mcp"}',
      'apps/docs/package.json': '{"name":"docs","private":true}',
    });
  });

  afterEach(() => {
    setActiveWorkspace(undefined);
    process.chdir(previousDirectory);
    rmSync(dir, { recursive: true, force: true });
  });

  it('lists a workspace whose own files change', async () => {
    expect(await affectedBy({ 'packages/mcp/index.ts': 'mcp' })).toEqual([
      'packages/mcp',
    ]);
  });

  it('lists workspaces that depend on a changed package, through other packages', async () => {
    expect(await affectedBy({ 'packages/logger/index.ts': 'log' })).toEqual([
      'packages/cli',
      'packages/logger',
    ]);
    expect(await affectedBy({ 'packages/core/index.ts': 'core' })).toEqual([
      'packages/cli',
    ]);
  });

  it('follows changelog includePaths and unownedPaths', async () => {
    expect(await affectedBy({ 'apps/docs/index.md': 'docs' })).toEqual([
      'packages/cli',
    ]);
    expect(await affectedBy({ 'pnpm-lock.yaml': 'lock' })).toEqual([
      'packages/cli',
      'packages/logger',
    ]);
  });

  it('counts a moved file at both its old and new path', async () => {
    commit({ 'packages/mcp/util.ts': 'util' });
    const base = git('rev-parse', 'HEAD');
    git('mv', 'packages/mcp/util.ts', 'packages/logger/util.ts');
    git('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'move');

    expect(
      await getAffectedWorkspaces(createGitClient(dir), base, 'HEAD'),
    ).toEqual(['packages/cli', 'packages/logger', 'packages/mcp']);
  });

  it('lists nothing when no workspace is affected', async () => {
    commit({ 'packages/mcp/index.ts': 'mcp' });
    expect(
      await getAffectedWorkspaces(createGitClient(dir), 'HEAD', 'HEAD'),
    ).toEqual([]);
  });

  it('lists every workspace without a known base commit', async () => {
    const all = ['packages/cli', 'packages/logger', 'packages/mcp'];
    expect(
      await getAffectedWorkspaces(createGitClient(dir), '', 'HEAD'),
    ).toEqual(all);
    expect(
      await getAffectedWorkspaces(
        createGitClient(dir),
        '1234567890123456789012345678901234567890',
        'HEAD',
      ),
    ).toEqual(all);
  });

  it('leaves no workspace selected', async () => {
    await affectedBy({ 'packages/mcp/index.ts': 'mcp' });
    expect(getActiveWorkspace()).toBeUndefined();
  });
});
