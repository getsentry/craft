---
title: "Contributing"
description: "How to contribute to Craft"
url: "https://craft.sentry.dev/pr-preview/pr-1018/contributing/"
---

# Contributing

Thank you for your interest in contributing to Craft! This guide will help you get started.

## Development Setup

### Prerequisites

- Node.js v22+ (managed by [Volta](https://volta.sh/))
- pnpm

### Installation

```bash
# Clone the repository
git clone https://github.com/getsentry/craft.git
cd craft


# Install dependencies
pnpm install --frozen-lockfile
```


## Development Commands

| Command | Description |
| --- | --- |
| `pnpm build` | Build the project (outputs to `dist/craft`) |
| `pnpm test` | Run tests |
| `pnpm lint` | Run ESLint |
| `pnpm fix` | Auto-fix lint issues |

### Manual Testing

To test your changes locally:

```bash
pnpm build && ./dist/craft
```


## Project Structure

```plaintext
src/
├── __mocks__/           # Test mocks
├── __tests__/           # Test files (*.test.ts)
├── artifact_providers/  # Artifact provider implementations
├── commands/            # CLI command implementations
├── schemas/             # JSON schema and TypeScript types
├── status_providers/    # Status provider implementations
├── targets/             # Release target implementations
├── types/               # Shared TypeScript types
├── utils/               # Utility functions
├── config.ts            # Configuration loading
├── index.ts             # CLI entry point
└── logger.ts            # Logging utilities
```


## Code Style

- **TypeScript** throughout the codebase
- **Prettier** for formatting (single quotes, no arrow parens)
- **ESLint** with `@typescript-eslint/recommended`
- Unused variables prefixed with `_` are allowed

## Testing

- Tests use **Jest** with `ts-jest`
- Test files are in `src/__tests__/` with the `*.test.ts` pattern

```bash
# Run all tests
pnpm test


# Run tests in watch mode
pnpm test:watch
```


## Adding a New Target

1. Create a new file in `src/targets/` (e.g., `myTarget.ts`)
2. Implement the `BaseTarget` interface
3. Register the target in `src/targets/index.ts`
4. Add configuration schema in `src/schemas/`
5. Write tests in `src/__tests__/`
6. Document the target in `docs/src/content/docs/targets/` and list it in the [targets overview](https://craft.sentry.dev/pr-preview/pr-1018/targets.md)

## Pull Requests

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Run tests and linting
5. Submit a pull request

## Questions?

- Open an issue on [GitHub](https://github.com/getsentry/craft/issues)
- Check existing issues and pull requests

## Standalone executables

`pnpm build` keeps producing the portable JavaScript bundle used by npm and existing downloads. `pnpm build:binary` additionally embeds the pinned Node version into standalone executables for Linux x64/arm64, Apple Silicon macOS, and Windows x64. Use the Node version pinned by Volta in `package.json`; Fossilize’s CLI uses that local Node version for all four cross-built executables. Cross-building macOS executables from Linux or Windows also requires [`rcodesign`](https://github.com/indygreg/apple-platform-rs/releases) on PATH for ad-hoc signing. The Ubuntu CI build installs it; the macOS verification jobs use Apple’s `codesign` to verify the shipped signatures before execution.

Executables are written to `dist-bin/`, with gzip archives for Unix, `.exe` files for Windows. The `.node-cache/` directory caches downloaded Node runtimes. Fossilize ad-hoc signs macOS binaries; Developer ID signing/notarization and Windows Authenticode are not configured. The existing Ubuntu build job cross-builds all four executables once. Platform verification jobs download those artifacts and run each executable outside the checkout without Node on PATH, exercise a dry-run against a local Git remote, and test the npm tarball.

## Navigation

- [Docs home](https://craft.sentry.dev/pr-preview/pr-1018/index.md)
- [Previous: CLI](https://craft.sentry.dev/pr-preview/pr-1018/cli.md)
- [Next: Targets Overview](https://craft.sentry.dev/pr-preview/pr-1018/targets.md)
