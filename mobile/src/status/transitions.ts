/**
 * The worker-status state machine, as pure functions.
 *
 * ADR-014 puts transition legality on the device and deliberately *not* on the
 * server: the server accepts any status event it can parse, including an
 * illegal transition, so that a bug on this side leaves evidence in the log
 * rather than being silently refused at the boundary. That makes this file the
 * only place the rules exist, which is why it is pure and separately tested.
 *
 * The rule that carries weight is privacy's: it is reachable from `off_shift`
 * and nowhere else. A worker cannot go dark while they are on the clock, and
 * marking off-shift first is what closes the working period at real evidence
 * instead of leaving an open-ended gap nobody can account for.
 */

/**
 * The four declared states. Mirrors the server's CHECK constraint on
 * `worker_status_events.status` and `wire.Status*` — all three must agree, and
 * the contract test on the Go side is what pins its half.
 */
export type WorkerStatus = 'working' | 'on_break' | 'off_shift' | 'privacy';

export const WORKER_STATUSES: readonly WorkerStatus[] = [
  'working',
  'on_break',
  'off_shift',
  'privacy',
] as const;

export function isWorkerStatus(value: unknown): value is WorkerStatus {
  return typeof value === 'string' && (WORKER_STATUSES as readonly string[]).includes(value);
}

/**
 * A button the screen should offer.
 *
 * `hold` means press-and-hold rather than tap. It is set on exactly one
 * transition — ending work — because that is the one that stops the clock a
 * timesheet is built from, and a mis-tap there costs the worker real money.
 * Every other transition is cheap to undo by pressing the other button.
 */
export interface StatusAction {
  to: WorkerStatus;
  /** Verb about the work, never a restatement of the state. See ADR-014. */
  label: string;
  hold: boolean;
  /**
   * Label for the TalkBack custom action. A hold-only control is unreachable
   * with a screen reader, so every `hold` action must also expose an immediate
   * path; this is what that path is called.
   */
  accessibilityLabel: string;
}

const START_WORK: StatusAction = {
  to: 'working',
  label: 'Start work',
  hold: false,
  accessibilityLabel: 'Start work',
};

const TAKE_BREAK: StatusAction = {
  to: 'on_break',
  label: 'Take a break',
  hold: false,
  accessibilityLabel: 'Take a break',
};

const BACK_TO_WORK: StatusAction = {
  to: 'working',
  label: 'Back to work',
  hold: false,
  accessibilityLabel: 'Back to work',
};

const END_WORK: StatusAction = {
  to: 'off_shift',
  label: 'Hold to end work',
  hold: true,
  accessibilityLabel: 'End work for today',
};

const ENTER_PRIVACY: StatusAction = {
  to: 'privacy',
  label: 'Turn on privacy mode',
  hold: false,
  accessibilityLabel: 'Turn on privacy mode',
};

const EXIT_PRIVACY: StatusAction = {
  to: 'off_shift',
  label: 'Turn off privacy mode',
  hold: false,
  accessibilityLabel: 'Turn off privacy mode',
};

/**
 * The primary actions for a state, in the order they should appear.
 *
 * Privacy is excluded here and returned by `privacyActionFor` instead: it is
 * not a work transition and must not sit in the thumb path next to one. The
 * screen renders it below a divider, in its own section.
 */
export function actionsFor(current: WorkerStatus | null): StatusAction[] {
  switch (current) {
    // No status yet: a fresh install, before the worker has ever declared
    // anything. Tracking is off and the only move is to start.
    case null:
      return [START_WORK];
    case 'working':
      return [TAKE_BREAK, END_WORK];
    case 'on_break':
      return [BACK_TO_WORK, END_WORK];
    case 'off_shift':
      return [START_WORK];
    // Starting work from privacy is legal and clears privacy as a side effect,
    // so the worker is never stranded in a state they cannot leave by doing the
    // obvious thing.
    case 'privacy':
      return [START_WORK];
  }
}

/** The privacy control, when the current state offers one. */
export function privacyActionFor(current: WorkerStatus | null): StatusAction | null {
  if (current === 'off_shift') return ENTER_PRIVACY;
  if (current === 'privacy') return EXIT_PRIVACY;
  return null;
}

/**
 * Whether a transition is allowed from here.
 *
 * Derived from the two functions above rather than restated as a table, so a
 * button can never be offered for a transition this would refuse.
 */
export function canTransition(from: WorkerStatus | null, to: WorkerStatus): boolean {
  if (from === to) return false;
  const offered = actionsFor(from);
  const privacy = privacyActionFor(from);
  return offered.some((a) => a.to === to) || privacy?.to === to;
}

/**
 * Whether GPS should be running in this state.
 *
 * The hard guideline, stated by the project owner and recorded in ADR-014:
 * while working, GPS always tracks and uploads in real time unless offline.
 * Off shift it keeps tracking, for the same vehicle-recovery reason Samsara
 * does it. Privacy mode is the only state that stops it — and `null` is off
 * too, because a fresh install records nothing until the worker first says
 * "Start work".
 */
export function tracksLocation(status: WorkerStatus | null): boolean {
  return status === 'working' || status === 'on_break' || status === 'off_shift';
}
