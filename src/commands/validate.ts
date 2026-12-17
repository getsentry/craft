import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { load } from 'js-yaml';

import {
  getActiveWorkspace,
  getConfigFileDir,
  getConfiguration,
  getWorkspaceNames,
  setActiveWorkspace,
} from '../config';
import { logger } from '../logger';
import type { CraftProjectConfig } from '../schemas/project_config';
import { getAllTargetNames } from '../targets';
import { BaseTarget } from '../targets/base';
import { handleGlobalError } from '../utils/errors';
import { stringToRegexp } from '../utils/filters';

export const command = ['validate'];
export const description =
  'Check .craft.yml and Craft workflows for mistakes that only show up late';

function checkRegex(pattern: string, where: string): string | undefined {
  try {
    stringToRegexp(pattern);
    return undefined;
  } catch {
    return `${where}: "${pattern}" is not a /regex/ string.`;
  }
}

/**
 * Finds mistakes that loading the configuration accepts, but that make
 * `craft publish` skip a target or fail after it starts.
 */
export function findConfigProblems(config: CraftProjectConfig): string[] {
  const problems: (string | undefined)[] = [];
  const knownTargets = new Set(getAllTargetNames());
  const seenIds = new Set<string>();

  for (const target of config.targets ?? []) {
    const id = BaseTarget.getId(target);
    if (!knownTargets.has(target.name)) {
      problems.push(`Unknown target "${target.name}". craft publish skips it.`);
    }
    if (seenIds.has(id)) {
      problems.push(`Duplicate target "${id}". Give each one a unique "id".`);
    }
    seenIds.add(id);
    for (const field of ['includeNames', 'excludeNames'] as const) {
      const pattern = target[field];
      if (pattern !== undefined) {
        problems.push(checkRegex(pattern, `Target "${id}" ${field}`));
      }
    }
  }

  for (const pattern of config.requireNames ?? []) {
    problems.push(checkRegex(pattern, 'requireNames'));
  }

  return problems.filter((problem): problem is string => !!problem);
}

function findAllConfigProblems(): string[] {
  const selected = getActiveWorkspace();
  // Without a selection, check every workspace, since each resolves to its
  // own targets.
  const workspaces = selected ? [selected] : getWorkspaceNames();
  if (workspaces.length === 0) {
    return findConfigProblems(getConfiguration());
  }

  const problems: string[] = [];
  try {
    for (const workspace of workspaces) {
      setActiveWorkspace(workspace);
      problems.push(
        ...findConfigProblems(getConfiguration()).map(
          problem => `Workspace "${workspace}": ${problem}`,
        ),
      );
    }
  } finally {
    setActiveWorkspace(selected);
  }
  return problems;
}

type Permissions = string | Record<string, string> | undefined;

/**
 * Returns whether `permissions` grants `scope: write`, or undefined when no
 * permissions are set and the repository default applies.
 */
function grantsWrite(
  permissions: Permissions,
  scope: string,
): boolean | undefined {
  if (permissions === undefined) {
    return undefined;
  }
  if (typeof permissions === 'string') {
    return permissions === 'write-all';
  }
  return permissions[scope] === 'write';
}

const CRAFT_REUSABLE_WORKFLOW =
  /^getsentry\/craft\/\.github\/workflows\/(release|changelog-preview)\.yml@/;
const CRAFT_ACTION = /^getsentry\/craft@/;

/**
 * Finds mistakes in GitHub Actions workflows that use Craft, which make
 * GitHub refuse to run them or make Craft fail, as the GitHub Actions docs
 * page describes.
 */
export function findWorkflowProblems(rootDir: string): string[] {
  const workflowsDir = join(rootDir, '.github', 'workflows');
  if (!existsSync(workflowsDir)) {
    return [];
  }

  const problems: string[] = [];
  for (const file of readdirSync(workflowsDir).sort()) {
    if (!/\.ya?ml$/.test(file)) {
      continue;
    }
    const where = join('.github', 'workflows', file);
    const content = readFileSync(join(workflowsDir, file), 'utf-8');
    if (!content.includes('getsentry/craft')) {
      continue;
    }
    let workflow: any;
    try {
      workflow = load(content);
    } catch {
      problems.push(`${where} is not valid YAML.`);
      continue;
    }

    const on = workflow?.on;
    const triggers = new Set(
      typeof on === 'string'
        ? [on]
        : Array.isArray(on)
          ? on
          : Object.keys(on ?? {}),
    );

    for (const [jobId, job] of Object.entries<any>(workflow?.jobs ?? {})) {
      const permissions: Permissions = job?.permissions ?? workflow.permissions;
      const prefix = `${where}: job "${jobId}"`;
      const requireWrite = (scope: string) => {
        if (grantsWrite(permissions, scope) === false) {
          problems.push(`${prefix} must grant "${scope}: write".`);
        }
      };

      const reusable = CRAFT_REUSABLE_WORKFLOW.exec(job?.uses ?? '')?.[1];
      if (reusable === 'changelog-preview') {
        if (
          triggers.has('pull_request') &&
          !triggers.has('pull_request_target')
        ) {
          problems.push(
            `${prefix} runs on pull_request, which cannot comment on pull requests from forks. Use pull_request_target.`,
          );
        }
        // GitHub refuses to run the reusable workflow without both, even in
        // the mode that uses only one.
        requireWrite('pull-requests');
        requireWrite('statuses');
      } else if (reusable === 'release') {
        requireWrite('contents');
      }

      const steps: any[] = Array.isArray(job?.steps) ? job.steps : [];
      const craftStep = steps.findIndex(step =>
        CRAFT_ACTION.test(step?.uses ?? ''),
      );
      if (craftStep >= 0) {
        requireWrite('contents');
        const checkout = steps
          .slice(0, craftStep)
          .find(step => /^actions\/checkout@/.test(step?.uses ?? ''));
        if (checkout && String(checkout.with?.['fetch-depth']) !== '0') {
          problems.push(
            `${prefix} must check out with "fetch-depth: 0", so Craft sees the tags and history.`,
          );
        }
      }
    }
  }
  return problems;
}

/**
 * Finds problems in the configuration and in the GitHub Actions workflows of
 * the project.
 */
export function validateMain(
  rootDir = getConfigFileDir() || process.cwd(),
): string[] {
  return [...findAllConfigProblems(), ...findWorkflowProblems(rootDir)];
}

export function handler(): void {
  try {
    const problems = validateMain();
    for (const problem of problems) {
      logger.error(problem);
    }
    if (problems.length > 0) {
      process.exitCode = 1;
    } else {
      logger.info('The configuration is valid.');
    }
  } catch (e) {
    handleGlobalError(e);
  }
}
