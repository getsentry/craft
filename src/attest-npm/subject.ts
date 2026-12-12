import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { readFile } from 'fs/promises';

import type { Subject } from '@actions/attest';

/**
 * Describes an npm tarball the way npm checks a provenance bundle against
 * it: one subject named after the package's purl, with the tarball's sha512.
 *
 * The name and version come from the tarball's own `package/package.json`,
 * so the subject matches what gets published even in monorepos.
 */
export async function npmSubject(tarball: string): Promise<Subject> {
  const manifest = execFileSync('tar', [
    '-xzOf',
    tarball,
    'package/package.json',
  ]);
  const { name, version } = JSON.parse(manifest.toString('utf8'));
  if (!name || !version) {
    throw new Error(`${tarball} has no package name or version`);
  }
  const sha512 = createHash('sha512')
    .update(await readFile(tarball))
    .digest('hex');
  return {
    name: `pkg:npm/${name.replace(/^@/, '%40')}@${version}`,
    digest: { sha512 },
  };
}
