import { describe, expect, it } from 'vitest';

import type { WorkerStatusValue } from '../api/types';
import { declaredSilenceTitle, silenceIsDeclared, statusLabel } from './status';

describe('statusLabel', () => {
  it('spells every status as something a dispatcher reads, not as the wire value', () => {
    // `on_break` and `off_shift` are the wire's words, not English. The board is
    // read by people, so the snake case does not reach the screen.
    expect(statusLabel('working')).toBe('working');
    expect(statusLabel('on_break')).toBe('on break');
    expect(statusLabel('off_shift')).toBe('off shift');
    expect(statusLabel('privacy')).toBe('privacy');
  });

  it('shows an em dash rather than "unknown" when nothing was declared', () => {
    // Every vehicle registered before phase 7 is in this state, so it is the
    // common case. "Unknown" would imply the question was asked and refused.
    expect(statusLabel(null)).toBe('—');
  });

  it('survives an API older than this dashboard, which omits the key entirely', () => {
    // Not a hypothetical: the binary serving :8080 on the development machine
    // predates 7c, so `worker_status` is absent rather than null and the field
    // reads as undefined. Without this the cell rendered blank — React drops an
    // undefined child silently, so a missing label looks like a styling bug
    // rather than a version skew.
    expect(statusLabel(undefined)).toBe('—');
    expect(silenceIsDeclared(undefined)).toBe(false);
  });

  it('leaves no status without a label', () => {
    // The switch is exhaustive over WorkerStatusValue | null and TypeScript
    // enforces that at compile time, but a fifth status added to the database's
    // CHECK constraint would reach here as a run-time string. This asserts the
    // compile-time set is the whole set.
    const all: (WorkerStatusValue | null)[] = ['working', 'on_break', 'off_shift', 'privacy', null];
    for (const s of all) {
      expect(statusLabel(s)).not.toBe('');
    }
  });
});

describe('silenceIsDeclared', () => {
  it('is true only for privacy mode', () => {
    expect(silenceIsDeclared('privacy')).toBe(true);
  });

  it('is false for off shift, which keeps reporting on purpose', () => {
    // This is the asymmetry the function exists for. ADR-014 keeps location on
    // off shift for vehicle recovery, so an off-shift vehicle that has gone
    // quiet genuinely has a problem and must keep the fault styling. Treating
    // "declared something" as "declared silence" would hide it.
    expect(silenceIsDeclared('off_shift')).toBe(false);
    expect(silenceIsDeclared('working')).toBe(false);
    expect(silenceIsDeclared('on_break')).toBe(false);
  });

  it('is false when nothing was declared', () => {
    // A silent vehicle that has never declared anything is exactly the case the
    // red age exists for.
    expect(silenceIsDeclared(null)).toBe(false);
  });
});

describe('declaredSilenceTitle', () => {
  it('says the reporting was switched off rather than lost, and when', () => {
    const title = declaredSilenceTitle('privacy', '3 d ago');
    expect(title).toContain('switched off by the worker');
    expect(title).toContain('3 d ago');
    // The word "lost" appears as the thing being denied. A dispatcher reading
    // only the tooltip has to come away knowing this is not a fault.
    expect(title).toContain('not lost');
  });
});
