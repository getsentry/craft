import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, test } from 'vitest';

import { npmSubject } from '../subject';

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'craft-attest-npm-'));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

/** Packs `manifest` the way `npm pack` does, under `package/`. */
async function pack(manifest: object): Promise<string> {
  await mkdir(join(directory, 'package'));
  await writeFile(
    join(directory, 'package', 'package.json'),
    JSON.stringify(manifest),
  );
  await writeFile(join(directory, 'package', 'index.js'), '');
  const tarball = join(directory, 'package.tgz');
  execFileSync('tar', ['-czf', tarball, '-C', directory, 'package']);
  return tarball;
}

test('names a scoped package by its purl with the tarball sha512', async () => {
  const tarball = await pack({ name: '@sentry/craft', version: '3.18.0' });

  expect(await npmSubject(tarball)).toEqual({
    name: 'pkg:npm/%40sentry/craft@3.18.0',
    digest: {
      sha512: createHash('sha512')
        .update(await readFile(tarball))
        .digest('hex'),
    },
  });
});

test('names an unscoped package', async () => {
  const tarball = await pack({ name: 'sentry', version: '1.0.0-beta.1' });

  expect((await npmSubject(tarball)).name).toBe('pkg:npm/sentry@1.0.0-beta.1');
});

test('rejects a tarball whose manifest has no version', async () => {
  const tarball = await pack({ name: 'sentry' });

  await expect(npmSubject(tarball)).rejects.toThrow(
    'has no package name or version',
  );
});
