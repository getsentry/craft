import { afterEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../config', async importOriginal => ({
  ...(await importOriginal<typeof import('../../config')>()),
  getConfiguration: vi.fn(),
  getWorkspaceNames: vi.fn(() => []),
}));

import { getConfiguration, getWorkspaceNames } from '../../config';
import { findConfigProblems, handler, validateMain } from '../validate';

describe('findConfigProblems', () => {
  test('accepts a valid configuration', () => {
    expect(
      findConfigProblems({
        targets: [
          { name: 'npm', includeNames: '/\\.tgz$/' },
          { name: 'github' },
        ],
        requireNames: ['/^pkg-.*$/'],
      }),
    ).toEqual([]);
  });

  test('reports unknown targets', () => {
    expect(findConfigProblems({ targets: [{ name: 'nmp' }] })).toEqual([
      'Unknown target "nmp". craft publish skips it.',
    ]);
  });

  test('reports duplicate target IDs, but not distinct ones', () => {
    expect(
      findConfigProblems({
        targets: [
          { name: 'docker', id: 'a' },
          { name: 'docker', id: 'b' },
          { name: 'docker', id: 'a' },
        ],
      }),
    ).toEqual(['Duplicate target "docker[a]". Give each one a unique "id".']);
  });

  test('reports patterns that are not regex strings', () => {
    expect(
      findConfigProblems({
        targets: [{ name: 'npm', excludeNames: '*.tgz' }],
        requireNames: ['pkg'],
      }),
    ).toEqual([
      'Target "npm" excludeNames: "*.tgz" is not a /regex/ string.',
      'requireNames: "pkg" is not a /regex/ string.',
    ]);
  });
});

describe('validateMain', () => {
  test('checks every workspace when none is selected', () => {
    vi.mocked(getWorkspaceNames).mockReturnValueOnce(['a', 'b']);
    vi.mocked(getConfiguration)
      .mockReturnValueOnce({ targets: [{ name: 'github' }] })
      .mockReturnValueOnce({ targets: [{ name: 'nmp' }] });

    expect(validateMain()).toEqual([
      'Workspace "b": Unknown target "nmp". craft publish skips it.',
    ]);
  });
});

describe('handler', () => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  test('fails when the configuration has problems', () => {
    vi.mocked(getConfiguration).mockReturnValueOnce({
      targets: [{ name: 'nmp' }],
    });
    handler();
    expect(process.exitCode).toBe(1);
  });

  test('fails when the configuration does not load', () => {
    vi.mocked(getConfiguration).mockImplementationOnce(() => {
      throw new Error('Cannot parse configuration file');
    });
    handler();
    expect(process.exitCode).toBe(1);
  });

  test('passes a valid configuration', () => {
    vi.mocked(getConfiguration).mockReturnValueOnce({
      targets: [{ name: 'github' }],
    });
    handler();
    expect(process.exitCode).toBeUndefined();
  });
});
