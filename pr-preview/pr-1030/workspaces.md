---
title: "Monorepos & Release Workspaces"
description: "Release several independently versioned products from one repository"
url: "https://craft.sentry.dev/pr-preview/pr-1030/workspaces/"
---

# Monorepos & Release Workspaces

A **release workspace** is an independently versioned release unit inside one repository. Each workspace gets its own versions, tags, release branches, changelog, and targets, while sharing one `.craft.yml`.

Use release workspaces when one repository ships products on separate release cycles, such as a CLI at `1.4.0` and an MCP server at `0.3.0`.

Release workspaces vs. package workspaces

Release workspaces are unrelated to npm, pnpm, Yarn, or .NET _package_ workspaces.

- **Package workspaces** (`workspaces: true` on the [npm](https://craft.sentry.dev/pr-preview/pr-1030/targets/npm.md#workspaces-support)
  or [NuGet](https://craft.sentry.dev/pr-preview/pr-1030/targets/nuget.md#workspace-support) target) publish many packages
  together at **one shared version** in a single release.
- **Release workspaces** (top-level `workspaces:` in `.craft.yml`) give each
  unit **its own version and release**.

You can combine them: a release workspace can contain an npm target with `workspaces: true`.

## Define workspaces

Add a top-level `workspaces` map. Each key is a directory path relative to `.craft.yml`; each value is a release unit configuration. Release workspaces require `minVersion: 2.29.0` or later.

```yaml
minVersion: 2.29.0
github:
  owner: getsentry
  repo: toolkit
changelog:
  policy: auto
workspaces:
  packages/cli:
    releaseBranchPrefix: release/cli
    targets:
      - name: github
        tagPrefix: 'cli@'
      - name: npm
  tools/mcp:
    releaseBranchPrefix: release/mcp
    targets:
      - name: github
        tagPrefix: 'mcp@'
```


Releasing `1.2.3` for each workspace produces the tags `cli@1.2.3` and `mcp@1.2.3` on the branches `release/cli/1.2.3` and `release/mcp/1.2.3`, so the two products never collide.

### Inheritance

Top-level settings are defaults for every workspace. A workspace overrides a setting by declaring it:

- These fields can be set per workspace: `targets`, `changelog`,
  `versioning`, `releaseBranchPrefix`, `preReleaseCommand`,
  `postReleaseCommand`, `postReleaseBump`, `requireNames`, `statusProvider`,
  `artifactProvider`, `noMerge`, and `github`. Set `postReleaseBump: false`
  to turn off an inherited development version bump.
- A declared field **replaces** the inherited value. For example, a
  workspace’s `targets` list replaces the top-level list, and a workspace
  `changelog` object replaces the top-level object.
- `github` is the exception: it is merged, so a workspace can override just
  `owner` or `repo`.

Run `craft config --workspace <path>` to print the fully resolved configuration for one workspace.

### Paths and patterns

Keys may be literal paths or glob patterns. Craft expands patterns to the concrete directories that exist relative to `.craft.yml`, and ignores files matched by a glob.

```yaml
workspaces:
  plugins/*:
    targets:
      - name: npm
```


Caution

Every directory matched by a pattern gets the **same** settings, including the same `tagPrefix` and `releaseBranchPrefix`. Use [placeholders](#placeholders) to give each match its own tags and release branches, or give it a literal key.

Workspace paths use nonempty ASCII path segments containing letters, digits, periods, underscores, and hyphens. Segments cannot be `.`, `..`, `__proto__`, or start with `-`. Craft rejects overlapping workspace keys, so each concrete path belongs to exactly one key.

A configuration with `workspaces` cannot use `github.projectPath`.

### Placeholders

String settings can use placeholders that expand for the selected workspace. They work in workspace settings and in the top-level settings a workspace inherits:

| Placeholder | Value for `static/packages/scraps` |
| --- | --- |
| `{{workspace}}` | `static/packages/scraps` |
| `{{workspaceName}}` | `scraps` |
| `{{packageName}}` | `@sentry/scraps` |
| `{{packageSimpleName}}` | `sentry-scraps` |

`{{packageName}}` and `{{packageSimpleName}}` read `name` from the workspace’s `package.json`; Craft fails if the file or its `name` is missing. Other `{{...}}` markers, such as the npm target’s `{{name}}`, `{{simpleName}}`, and `{{version}}` [artifact templates](https://craft.sentry.dev/pr-preview/pr-1030/targets/npm.md#artifact-naming), are left alone.

One pattern can then cover independently released packages:

```yaml
workspaces:
  static/packages/*:
    releaseBranchPrefix: '{{workspaceName}}/release'
    statusProvider:
      name: github
      config:
        contexts: ['{{workspaceName}}-package-pack']
    artifactProvider:
      name: github
      config:
        artifacts:
          Package: ['{{workspaceName}}-tarball']
    targets:
      - name: github
        tagPrefix: '{{workspaceName}}@'
      - name: npm
        access: public
```


Releasing `static/packages/scraps` at `1.2.3` uses the branch `scraps/release/1.2.3` and the tag `scraps@1.2.3`.

## Select a workspace

Once `workspaces` is defined, every release command needs to know which workspace to act on. Pass `--workspace <path>` or set `CRAFT_WORKSPACE`:

```shell
craft prepare auto --workspace packages/cli
craft publish 1.2.3 --workspace packages/cli


CRAFT_WORKSPACE=tools/mcp craft changelog
```


Craft fails with the list of available workspaces when none is selected. Use a concrete path, not a glob pattern.

`craft workspace list` prints every concrete workspace path as a JSON array, which is handy for CI matrices:

```shell
$ craft workspace list
[
    "packages/cli",
    "tools/mcp"
]
```


## Tags and version history

Give each workspace’s `github` target its own `tagPrefix`. Craft scopes every tag lookup (latest tag, changelog base, CalVer scans) to that prefix, so products never pick up each other’s version history. See [GitHub target → Tag Prefixes](https://craft.sentry.dev/pr-preview/pr-1030/targets/github.md#tag-prefixes).

Until a workspace has a tag with its prefix, bump types and `auto` start from the version in the workspace’s project files, such as its `package.json`, so a workspace at `1.0.0-dev.0` releases `1.0.0`. See [Choosing the next version](https://craft.sentry.dev/pr-preview/pr-1030/versioning.md#choosing-the-next-version).

Inside a workspace, GitHub release titles also carry the tag prefix (for example `cli@0.2.0`), so releases of different products stay distinguishable. See [GitHub target → Release Workspaces](https://craft.sentry.dev/pr-preview/pr-1030/targets/github.md#release-workspaces).

Caution

Declaring **multiple** `github` targets with **different** `tagPrefix` values in one release unit is ambiguous: Craft uses the first prefix for read-path operations and logs a warning. Split them into separate workspaces instead.

## Workspace-aware changelogs

When a workspace is selected, its changelog file defaults to `<workspace>/CHANGELOG.md` (when the workspace is a directory). Set `changelog.filePath` to override it.

[Automatic changelogs](https://craft.sentry.dev/pr-preview/pr-1030/changelogs.md#auto-mode) include commits that change files in the selected workspace and commits that change shared files outside all workspaces. Commits confined to another workspace are excluded. Craft detects package ownership from pnpm, npm, or Yarn workspaces as well as the release workspaces in `.craft.yml`. Commits spanning workspaces appear in each affected workspace’s changelog. This also scopes [automatic version detection](https://craft.sentry.dev/pr-preview/pr-1030/versioning.md#choosing-the-next-version).

If a release includes files from another workspace, add its directory to `includePaths` on that release unit. Paths are relative to the repository root, match whole directory names, and cannot escape the repository:

```yaml
workspaces:
  packages/cli:
    changelog:
      policy: auto
      includePaths:
        - apps/cli-docs
```


When a release depends on changes that no path describes, such as a package generated from an API spec that any backend change can alter, label those PRs and list the labels in `includeLabels`. A commit whose PR has one of them is in the changelog wherever its files are. Workspace placeholders expand here, so a glob key can give each package its own label:

```yaml
workspaces:
  packages/*:
    changelog:
      policy: auto
      includeLabels:
        - 'changelog: {{packageName}}'
```


With `includeLabels` set, Craft looks up the PRs of every commit in the release range, not only the workspace’s own, so it can read their labels.

Most workspaces need neither setting. Craft rejects `includePaths`, `includeLabels`, and `unownedPaths` in configurations without `workspaces`, because there is no workspace ownership to adjust.

Files outside every workspace, such as root build files or an application that lives at the repository root, count as shared by default. Use `changelog.unownedPaths` to change that:

- `include` (default): shared files appear in this workspace’s changelog.
- `exclude`: this workspace ignores shared files.
- `own`: this workspace owns them, and every other workspace ignores them. At
  most one workspace can use `own`.

For example, when the main application lives at the repository root next to independently released packages:

```yaml
workspaces:
  app:
    changelog:
      policy: auto
      unownedPaths: own
  packages/ui:
    changelog:
      policy: auto
```


`app` gets commits to root files, and `packages/ui` gets only commits that touch `packages/ui`.

A workspace’s first release has no previous tag. Craft then starts its changelog at the commit that added the workspace to `.craft.yml` instead of the start of the repository history. Push a tag with the workspace’s tag prefix to start from a different commit.

## Version bumps

Without a `preReleaseCommand`, [automatic version bumping](https://craft.sentry.dev/pr-preview/pr-1030/versioning.md#automatic-version-bumping) runs in the selected workspace’s directory, so releasing `packages/cli` bumps only the project files in `packages/cli`. An npm target there bumps that package and any package workspaces it defines itself, not the rest of a repository-wide pnpm, npm, or Yarn workspace. Workspaces that are not directories bump from the directory that contains `.craft.yml`.

To update files outside the workspace directory, such as a sibling package that ships with every release, list them in [`versioning.files`](https://craft.sentry.dev/pr-preview/pr-1030/versioning.md#extra-version-files). Those paths are relative to the repository root, not the workspace. A workspace that declares `versioning` replaces the top-level `versioning` block, including its `files`.

A custom `preReleaseCommand` still runs from the directory that contains `.craft.yml`.

Publishing follows the workspace too: a NuGet target with `workspaces: true` publishes only the projects inside the selected workspace, while `solutionPath` stays relative to the repository root. See [NuGet → Release Workspaces](https://craft.sentry.dev/pr-preview/pr-1030/targets/nuget.md#release-workspaces).

## GitHub Actions

The [Craft Action and reusable release workflow](https://craft.sentry.dev/pr-preview/pr-1030/github-actions.md) accept a `workspace` input:

```yaml
jobs:
  release:
    permissions:
      contents: write
    uses: getsentry/craft/.github/workflows/release.yml@v2
    with:
      version: auto
      workspace: packages/cli
    secrets: inherit
```


Publish request titles include the full workspace path, for example `publish: getsentry/toolkit/packages/cli@1.2.3`. A workflow cannot set both `path` and `workspace`.

The [changelog preview workflow](https://craft.sentry.dev/pr-preview/pr-1030/github-actions.md#changelog-preview) needs no `workspace` input. It previews each pull request in every workspace whose changelog would list it, using the same path rules as the release changelog, and posts a single comment or status that names each of those workspaces with its version bump. Running `craft changelog --pr <number>` without a workspace does the same.

### Build only affected workspaces

`craft workspace affected` lists the workspaces that a change affects, so CI can build and test only those:

```shell
$ craft workspace affected --base origin/main
[
    "packages/cli"
]
```


A workspace is affected when its changelog would list the change, by the same path rules as [workspace-aware changelogs](#workspace-aware-changelogs), including `includePaths` and `unownedPaths`. It is also affected when its package depends on a changed pnpm, npm, or Yarn workspace package, through `dependencies`, `devDependencies`, `peerDependencies`, or `optionalDependencies`, directly or through other workspace packages. So a change to an unreleased shared package affects every workspace that uses it. An empty `--base`, or one that is not a commit in the repository, lists every workspace.

The `getsentry/craft/affected-workspaces` action runs it with the right base for the triggering event: the base of a pull request, the previous head of a pushed branch, or the default branch for a new branch. Other events, such as `workflow_dispatch`, list every workspace. It needs the full history:

```yaml
jobs:
  changes:
    runs-on: ubuntu-latest
    outputs:
      workspaces: ${{ steps.affected.outputs.workspaces }}
    steps:
      - uses: actions/checkout@v6
        with:
          fetch-depth: 0
          persist-credentials: false
      - id: affected
        uses: getsentry/craft/affected-workspaces@v3
  build-cli:
    needs: changes
    if: contains(fromJSON(needs.changes.outputs.workspaces), 'packages/cli')
    # ...
```


## Known limitations

- GitHub tracks a single “Latest” release per repository, so the badge can move
  between products. See the
  [GitHub target](https://craft.sentry.dev/pr-preview/pr-1030/targets/github.md#the-latest-badge-in-monorepos).

## Alternative: one config per product

Before release workspaces, monorepos used one `.craft.yml` per product, each with its own `github` target `tagPrefix` and a matching `releaseBranchPrefix`, and ran Craft from that product’s directory (the `path` input in GitHub Actions). This still works, but release workspaces keep everything in one file and add workspace-aware changelogs.

## Navigation

- [Docs home](https://craft.sentry.dev/pr-preview/pr-1030/index.md)
- [Previous: AI Changelog Summaries](https://craft.sentry.dev/pr-preview/pr-1030/ai-summaries.md)
- [Next: GitHub Actions](https://craft.sentry.dev/pr-preview/pr-1030/github-actions.md)
