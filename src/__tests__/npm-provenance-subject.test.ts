import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, test } from 'vitest';

const scriptPath = join(
  __dirname,
  '../../.github/scripts/npm-provenance-subject.mjs',
);

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'craft-npm-provenance-'));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function describeSubject() {
  return spawnSync(process.execPath, [scriptPath, 'package.json', '.'], {
    cwd: directory,
    encoding: 'utf8',
    env: { ...process.env, GITHUB_OUTPUT: join(directory, 'output') },
  });
}

test('writes the purl and sha512 digest of the packed tarball', async () => {
  await writeFile(
    join(directory, 'package.json'),
    JSON.stringify({ name: '@sentry/craft', version: '3.18.0' }),
  );
  const tarball = Buffer.from('tarball');
  await writeFile(join(directory, 'sentry-craft-3.18.0.tgz'), tarball);

  const result = describeSubject();

  expect(result.status).toBe(0);
  const digest = createHash('sha512').update(tarball).digest('hex');
  expect(await readFile(join(directory, 'output'), 'utf8')).toBe(
    'tarball=sentry-craft-3.18.0.tgz\n' +
      'name=pkg:npm/%40sentry/craft@3.18.0\n' +
      `digest=sha512:${digest}\n`,
  );
});

test('fails when the tarball for the package version is missing', async () => {
  await writeFile(
    join(directory, 'package.json'),
    JSON.stringify({ name: '@sentry/craft', version: '3.18.0' }),
  );
  await writeFile(join(directory, 'sentry-craft-3.17.0.tgz'), 'old');

  const result = describeSubject();

  expect(result.status).toBe(1);
  expect(result.stderr).toContain('sentry-craft-3.18.0.tgz');
});
