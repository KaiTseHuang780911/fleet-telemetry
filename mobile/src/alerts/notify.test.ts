/**
 * The Android half of the shift alert, against a fake phone.
 *
 * The fake keeps channels and the notification shade as state, so these tests
 * ask what the worker would see rather than which calls were made.
 */

import type {
  Notification,
  NotificationChannelInput,
  NotificationHandler,
  NotificationRequestInput,
} from 'expo-notifications';
import { AndroidImportance } from 'expo-notifications/build/NotificationChannelManager.types';

import { at } from '../testing';
import type { ShiftAlert } from './shift-ended';

interface Shown {
  title: unknown;
  body: unknown;
  trigger: NotificationRequestInput['trigger'];
  channelId: string;
  /** The channel as it was when the notification was posted. */
  channel: NotificationChannelInput | undefined;
}

// Jest lifts jest.mock above everything else, and only lets the factory use
// outside variables whose names start with "mock".
const mockPhone = {
  channels: new Map<string, NotificationChannelInput>(),
  shade: new Map<string, Shown>(),
  granted: false,
  answer: true,
  /** Channels that existed at each prompt. */
  prompts: [] as string[][],
  /** Decides what happens to a notification that arrives with the app open. */
  handler: null as NotificationHandler | null,
};

jest.mock('expo-notifications', () => ({
  ...jest.requireActual<object>('expo-notifications/build/NotificationChannelManager.types'),
  setNotificationHandler: (handler: NotificationHandler | null) => {
    mockPhone.handler = handler;
  },
  setNotificationChannelAsync: async (id: string, channel: NotificationChannelInput) => {
    // A turn of the event loop, so a caller that does not wait is caught.
    await new Promise((resolve) => setTimeout(resolve, 0));
    mockPhone.channels.set(id, channel);
    return null;
  },
  getNotificationChannelAsync: async (id: string) => mockPhone.channels.get(id) ?? null,
  scheduleNotificationAsync: async ({ identifier, content, trigger }: NotificationRequestInput) => {
    const id = identifier ?? `random-${mockPhone.shade.size}`;
    const channelId =
      trigger !== null && typeof trigger === 'object' && 'channelId' in trigger
        ? String(trigger.channelId)
        : 'none';
    mockPhone.shade.set(id, {
      title: content.title,
      body: content.body,
      trigger,
      channelId,
      channel: mockPhone.channels.get(channelId),
    });
    return id;
  },
  dismissNotificationAsync: async (id: string) => {
    mockPhone.shade.delete(id);
  },
  getPermissionsAsync: async () => ({ granted: mockPhone.granted }),
  requestPermissionsAsync: async () => {
    mockPhone.prompts.push([...mockPhone.channels.keys()]);
    mockPhone.granted = mockPhone.answer;
    return { granted: mockPhone.granted };
  },
}));

/**
 * Loads notify.ts as a new process would, remembering nothing. The phone keeps
 * its state, as a real one does when Android restarts the app.
 */
function startProcess(): typeof import('./notify') {
  jest.resetModules();
  mockPhone.handler = null; // Lives in the process, unlike the rest of the phone.
  // jest-expo pretends to be iOS, and this app only ships for Android.
  const { Platform } = jest.requireActual<typeof import('react-native')>('react-native');
  jest.replaceProperty(Platform, 'OS', 'android');
  // "Actual" is only notify.ts itself; the mock above still stands under it.
  return jest.requireActual<typeof import('./notify')>('./notify');
}

const loud: ShiftAlert = { title: 'Your shift was ended for you', body: 'Ended Mon 17:02', quiet: false };
const quiet: ShiftAlert = { ...loud, body: 'Ended Tue 17:02', quiet: true };

/** The one notification on screen. Fails if there are none, or two. */
function onlyShown(): Shown {
  expect(mockPhone.shade.size).toBe(1);
  return at([...mockPhone.shade.values()], 0, 'shade');
}

/**
 * Whether Android would sound or vibrate. Below DEFAULT it never does, whatever
 * else the channel says; at DEFAULT and above, an omitted sound means the
 * default sound, and only an explicit null is silent.
 */
