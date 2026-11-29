import { Platform, Alert } from 'react-native';
import * as Notifications from 'expo-notifications';
import Constants from 'expo-constants';
import { apiPatch } from './api';

const EAS_PROJECT_ID = '186f259e-7f65-45b0-85ca-77788730578a';

// Controls how notifications are handled when the app is in the FOREGROUND
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert:  true,
    shouldShowBanner: true,
    shouldShowList:   true,
    shouldPlaySound:  true,
    shouldSetBadge:   true,
  }),
});

export async function setupNotificationChannels() {
  if (Platform.OS === 'android') {
    try {
      await Notifications.setNotificationChannelAsync('observant_alerts_v2', {
        name: 'Urgent Security Alerts',
        importance: Notifications.AndroidImportance.MAX,
        vibrationPattern: [0, 300, 200, 300],
        sound: 'default',
        enableVibrate: true,
        showBadge: true,
        enableLights: true,
        lightColor: '#EF4444',
        lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
        bypassDnd: true,
      });
      await Notifications.setNotificationChannelAsync('observant_alerts', {
        name: 'Security operations alerts',
        importance: Notifications.AndroidImportance.MAX,
        vibrationPattern: [0, 250, 250, 250],
        sound: 'default',
        enableVibrate: true,
        showBadge: true,
        enableLights: true,
        lightColor: '#FFBF00',
        lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
      });
    } catch (err) {
      console.warn('[Observant] Error setting Android notification channels:', err.message);
    }
  }
}

// Immediately initialize Android channels on module import
setupNotificationChannels().catch(() => {});

const canReceiveNotifications = permission => {
  if (!permission) return false;
  if (Platform.OS !== 'ios') return permission.granted || permission.status === 'granted';
  const status = permission.ios?.status;
  return permission.granted || [
    Notifications.IosAuthorizationStatus.AUTHORIZED,
    Notifications.IosAuthorizationStatus.PROVISIONAL,
    Notifications.IosAuthorizationStatus.EPHEMERAL,
  ].includes(status);
};

export async function getNotificationPermissionStatus() {
  try {
    const permission = await Notifications.getPermissionsAsync();
    return canReceiveNotifications(permission);
  } catch {
    return false;
  }
}

export async function registerPushNotifications(showAlertOnError = false) {
  try {
    await setupNotificationChannels();

    let permission = await Notifications.getPermissionsAsync();
    if (!canReceiveNotifications(permission)) {
      permission = await Notifications.requestPermissionsAsync({
        ios: {
          allowAlert: true,
          allowBadge: true,
          allowSound: true,
          provideAppNotificationSettings: true,
        },
      });
    }

    if (!canReceiveNotifications(permission)) {
      const status = Platform.OS === 'ios' ? permission.ios?.status : permission.status;
      console.warn(`[Observant] Push notifications are not authorized (status: ${status || 'unknown'}).`);
      if (showAlertOnError) {
        Alert.alert(
          'Notifications Disabled',
          'Push notifications are currently disabled for Observant. Please open device Settings > Apps > Observant > Notifications and enable Allow Notifications.',
          [{ text: 'OK' }]
        );
      }
      return false;
    }

    const projectId = Constants.easConfig?.projectId
      || Constants.expoConfig?.extra?.eas?.projectId
      || EAS_PROJECT_ID;

    const token = await Notifications.getExpoPushTokenAsync({ projectId });

    if (token?.data) {
      await apiPatch('/api/auth/me/fcm-token', { fcmToken: token.data });
      console.log('[Observant] Push token successfully registered on server:', token.data);
      return true;
    }
    return false;
  } catch (error) {
    console.warn('[Observant] Push registration failed:', error.message);
    if (showAlertOnError) {
      Alert.alert('Push Registration Error', error.message || 'Unable to register push notifications.', [{ text: 'OK' }]);
    }
    return false;
  }
}

export async function sendLocalTestNotification() {
  await setupNotificationChannels();
  return Notifications.scheduleNotificationAsync({
    content: {
      title: '⚡ Observant Alert Test',
      body: 'Notifications, sound, and vibration are active on this device.',
      channelId: 'observant_alerts_v2',
      sound: true,
    },
    trigger: null, // trigger immediately
  });
}
