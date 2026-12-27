/**
 * The worker status screen (slice 7b).
 *
 * Governed by ADR-014. The shape of this screen follows from one fact: it is
 * the only surface in the app that writes a *claim* rather than a measurement,
 * and the claim feeds a timesheet. So the current state is the largest thing
 * here, the evidence that the claim is being backed sits directly under it, and
 * the one transition that stops the clock needs a deliberate gesture.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Animated, Easing, Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import type { LocalStatus } from '../queue/sqlite';
import { declare, type StatusDeps } from '../status/service';
import {
  endedForYouNote,
  formatSince,
  present,
  syncLine,
  type StatusTone,
} from '../status/present';
import {
  actionsFor,
  isWorkerStatus,
  privacyActionFor,
  type StatusAction,
  type WorkerStatus,
} from '../status/transitions';

/** How long "Hold to end work" must be held. */
const HOLD_MS = 600;

export interface StatusScreenProps {
  /** Null while the database is still opening. */
  deps: StatusDeps | null;
  /** The newest local declaration, polled by the host. */
  current: LocalStatus | null;
  /** Status declarations still in the outbox. */
  pending: number;
  /**
   * Clock sampled by the host's poll, not read during render. `Date.now()` in a
   * render body makes the render impure — two renders of identical state would
   * produce different output, which React may not assume. Same reason App.tsx
   * samples `polledAt`.
   */
  nowMs: number;
  /** Called after a successful declaration so the host can re-poll at once. */
  onChanged: () => void;
  onLog: (line: string) => void;
}

