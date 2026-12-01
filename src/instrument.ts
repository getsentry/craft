import { arch, hostname, platform, release, userInfo } from 'os';
import { init, getCurrentScope, close } from '@sentry/node';
import isCI from 'is-ci';
import { getPackageVersion } from './utils/version';

// Detect CI environment at runtime
const isCIEnv =
  isCI || process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true';

// Internal tab lookups are frequent and must not start a telemetry transport.
// Craft's own test suite runs the CLI bundle, and those runs are not usage.
if (!process.argv.includes('--get-yargs-completions') && !process.env.VITEST) {
  init({
    dsn: 'https://965f09d9d64681174a6617b1e11d7572@o1.ingest.us.sentry.io/4510674351620096',
    environment: isCIEnv ? 'github-ci' : process.env.NODE_ENV || 'development',
    release: `craft@${getPackageVersion()}`,
    tracesSampleRate: 1,
    // Retain transaction hooks and scope metadata when upgrading to SDK v11.
    traceLifecycle: 'static',
    // Craft ships as one bundle/SEA, without runtime-loadable SDK hook files.
    // Keep explicit spans and built-in diagnostics; module rewriting cannot run here.
    enableRuntimeChannelInjection: false,
    // SDK v11 defaults collect more data; preserve the previous privacy baseline.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: {
        request: { deny: ['forwarded', '-ip', 'remote-', 'via', '-user'] },
        response: { deny: ['forwarded', '-ip', 'remote-', 'via', '-user'] },
      },
      httpBodies: [],
      urlQueryParams: { deny: ['forwarded', '-ip', 'remote-', 'via', '-user'] },
      genAI: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      graphQL: { document: false, variables: false },
      frameContextLines: 7,
    },
    debug: Boolean(process.env.SENTRY_DEBUG),

    beforeSendTransaction: event => {
      event.server_name = undefined; // Server name might contain PII
      return event;
    },

    beforeSend: event => {
      const exceptions = event.exception?.values;
      if (!exceptions) {
        return event;
      }
      for (const exception of exceptions) {
        if (!exception.stacktrace || !exception.stacktrace.frames) {
          continue;
        }

        for (const frame of exception.stacktrace.frames) {
          if (!frame.filename) {
            continue;
          }

          const homeDir = process.env.HOME || process.env.USERPROFILE;
          if (homeDir) {
            frame.filename = frame.filename?.replace(homeDir, '~');
          }
        }
      }

      event.server_name = undefined; // Server name might contain PII
      return event;
    },
  });

  const scope = getCurrentScope();
  try {
    scope.setTag('os-username', userInfo().username);
  } catch {
    // userInfo() throws when the UID has no passwd entry, as in some containers.
  }
  scope.setTag('os-hostname', hostname());
  scope.setTag('os-platform', platform());
  scope.setTag('os-arch', arch());
  scope.setTag('os-release', release());

  scope.setExtra('argv', process.argv);
  scope.setExtra('craft-version', getPackageVersion());
  scope.setExtra('working-directory', process.cwd());

  function shutdown() {
    close();
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
