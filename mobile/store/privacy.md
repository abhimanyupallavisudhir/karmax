# Privacy answers: Google Play Data safety and App Store App Privacy

Filled answers for both stores' forms, from what the apps do (checked against the code on 2026-11-28) and the Privacy Policy, version `2026-12-17.1` (Camera backup added; draft until a store release) (https://tavya.io/legal/privacy § Phone apps, § Desktop app, § Dictation; `src/launch/legal.ts`). When an app starts collecting something new, change the policy, this page and the forms together. The desktop app is not in a store, so it has no form; the policy's Desktop app section covers it.

## What the apps send, in short

| What | Where it goes | Notes |
| --- | --- | --- |
| Account: name, email, account id | tavya | Sign-in happens in the system browser; the app gets a single-use code, never the password. |
| Tasks, messages, Ask questions, review decisions | tavya | What the person types or dictates. Siri's question (iOS) is the text Siri heard. |
| Speech | iOS: **not to tavya**. Android (from 2026-12-10, task #1384): **to tavya**, processed ephemerally | iOS: Apple's speech recognition, on the device or Apple's servers; only the text reaches the app. Android: the app records only while the mic is on and sends each phrase to tavya, which passes it through OpenRouter to AssemblyAI (else Mistral; zero retention requested) and answers its words; tavya stores no audio (Android's own recognizer restarts at every pause with a start tone no app may silence). Only when tavya cannot transcribe (out of credit, unavailable) does the phone's speech service (Google's on most phones) take over, as before. The desktop app and Firefox use tavya's dictation too. |
| Files and photos | tavya, only when attached or shared to the app | Share to tavya copies them into the app's storage (iOS: the app group shared with the Share Extension) until the form opens, then uploads them as ordinary attachments; never-opened shares go after a day. The extension makes no network requests. A photo taken in "Attach files" is the same. |
| Camera backup | tavya, only when the person turns it on | The originals of new photos and videos (and, if chosen, those already on the phone; on Android only the camera's folder, DCIM, unless the person turns Camera only off), with what the files hold (EXIF: when and where a photo was taken; Android reads originals with `ACCESS_MEDIA_LOCATION` so the location is not stripped), uploaded to the project they pick, into its `Camera` folder, in the background (WorkManager; iOS BGProcessingTask and a background URLSession), Wi-Fi only unless allowed. A record of what was uploaded (asset ids, SHA-256 of the bytes, paths) stays on the device, outside backups. Deleting on the phone deletes nothing in tavya. Another account signing in turns it off and deletes the record. |
| Keep on this device | **From** tavya to the device | Copies of project files the person chose, and a cache of files they opened in Files (evicted least recently used first when space is needed, or cleared), downloaded into the app's storage, excluded from backups (iOS `isExcludedFromBackup`; Android no-backup storage, and the app allows no backup at all), wiped at sign-out or another account. tavya is not told what is kept or was opened: the device sends only "has this changed?" for its pins and cached files. |
| Offline edits | **From** the device to tavya | Text the person edited in a kept file while offline, held in the app's storage (excluded from backups, as above) until it uploads to that file on tavya, the same as saving it in Files. It outlives sign-out (never uploaded as another account) until its owner uploads or discards it. |
| Push token | tavya and Firebase Cloud Messaging (Google; APNs on iOS) | Only when "Push to this device" is on. Each notification's title, status line and console path go through Google (and Apple). Deleted when push is turned off, the app signs out or the device is removed. The Firebase SDK also keeps a Firebase installation id. |
| Device token (`tvr_…`) | Stays on the device | Keychain / Keystore; lets Siri, the share extension and the widget act as the person. Deleted at sign-out or Revoke. |
| Error reports | tavya, only when the person taps **Report** on an error | The task id and the error text tavya showed. No crash reporter or analytics SDK is in the apps. |
| Codes from texts (Android; only in a release built with `tavyaSms`, after Play approves `sms-permission-declaration.md`) | tavya, only when the person turns on "Forward from this phone" | Each incoming text that may hold a one-time code (it names a code and has a digit; `SmsForwarding.worthSending`) is sent with its sender to the person's account; every other text stays on the phone. tavya keeps only the code, as the person's answer to a question asking for one (or offered on such questions for 10 minutes), and drops the rest unstored (wiki features/sms-codes). The phone keeps nothing; the person still receives every text. The iPhone does the same only through a Shortcut automation the person makes; the app itself reads no texts. |
| Vault items (passwords, API keys, payment cards for agents) | tavya (encrypted vault) | Only if the person adds them in the console; the app is the console, so the forms must count them as optional. |

Not collected by the apps: location (except as it is written inside photos Camera backup uploads), contacts, calendar, health, call log, SMS (except codes from texts, above, when turned on), browsing history, installed apps, advertising id; audio by the iOS app.

## Google Play: Data safety

**Data collection and security**

| Question | Answer |
| --- | --- |
| Does your app collect or share any of the required user data types? | Yes |
| Is all of the user data collected by your app encrypted in transit? | Yes (HTTPS only; FCM over TLS) |
| Which methods of account creation does your app support? | Username and password; OAuth (Google, GitHub) — in the browser the app opens |
| Do you provide a way for users to request that their data is deleted? | Yes: in the app (Profile → Data & account → Delete account) and https://tavya.io/legal/data |
| Has your app been independently validated against a global security standard (MASA)? | No |

**Data types.** "Shared" is No everywhere: Firebase is a service provider acting for tavya, and the model, repository and other services a person connects receive data at that person's direction (Play excludes both from "sharing"). Nothing is processed ephemerally except dictated speech, which the Android app sends to be transcribed and tavya does not keep.

| Category → type | Collected | Shared | Required or optional | Purposes |
| --- | --- | --- | --- | --- |
| Personal info → Name | Yes | No | Required | App functionality, Account management |
| Personal info → Email address | Yes | No | Required | App functionality, Account management, Developer communications (account and security email) |
| Personal info → User IDs | Yes | No | Required | App functionality, Account management, Fraud prevention, security, and compliance |
| Personal info → Other info | Yes | No | Optional (vault items a person saves for agents) | App functionality |
| Financial info → User payment info | Yes | No | Optional (a card a person adds for agents to pay with) | App functionality |
| Financial info → Purchase history | No (subscriptions are bought on the website; the app only shows the plan) | | | |
| Messages → Other in-app messages | Yes | No | Required | App functionality |
| Photos and videos → Photos | Yes | No | Optional (attached, shared, or Camera backup when on) | App functionality |
| Photos and videos → Videos | Yes | No | Optional (attached, shared, or Camera backup when on) | App functionality |
| Location → Precise location | **Yes (draft; decide before release)** | No | Optional (only inside photos Camera backup uploads: their EXIF position) | App functionality |
| Audio → Voice or sound recordings | Yes, **processed ephemerally** (dictated phrases, transcribed and dropped; never stored) | No (OpenRouter and its provider are service providers for tavya) | Optional (only while dictating) | App functionality |
| Files and docs | Yes | No | Optional (attached or shared) | App functionality |
| App activity → Other user-generated content | Yes (tasks, review decisions, notes) | No | Required | App functionality |
| App activity → App interactions, In-app search history | No (no analytics) | | | |
| App info and performance → Crash logs | No | | | |
| App info and performance → Diagnostics | Yes | No | Optional (only on Report) | Analytics (fixing the reported bug) |
| Device or other IDs | Yes (push token, Firebase installation id) | No | Optional (only with push on) | App functionality |
| Messages → SMS or MMS | **No until a release built with `tavyaSms`; then Yes** | No | Optional (only with "Forward from this phone" on; only texts that may hold a code) | App functionality |
| Contacts, Calendar, Health and fitness, Web browsing, Installed apps, Call log | No | | | |

## App Store: App Privacy

**Tracking:** No. The app does not track people across apps or websites; no data is used to track (`NSPrivacyTracking` false in `PrivacyInfo.xcprivacy`).

**Data Linked to You** (all collected for **App Functionality** only; none for Third-Party Advertising, Developer's Advertising or Marketing, Analytics, Product Personalization or Other Purposes):

| Apple's type | What it is in tavya |
| --- | --- |
| Contact Info → Name | Account name |
| Contact Info → Email Address | Account email (also account and security email) |
| Identifiers → User ID | Account id |
| Identifiers → Device ID | Push token and Firebase installation id (only with push on) |
| User Content → Photos or Videos | Attached or shared photos and videos, and those Camera backup uploads when it is on |
| Location → Precise Location | **Draft (decide before release):** only the position written inside photos Camera backup uploads; the app itself never asks for location |
| User Content → Other User Content | Tasks, messages, Ask and Siri questions (text), files, review decisions |
| Financial Info → Payment Info | A card a person adds for agents to pay with (optional) |
| Diagnostics → Other Diagnostic Data | An error the person reports with **Report** |
| Other Data | Passwords, API keys and other secrets a person saves in the vault for agents (optional) |

**Data Not Linked to You:** none. **Not collected:** Health & Fitness, Sensitive Info, Contacts, Browsing History, Search History, Purchases, Usage Data, **Audio Data** (Apple's speech recognition makes the text; tavya receives no audio), Gameplay Content, Customer Support, Crash Data, Performance Data.

The same types are declared in `mobile/ios/App/App/PrivacyInfo.xcprivacy` (the Share Extension's declares none: it sends nothing).

## Permission strings (reviewed 2026-11-28; Camera backup's added 2026-12-14)

| Platform | Key / permission | Text or use | Asked when |
| --- | --- | --- | --- |
| iOS | `NSMicrophoneUsageDescription` | "tavya listens only while you dictate, to type what you say into a task or message." | First tap on a mic |
| iOS | `NSSpeechRecognitionUsageDescription` | "Apple’s speech recognition turns what you dictate into text in tavya." | First tap on a mic |
| iOS | `NSCameraUsageDescription` | "tavya uses the camera only when you take a photo or video to attach to a task." | Choosing Take Photo or Video in Attach files |
| iOS | Push | System prompt | Turning on Push to this device |
| iOS | `NSPhotoLibraryUsageDescription` | "tavya backs up your photos and videos to the project you choose, when you turn on Camera backup." | Turning Camera backup on (`PHPhotoLibraryPreventAutomaticLimitedAccessAlert`: Limited access adds photos from Camera backup's own button) |
| iOS | `UIBackgroundModes` | `processing` only, with `BGTaskSchedulerPermittedIdentifiers` `io.tavya.app.camera-backup` (Camera backup's uploads; iPhone pushes stay alerts the app runs no code on) | — |
| iOS | Not needed | Siri (App Intents need no entitlement), location, contacts, tracking | — |
| Android | `RECORD_AUDIO` | Dictation | First tap on a mic |
| Android | `MODIFY_AUDIO_SETTINGS` (normal, not asked) | Dictation records in the WebView; Capacitor's WebChromeClient requires it with `RECORD_AUDIO` | — |
| Android | `POST_NOTIFICATIONS` (13+) | Push | Turning on Push to this device |
| Android | `READ_MEDIA_IMAGES`, `READ_MEDIA_VIDEO` (13+), `READ_MEDIA_VISUAL_USER_SELECTED` (14+, partial access), `READ_EXTERNAL_STORAGE` (≤ 12), `ACCESS_MEDIA_LOCATION` | Camera backup: the photos and videos to upload, their originals with location | Turning Camera backup on |
| Android | `ACCESS_NETWORK_STATE` | WorkManager's Wi-Fi-only (unmetered) constraint | — |
| Android | `INTERNET` | — | — |
| Android | Backup | `allowBackup="false"` and `dataExtractionRules` excluding everything: the WebView's signed-in session never reaches Google's backups or a new phone | — |
| macOS | `NSMicrophoneUsageDescription` | "tavya listens only while you dictate, to type what you say into a task or message." | First dictation |
