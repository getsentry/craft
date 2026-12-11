#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Describes the attestation subject that npm checks a provenance bundle
 * against: the package's purl and the sha512 digest of its tarball, which
 * `pnpm pack` names `<name without @, / as ->-<version>.tgz`.
 */
export async function npmProvenanceSubject(packageJsonPath, tarballDir) {
  const { name, version } = JSON.parse(await readFile(packageJsonPath, 'utf8'));
  if (!name || !version) {
    throw new Error(`${packageJsonPath} has no name or version`);
  }
  const tarball = `${name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`;
  const digest = createHash('sha512')
    .update(await readFile(join(tarballDir, tarball)))
    .digest('hex');
  return {
    tarball,
    name: `pkg:npm/${name.replace(/^@/, '%40')}@${version}`,
    digest: `sha512:${digest}`,
  };
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  try {
    const [packageJsonPath, tarballDir] = process.argv.slice(2);
    const subject = await npmProvenanceSubject(packageJsonPath, tarballDir);
    const lines = Object.entries(subject).map(
      ([key, value]) => `${key}=${value}\n`,
    );
    await appendFile(process.env.GITHUB_OUTPUT, lines.join(''));
  } catch (error) {
    console.error(
      `Unable to describe the npm provenance subject: ${error.message}`,
    );
    process.exitCode = 1;
  }
}
