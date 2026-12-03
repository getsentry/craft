import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, test } from 'vitest';

const scriptPath = join(__dirname, '../../.github/scripts/compress-native.mjs');

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'craft-compress-native-'));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function compress(...files: string[]) {
  return spawnSync(process.execPath, [scriptPath, ...files], {
    cwd: directory,
    encoding: 'utf8',
  });
}

test('writes the same archives as gzip -n -9 -k and keeps the inputs', async () => {
  const files = ['craft-linux-x64', 'craft-win-x64.exe'];
  for (const [index, file] of files.entries()) {
    await writeFile(join(directory, file), `binary ${index}\n`.repeat(10_000));
  }

  const result = compress(...files);

  expect(result.status).toBe(0);
  for (const file of files) {
    const input = await readFile(join(directory, file));
    const expected = execFileSync('gzip', ['-n', '-9', '-c'], { input });
    expect(await readFile(join(directory, `${file}.gz`))).toEqual(expected);
  }
});

test('fails when any file cannot be compressed', async () => {
  await writeFile(join(directory, 'craft-linux-x64'), 'binary');

  const result = compress('craft-linux-x64', 'craft-missing');

  expect(result.status).toBe(1);
  expect(result.stderr).toContain('gzip craft-missing exited with status 1');
});

test('fails when no files are given', () => {
  const result = compress();

  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Expected at least one file to compress');
});
