/**
 * Background live-location sharing, WITHOUT "Always" location.
 *
 * A live share (services/liveLocationShare.js) runs expo-location's
 * startLocationUpdatesAsync while the user is sharing:
 *
 *   iOS     — needs `location` in UIBackgroundModes. With the while-in-use
 *             permission, updates started in the foreground keep coming in the
 *             background and the status bar shows the blue location pill.
 *   Android — expo-location's LocationTaskService (declared in the library
 *             manifest, foregroundServiceType="location") runs as a foreground
 *             service with a notification. Android 14+ needs
 *             FOREGROUND_SERVICE_LOCATION; while-in-use permission is enough
 *             because the service starts while the app is in the foreground.
 *
 * Deliberately NOT expo-location's own config plugin: it writes the
 * NSLocationAlways* keys (default text), which the location-consent handoff
 * says must stay out — the app never asks for "Always". Also not
 * expo-task-manager's plugin (it only adds the unneeded `fetch` mode).
 *
 * Android release builds are EAS cloud prebuilds from app.json plugins, so this
 * must stay registered there; the local ios/ and android/ trees carry the same
 * two edits by hand (prebuild is not run locally).
 */
const { withInfoPlist, withAndroidManifest } = require('expo/config-plugins');

const FGS_LOCATION = 'android.permission.FOREGROUND_SERVICE_LOCATION';
const FGS = 'android.permission.FOREGROUND_SERVICE';

const withIosBackgroundLocation = (config) => withInfoPlist(config, (cfg) => {
  const modes = Array.isArray(cfg.modResults.UIBackgroundModes) ? cfg.modResults.UIBackgroundModes : [];
  if (!modes.includes('location')) modes.push('location');
  cfg.modResults.UIBackgroundModes = modes;
  // Never "Always" (see header).
  delete cfg.modResults.NSLocationAlwaysUsageDescription;
  delete cfg.modResults.NSLocationAlwaysAndWhenInUseUsageDescription;
  return cfg;
});

const withAndroidLocationService = (config) => withAndroidManifest(config, (cfg) => {
  const manifest = cfg.modResults.manifest;
  manifest['uses-permission'] = manifest['uses-permission'] || [];
  [FGS, FGS_LOCATION].forEach((name) => {
    if (!manifest['uses-permission'].some((p) => p?.$?.['android:name'] === name)) {
      manifest['uses-permission'].push({ $: { 'android:name': name } });
    }
  });
  return cfg;
});

module.exports = (config) => withAndroidLocationService(withIosBackgroundLocation(config));
