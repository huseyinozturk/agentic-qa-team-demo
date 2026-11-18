// The only place with an address: the API host and the build id.
import { Platform } from 'react-native';

// iOS reaches the host directly; the Android emulator reaches it as 10.0.2.2.
export const API_URL: string =
  process.env.EXPO_PUBLIC_API_URL ?? (Platform.OS === 'android' ? 'http://10.0.2.2:4010' : 'http://127.0.0.1:4010');

export const BUILD_ID: string = process.env.EXPO_PUBLIC_BUILD_ID ?? 'dev';
