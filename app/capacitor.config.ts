import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "cn.nexcore.work",
  appName: "NexCode",
  webDir: "dist",
  server: {
    androidScheme: "http",
    cleartext: true
  },
  android: {
    allowMixedContent: true
  }
};

export default config;
