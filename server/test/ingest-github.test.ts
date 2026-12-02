/**
 * Unit tests for the GitHub Actions ingest agent's pure helpers.
 * The DB and triggers are mocked; only mapRunStatus is exercised here.
 */

import { describe, it, expect, vi } from 'vitest';

vi.mock('../db/connection.js', () => ({
  db: {
    prepare: () => ({ get: () => undefined, run: () => ({}), all: () => [] }),
  },
}));
vi.mock('../triggers.js', () => ({ afterBuildInsert: () => {} }));

const { mapRunStatus } = await import('../agents/ingest-github.js');

describe('mapRunStatus', () => {
  it.each([
    ['queued', null, 'pending'],
    ['waiting', null, 'pending'],
    ['in_progress', null, 'running'],
    ['completed', 'success', 'success'],
    ['completed', 'neutral', 'success'],
    ['completed', 'failure', 'failure'],
    ['completed', 'timed_out', 'failure'],
    ['completed', 'startup_failure', 'failure'],
    ['completed', 'action_required', 'unstable'],
    ['completed', 'cancelled', 'aborted'],
    ['completed', 'skipped', 'aborted'],
  ])('status=%s conclusion=%s -> %s', (status, conclusion, expected) => {
    expect(mapRunStatus(status, conclusion)).toBe(expected);
  });
});
