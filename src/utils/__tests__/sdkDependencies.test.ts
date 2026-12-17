import { vi } from 'vitest';
import { readPackageDependencies } from '../sdkDependencies';

/** Stubs fetch with a URL → body map. Unknown URLs respond with 404. */
function mockFetch(bodies: Record<string, unknown>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL) => {
      const body = bodies[String(input)];
      if (body === undefined) {
        return new Response('Not Found', { status: 404 });
      }
      return new Response(
        typeof body === 'string' ? body : JSON.stringify(body),
      );
    }),
  );
}

describe('readPackageDependencies', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads npm dependencies, not peer dependencies', async () => {
    mockFetch({
      'https://registry.npmjs.org/@sentry/nextjs/11.0.0': {
        dependencies: { '@sentry/node': '11.0.0', '@sentry/react': '11.0.0' },
        peerDependencies: { '@sentry/bun': '11.0.0' },
      },
    });

    expect(
      await readPackageDependencies('npm:@sentry/nextjs', '11.0.0'),
    ).toEqual(['npm:@sentry/node', 'npm:@sentry/react']);
  });

  it('reads Maven compile and runtime dependencies', async () => {
    mockFetch({
      'https://repo1.maven.org/maven2/io/sentry/sentry-spring/8.0.0/sentry-spring-8.0.0.pom': `
        <project xmlns="http://maven.apache.org/POM/4.0.0">
          <dependencies>
            <dependency><groupId>io.sentry</groupId><artifactId>sentry</artifactId></dependency>
            <dependency><groupId>io.sentry</groupId><artifactId>sentry-reactor</artifactId><scope>runtime</scope></dependency>
            <dependency><groupId>org.springframework</groupId><artifactId>spring-web</artifactId><scope>provided</scope></dependency>
            <dependency><groupId>io.sentry</groupId><artifactId>sentry-okhttp</artifactId><optional>true</optional></dependency>
          </dependencies>
        </project>`,
    });

    expect(
      await readPackageDependencies('maven:io.sentry:sentry-spring', '8.0.0'),
    ).toEqual(['maven:io.sentry:sentry', 'maven:io.sentry:sentry-reactor']);
  });

  it('reads NuGet dependencies of every target framework', async () => {
    mockFetch({
      'https://api.nuget.org/v3-flatcontainer/sentry.aspnetcore/5.0.0/sentry.aspnetcore.nuspec': `
        <package><metadata><dependencies>
          <group targetFramework="net8.0"><dependency id="Sentry.Extensions.Logging" version="5.0.0" /></group>
          <group targetFramework="net9.0"><dependency id="Sentry.Extensions.Logging" version="5.0.0" /></group>
        </dependencies></metadata></package>`,
    });

    expect(
      await readPackageDependencies('nuget:Sentry.AspNetCore', '5.0.0'),
    ).toEqual([
      'nuget:Sentry.Extensions.Logging',
      'nuget:Sentry.Extensions.Logging',
    ]);
  });

  it('reads minified Packagist versions with a "v" prefix', async () => {
    mockFetch({
      'https://repo.packagist.org/p2/sentry/sentry-laravel.json': {
        packages: {
          'sentry/sentry-laravel': [
            { version: 'v5.0.0', require: { 'sentry/sentry': '^5.0' } },
            { version: 'v4.1.0' },
            { version: 'v4.0.0', require: '__unset' },
          ],
        },
      },
    });

    expect(
      await readPackageDependencies('composer:sentry/sentry-laravel', '4.1.0'),
    ).toEqual(['composer:sentry/sentry']);
    expect(
      await readPackageDependencies('composer:sentry/sentry-laravel', '4.0.0'),
    ).toEqual([]);
  });

  it('reads RubyGems runtime dependencies and pub dependencies', async () => {
    mockFetch({
      'https://rubygems.org/api/v2/rubygems/sentry-rails/versions/6.0.0.json': {
        dependencies: { runtime: [{ name: 'sentry-ruby' }], development: [] },
      },
      'https://pub.dev/api/packages/sentry_flutter/versions/9.0.0': {
        pubspec: { dependencies: { sentry: '9.0.0' } },
      },
    });

    expect(await readPackageDependencies('gem:sentry-rails', '6.0.0')).toEqual([
      'gem:sentry-ruby',
    ]);
    expect(
      await readPackageDependencies('pub:sentry_flutter', '9.0.0'),
    ).toEqual(['pub:sentry']);
  });

  it('returns undefined for registries it cannot read', async () => {
    expect(
      await readPackageDependencies('github:getsentry/sentry-native', '1.0.0'),
    ).toBeUndefined();
  });

  it('throws when the registry does not serve the version yet', async () => {
    mockFetch({});

    await expect(
      readPackageDependencies('npm:@sentry/node', '99.0.0'),
    ).rejects.toThrow('404');
  });
});
