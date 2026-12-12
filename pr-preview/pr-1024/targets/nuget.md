---
title: "NuGet"
description: "Publish .NET packages to NuGet"
url: "https://craft.sentry.dev/pr-preview/pr-1024/targets/nuget/"
---

# NuGet

Uploads packages to [NuGet](https://www.nuget.org/) via .NET Core.

## Configuration

| Option | Type | Description |
| --- | --- | --- |
| `workspaces` | `boolean` | Enable workspace discovery to auto-generate targets for all packages in the solution |
| `solutionPath` | `string` | Path to the solution file (`.slnx` or `.sln`) relative to repo root. Auto-discovers if not specified, preferring `.slnx` |
| `includeWorkspaces` | `string` | Regex pattern to filter which packages to include. Example: `'/^Sentry\\./'` |
| `excludeWorkspaces` | `string` | Regex pattern to filter which packages to exclude. Example: `'/\\.Tests$/'` |
| `serverUrl` | `string` | NuGet server URL. Default: `https://api.nuget.org/v3/index.json` |
| `trustedPublishingUser` | `string` | nuget.org user who created the [trusted publishing](#trusted-publishing) policy. When set, Craft doesn’t use `NUGET_API_TOKEN` |

## Workspace Support

When `workspaces: true` is enabled, Craft will automatically:

1. Parse the solution file (`.slnx` or `.sln`) to discover all projects, including projects nested in solution folders
2. Parse each `.csproj` file to extract package IDs and dependencies
3. Skip projects that are not packable (`<IsPackable>false</IsPackable>`)
4. Sort packages topologically so dependencies are published before dependents
5. Expand the single nuget target into multiple individual targets (one per package)
6. Publish packages sequentially in the correct order

Each package’s `.snupkg` symbol package, if present, is pushed together with its `.nupkg`.

This is useful for monorepos with multiple NuGet packages that depend on each other.

Note

Workspace discovery uses static file parsing only and does not execute any code from the target repository. This means MSBuild is not evaluated, so discovery follows these rules:

- `PackageId` and `IsPackable` are read from the `.csproj` and from the nearest `Directory.Build.props` (plus any `.props` files it imports with a static path, e.g. `<Import Project="..\Directory.Build.props" />`).
- Values with a `Condition`, or that reference other properties (`$(...)`), are ignored. `IsPackable` defaults to `true`.
- `<ProjectReference>` items count as dependencies regardless of conditions, including ones in statically imported `.props`/`.targets` files, so platform-specific dependencies are still published first.

Caution

Projects such as test apps or samples that don’t set `IsPackable` to `false` are treated as packages. Since no artifact is built for them, publishing them would fail. Exclude them with `excludeWorkspaces`.

The opposite mistake fails silently: a real package that discovery skips (because a filter is too strict or its `IsPackable` is conditional) is simply not published, and the release still succeeds. Run `craft targets` after changing the solution or the filters to check the expanded list.

If `workspaces: true` is set but discovery finds no packages, or the filters exclude all of them, Craft fails with a configuration error instead of skipping the target.

### Release Workspaces

When a [release workspace](https://craft.sentry.dev/pr-preview/pr-1024/workspaces.md) is selected, Craft still reads the solution from the repository root, so `solutionPath` keeps pointing at the same file. It then keeps only the projects inside the selected workspace’s directory, before applying `includeWorkspaces` and `excludeWorkspaces`. For example, with one root `Sentry.slnx`, releasing the `src/Sentry.Maui` workspace publishes only `Sentry.Maui`:

```yaml
targets:
  - name: nuget
    workspaces: true
    solutionPath: Sentry.slnx
workspaces:
  src/Sentry.Maui: {}
```


Craft fails if no packable project in the solution is inside the workspace. Workspaces that are not directories expand every project in the solution.

## Retrying a Partial Publish

Craft does not pass `--skip-duplicate` to `dotnet nuget push`: pushing a version that already exists fails, because Craft can’t otherwise tell whether the existing package is the one it’s trying to publish.

Instead, before pushing each `.nupkg`, Craft checks whether the server already has that version:

- **Not published:** the `.nupkg` is pushed, and `dotnet nuget push` pushes the `.snupkg` next to it right after.
- **Published with identical contents:** the `.nupkg` is not pushed again. Craft downloads the published package from the feed’s `PackageBaseAddress` and compares every file in it with the local package, ignoring `.signature.p7s` (the repository signature the server adds). If there is a `.snupkg` and the server doesn’t have it yet, only the `.snupkg` is pushed.
- **Published with different contents:** the target fails. NuGet versions are immutable, so publish a new version instead.

This lets you retry a release that failed halfway, for example when the `.nupkg` was uploaded but its `.snupkg` wasn’t, by rerunning the target, instead of someone pushing the missing file by hand.

Note

Symbol packages can only be checked on nuget.org. On other feeds, if the `.nupkg` is already published, Craft pushes the `.snupkg` again, and it’s up to the server whether that succeeds or is rejected as a duplicate.

If Craft can’t reach the feed’s service index (for example a private feed that requires authentication), it pushes the `.nupkg` as usual, so an existing version fails the push.

NuGet.org validates new packages before serving them, which usually takes a few minutes. A retry right after a partial upload can’t see the package yet and fails with a conflict; wait a few minutes and retry.

## Environment Variables

| Name | Description |
| --- | --- |
| `NUGET_USER` | nuget.org user for [trusted publishing](#trusted-publishing), used when `trustedPublishingUser` isn’t set in the config |
| `NUGET_API_TOKEN` | NuGet [API token](https://www.nuget.org/account/apikeys). Required unless trusted publishing is enabled |
| `NUGET_DOTNET_BIN` | Path to .NET Core. Default: `dotnet` |

## Trusted Publishing

With [trusted publishing](https://learn.microsoft.com/nuget/nuget-org/trusted-publishing), Craft publishes to nuget.org from GitHub Actions without a long-lived API key, so there is no key to rotate or let expire.

When `trustedPublishingUser` (or the `NUGET_USER` environment variable) is set, Craft requests a GitHub Actions OIDC token for each `nuget` target and exchanges it at nuget.org for a temporary API key, which it then pushes with. Temporary keys are valid for 1 hour, so Craft gets a new one after 45 minutes.

To set it up:

1. On nuget.org, open **Trusted Publishing** from your account menu and add a policy for the repository and workflow that run `craft publish`. Enter the workflow file name only (for example `publish.yml`), and the GitHub Actions environment if the job uses one. Pick the user or organization that owns the packages as the policy owner: the policy covers all of its packages.
2. Give the publishing job the `id-token: write` permission.
3. Set `trustedPublishingUser` to the nuget.org user who **created** the policy (their profile name, not their email address). For a policy owned by an organization, this is still the member who created it, not the organization. If that member leaves the organization, the policy stops working.

```yaml
targets:
  - name: nuget
    trustedPublishingUser: sentry-bot
```


Alternatively, set the `NUGET_USER` environment variable in the publishing workflow; `trustedPublishingUser` takes precedence over it.

Trusted publishing only works with nuget.org: Craft fails if it’s enabled with a custom `serverUrl`.

## Examples

### Basic Usage

Publishes all `.nupkg` artifacts found:

```yaml
targets:
  - name: nuget
```


### Workspace Discovery

Automatically discovers and publishes all packages from a solution file in dependency order:

```yaml
targets:
  - name: nuget
    workspaces: true
```


### Workspace with Filtering

Publish only packages matching a pattern, excluding packable test apps:

```yaml
targets:
  - name: nuget
    workspaces: true
    solutionPath: Sentry.slnx
    includeWorkspaces: '/^Sentry/'
    excludeWorkspaces: '/(TrimTest|CrashableApp)$/'
```

## Navigation

- [Docs home](https://craft.sentry.dev/pr-preview/pr-1024/index.md)
- [Parent: Targets Overview](https://craft.sentry.dev/pr-preview/pr-1024/targets.md)
- [Previous: NPM](https://craft.sentry.dev/pr-preview/pr-1024/targets/npm.md)
- [Next: PowerShell](https://craft.sentry.dev/pr-preview/pr-1024/targets/powershell.md)
