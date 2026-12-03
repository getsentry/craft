#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function gzip(file) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('gzip', ['-n', '-9', '-k', file], { stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolvePromise();
      } else {
        reject(
          new Error(`gzip ${file} exited with ${signal ?? `status ${code}`}`),
        );
      }
    });
  });
}

/**
 * Writes `<file>.gz` next to each standalone binary, compressing all of them
 * at once. The archives are byte-identical to running `gzip -n -9 -k` on each
 * file in turn, and the promise rejects if any of them fails.
 */
export async function compressNative(files) {
  if (files.length === 0) {
    throw new Error('Expected at least one file to compress');
  }
  const results = await Promise.allSettled(files.map(gzip));
  const errors = results
    .filter(result => result.status === 'rejected')
    .map(result => result.reason.message);
  if (errors.length > 0) {
    throw new Error(errors.join('\n'));
  }
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  try {
    await compressNative(process.argv.slice(2));
  } catch (error) {
    console.error(`Unable to compress the standalone files: ${error.message}`);
    process.exitCode = 1;
  }
}
