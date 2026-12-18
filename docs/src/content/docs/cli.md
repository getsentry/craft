---
title: CLI Reference
description: Craft commands, global options, and environment variables
---

Run `craft <command> --help` for the authoritative list of options in your
installed version.

## Commands

| Command | Description |
| --- | --- |
| [`craft init`](#craft-init) | Create `.craft.yml` and release workflows for a new project |
| [`craft prepare [NEW-VERSION]`](#craft-prepare) | Create and push a release branch. Aliases: `p`, `prerelease`, `prepublish`, `release` |
| [`craft publish NEW-VERSION`](#craft-publish) | Publish artifacts to targets. Alias: `pp` |
| [`craft changelog`](#craft-changelog) | Generate a changelog from git history |
| [`craft targets`](#craft-targets) | List configured targets as a JSON array |
| [`craft config`](#craft-config) | Print the parsed and validated configuration as JSON |
| [`craft validate`](#craft-validate) | Check the configuration and Craft workflows for mistakes that show up late |
| [`craft artifacts <command>`](#craft-artifacts) | List or download artifacts. Aliases: `a`, `artifact` |
| [`craft workspace list`](#craft-workspace) | List release workspaces as a JSON array |
| [`craft workspace affected --base REV`](#craft-workspace) | List the release workspaces that changes since a revision affect, as a JSON array |
| `craft setup` | Install shell completions and agent skills. See [Installation](../installation/#shell-completion) |
| `craft completion [shell]` | Print a shell completion script |
| `craft update [version]` | Update a standalone executable. See [Installation](../installation/#updating-a-standalone-installation) |

## Global options

These options work with every command:

| Option | Description |
| --- | --- |
| `--dry-run` | Make no file writes, commits, pushes, or API mutations. See [Dry-run mode](#dry-run-mode). |
| `--no-input` | Suppress all user prompts. |
| `--log-level` | `Fatal`, `Error`, `Warn`, `Log`, `Info` (default), `Success`, `Debug`, `Trace`, `Silent`, or `Verbose`. |
| `--workspace` | Select a [release workspace](../workspaces/). Required when the configuration defines `workspaces`. |
| `--ai-endpoint`, `--ai-model`, `--ai-api-key-env` | Override [AI summary](../ai-summaries/#connection-settings) connection settings. |
| `-v`, `--version` | Show the Craft version. |
| `-h`, `--help` | Show help. |

## Environment variables

Every command-line option can also be set as an environment variable with the
`CRAFT_` prefix:

```shell
CRAFT_LOG_LEVEL=Debug
CRAFT_DRY_RUN=1
CRAFT_WORKSPACE=packages/cli
CRAFT_REMOTE=upstream
```

### GitHub token

Craft relies heavily on GitHub. Set `GITHUB_TOKEN` to a
[GitHub personal access token](https://github.com/settings/tokens) with `repo`
scope. Read-only commands such as `craft changelog` and dry runs need it too,
because they fetch pull request information.

### Credentials

Provide credentials (`GITHUB_TOKEN`, `NPM_TOKEN`, and so on) through your
shell or CI environment. Each [target](../targets/) lists the variables it
needs. Craft no longer reads `.craft.env` files and warns at startup if it
finds one in your home or project directory.

## craft init

Creates `.craft.yml` in the current directory, with a target for each package
registry it detects (npm, PyPI, crates.io, RubyGems, pub.dev, Hex) and a
`github` target. For a `Dockerfile`, it adds a `docker` target that copies the
repository's `ghcr.io` image from the commit tag to the version tag. It also
adds `.github/workflows/release.yml` and
`.github/workflows/changelog-preview.yml`, which call Craft's
[reusable workflows](../github-actions/). It shows the files and asks before it
writes them, then lists the credentials each target needs for `craft publish`.

Use `--skip-workflows` to write only the config, and `--force` to overwrite
existing files. Without `--force`, it stops if `.craft.yml` exists and skips
workflows that exist.

## craft prepare

Creates a release branch, bumps versions, checks or generates the changelog,
and pushes the branch. See [Release Workflow → Prepare](../release-workflow/#prepare).

`NEW-VERSION` can be a semver string (`1.2.3`), a bump type (`major`, `minor`,
`patch`), `auto`, or `calver`. When omitted, Craft uses `versioning.policy`.
See [Versioning](../versioning/#choosing-the-next-version).

| Option | Description |
| --- | --- |
| `-r`, `--rev` | Source revision (git SHA or tag) to prepare from, if not the branch head. |
| `--no-push` | Don't push the release branch. |
| `--no-git-checks` | Ignore local git changes and unsynchronized remotes. |
| `--no-changelog` | Don't check for changelog entries. |
| `--publish` | Run `craft publish` right after a successful prepare. |
| `--remote` | Git remote to push to. Default: `origin`. |
| `--config-from` | Load `.craft.yml` from this remote branch instead of the local file. |
| `--skip-if-pending` | Exit successfully without preparing when another release is pending, the new version is already released, or `auto` finds no commits since the last release. In GitHub Actions, sets the `skipped` output to `true`. |

## craft publish

Waits for CI, downloads artifacts, publishes to targets, and merges the release
branch. See [Release Workflow → Publish](../release-workflow/#publish).

| Option | Description |
| --- | --- |
| `-t`, `--target` | Publish only to this target ID, as listed by `craft targets` (for example `npm` or `registry[browser]`). Also accepts `all` (default) and `none`. |
| `-r`, `--rev` | Source revision (git SHA or tag) to publish, if not the release branch head. |
| `-m`, `--merge-target` | Branch to merge into. Defaults to the repository's default branch. |
| `--remote` | Git remote to use. Default: `origin`. |
| `--no-merge` | Don't merge the release branch after publishing. |
| `--keep-branch` | Don't delete the release branch after merging it. |
| `--keep-downloads` | Keep downloaded artifacts. |
| `--no-status-check` | Don't wait for the build status. |
| `--no-git-checks` | Ignore local git changes and unsynchronized remotes. |

## craft changelog

Prints the changelog for unreleased changes without preparing a release. See
[Changelogs → Previewing a changelog](../changelogs/#previewing-a-changelog).

| Option | Description |
| --- | --- |
| `-s`, `--since` | Base revision (tag or SHA). Defaults to the latest tag. |
| `-u`, `--until` | End revision (tag or SHA). Defaults to `HEAD`. Requires `--since`; can't be combined with `--pr`. |
| `--pr` | Include this unmerged pull request, highlighted. |
| `-f`, `--format` | `text` (default) or `json`. JSON includes the suggested bump type and commit stats. |

## craft targets

Prints the IDs of the configured targets as a JSON array, after expanding npm
and NuGet package workspaces into one target per package. Use it to check which
targets `craft publish` will run.

## craft config

Prints the parsed, processed, and validated configuration for the current
project as JSON. With `--workspace`, prints the resolved configuration for that
workspace.

## craft validate

Loads the configuration like every other command, then checks for mistakes that
loading accepts but `craft publish` only finds late: unknown target names (which
publish skips), duplicate target IDs, and `includeNames`, `excludeNames`, or
`requireNames` patterns that are not `/regex/` strings. Without `--workspace`,
it checks every workspace.

It also checks the workflows in `.github/workflows` that use Craft's
[action or reusable workflows](../github-actions/): changelog preview callers
must run on `pull_request_target` and grant `pull-requests: write` and
`statuses: write`, release callers must grant `contents: write`, and a checkout
before the Craft action must use `fetch-depth: 0`. Permissions left to the
repository default are not reported.

It exits with status 1 when it finds a problem.

## craft artifacts

Inspects the artifacts the [artifact provider](../release-workflow/#artifact-provider)
finds for a revision. Both subcommands require `-r`/`--rev`.

```shell
craft artifacts list -r <sha>
craft artifacts download -r <sha> [NAME..]
```

## craft workspace

`craft workspace list` prints every concrete [release workspace](../workspaces/)
path as a JSON array, with glob patterns expanded.

`craft workspace affected --base <rev> [--head <rev>]` prints the workspaces
that the changes from `--base` to `--head` (default `HEAD`) affect. See
[Build only affected workspaces](../workspaces/#build-only-affected-workspaces).

## Dry-run mode

The `--dry-run` flag lets you preview what would happen without making real changes.

Craft creates a temporary git worktree where all local operations run normally (branch creation, file modifications, commits). At the end, it shows a diff of what would change:

```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 Dry-run complete. Here's what would change:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Files changed: 2
 M CHANGELOG.md
 M package.json

diff --git a/CHANGELOG.md b/CHANGELOG.md
...
```

**What's blocked:**

- Git push (nothing leaves your machine)
- GitHub API mutations (no releases, uploads, or changes)

**What's allowed:**

- All local operations (in a temporary worktree)
- Reading from GitHub API (requires `GITHUB_TOKEN`)
