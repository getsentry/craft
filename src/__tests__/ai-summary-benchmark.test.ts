import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect, test } from 'vitest';

const scriptPath = join(
  __dirname,
  '../../.github/scripts/ai-summary-benchmark.mjs',
);
const load = async () => import(pathToFileURL(scriptPath).href);

const chat = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  model_picker_enabled: true,
  capabilities: { type: 'chat' },
  supported_endpoints: ['/responses', '/chat/completions'],
  billing: { multiplier: 0 },
  ...extra,
});

test('selects reachable, affordable picker models and runs baselines on both builds', async () => {
  const { selectModels } = await load();
  const matrix = selectModels(
    [
      chat('gpt-5.4-nano'),
      chat('claude-haiku', { supported_endpoints: ['/chat/completions'] }),
      chat('expensive', { billing: { multiplier: 3 } }),
      chat('disabled', { policy: { state: 'disabled' } }),
      chat('embedding', { capabilities: { type: 'embeddings' } }),
      chat('no-endpoint', { supported_endpoints: ['/v1/messages'] }),
      chat('legacy', { model_picker_enabled: false }),
      chat('gpt-5.6-luna-utility', { model_picker_enabled: false }),
      chat('gpt-5.4-nano'),
    ],
    { maxMultiplier: 1 },
  );
  expect(matrix.include).toEqual([
    {
      model: 'gpt-5.4-nano',
      endpoint: 'https://api.githubcopilot.com/responses',
      variant: 'head',
    },
    {
      model: 'gpt-5.4-nano',
      endpoint: 'https://api.githubcopilot.com/responses',
      variant: 'base',
    },
    {
      model: 'claude-haiku',
      endpoint: 'https://api.githubcopilot.com/chat/completions',
      variant: 'head',
    },
    {
      model: 'gpt-5.6-luna-utility',
      endpoint: 'https://api.githubcopilot.com/responses',
      variant: 'head',
    },
    {
      model: 'gpt-5.6-luna-utility',
      endpoint: 'https://api.githubcopilot.com/responses',
      variant: 'base',
    },
  ]);
});

test('filters models by ID and fails when none match', async () => {
  const { selectModels } = await load();
  expect(
    selectModels([chat('gpt-a'), chat('claude-b')], {
      maxMultiplier: 1,
      filter: '^claude',
    }).include.map((entry: { model: string }) => entry.model),
  ).toEqual(['claude-b']);
  expect(() =>
    selectModels([chat('gpt-a')], { maxMultiplier: 1, filter: 'nothing' }),
  ).toThrow('No Copilot models matched');
});

test('reads model calls, failures and generated prose from a Craft run', async () => {
  const { parseRun } = await load();
  const changelog = [
    'The CLI gains login and logout.',
    '### New Features',
    'Authentication commands are new.',
    '- Add login command\n- Add logout command',
  ].join('\n\n');
  const ok = parseRun({
    stdout: JSON.stringify({ changelog }),
    stderr: [
      '[debug] AI scope summary request 1 (2 nodes) took 1200ms.',
      '[debug] AI release summary request 2 (1 nodes, repair) took 900ms.',
    ].join('\n'),
    seconds: 3,
  });
  expect(ok).toMatchObject({
    ok: true,
    requests: 2,
    prose: [
      'The CLI gains login and logout.',
      'Authentication commands are new.',
    ],
  });

  const failed = parseRun({
    stdout: JSON.stringify({ changelog: '- Add login command' }),
    stderr:
      '[debug] AI scope summary request 1 (1 nodes) took 10ms.\n[warn] AI changelog summary failed; keeping original entries. (stage=scope; reason=http; HTTP 400)',
    seconds: 1,
  });
  expect(failed).toMatchObject({
    ok: false,
    failure: 'stage=scope; reason=http; HTTP 400',
    prose: [],
  });

  expect(
    parseRun({ stdout: '', stderr: 'craft crashed', seconds: 0 }),
  ).toMatchObject({ ok: false, failure: 'no model calls' });
});

test('renders a table row per run and prose only for kept summaries', async () => {
  const { renderReport, FIXTURES } = await load();
  const [first, second] = FIXTURES.map(
    (fixture: { name: string }) => fixture.name,
  );
  const report = renderReport([
    {
      fixture: first,
      model: 'm',
      variant: 'head',
      ok: true,
      seconds: 12,
      requests: 4,
      prose: ['Summary | with pipe.'],
    },
    {
      fixture: second,
      model: 'm',
      variant: 'head',
      ok: false,
      failure: 'stage=release; reason=response-words \\ |',
      seconds: 5,
      requests: 2,
      prose: [],
    },
  ]);
  expect(report).toContain(
    `| m (head) | ✅ 12s, 4 calls | ❌ stage=release; reason=response-words \\\\ \\| (5s) | not run |`,
  );
  expect(report).toContain('> Summary | with pipe.');
  expect(report.match(/<details>/g)).toHaveLength(1);
});
