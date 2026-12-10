---
title: "Targets Overview"
description: "Overview of all available release targets"
url: "https://craft.sentry.dev/pr-preview/pr-1019/targets/"
---

# Targets Overview

Targets define where Craft publishes your release artifacts. Configure them in `.craft.yml` under the `targets` key.

## Available Targets

### Source control

| Target | Description |
| --- | --- |
| [GitHub](https://craft.sentry.dev/pr-preview/pr-1019/targets/github.md) | Create GitHub releases and tags |
| [Commit on Git Repository](https://craft.sentry.dev/pr-preview/pr-1019/targets/commit-on-git-repository.md) | Push to a git repository |

### Package registries

| Target | Description |
| --- | --- |
| [NPM](https://craft.sentry.dev/pr-preview/pr-1019/targets/npm.md) | Publish to NPM registry |
| [PyPI](https://craft.sentry.dev/pr-preview/pr-1019/targets/pypi.md) | Publish to Python Package Index |
| [Crates](https://craft.sentry.dev/pr-preview/pr-1019/targets/crates.md) | Publish Rust crates |
| [NuGet](https://craft.sentry.dev/pr-preview/pr-1019/targets/nuget.md) | Publish .NET packages |
| [Ruby Gems](https://craft.sentry.dev/pr-preview/pr-1019/targets/gem.md) | Publish Ruby gems |
| [Maven](https://craft.sentry.dev/pr-preview/pr-1019/targets/maven.md) | Publish to Maven Central |
| [Hex](https://craft.sentry.dev/pr-preview/pr-1019/targets/hex.md) | Publish Elixir packages |
| [pub.dev](https://craft.sentry.dev/pr-preview/pr-1019/targets/pub-dev.md) | Publish Dart/Flutter packages |
| [CocoaPods](https://craft.sentry.dev/pr-preview/pr-1019/targets/cocoapods.md) | Publish iOS/macOS pods |
| [PowerShell](https://craft.sentry.dev/pr-preview/pr-1019/targets/powershell.md) | Publish PowerShell modules |
| [UPM](https://craft.sentry.dev/pr-preview/pr-1019/targets/upm.md) | Publish Unity packages |
| [Homebrew](https://craft.sentry.dev/pr-preview/pr-1019/targets/brew.md) | Update Homebrew formulas |
| [MCP Registry](https://craft.sentry.dev/pr-preview/pr-1019/targets/mcp-registry.md) | Publish MCP servers to the official MCP Registry |

### Containers, cloud, and hosting

| Target | Description |
| --- | --- |
| [Docker](https://craft.sentry.dev/pr-preview/pr-1019/targets/docker.md) | Tag and push Docker images |
| [AWS Lambda Layer](https://craft.sentry.dev/pr-preview/pr-1019/targets/aws-lambda-layer.md) | Publish Lambda layers |
| [GCS](https://craft.sentry.dev/pr-preview/pr-1019/targets/gcs.md) | Upload to Google Cloud Storage |
| [GitHub Pages](https://craft.sentry.dev/pr-preview/pr-1019/targets/gh-pages.md) | Deploy static sites |
| [Cloudflare](https://craft.sentry.dev/pr-preview/pr-1019/targets/cloudflare.md) | Deploy static sites or Workers to Cloudflare |
| [Vercel](https://craft.sentry.dev/pr-preview/pr-1019/targets/vercel.md) | Deploy a prebuilt static site to Vercel |

### Sentry-specific

| Target | Description |
| --- | --- |
| [Registry](https://craft.sentry.dev/pr-preview/pr-1019/targets/registry.md) | Update Sentry release registry |
| [Symbol Collector](https://craft.sentry.dev/pr-preview/pr-1019/targets/symbol-collector.md) | Upload native symbols |
| [Sentry PyPI](https://craft.sentry.dev/pr-preview/pr-1019/targets/pypi.md#sentry-internal-pypi) (`sentry-pypi`) | Import a package into Sentry’s internal PyPI |

## Basic Configuration

```yaml
targets:
  - name: npm
  - name: github
```


## Per-target Options

These options can be applied to any target:

| Option | Description |
| --- | --- |
| `includeNames` | Regex pattern: only matched files are processed |
| `excludeNames` | Regex pattern: matched files are skipped |
| `id` | Unique ID to reference this target with `-t target[id]` |

Example:

```yaml
targets:
  - name: github
    includeNames: /^.*\.exe$/
    excludeNames: /^test.exe$/
  - name: registry
    id: browser
```


Targets run in the order they are listed.

## Running Specific Targets

Use the `-t` flag with `craft publish`:

```shell
# Publish to all targets
craft publish 1.2.3


# Publish to specific target
craft publish 1.2.3 -t npm


# Publish to target with ID
craft publish 1.2.3 -t registry[browser]


# Skip publishing (just merge branch)
craft publish 1.2.3 -t none
```

## Navigation

- [Docs home](https://craft.sentry.dev/pr-preview/pr-1019/index.md)
- [Previous: Contributing](https://craft.sentry.dev/pr-preview/pr-1019/contributing.md)

## Pages in this section

- [AWS Lambda Layer](https://craft.sentry.dev/pr-preview/pr-1019/targets/aws-lambda-layer.md)
- [Homebrew](https://craft.sentry.dev/pr-preview/pr-1019/targets/brew.md)
- [Cloudflare](https://craft.sentry.dev/pr-preview/pr-1019/targets/cloudflare.md)
- [CocoaPods](https://craft.sentry.dev/pr-preview/pr-1019/targets/cocoapods.md)
- [Commit on Git Repository](https://craft.sentry.dev/pr-preview/pr-1019/targets/commit-on-git-repository.md)
- [Crates](https://craft.sentry.dev/pr-preview/pr-1019/targets/crates.md)
- [Docker](https://craft.sentry.dev/pr-preview/pr-1019/targets/docker.md)
- [Google Cloud Storage](https://craft.sentry.dev/pr-preview/pr-1019/targets/gcs.md)
- [Ruby Gems](https://craft.sentry.dev/pr-preview/pr-1019/targets/gem.md)
- [GitHub Pages](https://craft.sentry.dev/pr-preview/pr-1019/targets/gh-pages.md)
- [GitHub](https://craft.sentry.dev/pr-preview/pr-1019/targets/github.md)
- [Hex](https://craft.sentry.dev/pr-preview/pr-1019/targets/hex.md)
- [Maven](https://craft.sentry.dev/pr-preview/pr-1019/targets/maven.md)
- [MCP Registry](https://craft.sentry.dev/pr-preview/pr-1019/targets/mcp-registry.md)
- [NPM](https://craft.sentry.dev/pr-preview/pr-1019/targets/npm.md)
- [NuGet](https://craft.sentry.dev/pr-preview/pr-1019/targets/nuget.md)
- [PowerShell](https://craft.sentry.dev/pr-preview/pr-1019/targets/powershell.md)
- [pub.dev](https://craft.sentry.dev/pr-preview/pr-1019/targets/pub-dev.md)
- [PyPI](https://craft.sentry.dev/pr-preview/pr-1019/targets/pypi.md)
- [Sentry Release Registry](https://craft.sentry.dev/pr-preview/pr-1019/targets/registry.md)
- [Symbol Collector](https://craft.sentry.dev/pr-preview/pr-1019/targets/symbol-collector.md)
- [Unity Package Manager](https://craft.sentry.dev/pr-preview/pr-1019/targets/upm.md)
- [Vercel](https://craft.sentry.dev/pr-preview/pr-1019/targets/vercel.md)
