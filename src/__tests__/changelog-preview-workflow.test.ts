import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { load } from 'js-yaml';
import { expect, test, vi } from 'vitest';

const workflow = load(
  readFileSync(
    join(__dirname, '../../.github/workflows/changelog-preview.yml'),
    'utf8',
  ),
) as {
  jobs: {
    preview: {
      steps: {
        name?: string;
        uses?: string;
        run?: string;
        env?: Record<string, string>;
        with?: Record<string, unknown>;
      }[];
    };
  };
};

test('checks out only the base branch', () => {
  const checkouts = workflow.jobs.preview.steps.filter(step =>
    step.uses?.startsWith('actions/checkout@'),
  );
  expect(checkouts.map(step => step.with?.ref)).toEqual([
    '${{ github.event.pull_request.base.ref }}',
  ]);
});

const applyConfig = workflow.jobs.preview.steps.find(
  step => step.name === "Apply the PR's Craft config",
)!;

/** Runs the step in a base checkout, against PR files keyed by `ref:path` */
async function runApplyConfig(options: {
  base: Record<string, string>;
  pr: Record<string, string>;
  mergeSha?: string;
  workingDirectory?: string;
  errorStatus?: number;
}) {
  const directory = mkdtempSync(join(tmpdir(), 'craft-preview-config-'));
  const cwd = process.cwd();
  const respond = async (data: unknown) => {
    if (data === undefined) {
      throw Object.assign(new Error('Request failed'), {
        status: options.errorStatus ?? 404,
      });
    }
    return { data };
  };
  const github = {
    rest: {
      git: {
        getRef: ({ ref }: { ref: string }) =>
          respond(
            ref === 'pull/7/merge' && options.mergeSha
              ? { object: { sha: options.mergeSha } }
              : undefined,
          ),
      },
      repos: {
        getContent: ({ path, ref }: { path: string; ref: string }) => {
          const content = options.pr[`${ref}:${path}`];
          return respond(
            content === undefined
              ? undefined
              : { content: Buffer.from(content).toString('base64') },
          );
        },
      },
    },
  };
  const context = {
    repo: { owner: 'getsentry', repo: 'example' },
    payload: { pull_request: { number: 7, head: { sha: 'head' } } },
  };
  try {
    for (const [path, content] of Object.entries(options.base)) {
      mkdirSync(dirname(join(directory, path)), { recursive: true });
      writeFileSync(join(directory, path), content);
    }
    process.chdir(directory);
    vi.stubEnv('WORKING_DIRECTORY', options.workingDirectory ?? '.');
    const AsyncFunction = (async () => {}).constructor as FunctionConstructor;
    await new AsyncFunction(
      'github',
      'context',
      'require',
      applyConfig.with!.script as string,
    )(github, context, createRequire(__filename));
    return Object.fromEntries(
      readdirSync(directory, { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile())
        .map(entry => {
          const path = join(entry.parentPath, entry.name);
          return [relative(directory, path), readFileSync(path, 'utf8')];
        }),
    );
  } finally {
    process.chdir(cwd);
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  }
}

test('takes only the Craft config from the merge ref', async () => {
  const files = await runApplyConfig({
    base: { '.craft.yml': 'base', 'package.json': 'base' },
    pr: {
      'merge:.craft.yml': 'merged',
      'merge:.github/release.yml': 'added',
      'merge:package.json': 'merged',
      'head:.craft.yml': 'head',
    },
    mergeSha: 'merge',
  });

  expect(files).toEqual({
    '.craft.yml': 'merged',
    '.github/release.yml': 'added',
    'package.json': 'base',
  });
});

test('takes the config from the PR head when there is no merge ref', async () => {
  const files = await runApplyConfig({
    base: { '.craft.yml': 'base' },
    pr: { 'head:.craft.yml': 'head' },
  });

  expect(files).toEqual({ '.craft.yml': 'head' });
});

test('removes config that the PR deletes', async () => {
  const files = await runApplyConfig({
    base: { '.craft.yml': 'base', '.github/release.yml': 'base' },
    pr: { 'merge:.craft.yml': 'merged' },
    mergeSha: 'merge',
  });

  expect(files).toEqual({ '.craft.yml': 'merged' });
});

test('takes config from the working directory and the root', async () => {
  const files = await runApplyConfig({
    base: { 'py/.craft.yml': 'base', '.craft.yml': 'base' },
    pr: {
      'merge:py/.craft.yml': 'merged py',
      'merge:.craft.yml': 'merged root',
    },
    mergeSha: 'merge',
    workingDirectory: 'py',
  });

  expect(files).toEqual({
    'py/.craft.yml': 'merged py',
    '.craft.yml': 'merged root',
  });
});

test('fails when GitHub cannot return the config', async () => {
  await expect(
    runApplyConfig({
      base: { '.craft.yml': 'base' },
      pr: {},
      errorStatus: 500,
    }),
  ).rejects.toThrow('Request failed');
});

const install = workflow.jobs.preview.steps.find(
  step => step.name === 'Install Craft',
)!;

test.each(['latest', 'missing-tag', 'v2.35.0'])(
  'installs %s with authenticated release lookups and anonymous asset downloads',
  version => {
    const directory = mkdtempSync(join(tmpdir(), 'craft-preview-install-'));
    try {
      const executable = (name: string, body: string) => {
        const path = join(directory, name);
        writeFileSync(path, '#!/usr/bin/env bash\nset -euo pipefail\n' + body);
        chmodSync(path, 0o755);
      };
      executable(
        'gh',
        `
[[ "\${GH_TOKEN:-}" == 'fixture-token' ]] || exit 90
[[ "$*" == 'api repos/getsentry/craft/releases/latest --jq '* ]] || exit 91
printf 'authenticated\\n' >> "$CALLS"
printf 'https://github.com/getsentry/craft/releases/download/v2.35.0/craft\\n'
`,
      );
      executable(
        'curl',
        `
# An unauthenticated API request reproduces the hosted 403.
[[ "$*" != *'api.github.com'* ]] || exit 22
# The token belongs only on API requests, never asset download headers.
[[ "$*" != *'fixture-token'* ]] || exit 92
if [[ "$1" == '-sfI' ]]; then
  [[ "$2" != *'missing-tag'* ]]
  exit
fi
[[ "$1" == '-fsSL' && "$2" == '-o' ]] || exit 93
printf '#!/usr/bin/env bash\\nprintf "2.35.0\\\\n"\\n' > "$3"
`,
      );
      executable('sudo', 'exec "$@"\n');
      const result = spawnSync(
        'bash',
        [
          '-euo',
          'pipefail',
          '-c',
          install.run!.replaceAll(
            '/usr/local/bin/craft',
            join(directory, 'craft'),
          ),
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            ...Object.fromEntries(
              Object.entries(install.env || {}).map(([key, value]) => [
                key,
                value.replace('${{ secrets.GITHUB_TOKEN }}', 'fixture-token'),
              ]),
            ),
            PATH: directory + ':' + process.env.PATH,
            CRAFT_VERSION_INPUT: version,
            CALLS: join(directory, 'calls'),
          },
        },
      );
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('2.35.0');
      if (version !== 'v2.35.0') {
        expect(readFileSync(join(directory, 'calls'), 'utf8')).toBe(
          'authenticated\n',
        );
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

const preview = workflow.jobs.preview.steps.find(
  step => step.name === 'Generate Changelog Preview',
)!;

function runPreview(craftOutput: object, comment: 'true' | 'false') {
  const directory = mkdtempSync(join(tmpdir(), 'craft-preview-'));
  try {
    const executable = (name: string, body: string) => {
      const path = join(directory, name);
      writeFileSync(path, '#!/usr/bin/env bash\nset -euo pipefail\n' + body);
      chmodSync(path, 0o755);
    };
    writeFileSync(join(directory, 'result.json'), JSON.stringify(craftOutput));
    executable('craft', `cat "${join(directory, 'result.json')}"\n`);
    // Records each call; comment bodies are copied from their @file argument
    executable(
      'gh',
      `
printf '%s\\n' "$*" >> "$CALLS"
for arg in "$@"; do
  if [[ "$arg" == body=@* ]]; then cat "\${arg#body=@}" >> "$CALLS"; fi
done
`,
    );
    const files = {
      output: join(directory, 'output'),
      summary: join(directory, 'summary'),
      calls: join(directory, 'calls'),
    };
    for (const file of Object.values(files)) {
      writeFileSync(file, '');
    }
    const result = spawnSync(
      'bash',
      [
        '-eo',
        'pipefail',
        '-c',
        preview.run!.replace('${{ inputs.comment }}', comment),
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: directory + ':' + process.env.PATH,
          PR_NUMBER: '7',
          HEAD_SHA: 'abc123',
          GITHUB_REPOSITORY: 'getsentry/example',
          GITHUB_SERVER_URL: 'https://github.com',
          GITHUB_RUN_ID: '1',
          GITHUB_OUTPUT: files.output,
          GITHUB_STEP_SUMMARY: files.summary,
          CALLS: files.calls,
        },
      },
    );
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    return {
      output: readFileSync(files.output, 'utf8'),
      summary: readFileSync(files.summary, 'utf8'),
      calls: readFileSync(files.calls, 'utf8'),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('lists each workspace the PR lands in with its bump in one comment', () => {
  const { output, calls } = runPreview(
    {
      changelog: '### New Features\n\n> - Add option',
      bumpType: 'minor',
      versioningPolicy: 'auto',
      prSkipped: false,
      workspaces: [
        { name: 'clients/python', bumpType: 'minor', versioningPolicy: 'auto' },
        { name: 'clients/rust', bumpType: 'patch', versioningPolicy: 'auto' },
        { name: 'server', bumpType: 'minor', versioningPolicy: 'calver' },
      ],
    },
    'true',
  );

  expect(output).toContain('workspace_count=3\n');
  // One comment body, posted once
  expect(calls.match(/^<!-- craft-changelog-preview -->$/gm)).toHaveLength(1);
  expect(calls).toContain(
    'This PR lands in these workspaces:\n\n' +
      '- `clients/python`: 🟡 **Minor** (new features)\n' +
      '- `clients/rust`: 🟢 **Patch** (bug fixes)\n' +
      '- `server`: CalVer\n',
  );
  expect(calls.match(/> - Add option/g)).toHaveLength(1);
});

test('names each workspace and bump in a single commit status', () => {
  const { calls, summary } = runPreview(
    {
      changelog: '',
      bumpType: 'minor',
      versioningPolicy: 'auto',
      prSkipped: true,
      workspaces: [
        { name: 'clients/python', bumpType: 'minor', versioningPolicy: 'auto' },
        { name: 'clients/rust', bumpType: null, versioningPolicy: 'auto' },
      ],
    },
    'false',
  );

  const statuses = calls.split('\n').filter(line => line.includes('statuses'));
  expect(statuses).toHaveLength(1);
  expect(statuses[0]).toContain(
    'description=clients/python: Minor, clients/rust: None',
  );
  expect(statuses[0]).toContain('context=Changelog Preview / Semver Impact');
  expect(summary).toContain('_This PR will not appear in the changelog._');
});

test('says so when the PR lands in no workspace', () => {
  const { output, summary, calls } = runPreview(
    {
      changelog: '',
      bumpType: null,
      versioningPolicy: 'auto',
      prSkipped: false,
      workspaces: [],
    },
    'false',
  );

  expect(output).toContain('workspace_count=0\n');
  expect(calls).toContain('description=No workspace changed');
  expect(summary).toContain('⚪ **None** (no workspace changed)');
  expect(summary).toContain('will not appear in any changelog');
});

test('keeps the single-changelog preview without workspaces', () => {
  const { output, summary, calls } = runPreview(
    {
      changelog: '### Bug Fixes\n\n> - Fix crash',
      bumpType: 'patch',
      versioningPolicy: 'auto',
      prSkipped: false,
    },
    'false',
  );

  expect(output).toContain('workspace_count=\n');
  expect(calls).toContain('description=Patch');
  expect(summary).toContain('🟢 **Patch** (bug fixes)');
  expect(summary).toContain('> - Fix crash');
});
