import { writeFile } from 'fs/promises';

import { attestProvenance } from '@actions/attest';
import * as core from '@actions/core';
import { glob } from 'glob';

import { npmSubject } from './subject';

/**
 * Entry point of the `attest-npm` action: signs each matching npm tarball
 * and writes its Sigstore bundle to `<tarball>.sigstore`, which Craft's npm
 * target passes to `npm publish --provenance-file`.
 */
async function main(): Promise<void> {
  const patterns = core.getMultilineInput('tarballs', { required: true });
  const token = core.getInput('github-token', { required: true });
  const tarballs = (await glob(patterns, { nodir: true })).sort();
  if (tarballs.length === 0) {
    throw new Error(`No tarballs match ${patterns.join(', ')}`);
  }

  // npm accepts a bundle only when it has exactly one subject, so each
  // tarball gets its own attestation.
  for (const tarball of tarballs) {
    const subject = await npmSubject(tarball);
    const { bundle } = await attestProvenance({ subjects: [subject], token });
    await writeFile(`${tarball}.sigstore`, JSON.stringify(bundle));
    core.info(`Attested ${subject.name}: ${tarball}.sigstore`);
  }
}

main().catch(error => core.setFailed(error));
