import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import esbuild from 'esbuild';
import { expect, test } from 'vitest';

// @ts-expect-error -- plain ESM build script without type declarations
import { options } from '../../../attest-npm/build.mjs';

const root = join(__dirname, '../../..');

test('the committed action bundle matches its source', async () => {
  const result = await esbuild.build({
    ...options,
    absWorkingDir: root,
    write: false,
  });

  expect(
    result.outputFiles?.[0].text,
    'Run `pnpm build:attest-npm` and commit attest-npm/dist',
  ).toBe(await readFile(join(root, options.outfile), 'utf8'));
});
