import { existsSync, readdirSync, readFileSync } from 'fs';
import path from 'path';
import { load } from 'js-yaml';

import type {
  GitHubGlobalConfig,
  TargetConfig,
} from '../schemas/project_config';
import { discoverWorkspaces } from './workspaces';

/**
 * GitHub Action manifest structure (partial, only what we need)
 */
interface ActionManifest {
  runs?: {
    using?: string;
    main?: string;
  };
}

/**
 * Read a file as text from the project directory
 */
function readTextFile(
  rootDir: string,
  ...pathSegments: string[]
): string | null {
  const filePath = path.join(rootDir, ...pathSegments);
  if (!existsSync(filePath)) {
    return null;
  }
  try {
    return readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
}

/**
 * Detect if a project is a compiled GitHub Action.
 *
 * A compiled GitHub Action is identified by:
 * 1. Has `action.yml` or `action.yaml` at the root
 * 2. The `runs.using` field starts with `node` (e.g., `node20`, `node16`, `node12`)
 * 3. The `runs.main` field references a path in `dist/` (e.g., `dist/index.js`)
 *
 * These actions typically have their `dist/` folder gitignored on main/master
 * but need it in release branches for the action to work. Merging the release
 * branch back would overwrite the clean main branch with compiled artifacts.
 *
 * @param rootDir The root directory of the project
 * @returns true if the project is a compiled GitHub Action
 */
export function isCompiledGitHubAction(rootDir: string): boolean {
  // Check for action.yml or action.yaml (action.yml takes precedence)
  // Use ?? instead of || so empty files are still respected as "existing"
  const actionContent =
    readTextFile(rootDir, 'action.yml') ?? readTextFile(rootDir, 'action.yaml');

  if (!actionContent) {
    return false;
  }

  try {
    const manifest = load(actionContent) as ActionManifest;

    // Check if it's a Node.js action
    const using = manifest?.runs?.using;
    if (!using || !using.startsWith('node')) {
      return false;
    }

    // Check if main references dist/
    const main = manifest?.runs?.main;
    if (!main) {
      return false;
    }

    // Check if main path starts with 'dist/' (after removing optional './' prefix)
    // Common patterns: 'dist/index.js', './dist/index.js', 'dist/main.js'
    // We only check for root-level dist/ since that's the standard for compiled actions
    const normalizedMain = main.replace(/^\.\//, '');
    return normalizedMain.startsWith('dist/');
  } catch {
    // If we can't parse the YAML, assume it's not a compiled action
    return false;
  }
}

/**
 * Detects the package registry targets of a project from the manifest files
 * in its root directory. `craft init` uses this to propose a configuration.
 *
 * @param rootDir The root directory of the project
 * @param github The project's GitHub repo, which names its Docker image
 * @returns Target configs in a stable order; empty when nothing matches
 */
export async function detectTargets(
  rootDir: string,
  github?: GitHubGlobalConfig | null,
): Promise<TargetConfig[]> {
  const targets: TargetConfig[] = [];

  const packageJson = readTextFile(rootDir, 'package.json');
  if (packageJson) {
    const workspaces = await discoverWorkspaces(rootDir);
    if (workspaces.packages.some(pkg => !pkg.private)) {
      targets.push({ name: 'npm', workspaces: true });
    } else {
      try {
        if (!(JSON.parse(packageJson) as { private?: boolean }).private) {
          targets.push({ name: 'npm' });
        }
      } catch {
        // Not valid JSON, so not something npm can publish.
      }
    }
  }

  const pyproject = readTextFile(rootDir, 'pyproject.toml');
  if (
    /^\[(project|tool\.poetry)\]/m.test(pyproject ?? '') ||
    existsSync(path.join(rootDir, 'setup.py'))
  ) {
    targets.push({ name: 'pypi' });
  }

  if (
    /^\[(package|workspace)\]/m.test(readTextFile(rootDir, 'Cargo.toml') ?? '')
  ) {
    targets.push({ name: 'crates' });
  }

  if (readdirSync(rootDir).some(file => file.endsWith('.gemspec'))) {
    targets.push({ name: 'gem' });
  }

  if (existsSync(path.join(rootDir, 'pubspec.yaml'))) {
    targets.push({ name: 'pub-dev' });
  }

  if (existsSync(path.join(rootDir, 'mix.exs'))) {
    targets.push({ name: 'hex' });
  }

  // Without a GitHub repo there is no image name to propose. With one, use
  // the repo's GitHub Container Registry image, which needs no extra
  // credentials in GitHub Actions.
  if (github && existsSync(path.join(rootDir, 'Dockerfile'))) {
    const image = `ghcr.io/${github.owner}/${github.repo}`.toLowerCase();
    targets.push({ name: 'docker', source: image, target: image });
  }

  return targets;
}
