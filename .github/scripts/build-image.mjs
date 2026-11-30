#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SHA = /^[0-9a-f]{40}$/;

function runCommand(command, args) {
  console.log(`+ ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, { stdio: 'inherit' });
  if (result.error) {
    throw result.error;
  }
  return result.status;
}

/**
 * Builds the Craft image.
 *
 * Regular builds reuse the layers of the previously published image. A fresh
 * build pulls the base image again and ignores every cached layer, so the
 * system packages and toolchains pick up their security updates.
 */
export function buildImage({ image, sourceCommit, fresh }, run = runCommand) {
  if (!image) {
    throw new Error('Expected an image name');
  }
  if (!SHA.test(sourceCommit ?? '')) {
    throw new Error(`Expected a full commit SHA, got "${sourceCommit}"`);
  }

  const args = ['buildx', 'build'];
  if (fresh) {
    args.push('--pull', '--no-cache');
  } else if (run('docker', ['pull', '-q', image]) === 0) {
    args.push('--cache-from', image);
  }
  args.push(
    '--build-arg',
    `SOURCE_COMMIT=${sourceCommit}`,
    '--build-arg',
    'BUILDKIT_INLINE_CACHE=1',
    '--tag',
    image,
    '.',
  );

  const status = run('docker', args);
  if (status !== 0) {
    throw new Error(`docker buildx build exited with ${status}`);
  }
}

function parseFresh(value) {
  if (value === 'true') return true;
  if (value === 'false' || value === undefined || value === '') return false;
  throw new Error(
    `Expected FRESH_BUILD to be "true" or "false", got "${value}"`,
  );
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  try {
    buildImage({
      image: process.env.IMAGE,
      sourceCommit: process.env.SOURCE_COMMIT,
      fresh: parseFresh(process.env.FRESH_BUILD),
    });
  } catch (error) {
    console.error(`Unable to build the Craft image: ${error.message}`);
    process.exitCode = 1;
  }
}
