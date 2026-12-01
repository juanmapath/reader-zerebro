import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.cloudreader.byoc',
  appName: 'CloudReader',
  webDir: 'out',
  server: {
    androidScheme: 'https',
  },
};

export default config;
