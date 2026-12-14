#!/usr/bin/env node
// Benchmarks AI changelog summaries across Copilot models on real releases.
//
//   models  Writes the job matrix of models to benchmark to $GITHUB_OUTPUT.
//   run     Runs every fixture with one model and one Craft build.
//   report  Writes a comparison table and the generated prose to
//           $GITHUB_STEP_SUMMARY.
import { execFile } from 'node:child_process';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';

const execFileAsync = promisify(execFile);

const COPILOT = 'https://api.githubcopilot.com';
const COPILOT_HEADERS = { 'Copilot-Integration-Id': 'copilot-developer-cli' };

/**
 * Real releases from repositories that configure `aiSummary`. Each run uses
 * that repository's own levels, `minItems`, timeout and style, so only the
 * model and the Craft build change between runs.
 */
export const FIXTURES = [
  {
    name: 'toolkit cli@4.0.0 (major)',
    repo: 'getsentry/toolkit',
    workspace: 'packages/cli',
    since: 'cli@0.51.0',
    until: 'cli@4.0.0',
  },
  {
    name: 'toolkit cli@4.8.0 (minor)',
    repo: 'getsentry/toolkit',
    workspace: 'packages/cli',
    since: 'cli@4.7.0',
    until: 'cli@4.8.0',
  },
  {
    name: 'craft 3.15.0',
    repo: 'getsentry/craft',
    since: '3.14.0',
    until: '3.15.0',
  },
];

/** Models in today's configurations; these also run against the base build. */
export const BASELINE_MODELS = ['gpt-5.4-nano', 'gpt-5.6-luna-utility'];

/**
 * Picks the chat models to benchmark from Copilot's model list: enabled,
 * offered in the model picker (or a baseline), reachable through an endpoint
 * Craft speaks, and at most `maxMultiplier` premium requests per call.
 * Baseline models also run on the base build.
 */
export function selectModels(models, { maxMultiplier, filter }) {
  const pattern = filter ? new RegExp(filter, 'i') : undefined;
  const include = [];
  const seen = new Set();
  for (const model of models) {
    const endpoints = model.supported_endpoints ?? ['/chat/completions'];
    const endpoint = endpoints.includes('/responses')
      ? '/responses'
      : endpoints.includes('/chat/completions')
        ? '/chat/completions'
        : undefined;
    const multiplier = model.billing?.multiplier ?? 0;
    if (
      seen.has(model.id) ||
      model.capabilities?.type !== 'chat' ||
      model.policy?.state === 'disabled' ||
      (model.model_picker_enabled === false &&
        !BASELINE_MODELS.includes(model.id)) ||
      !endpoint ||
      multiplier > maxMultiplier ||
      (pattern && !pattern.test(model.id))
    )
      continue;
    seen.add(model.id);
    const entry = { model: model.id, endpoint: `${COPILOT}${endpoint}` };
    include.push({ ...entry, variant: 'head' });
    if (BASELINE_MODELS.includes(model.id))
      include.push({ ...entry, variant: 'base' });
  }
  if (!include.length) throw new Error('No Copilot models matched');
  return { include };
}

async function listModels(token) {
  const response = await fetch(`${COPILOT}/models`, {
    headers: { Authorization: `Bearer ${token}`, ...COPILOT_HEADERS },
  });
  if (!response.ok)
    throw new Error(`Copilot model list failed with HTTP ${response.status}`);
  const { data } = await response.json();
  return data;
}

const FAILURE =
  /AI changelog summary failed; keeping original entries\. \(([^)]*)\)/;
const REQUEST =
  /AI (?:scope|category|release) summary request \d+ .*took (\d+)ms/g;

/** Reads one `craft changelog --format json --log-level Debug` run. */
export function parseRun({ stdout, stderr, seconds }) {
  const changelog = stdout ? JSON.parse(stdout).changelog : '';
  const requests = [...stderr.matchAll(REQUEST)].length;
  const failure = stderr.match(FAILURE)?.[1];
  return {
    ok: !failure && requests > 0,
    failure: failure ?? (requests ? undefined : 'no model calls'),
    seconds,
    requests,
    prose: summaryProse(changelog),
    changelog,
  };
}

/**
 * Returns the generated paragraphs of a changelog: everything that is not a
 * heading or one of the original entries.
 */
