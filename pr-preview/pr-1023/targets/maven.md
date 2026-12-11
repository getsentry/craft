---
title: "Maven"
description: "Publish packages to Maven Central"
url: "https://craft.sentry.dev/pr-preview/pr-1023/targets/maven/"
---

# Maven

PGP signs and publishes packages to Maven Central.

Tip

Set the logging level to `trace` to see command output.

## Configuration

| Option | Description |
| --- | --- |
| `mavenCliPath` | Path to Maven CLI (must be executable) |
| `mavenSettingsPath` | Path to Maven `settings.xml` |
| `mavenRepoId` | Maven server ID in `settings.xml` |
| `mavenRepoUrl` | Maven repository URL |
| `android` | Android configuration object or `false` |
| `kmp` | Kotlin Multiplatform configuration or `false` |

### Android Configuration

| Option | Description |
| --- | --- |
| `distDirRegex` | Pattern for distribution directory names |
| `fileReplaceeRegex` | Pattern for module name substring to replace |
| `fileReplacerStr` | Replacement string for Android distribution file |

### KMP Configuration

| Option | Description |
| --- | --- |
| `rootDistDirRegex` | Pattern for root distribution directory |
| `appleDistDirRegex` | Pattern for Apple platform directories |
| `klibDistDirRegex` | Pattern for JS/WASM directories |

## Distributions

Each artifact that the target picks up is a ZIP file, such as `my-lib.zip`, with a directory of the same name, `my-lib/`, at its root. That directory holds a `pom-default.xml` and the files the POM describes.

### Classified Files

A distribution whose POM has `<packaging>pom</packaging>` can also publish files with a classifier, the way `com.google.protobuf:protoc` publishes one executable per platform. Name each file `<directory name>-<classifier>.<type>`. For example, `sentry-cli/sentry-cli-linux-x86_64.gz` is published with classifier `linux-x86_64` and type `gz`. A classifier can’t contain a dot. Maven Central doesn’t require sources or Javadoc JARs for this packaging.

A `<directory name>.module` file, Gradle module metadata, is uploaded too, without a classifier. Its variants can point Gradle at the classified files by attributes such as `OperatingSystemFamily` and `MachineArchitecture`.

## Environment Variables

| Name | Description |
| --- | --- |
| `OSSRH_USERNAME` | Sonatype repository username |
| `OSSRH_PASSWORD` | Sonatype repository password |
| `GPG_PASSPHRASE` | Passphrase for GPG private key |
| `GPG_PRIVATE_KEY` | GPG private key (optional, uses default if not set) |

## Examples

### Without Android

```yaml
targets:
  - name: maven
    mavenCliPath: scripts/mvnw.cmd
    mavenSettingsPath: scripts/settings.xml
    mavenRepoId: ossrh
    mavenRepoUrl: https://oss.sonatype.org/service/local/staging/deploy/maven2/
    android: false
```


### With Android

```yaml
targets:
  - name: maven
    mavenCliPath: scripts/mvnw.cmd
    mavenSettingsPath: scripts/settings.xml
    mavenRepoId: ossrh
    mavenRepoUrl: https://oss.sonatype.org/service/local/staging/deploy/maven2/
    android:
      distDirRegex: /^sentry-android-.*$/
      fileReplaceeRegex: /\d\.\d\.\d(-SNAPSHOT)?/
      fileReplacerStr: release.aar
```

## Navigation

- [Docs home](https://craft.sentry.dev/pr-preview/pr-1023/index.md)
- [Parent: Targets Overview](https://craft.sentry.dev/pr-preview/pr-1023/targets.md)
- [Previous: Hex](https://craft.sentry.dev/pr-preview/pr-1023/targets/hex.md)
- [Next: MCP Registry](https://craft.sentry.dev/pr-preview/pr-1023/targets/mcp-registry.md)
