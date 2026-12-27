/** Shows the shift alert as an Android notification. See ADR-020. */

import * as Notifications from 'expo-notifications';

import type { ShiftAlerts } from './shift-ended';

// Fixed, so the app can remove an alert the background task raised.
const ALERT_ID = 'shift-ended';

// Android fixes sound and vibration when a channel is created. Changing either
// later needs a new id.
const DAY_CHANNEL = 'shift-ended-day';
const NIGHT_CHANNEL = 'shift-ended-night';

// At module load, because expo drops a notification that arrives with the app
// open unless a handler is already there.
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    // False would mute both channels. True leaves it to the channel.
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});

/** Does nothing for a channel that exists, so it is safe before every alert. */
async function createChannels(): Promise<void> {
  await Notifications.setNotificationChannelAsync(DAY_CHANNEL, {
    name: 'Shift ended',
    importance: Notifications.AndroidImportance.HIGH,
    enableVibrate: true,
  });
  await Notifications.setNotificationChannelAsync(NIGHT_CHANNEL, {
    name: 'Shift ended (night, silent)',
    // LOW never sounds or vibrates, and still appears in the shade.
    importance: Notifications.AndroidImportance.LOW,
  });
}

export const shiftAlerts: ShiftAlerts = {
  async show({ title, body, quiet }) {
    // Here too, because the background task never asks for permission, and expo
    // sends an alert with no channel to a loud one of its own.
    await createChannels();
    await Notifications.scheduleNotificationAsync({
      identifier: ALERT_ID,
      content: { title, body },
      // Only a channel means now.
      trigger: { channelId: quiet ? NIGHT_CHANNEL : DAY_CHANNEL },
    });
  },

  async clear() {
    await Notifications.dismissNotificationAsync(ALERT_ID);
  },
};

/** Android 13 and later ask; older versions just answer. */
export async function requestAlertPermission(): Promise<boolean> {
  // Android 13 shows no prompt to an app that has no channel.
  await createChannels();
  return (await Notifications.requestPermissionsAsync()).granted;
}
