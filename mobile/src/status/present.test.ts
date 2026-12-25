/**
 * What the screen says about a status.
 *
 * These are the decisions worth asserting on, which is why they live outside
 * the component: driving them through a rendered tree would be testing React.
 */

import {
  endedForYouNote,
  formatElapsed,
  formatSince,
  present,
  presentationAgreesWithMachine,
  syncLine,
} from './present';
import { actionsFor, WORKER_STATUSES } from './transitions';

describe('present', () => {
  it('gives every state a distinct word', () => {
    const words = [null, ...WORKER_STATUSES].map((s) => present(s).word);
    expect(new Set(words).size).toBe(words.length);
  });

  it('gives working, on break and off shift distinct tones', () => {
    // These three are the ones a worker must tell apart at arm's length in
    // sunlight. Privacy shares `dim` with "no status yet" deliberately: both
    // mean the app is not recording, which is the thing that matters.
    expect(present('working').tone).toBe('good');
    expect(present('on_break').tone).toBe('warn');
    expect(present('off_shift').tone).toBe('info');
  });

  it('never describes a state with a verb', () => {
    for (const s of [null, ...WORKER_STATUSES]) {
      const word = present(s).word.toLowerCase();
      expect(word.startsWith('start')).toBe(false);
      expect(word.startsWith('take')).toBe(false);
      expect(word.startsWith('end')).toBe(false);
      expect(word.startsWith('hold')).toBe(false);
    }
  });

  /**
   * The invariant that keeps the copy honest. "Working" with tracking off is a
   * broken app, and this is the duplicate most likely to drift, because the
   * tracking note is hand-written per state.
   */
  it('agrees with the state machine about tracking, in every state', () => {
    for (const s of [null, ...WORKER_STATUSES]) {
      expect(presentationAgreesWithMachine(s)).toBe(true);
    }
  });

  it('explains itself wherever tracking is surprising', () => {
    // Off shift still tracks; privacy does not; a fresh install does not yet.
    // All three contradict a reasonable guess, so all three carry a note.
    expect(present('off_shift').trackingNote).toMatch(/recovery/i);
    expect(present('privacy').trackingNote).toMatch(/no positions/i);
    expect(present(null).trackingNote).toMatch(/start work/i);
  });

  it('stays silent where tracking is unsurprising', () => {
    expect(present('working').trackingNote).toBeNull();
    expect(present('on_break').trackingNote).toBeNull();
  });

  it('tells a worker in privacy mode what the dispatcher can still see', () => {
    // A privacy feature that overstates itself is worse than none. The
    // dispatcher does learn that privacy is on — ADR-014 requires exactly that,
    // so a quiet device is not mistaken for a flat battery.
    expect(present('privacy').trackingNote).toMatch(/dispatcher/i);
    expect(present('privacy').trackingNote).toMatch(/not where you are/i);
  });
});

describe('formatElapsed', () => {
  it.each([
    [0, 'just now'],
    [59_000, 'just now'],
    [60_000, '1m'],
    [12 * 60_000, '12m'],
    [60 * 60_000, '1h 0m'],
    [(6 * 60 + 12) * 60_000, '6h 12m'],
    // Not collapsed into days: a working period measured in days is a defect
    // worth seeing in full, not rounding away.
    [50 * 60 * 60_000, '50h 0m'],
  ])('renders %ims as %s', (ms, want) => {
    expect(formatElapsed(ms)).toBe(want);
  });

  it('does not render a negative elapsed time as a duration', () => {
    // Device clock moved backwards, or a declaration arrived with a future
    // timestamp. Neither should render "-3h 00m".
    expect(formatElapsed(-60_000)).toBe('just now');
  });
});

describe('formatSince', () => {
  it('shows the wall clock and the elapsed time together', () => {
    const since = new Date('2026-12-21T08:04:00Z');
    const now = new Date('2026-12-21T14:16:00Z');
    const line = formatSince(since, now);
    expect(line).toMatch(/^since /);
    expect(line).toContain('6h 12m');
  });
});

describe('syncLine', () => {
  it('reports a queued declaration without calling it a fault', () => {
    const line = syncLine(3);
    expect(line.text).toBe('Waiting to send \u00b7 3 changes queued');
    // Offline is the normal operating condition here. Colouring it as a warning
    // would train the worker to ignore the one colour that should mean
    // something.
    expect(line.tone).toBe('dim');
  });

  it('counts one queued change in the singular', () => {
    expect(syncLine(1).text).toBe('Waiting to send \u00b7 1 change queued');
  });

  it('confirms only when nothing is left queued', () => {
    expect(syncLine(0)).toEqual({ text: 'All changes sent', tone: 'good' });
  });

  it('never claims a send while anything is still queued', () => {
    for (const depth of [1, 2, 50]) {
      expect(syncLine(depth).tone).not.toBe('good');
      expect(syncLine(depth).text).not.toMatch(/sent/i);
    }
  });
});

describe('endedForYouNote', () => {
  it('explains a shift the server ended, and what to do about it', () => {
    const note = endedForYouNote('off_shift', 'server');
    expect(note).toMatch(/ended for you/);
    // Names the button by its exact label, so the two cannot drift apart.
    expect(note).toContain(actionsFor('off_shift')[0]?.label);
    expect(note).toMatch(/tell your dispatcher/);
  });

  it('says nothing about a status the worker declared, or one restored to working', () => {
    expect(endedForYouNote('off_shift', 'worker')).toBeNull();
    expect(endedForYouNote('off_shift', undefined)).toBeNull();
    expect(endedForYouNote('working', 'server')).toBeNull();
    expect(endedForYouNote(null, undefined)).toBeNull();
  });
});
