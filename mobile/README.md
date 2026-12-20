# Artifactry mobile apps (iOS + Android)

A [Capacitor 9](https://capacitorjs.com) shell around the web app. The apps
load **https://app.artifactry.app** in a native WebView, so every web deploy
ships to the apps too, with no app-store release. What the shell adds is what a
browser can't do:

| Feature | Android | iOS |
| --- | --- | --- |
| App icon, splash, offline screen | yes | yes |
| Sign in (email code) | yes, inside the app | yes, inside the app |
| **Share to Artifactry** from other apps | links, text, files | links and text (needs the Share Extension below) |
| Artifact / share / handoff / invite links open the app | yes (App Links) | yes (Universal Links, paid team) |
| Back button closes sheets, then goes back | yes | n/a |
| Camera / photo library in Upload | yes | yes |

The web side lives in `public/static/native.js` (a no-op in a browser) and
`src/routes/mobileapp.ts` (the `/.well-known` link-association files).

- Bundle / application id: `app.artifactry.mobile`
- App Group: `group.app.artifactry.mobile`
- URL scheme: `artifactry://`

## Requirements

- Node.js 24+
- iOS: macOS with Xcode 27 (iOS 16+ targets). There's no CocoaPods: plugins come
  in through Swift Package Manager.
- Android: Android Studio with SDK 37 (minSdk 26)

## Run it

```bash
cd mobile
npm install
npx cap sync          # copies config + plugins into ios/ and android/
npm run ios           # opens Xcode → pick a Simulator → Run
npm run android       # opens Android Studio → pick an emulator or phone → Run
```

You don't need a paid account for the Simulator, the Android emulator or your own
Android phone. On an iPhone, a free Apple ID works for 7-day builds (Xcode, then
Signing & Capabilities, then Team), but App Groups and Associated Domains don't.
So the share extension and Universal Links wait for the paid account.

Run `npx cap sync` again after changing `capacitor.config.json` or
adding a plugin. A change to the web app needs nothing here: deploy it, then
relaunch the app.

### Point the app at a local server

To try local web changes, temporarily set `server.url` in
`capacitor.config.json` to your machine's LAN address, for example
`http://192.168.1.20:3000`. Add `"cleartext": true` under `server` for
Android, then run `npx cap sync`. Don't commit that.

## Icons and splash

The sources are in `assets/` (generated from the brand symbol). To regenerate
the native sizes:

```bash
npm run assets
```

## Store release checklist

1. **Apple Developer Program** ($99 a year). In Xcode, set the Team on the App target.
2. **Universal Links and the App Group (iOS):** rename
   `ios/App/App/App.entitlements.paid-team` to `App.entitlements` and drag it
   into the App target. Then go to Build Settings, Code Signing Entitlements, and enter `App/App.entitlements`.
   In `wrangler.jsonc`, set `IOS_APP_IDS` to `<TEAM_ID>.app.artifactry.mobile`,
   then deploy. Check that
   `https://app.artifactry.app/.well-known/apple-app-site-association` answers JSON.
3. **iOS share extension** (links and text):
   1. In Xcode, choose File, New, Target, then **Share Extension**. Name it
      `ShareExtension` and use the bundle id `app.artifactry.mobile.ShareExtension`.
      Don't activate the scheme.
   2. Delete the template's `ShareViewController.swift`, `MainInterface.storyboard`
      and `Info.plist`. Add the three files from `ios/ShareExtension/` to the
      new target instead. In its Build Settings, set Info.plist File to
      `ShareExtension/Info.plist` and Code Signing Entitlements to
      `ShareExtension/ShareExtension.entitlements`.
   3. Set the extension's iOS Deployment Target to 16.0, then build and run the app.
      In Safari, tap Share, then Artifactry.
4. **Google Play Console** ($25, one time). Create the app with package `app.artifactry.mobile`.
   Build a release bundle in Android Studio (Build, Generate Signed App Bundle).
   Enrol in Play App Signing, then copy the SHA-256 fingerprint from Play Console
   (Test and release, App integrity, App signing). Put it in
   `ANDROID_CERT_SHA256` in `wrangler.jsonc` (separate several fingerprints with commas;
   add your upload key's fingerprint too if you sideload release builds), then deploy.
5. Store listings: screenshots, a privacy policy URL, and the account-deletion
   URL that both stores require for apps with sign-in.

## Known gaps (follow-ups)

- **iOS file sharing.** The page is served from `https://app.artifactry.app`,
  and iOS WebViews can't read files from the App Group on that origin. The
  fix is a small native plugin that passes the file bytes to the page, or an
  upload straight from the extension.
- **Downloads.** The artifact Download button navigates to the file, and the
  in-app WebView doesn't save it. The fix is to route downloads through the
  native share sheet with `@capacitor/share` and `@capacitor/filesystem`.
- **Push notifications** (for shares, handoffs and invites): this needs APNs/FCM
  keys and a server-side sender.
- Apple's guideline 4.2 rejects apps that are only a website. The share
  extension, Universal Links and push are what make this app more than that, so
  ship at least the share extension before the first App Store submission.
