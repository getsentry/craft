import { XMLParser } from 'fast-xml-parser';

/** Timeout for each request to a package registry */
const REQUEST_TIMEOUT_MS = 30 * 1000;

/** Maven scopes of the dependencies that ship with a package */
const MAVEN_RUNTIME_SCOPES = new Set(['compile', 'runtime']);

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  isArray: name => name === 'dependency' || name === 'group',
});

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`${url} responded with ${response.status}`);
  }
  return response.text();
}

async function fetchJson(url: string): Promise<any> {
  return JSON.parse(await fetchText(url));
}

/**
 * Reads the names of the runtime dependencies of one version of a package,
 * from the public registry it was published to, keyed by the canonical name
 * prefix of that registry.
 */
const DEPENDENCY_READERS: Record<
  string,
  (name: string, version: string) => Promise<string[]>
> = {
  npm: async (name, version) =>
    Object.keys(
      (await fetchJson(`https://registry.npmjs.org/${name}/${version}`))
        .dependencies ?? {},
    ),
  pub: async (name, version) =>
    Object.keys(
      (
        await fetchJson(
          `https://pub.dev/api/packages/${name}/versions/${version}`,
        )
      ).pubspec.dependencies ?? {},
    ),
  gem: async (name, version) =>
    (
      await fetchJson(
        `https://rubygems.org/api/v2/rubygems/${name}/versions/${version}.json`,
      )
    ).dependencies.runtime.map((d: { name: string }) => d.name),
  composer: async (name, version) => {
    // Packagist minifies the list: each version only has the fields that
    // differ from the one before it, and "__unset" removes a field.
    let release: { version?: string; require?: unknown } = {};
    for (const entry of (
      await fetchJson(`https://repo.packagist.org/p2/${name}.json`)
    ).packages[name]) {
      release = { ...release, ...entry };
      if (release.version?.replace(/^v/, '') === version) {
        return release.require && release.require !== '__unset'
          ? Object.keys(release.require)
          : [];
      }
    }
    throw new Error(`Packagist has no version ${version} of ${name}`);
  },
  nuget: async (name, version) => {
    const id = name.toLowerCase();
    const nuspec = xmlParser.parse(
      await fetchText(
        `https://api.nuget.org/v3-flatcontainer/${id}/${version.toLowerCase()}/${id}.nuspec`,
      ),
    );
    // Dependencies are either listed directly or grouped by target framework.
    const { dependency = [], group = [] } =
      nuspec.package.metadata.dependencies ?? {};
    return [
      ...dependency,
      ...group.flatMap((g: { dependency?: unknown[] }) => g.dependency ?? []),
    ].map((d: { id: string }) => d.id);
  },
  maven: async (name, version) => {
    const [groupId, artifactId] = name.split(':');
    const pom = xmlParser.parse(
      await fetchText(
        `https://repo1.maven.org/maven2/${groupId.replace(/\./g, '/')}/${artifactId}/${version}/${artifactId}-${version}.pom`,
      ),
    );
    return (pom.project.dependencies?.dependency ?? [])
      .filter(
        (d: { scope?: string; optional?: unknown }) =>
          MAVEN_RUNTIME_SCOPES.has(d.scope ?? 'compile') &&
          String(d.optional) !== 'true',
      )
      .map(
        (d: { groupId: string; artifactId: string }) =>
          `${d.groupId}:${d.artifactId}`,
      );
  },
};

/**
 * Reads the canonical names of the runtime dependencies of a published
 * package version. Peer, optional, development and test dependencies don't
 * count.
 *
 * @param canonical The package's canonical name, such as "npm:@sentry/nextjs"
 * @param version The published version
 * @returns The dependencies, or undefined when Craft can't read them for the
 *   package's registry
 * @throws When the registry doesn't serve the version, for example because it
 *   hasn't indexed it yet
 */
export async function readPackageDependencies(
  canonical: string,
  version: string,
): Promise<string[] | undefined> {
  const separator = canonical.indexOf(':');
  const registry = canonical.slice(0, separator);
  const reader = DEPENDENCY_READERS[registry];
  if (!reader) {
    return undefined;
  }
  const names = await reader(canonical.slice(separator + 1), version);
  return names.map(name => `${registry}:${name}`);
}
