import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect, test } from 'vitest';

const scriptPath = join(__dirname, '../../.github/scripts/build-image.mjs');
const image = 'ghcr.io/getsentry/craft:latest';
const sourceCommit = 'a'.repeat(40);

async function loadBuildImage() {
  const module = await import(pathToFileURL(scriptPath).href);
  return module.buildImage as (
    options: { image?: string; sourceCommit?: string; fresh: boolean },
    run: (command: string, args: string[]) => number,
  ) => void;
}

function recorder(statuses: Record<string, number> = {}) {
  const calls: string[][] = [];
  const run = (command: string, args: string[]) => {
    calls.push([command, ...args]);
    return statuses[args[0]] ?? 0;
  };
  return { calls, run };
}

const buildTail = [
  '--build-arg',
  `SOURCE_COMMIT=${sourceCommit}`,
  '--build-arg',
  'BUILDKIT_INLINE_CACHE=1',
  '--tag',
  image,
  '.',
];

test('reuses the published image as a cache', async () => {
  const buildImage = await loadBuildImage();
  const { calls, run } = recorder();

  buildImage({ image, sourceCommit, fresh: false }, run);

  expect(calls).toEqual([
    ['docker', 'pull', '-q', image],
    ['docker', 'buildx', 'build', '--cache-from', image, ...buildTail],
  ]);
});

test('builds without a cache when the published image cannot be pulled', async () => {
  const buildImage = await loadBuildImage();
  const { calls, run } = recorder({ pull: 1 });

  buildImage({ image, sourceCommit, fresh: false }, run);

  expect(calls).toEqual([
    ['docker', 'pull', '-q', image],
    ['docker', 'buildx', 'build', ...buildTail],
  ]);
});

test('a fresh build pulls the base image and skips every cache', async () => {
  const buildImage = await loadBuildImage();
  const { calls, run } = recorder();

  buildImage({ image, sourceCommit, fresh: true }, run);

  expect(calls).toEqual([
    ['docker', 'buildx', 'build', '--pull', '--no-cache', ...buildTail],
  ]);
});

test('fails when the build fails', async () => {
  const buildImage = await loadBuildImage();
  const { run } = recorder({ buildx: 1 });

  expect(() => buildImage({ image, sourceCommit, fresh: true }, run)).toThrow(
    'docker buildx build exited with 1',
  );
});

test('rejects invalid input before running docker', async () => {
  const buildImage = await loadBuildImage();
  const { calls, run } = recorder();

  expect(() =>
    buildImage({ image, sourceCommit: 'main', fresh: false }, run),
  ).toThrow('Expected a full commit SHA');
  expect(() => buildImage({ sourceCommit, fresh: false }, run)).toThrow(
    'Expected an image name',
  );
  expect(calls).toEqual([]);
});

test('the CLI rejects an unknown FRESH_BUILD value', () => {
  const result = spawnSync(process.execPath, [scriptPath], {
    encoding: 'utf8',
    env: { IMAGE: image, SOURCE_COMMIT: sourceCommit, FRESH_BUILD: 'yes' },
  });

  expect(result.status).toBe(1);
  expect(result.stderr).toContain(
    'Expected FRESH_BUILD to be "true" or "false", got "yes"',
  );
});