function disturbs(channel: NotificationChannelInput | undefined): boolean {
  if (channel === undefined) throw new Error('posted to a channel that does not exist');
  if (channel.importance < AndroidImportance.DEFAULT) return false;
  return (
    channel.sound !== null || channel.enableVibrate === true || Boolean(channel.vibrationPattern)
  );
}

beforeEach(() => {
  mockPhone.channels.clear();
  mockPhone.shade.clear();
  mockPhone.granted = false;
  mockPhone.answer = true;
  mockPhone.prompts = [];
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('showing the alert', () => {
  // The background task runs in its own process start and never asks for
  // permission. Posting to a missing channel does not fail: expo falls back to
  // a loud channel of its own, which would sound at 01:00.
  it('has a channel to use even when permission was never requested', async () => {
    const { shiftAlerts } = startProcess();

    await shiftAlerts.show(loud);

    const shown = onlyShown();
    expect(shown).toMatchObject({ title: loud.title, body: loud.body });
    expect(shown.channel).toBeDefined();
    // Nothing but a channel: any other field would schedule it for later.
    expect(shown.trigger).toEqual({ channelId: shown.channelId });
  });

  it('sounds by day and not by night', async () => {
    const { shiftAlerts } = startProcess();

    await shiftAlerts.show(loud);
    const day = onlyShown();
    await shiftAlerts.show(quiet);
    const night = onlyShown();

    // Android fixes sound per channel, so one channel cannot do both.
    expect(night.channelId).not.toBe(day.channelId);
    expect(disturbs(day.channel)).toBe(true);
    expect(disturbs(night.channel)).toBe(false);
    expect(Number(day.channel?.importance)).toBeGreaterThan(Number(night.channel?.importance));
  });

  it('replaces an alert already showing, even one from before a restart', async () => {
    await startProcess().shiftAlerts.show(loud);
    await startProcess().shiftAlerts.show(quiet);

    expect(onlyShown().body).toBe(quiet.body);
  });
});

describe('with the app open', () => {
  // Without a handler expo drops the notification, and this one is raised once.
  // Loading the file has to be enough: nothing else runs before an alert.
  it('still shows the alert', async () => {
    startProcess();

    const { handler } = mockPhone;
    if (handler === null) throw new Error('no notification handler was registered');
    const behavior = await handler.handleNotification({} as Notification);

    // The type requires a sound answer, and false mutes the alert whatever its
    // channel says. True leaves it to the channel, so night is still silent.
    expect(behavior).toMatchObject({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
    });
  });
});

describe('clearing the alert', () => {
  // Raised by the background task, cleared by the app: the identifier has to be
  // fixed, not remembered.
  it('removes an alert raised before a restart, and nothing else', async () => {
    const other: Shown = { title: 'x', body: 'x', trigger: null, channelId: 'x', channel: undefined };
    mockPhone.shade.set('somebody-elses', other);
    await startProcess().shiftAlerts.show(loud);
    expect(mockPhone.shade.size).toBe(2);

    await startProcess().shiftAlerts.clear();

    expect([...mockPhone.shade.keys()]).toEqual(['somebody-elses']);
  });

  it('does nothing when no alert is showing', async () => {
    const { shiftAlerts } = startProcess();
    await expect(shiftAlerts.clear()).resolves.toBeUndefined();
  });
});

describe('asking permission', () => {
  // Android 13 will not show the prompt to an app that has no channel.
  it('creates both channels before it asks', async () => {
    const { requestAlertPermission, shiftAlerts } = startProcess();

    await requestAlertPermission();

    const existed = at(mockPhone.prompts, 0, 'prompts');
    await shiftAlerts.show(loud);
    expect(existed).toContain(onlyShown().channelId);
    await shiftAlerts.show(quiet);
    expect(existed).toContain(onlyShown().channelId);
  });

  it.each([
    { answer: true, name: 'allows' },
    { answer: false, name: 'refuses' },
  ])('answers $answer when the worker $name alerts', async ({ answer }) => {
    mockPhone.answer = answer;
    const { requestAlertPermission } = startProcess();

    await expect(requestAlertPermission()).resolves.toBe(answer);
  });
});