export function StatusScreen({
  deps,
  current,
  pending,
  nowMs,
  onChanged,
  onLog,
}: StatusScreenProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A status string from SQLite is just text until it is checked. Narrowing it
  // here rather than casting means an unrecognised value from a future schema
  // renders as "no status yet" instead of crashing the screen.
  const status: WorkerStatus | null =
    current && isWorkerStatus(current.status) ? current.status : null;

  const view = present(status);
  const actions = useMemo(() => actionsFor(status), [status]);
  const privacyAction = useMemo(() => privacyActionFor(status), [status]);
  const sync = syncLine(pending);
  const endedForYou = endedForYouNote(status, current?.source);

  const since = useMemo(
    () => (current ? new Date(current.recordedAt) : null),
    [current],
  );

  const run = useCallback(
    async (to: WorkerStatus) => {
      if (!deps || busy) return;
      setBusy(true);
      setError(null);
      try {
        const result = await declare(deps, status, to);
        if (result.ok) {
          onLog(`status -> ${to}`);
          onChanged();
        } else {
          setError(result.reason);
          onLog(`status refused: ${result.reason}`);
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        // Named, not swallowed. A declaration that failed to save and said
        // nothing is the one failure this screen must never have.
        setError(`Could not save that. ${reason}`);
        onLog(`status failed: ${reason}`);
      } finally {
        setBusy(false);
      }
    },
    [deps, busy, status, onChanged, onLog],
  );

  if (!deps) {
    return (
      <View style={styles.screen} testID="status-loading">
        <Text style={styles.dim}>Opening…</Text>
      </View>
    );
  }

  return (
    <View style={styles.screen} testID="status-screen">
      <View style={styles.hero}>
        <Text style={[styles.word, toneStyle(view.tone)]} testID="status-word">
          {view.word}
        </Text>
        {since ? (
          <Text style={styles.since} testID="status-since">
            {formatSince(since, new Date(nowMs))}
          </Text>
        ) : null}
        {endedForYou ? (
          <Text style={styles.endedForYou} testID="status-ended-for-you">
            {endedForYou}
          </Text>
        ) : null}
      </View>

      <View style={styles.evidence}>
        <View style={styles.evidenceRow}>
          {/* A drawn dot, not a bullet character: a glyph standing in for an
              indicator inherits the font's metrics and never aligns, and it is
              read aloud as punctuation. */}
          <View
            style={[styles.dot, view.trackingOn ? styles.dotOn : styles.dotOff]}
            testID={view.trackingOn ? 'tracking-on' : 'tracking-off'}
          />
          <Text style={styles.evidenceText}>
            {view.trackingOn ? 'Location tracking on' : 'Location tracking off'}
          </Text>
        </View>
        {view.trackingNote ? (
          <Text style={styles.note} testID="tracking-note">
            {view.trackingNote}
          </Text>
        ) : null}
        <Text
          style={[styles.sync, sync.tone === 'good' ? styles.syncGood : styles.dim]}
          testID="sync-line"
        >
          {sync.text}
        </Text>
      </View>

      {error ? (
        <View style={styles.error} testID="status-error">
          <Text style={styles.errorText}>{error}</Text>
        </View>
      ) : null}

      {/* Pushes the controls into the thumb zone. This screen is used
          one-handed, outdoors, often with gloves. */}
      <View style={styles.spacer} />

      <View style={styles.actions}>
        {actions.map((action, index) =>
          action.hold ? (
            <HoldButton
              key={action.to + action.label}
              action={action}
              disabled={busy}
              onComplete={() => void run(action.to)}
            />
          ) : (
            <TapButton
              key={action.to + action.label}
              action={action}
              primary={index === 0}
              disabled={busy}
              onPress={() => void run(action.to)}
            />
          ),
        )}
      </View>

      {privacyAction ? (
        // Below a divider and outside the action stack on purpose: privacy is
        // not a work transition and must never sit in the path of a thumb
        // reaching for one.
        <View style={styles.privacy}>
          <View style={styles.divider} />
          <Text style={styles.privacyBlurb}>
            Privacy mode stops location tracking completely. Your dispatcher is told that you
            turned it on, so a quiet device is not mistaken for a dead battery.
          </Text>
          <TapButton
            action={privacyAction}
            primary={false}
            disabled={busy}
            onPress={() => void run(privacyAction.to)}
          />
        </View>
      ) : null}
    </View>
  );
}

function TapButton({
  action,
  primary,
  disabled,
  onPress,
}: {
  action: StatusAction;
  primary: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      testID={`status-action-${action.to}`}
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={action.accessibilityLabel}
      accessibilityState={{ disabled }}
      // The button is already 64dp, but the slop covers a glove's contact
      // patch landing just outside the edge.
      hitSlop={8}
      style={({ pressed }) => [
        styles.button,
        primary ? styles.buttonPrimary : styles.buttonQuiet,
        pressed && styles.buttonPressed,
        disabled && styles.buttonDisabled,
      ]}
    >
      <Text style={styles.buttonText}>{action.label}</Text>
    </Pressable>
  );
}

/**
 * Press-and-hold, for the transition that stops the timesheet clock.
 *
 * Three properties matter and each one was a decision:
 *
 * - The label states the gesture at rest ("Hold to end work"). Press-and-hold
 *   is undiscoverable otherwise, which is the real cost of choosing it.
 * - Releasing early resets in silence. An aborted gesture is not an error and
 *   must not be reported as one.
 * - It exposes an `accessibilityActions` entry. TalkBack cannot reliably drive
 *   a long press, so a hold-only destructive control is unreachable with a
 *   screen reader; the custom action is the equivalent path, not a nicety.
 */
function HoldButton({
  action,
  disabled,
  onComplete,
}: {
  action: StatusAction;
  disabled: boolean;
  onComplete: () => void;
}) {
  // `useState` with an initialiser rather than `useRef(new Animated.Value(0))`:
  // both give one stable instance for the component's life, but reading
  // `ref.current` during render is exactly what React tells you not to do, and
  // the lint rule that catches it is right even though the ref idiom is
  // widespread in React Native examples.
  const [progress] = useState(() => new Animated.Value(0));
  const [holding, setHolding] = useState(false);

  // Cancels the animation if the button unmounts mid-hold, which otherwise
  // fires the completion callback against a gone component.
  useEffect(() => () => progress.stopAnimation(), [progress]);

  const start = () => {
    if (disabled) return;
    setHolding(true);
    Animated.timing(progress, {
      toValue: 1,
      duration: HOLD_MS,
      // Linear, deliberately. The fill is a progress bar, not an entrance: an
      // eased fill would misreport how much of the hold is left.
      easing: Easing.linear,
      // Width cannot be driven on the native thread.
      useNativeDriver: false,
    }).start(({ finished }) => {
      if (!finished) return;
      setHolding(false);
      progress.setValue(0);
      onComplete();
    });
  };

  const cancel = () => {
    progress.stopAnimation(() => progress.setValue(0));
    setHolding(false);
  };

  return (
    <Pressable
      testID={`status-action-${action.to}`}
      onPressIn={start}
      onPressOut={cancel}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={action.accessibilityLabel}
      accessibilityHint="Press and hold for most of a second to confirm"
      accessibilityState={{ disabled, busy: holding }}
      accessibilityActions={[{ name: 'activate', label: action.accessibilityLabel }]}
      onAccessibilityAction={() => onComplete()}
      hitSlop={8}
      style={[styles.button, styles.buttonQuiet, disabled && styles.buttonDisabled]}
    >
      <Animated.View
        pointerEvents="none"
        testID="hold-progress"
        style={[
          styles.holdFill,
          {
            width: progress.interpolate({
              inputRange: [0, 1],
              outputRange: ['0%', '100%'],
            }),
          },
        ]}
      />
      <Text style={styles.buttonText}>{action.label}</Text>
    </Pressable>
  );
}

function toneStyle(tone: StatusTone) {
  switch (tone) {
    case 'good':
      return styles.toneGood;
    case 'warn':
      return styles.toneWarn;
    case 'info':
      return styles.toneInfo;
    case 'dim':
      return styles.toneDim;
  }
}

// Named font families, never a bare `fontWeight`: Android synthesises the bold
// and clips the end of the label, so "Start work" was drawn as "Start". See the
// longer note beside the same constants in App.tsx.
const bold = Platform.select({
  android: { fontFamily: 'sans-serif-medium', fontWeight: 'normal' as const },
  default: { fontWeight: '600' as const },
});
const heavy = Platform.select({
  android: { fontFamily: 'sans-serif-black', fontWeight: 'normal' as const },
  default: { fontWeight: '700' as const },
});

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: '#0d1117',
    paddingHorizontal: 20,
    paddingTop: 24,
    paddingBottom: 24,
  },

  hero: { marginBottom: 20 },
  word: {
    fontSize: 40,
    ...heavy,
    // Display type at this size needs the tracking pulled in; the floor is
    // -0.04em and this sits inside it.
    letterSpacing: -1,
  },
  since: { color: '#8b949e', fontSize: 13, marginTop: 6 },

  // Full-strength text, not the dim used for notes: it is about paid hours and
  // is the reason the word above it is not what the worker expects.
  endedForYou: { color: '#e6edf3', fontSize: 15, lineHeight: 22, marginTop: 12 },

  toneGood: { color: '#3fb950' },
  toneWarn: { color: '#e3b341' },
  // GitHub-dark's link blue. The one colour added to App.tsx's palette by this
  // screen: off-shift needs to be distinct from working, break and privacy at a
  // glance, and the existing four leave no fourth state readable.
  toneInfo: { color: '#58a6ff' },
  toneDim: { color: '#8b949e' },

  evidence: { gap: 6 },
  evidenceRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  dot: { width: 10, height: 10, borderRadius: 5 },
  dotOn: { backgroundColor: '#3fb950' },
  // An outline, not a filled grey circle: "off" should read as absence.
  dotOff: { borderWidth: 1.5, borderColor: '#8b949e' },
  evidenceText: { color: '#e6edf3', fontSize: 15 },
  note: { color: '#8b949e', fontSize: 13, lineHeight: 19 },
  sync: { fontSize: 13, marginTop: 2 },
  syncGood: { color: '#3fb950' },
  dim: { color: '#8b949e', fontSize: 13 },

  error: {
    marginTop: 16,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#f85149',
    backgroundColor: '#161b22',
  },
  errorText: { color: '#f85149', fontSize: 14, lineHeight: 20 },

  spacer: { flex: 1, minHeight: 24 },

  actions: { gap: 12 },
  button: {
    minHeight: 64,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    // Contains the hold fill.
    overflow: 'hidden',
  },
  // #1b7a2f rather than App.tsx's #238636: the existing green gives #e6edf3
  // only 3.92:1, under the 4.5:1 floor for a label this size. This is the
  // nearest shade in the same hue that clears it, at 4.59:1.
  buttonPrimary: { backgroundColor: '#1b7a2f' },
  buttonQuiet: { backgroundColor: '#21262d', borderWidth: 1, borderColor: '#30363d' },
  buttonPressed: { opacity: 0.85 },
  buttonDisabled: { opacity: 0.5 },
  buttonText: { color: '#e6edf3', fontSize: 17, ...bold },

  holdFill: { position: 'absolute', left: 0, top: 0, bottom: 0, backgroundColor: '#30363d' },

  privacy: { marginTop: 20, gap: 12 },
  divider: { height: 1, backgroundColor: '#30363d' },
  privacyBlurb: { color: '#8b949e', fontSize: 13, lineHeight: 19 },
});
