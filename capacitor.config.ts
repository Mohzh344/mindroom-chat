import type { CapacitorConfig } from '@capacitor/cli';

// Native shells (iOS, Android) load the production build from `dist/`.
const capacitorConfig: CapacitorConfig = {
  appId: 'chat.mindroom.app',
  appName: 'MindRoom',
  webDir: 'dist',
  backgroundColor: '#1A1A1A',
  ios: {
    // iPhone and iPad get the mobile layout.
    preferredContentMode: 'mobile',
  },
  plugins: {
    SplashScreen: {
      launchShowDuration: 3000,
      launchAutoHide: true,
      launchFadeOutDuration: 200,
    },
    StatusBar: {
      // Android enables edge-to-edge after this legacy startup flag is applied.
      // SystemBars then owns Android insets; the iOS bridge overrides this flag.
      overlaysWebView: false,
      // The default app background, so the bar does not stand out before the theme loads.
      backgroundColor: '#1A1A1A',
    },
    SystemBars: {
      // Matches `<meta name="viewport" ... viewport-fit=cover>` to avoid initial Android inset shift.
      initialViewportFitValueHint: 'cover',
    },
  },
};

export default capacitorConfig;
