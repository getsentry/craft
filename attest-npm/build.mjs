import { argv } from 'process';
import { fileURLToPath } from 'url';
import esbuild from 'esbuild';

// The action runs this bundle as is, so it is committed. A test checks that
// it matches what this build produces from src/attest-npm.
export const options = {
  entryPoints: ['src/attest-npm/index.ts'],
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  legalComments: 'none',
  outfile: 'attest-npm/dist/index.cjs',
};

if (argv[1] === fileURLToPath(import.meta.url)) {
  await esbuild.build(options);
}
