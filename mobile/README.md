# tavya for Android and iOS

A thin [Capacitor 8](https://capacitorjs.com) shell (`io.tavya.app`). Its WebView loads the hosted console from `server.url`; nothing from `web/` is bundled. The shell adds what a browser tab can't do well:

- **Voice**: `Capacitor.Plugins.SpeechRecognition` (Android: `@capacitor-community/speech-recognition`; iOS: the Swift port in `ios/App/App/SpeechRecognitionPlugin.swift`, because that package has no Swift Package Manager support).
- **Push**: `Capacitor.Plugins.PushNotifications`, delivered through Firebase Cloud Messaging on both platforms (iOS gets APNs via FCM, so the token the app reports is an FCM token).
- **Sign-in in the system browser**: `Capacitor.Plugins.TavyaSignIn.open({ url, callbackScheme: 'io.tavya.app' })` resolves `{ url }` with the `io.tavya.app://signed-in?…` callback, or rejects with code `cancelled`. Android uses a Custom Tab (`TavyaSignInPlugin.java`); iOS uses `ASWebAuthenticationSession` (`TavyaSignInPlugin.swift`).

- **Entry points from the phone** (wiki `features/phone-apps` § Entry points). Each becomes a link the console's `openAppLink` handles, handed over by Capacitor's `App` plugin (`appUrlOpen`, kept until the page listens, so a cold start or a sign-in first loses nothing): `io.tavya.app://ask?voice=1`, `io.tavya.app://new`, `io.tavya.app://for-me`, `io.tavya.app://share`, `io.tavya.app://open?path=/…`, and verified `https://tavya.io/…` links.
  - **Share to tavya**: Android `ACTION_SEND`/`SEND_MULTIPLE` on `MainActivity` (`ShareInbox.java`); iOS the `ShareExtension` target, writing to the app group `group.io.tavya.app` (`Shared/TavyaShared.swift`). The console reads the items through `Capacitor.Plugins.TavyaPhone` (`takeShare`, `readShareFile` in base64 chunks, `finishShare`).
  - **Siri and Shortcuts** (iOS 16+): `App/TavyaIntents.swift` (Ask, New task, What's for me), calling the API with the device token (`TavyaServer.swift`, `Shared/DeviceToken.swift`).
  - **Android**: `ACTION_ASSIST` (tavya as the digital-assistant app), the Quick Settings tile (`AskTileService`), the For-me widget (`ForMeWidget`, refreshed by `TavyaPhone.setContext`, by FCM data messages in `TavyaMessagingService` and every 30 min), App Links (`LinkActivity`, excluding `AppLinks.EXCLUDED_PATHS`).
  - **Device token**: `TavyaSignIn.saveDeviceToken` / `clearDeviceToken`; kept encrypted (Android Keystore, iOS Keychain in the app group's access group) and refreshed one at a time per account (`TavyaServer`), because it rotates on every use.
- **Several accounts** (wiki `features/apps-multi-account`): `Capacitor.Plugins.TavyaAccounts` (`list`, `use`, `add`, `cancelAdd`, `remove`, `here`, `route`, event `accounts`; the same interface as the desktop app's), drawn by the console in its profile menu. Each account has a slot: its own browser storage (Android: a WebView profile `tavya-<slot>`, androidx.webkit `MULTI_PROFILE`; iOS 17+: `WKWebsiteDataStore(forIdentifier:)`), device token (Android: preferences entry `token:<slot>`; iOS: Keychain account `slot:<slot>`) and offline files (`accounts/<slot>/`). Slot `default` is where the one-account app kept everything, so an update needs no new sign-in and an older app opens as that account. The phone keeps one WebView: switching recreates it on the other slot (Android `MainActivity.load`, iOS `TavyaBridgeViewController`). The list (no secrets) is `Accounts.java` (preferences `tavya-accounts`) and `TavyaAccounts.swift` (app-group defaults `accounts`). Siri, the widget and Share use the account in front; camera backup stays with the account that turned it on.

The console detects the app with `window.Capacitor?.isNativePlatform?.()` and the `tavya-app` user-agent suffix. If the server can't be reached, the app shows `www/offline.html` (`server.errorPath`).

## Which server

`TAVYA_URL` is read when `npx cap sync` runs and is built into the app (default `https://tavya.io`). It must be https, except for a development server on loopback or the local network (then cleartext http is allowed):

```sh
TAVYA_URL=https://tavya.example.com npx cap sync
TAVYA_URL=http://192.168.1.20:4173 npx cap sync android   # phone on the same Wi-Fi
```

## Build locally

```sh
cd mobile
npm ci
```

**Android** needs JDK 21 and the Android SDK (platform 36). Set `ANDROID_HOME` (or open `android/` in Android Studio).

```sh
npx cap sync android
cd android && ./gradlew assembleDebug    # app/build/outputs/apk/debug/app-debug.apk
```

Without `android/app/google-services.json` the app builds and runs, but push is off.

```sh
cd android && ./gradlew testDebugUnitTest   # JUnit + Robolectric: share inbox, links, widget, device-token rotation
```

The App Links intent filter claims the host of `TAVYA_URL` (read from the synced `capacitor.config.json`). Verification needs tavya.io's `/.well-known/assetlinks.json`, served once Installation → Phone apps → Links has the signing certificate's SHA-256 (Play Console → App integrity → App signing).

**iOS** needs a Mac with Xcode 26.2 or later (Firebase 13 requires it). The project uses Swift Package Manager, so there is no `pod install` step.

```sh
npx cap sync ios
open ios/App/App.xcodeproj    # or:
xcodebuild -project ios/App/App.xcodeproj -scheme App -sdk iphonesimulator \
  -configuration Debug -destination 'generic/platform=iOS Simulator' build CODE_SIGNING_ALLOWED=NO
```

Push on iOS needs `ios/App/App/Firebase/GoogleService-Info.plist` (git-ignored); without it, registration fails with "Push isn't set up in this build".

The app has two targets: **App** and **ShareExtension** (`io.tavya.app.share`). Both use the App Group `group.io.tavya.app`; App also has Associated Domains (`applinks:tavya.io`, a self-hosted build changes it in `App/App.entitlements`). Universal links work once Installation → Phone apps → Links has the Apple Team ID. Automatic signing registers both bundle IDs and the capabilities; if it does not, add them in Apple Developer → Identifiers.

**Icons and splash screens** are made from `web/brand/royal-gold-arrow/icon.svg`: `node scripts/render-brand-assets.cjs` renders the sources in `assets/`, then `npm run assets` writes the native files.

## Releasing

`.github/workflows/mobile.yml` builds the debug APK on every change under `mobile/`, and the iOS simulator build when iOS files change. Run it by hand with **release** ticked to upload to Play internal testing and TestFlight. A release job whose secrets are missing is skipped with a notice. Version name/marketing version come from `version` in `package.json`; build numbers come from the run number.

| Secret | What it is and where it comes from |
| --- | --- |
| `ANDROID_GOOGLE_SERVICES_JSON` | base64 of `google-services.json`: Firebase console → Project settings → Your apps → Android app `io.tavya.app`. |
| `ANDROID_KEYSTORE_BASE64` | base64 of the upload keystore (`keytool -genkeypair -keystore upload.jks -alias upload -keyalg RSA -keysize 2048 -validity 10000`). Play App Signing holds the real app signing key. |
| `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD` | The keystore password, key alias and key password chosen above. |
| `PLAY_SERVICE_ACCOUNT_JSON` | JSON key (plain text) of a Google Cloud service account: create it in Google Cloud → IAM → Service accounts, then invite its email in Play Console → Users and permissions with release rights for the app. |
| `APPSTORE_API_KEY_ID`, `APPSTORE_API_ISSUER_ID` | App Store Connect → Users and Access → Integrations → App Store Connect API: the key's ID and the issuer ID. Use the Admin role, which cloud-managed distribution signing needs. |
| `APPSTORE_API_KEY_P8` | base64 of the `AuthKey_<ID>.p8` file downloaded when the key was created (downloadable once). |
| `APPLE_TEAM_ID` | Apple Developer → Membership details → Team ID. |
| `IOS_DIST_CERT_P12_BASE64`, `IOS_DIST_CERT_PASSWORD` | base64 of the Apple Distribution certificate with its private key (.p12) and its password; see **App Store** below. |
| `IOS_GOOGLE_SERVICE_INFO_PLIST` | base64 of `GoogleService-Info.plist`: Firebase console → iOS app `io.tavya.app`. Also upload an APNs auth key under Firebase → Cloud Messaging. |

Before the first automated release:

- **Play**: create the app in the Play Console and upload the first bundle by hand (Google requires it; the API can only add later releases). Until a release has been rolled out, run the workflow with `play_status: draft`.
- **App Store**: create the app record for bundle ID `io.tavya.app` in App Store Connect. The release is signed manually, so no device needs registering: the Release configuration of **App** and **ShareExtension** uses the `Apple Distribution` certificate (secrets below) and the App Store profiles **tavya App Store** and **tavya Share App Store**, which the job fetches by name with the API key (`scripts/app-store-signing.cjs install`). To make or renew them (both expire after a year):
  ```sh
  export ASC_KEY_ID=… ASC_ISSUER_ID=… ASC_KEY_PATH=AuthKey_….p8
  openssl genrsa -out dist.key 2048 && openssl req -new -key dist.key -out dist.csr -subj "/CN=tavya iOS distribution"
  node scripts/app-store-signing.cjs create-certificate dist.csr dist.cer   # prints the certificate id
  node scripts/app-store-signing.cjs create-profiles <certificate id>      # replaces profiles of the same names
  openssl x509 -inform der -in dist.cer -out dist.pem
  openssl pkcs12 -export -legacy -inkey dist.key -in dist.pem -name "Apple Distribution" -out dist.p12   # → IOS_DIST_CERT_*
  ```
  A profile renewed for the same certificate needs no secret change. A team may hold only a few distribution certificates: revoke the old one once the new one is in the secrets.

Store listing text and App Review notes are in `store/`.
