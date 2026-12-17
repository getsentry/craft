import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { load } from 'js-yaml';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../config', async importOriginal => ({
  ...(await importOriginal<typeof import('../../config')>()),
  getGitHubConfigFromGit: vi.fn(async () => ({ owner: 'o', repo: 'r' })),
}));

vi.mock('../../utils/helpers', async importOriginal => ({
  ...(await importOriginal<typeof import('../../utils/helpers')>()),
  promptConfirmation: vi.fn(async () => undefined),
}));

vi.mock('../../utils/version', async importOriginal => ({
  ...(await importOriginal<typeof import('../../utils/version')>()),
  getPackageVersion: () => '3.21.0 (abc1234)',
}));

import { validateConfiguration } from '../../config';
import { getTargetByName } from '../../targets';
import { describeCredentials, initMain, renderCraftConfig } from '../init';

describe('renderCraftConfig', () => {
  test('pins the running minor', () => {
    const config = load(
      renderCraftConfig([{ name: 'npm' }, { name: 'github' }]),
    );
    expect(config).toEqual({
      minVersion: '3.21.0',
      changelog: { policy: 'auto' },
      targets: [{ name: 'npm' }, { name: 'github' }],
    });
    expect(() => validateConfiguration(config as any)).not.toThrow();
  });
});

describe('describeCredentials', () => {
  test('lists the credentials each target declares, once per target', () => {
    expect(
      describeCredentials([
        { name: 'crates' },
        { name: 'github' },
        { name: 'github', id: 'second' },
      ]),
    ).toBe(
      [
        '  crates (https://craft.sentry.dev/targets/crates/):',
        '    CRATES_IO_TOKEN: crates.io API token',
        '  github (https://craft.sentry.dev/targets/github/):',
        '    GITHUB_TOKEN: Token that can push tags and create releases',
      ].join('\n'),
    );
  });

  test.each(['npm', 'pypi', 'crates', 'gem', 'pub-dev', 'hex', 'docker'])(
    'the %s target, which init can propose, declares credentials',
    name => {
      expect(getTargetByName(name)?.credentials.length).toBeGreaterThan(0);
    },
  );
});

describe('initMain', () => {
  let rootDir: string;
  const read = (file: string) => readFileSync(join(rootDir, file), 'utf-8');

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'craft-init-'));
    writeFileSync(join(rootDir, 'package.json'), '{"name": "pkg"}');
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  test('writes the config and both workflows', async () => {
    await initMain({}, rootDir);

    expect(load(read('.craft.yml'))).toMatchObject({
      targets: [{ name: 'npm' }, { name: 'github' }],
    });
    const release = load(read('.github/workflows/release.yml')) as any;
    expect(release.jobs.release.uses).toBe(
      'getsentry/craft/.github/workflows/release.yml@v3',
    );
    const preview = load(
      read('.github/workflows/changelog-preview.yml'),
    ) as any;
    expect(preview.jobs['changelog-preview']).toEqual({
      uses: 'getsentry/craft/.github/workflows/changelog-preview.yml@v3',
    });
  });

  test('refuses to overwrite an existing config without --force', async () => {
    writeFileSync(join(rootDir, '.craft.yml'), 'targets: []\n');

    await expect(initMain({}, rootDir)).rejects.toThrow('already exists');
    expect(read('.craft.yml')).toBe('targets: []\n');

    await initMain({ force: true }, rootDir);
    expect(read('.craft.yml')).toContain('name: npm');
  });

  test('keeps existing workflows without --force', async () => {
    mkdirSync(join(rootDir, '.github/workflows'), { recursive: true });
    writeFileSync(join(rootDir, '.github/workflows/release.yml'), 'custom\n');

    await initMain({}, rootDir);

    expect(read('.github/workflows/release.yml')).toBe('custom\n');
    expect(read('.github/workflows/changelog-preview.yml')).toContain(
      'changelog-preview.yml@v3',
    );
  });

  test('writes only the config with --skip-workflows', async () => {
    await initMain({ skipWorkflows: true }, rootDir);

    expect(read('.craft.yml')).toContain('name: npm');
    expect(() => read('.github/workflows/release.yml')).toThrow();
  });
});