export function summaryProse(changelog) {
  return changelog
    .split(/\n{2,}/)
    .map(block => block.trim())
    .filter(block => block && !/^(?:#|[-*] |<)/.test(block))
    .map(block => block.split('\n')[0]);
}

async function checkout(repo, root) {
  const directory = join(root, repo.replace('/', '__'));
  await execFileAsync('git', [
    'clone',
    '--quiet',
    '--filter=blob:none',
    `https://github.com/${repo}.git`,
    directory,
  ]);
  return directory;
}

const RATE_LIMIT_ATTEMPTS = 4;
const RATE_LIMIT_WAIT = 90_000;

async function runCraft(craft, args, cwd) {
  const started = Date.now();
  let output;
  try {
    output = await execFileAsync(craft, args, {
      cwd,
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    output = { stdout: '', stderr: `${error.stderr ?? ''}\n${error.message}` };
  }
  const seconds = Math.round((Date.now() - started) / 1000);
  return parseRun({ ...output, seconds });
}

async function runFixtures({ craft, model, endpoint, variant, outDir }) {
  const root = await mkdtemp(join(tmpdir(), 'ai-summary-benchmark-'));
  await mkdir(outDir, { recursive: true });
  const checkouts = new Map();
  const results = [];
  for (const fixture of FIXTURES) {
    if (!checkouts.has(fixture.repo))
      checkouts.set(fixture.repo, await checkout(fixture.repo, root));
    const args = [
      'changelog',
      '--since',
      fixture.since,
      '--until',
      fixture.until,
      '--format',
      'json',
      '--log-level',
      'Debug',
      '--ai-model',
      model,
      '--ai-endpoint',
      endpoint,
      ...(fixture.workspace ? ['--workspace', fixture.workspace] : []),
    ];
    let result;
    // Copilot rate-limits bursts from one token. Craft never retries, so wait
    // and rerun the fixture instead of scoring the limit as a model failure.
    for (let attempt = 1; attempt <= RATE_LIMIT_ATTEMPTS; attempt++) {
      result = await runCraft(craft, args, checkouts.get(fixture.repo));
      console.log(
        `${fixture.name}: ${result.ok ? 'ok' : `failed (${result.failure})`}, ${result.requests} requests, ${result.seconds}s`,
      );
      if (!result.failure?.includes('HTTP 429')) break;
      if (attempt < RATE_LIMIT_ATTEMPTS) await sleep(RATE_LIMIT_WAIT * attempt);
    }
    results.push({ fixture: fixture.name, model, variant, ...result });
  }
  const file = join(
    outDir,
    `${variant}-${model}.json`.replace(/[^\w.@-]/g, '_'),
  );
  await writeFile(file, JSON.stringify(results, null, 2));
}

const escapeCell = text => text.replace(/[\\|]/g, '\\$&').replace(/\n/g, ' ');

/** Renders all runs as one table plus the generated prose per fixture. */
export function renderReport(results) {
  const runs = [
    ...new Map(
      results.map(result => [
        `${result.model} (${result.variant})`,
        { model: result.model, variant: result.variant },
      ]),
    ),
  ].sort(([a], [b]) => a.localeCompare(b));
  const fixtures = FIXTURES.map(fixture => fixture.name);
  const find = (run, fixture) =>
    results.find(
      result =>
        result.model === run.model &&
        result.variant === run.variant &&
        result.fixture === fixture,
    );
  const lines = [
    '## AI summary benchmark',
    '',
    '`head` is this branch and `base` is the branch it targets. Each cell shows whether the summary was kept, the wall time, and the number of model calls.',
    '',
    `| Model | ${fixtures.join(' | ')} |`,
    `| --- | ${fixtures.map(() => '---').join(' | ')} |`,
  ];
  for (const [label, run] of runs) {
    const cells = fixtures.map(fixture => {
      const result = find(run, fixture);
      if (!result) return 'not run';
      return result.ok
        ? `✅ ${result.seconds}s, ${result.requests} calls`
        : `❌ ${escapeCell(result.failure)} (${result.seconds}s)`;
    });
    lines.push(`| ${escapeCell(label)} | ${cells.join(' | ')} |`);
  }
  for (const fixture of fixtures) {
    lines.push('', `### ${fixture}`);
    for (const [label, run] of runs) {
      const result = find(run, fixture);
      if (!result?.ok) continue;
      lines.push(
        '',
        `<details><summary>${label}</summary>`,
        '',
        ...result.prose.map(paragraph => `> ${paragraph}\n>`),
        '',
        '</details>',
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

async function readResults(directory) {
  const files = (await readdir(directory, { recursive: true })).filter(file =>
    file.endsWith('.json'),
  );
  const batches = await Promise.all(
    files.map(async file =>
      JSON.parse(await readFile(join(directory, file), 'utf8')),
    ),
  );
  return batches.flat();
}

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Expected ${name} to be set`);
  return value;
}

async function main(command) {
  if (command === 'models') {
    const models = await listModels(required('GITHUB_TOKEN'));
    for (const model of models)
      console.log(
        [
          model.id,
          model.capabilities?.type,
          `x${model.billing?.multiplier ?? 0}`,
          model.model_picker_enabled ? 'picker' : 'hidden',
          model.policy?.state ?? 'no policy',
          (model.supported_endpoints ?? []).join(','),
        ].join('  '),
      );
    const matrix = selectModels(models, {
      maxMultiplier: Number(process.env.MAX_MULTIPLIER || '1'),
      filter: process.env.MODEL_FILTER,
    });
    console.log(JSON.stringify(matrix, null, 2));
    await appendFile(
      required('GITHUB_OUTPUT'),
      `matrix=${JSON.stringify(matrix)}\n`,
    );
  } else if (command === 'run') {
    await runFixtures({
      craft: resolve(required('CRAFT')),
      model: required('MODEL'),
      endpoint: required('ENDPOINT'),
      variant: required('VARIANT'),
      outDir: resolve(required('OUT_DIR')),
    });
  } else if (command === 'report') {
    const results = await readResults(required('RESULTS_DIR'));
    await appendFile(required('GITHUB_STEP_SUMMARY'), renderReport(results));
  } else {
    throw new Error(`Unknown command "${command}"`);
  }
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  main(process.argv[2]).catch(error => {
    console.error(`AI summary benchmark failed: ${error.message}`);
    process.exitCode = 1;
  });
}
