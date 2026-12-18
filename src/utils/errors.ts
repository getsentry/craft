import { logger } from '../logger';
import { isDryRun } from './helpers';
import { captureException } from '@sentry/node';

/**
 * Custom error class that describes client configuration errors
 */
export class ConfigurationError extends Error {
  // We have to do the following because of: https://github.com/Microsoft/TypeScript/issues/13965
  // Otherwise we cannot use instanceof later to catch a given type
  /** Error prototype */
  public __proto__: Error;

  public constructor(message?: string) {
    const trueProto = new.target.prototype;
    super(message);

    this.__proto__ = trueProto;
  }
}

/**
 * Raised when automatic versioning finds no commits since the last release.
 */
export class NothingToReleaseError extends ConfigurationError {}

/**
 * Writes an error or message to "error" log if in dry-mode, throws an error
 * otherwise
 *
 * @param error Error object or error message
 * @param errorLogger Optional logger to use
 */
export function reportError(
  error: unknown,
  errorLogger: {
    error: (...message: string[]) => void;
    [key: string]: any;
  } = logger,
): void {
  if (!isDryRun()) {
    // wrap the error in an Error object if it isn't already one
    const errorObj = error instanceof Error ? error : new Error(String(error));
    throw errorObj;
  } else {
    // conversely, convert the error to a string if it isn't already one
    const errorStr = typeof error === 'string' ? error : String(error);
    errorLogger.error(`[dry-run] ${errorStr}`);
  }
}

/**
 * Processes an uncaught exception on the global level
 *
 * Sends the error to Sentry if Sentry SDK is configured.
 * It is expected that the program is terminated soon after
 * this function is called.
 *
 * @param e Error (exception) object to handle
 */

export function handleGlobalError(e: any): void {
  if (!(e instanceof ConfigurationError)) {
    captureException(e);
  }
  logger.error(e);
  process.exitCode = 1;
}
