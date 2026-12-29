# Review notes: App Review and Google Play

Two blocks to paste (App Store Connect → App Review Information → Notes; Play Console → App content → App access), what Play's declarations should say, the demo account the reviewers sign in with, and the risks we know of. Fenced blocks are pasted as they are; the number in a heading is the field's limit (`tests/store-listing.test.ts`).

## App Store Connect → App Review Information → Notes (4000)

```
tavya is a to-do list where AI agents do the tasks (code changes, account setup, research), ask the person when they need a decision, and the person reviews the result. The app shows the tavya console (https://tavya.io) and adds what a website cannot do on an iPhone or iPad:

1. Dictation with Apple's speech recognition (the web view has none).
2. Push notifications when an agent needs an answer or a task is ready for review (Safari delivers web push only to Home Screen web apps).
3. Share to tavya: a Share Extension that turns links, text, photos and files from any app into a task.
4. Siri, Spotlight and Shortcuts (App Intents): "Ask tavya", "New task in tavya", "What's for me in tavya".
5. Keep on this device: project files kept on the device (and a cache of files opened), readable without a connection, and text files editable offline (the edit uploads when back online, merged with newer changes or kept beside them); the app opens into them when offline.
6. Sign-in in the system sheet (ASWebAuthenticationSession), so passkeys and Google or GitHub sign-in work; the app never sees a password.
7. Camera backup: new photos and videos upload to a project the person chooses, in the background (a background processing task and a background upload session).

SIGN IN
Tap "Sign in", enter the demo account's email and password in the sheet, then tap "Allow". The account has its own demo organization (Harbor Studio) with sample projects and tasks; nothing needs buying.

WHERE EACH FEATURE IS
- Dictation: open the task "Which analytics provider should we use for the shop?" and tap the microphone in the message box. The app asks for microphone and speech recognition access on first use, and listens only while the button is on. Saying "stop listening" or tapping again ends it.
- Push: Profile (avatar, bottom of the menu) → Notifications → "Push to this device". Permission is asked only then. Declining changes nothing else.
- Share to tavya: in Safari, Photos or Files, tap Share → tavya. The app opens a new task form with the text and files attached; "Add to task…" adds them to an existing task instead. The extension itself makes no network requests.
- Siri: sign in once, then say "Hey Siri, ask tavya" (Siri asks "What should I ask?"). If the answer arrives within a few seconds Siri reads it; otherwise it says "Asked — I'll notify you." The three shortcuts are also in the Shortcuts app and Spotlight.
- Keep on this device: Files (menu) → project "Research" → ⋯ next to "README.md" → Keep on this device. Then the view menu at the top of Files → "Kept on this device" lists what the device keeps, and, folded, the files recently opened. In airplane mode, reopen the app: it shows the kept and recently opened files.
- Camera backup: Files → the view menu at the top → Camera backup → turn it on. The app asks for photo access only then (Limited access works: it backs up the photos chosen). Pick "Only new", take a photo: it appears in the project's Camera folder.
- Account deletion (5.1.1(v)): Profile → Data & account → Delete account → Request deletion.

PURCHASES (3.1.1)
Nothing is sold in the app and there are no in-app purchases. In the app, Plan & billing shows the current plan and its limits only: no prices, plan choices, checkout or links to buy.

BACKGROUND MODES
"processing" only, for Camera backup when the person turns it on: a BGProcessingTask (network required) uploads new photos; parts in flight use a background URLSession. Notifications are alerts the system shows.

PRIVACY
Speech is turned into text by Apple; only the text reaches tavya, never audio. Photos are read only for Camera backup, once the person turns it on. Shared items stay on the device until the app opens them. Offline copies are excluded from backups and deleted at sign-out; an unsent offline edit stays until it uploads or is discarded. No tracking, ads or analytics.
```

## Play Console → App content → App access (500)

"All or some functionality is restricted" → add instructions: the demo account's email and password in their fields, and in "Any other instructions" (kept under 500 characters; Play's help names no limit, so stay short):

```
Tap "Sign in": the sign-in page opens in a Custom Tab. Enter the email and password, tap "Sign in", then "Allow". The account has a demo organization with sample projects, so nothing needs buying (the app sells nothing; Plan & billing is read-only). Dictation: the mic in a task's message box. Ask hands-free: Profile → Preferences → This app → Digital assistant.
```

### Where each feature is (Android; for Play's reviewers on request, and the closed-test testers)

- Dictation: open the task "Which analytics provider should we use for the shop?" and tap the microphone in the message box. The app records only while the mic is on; each phrase is transcribed by tavya's speech service and the audio is not kept.
- Notifications: Profile (avatar, bottom of the menu) → Notifications → "Push to this device".
- Share to tavya: Share from Chrome, Photos or Files → tavya. A new task form opens with the text and files attached; "Add to task…" adds them to an existing task.
- Assistant: Profile → Preferences → This app → Digital assistant → Change, and pick tavya (or Settings → Apps → Default apps → Digital assistant app). Long-press the home button or power button: Ask opens, listening. Choosing tavya replaces Google's assistant for that person until they change it back.
- Quick Settings tile: pull down Quick Settings → edit (pencil) → drag "Ask tavya" in → tap it.
- Widget: long-press the home screen → Widgets → tavya: the count of tasks waiting on you and a mic.
- Keep on this device: Files (menu) → project "Research" → ⋯ next to "README.md" → Keep on this device; the view menu at the top of Files → "Kept on this device". In airplane mode the app opens into the kept files.
- Camera backup: Files → the view menu → Camera backup → turn it on, allow photos and videos (Android 14: "Select photos" works too), pick "Only new", take a photo: it lands in the project's Camera folder. Runs through WorkManager (unmetered network when Wi-Fi only, battery not low); no foreground service.
- Account deletion: Profile → Data & account → Delete account → Request deletion (also https://tavya.io/legal/data).

## Play Console declarations

| Form | Answer |
| --- | --- |
| Ads | No ads. |
| Data safety | `privacy.md` § Google Play Data safety. |
| Account deletion | Yes: in the app (Profile → Data & account → Delete account) and on the web, https://tavya.io/legal/data. |
| Target audience | 18 and over (a work tool; keeps the app out of the Families policy). |
| Foreground services | **None.** The manifest declares no `<service android:foregroundServiceType>` and no `FOREGROUND_SERVICE` permission. Dictation runs only while the app is open; the tile and the widget open the app; Camera backup runs in WorkManager jobs of at most 9 minutes. |
| Photo and video permissions (`READ_MEDIA_IMAGES`, `READ_MEDIA_VIDEO`) | **Declaration (draft):** core use = backing up the person's own photos and videos to their tavya project (Camera backup), which needs broad, ongoing access to new media in the background: the system photo picker cannot do that (it gives one-time access to items picked by hand). Asked only when the person turns Camera backup on; Android 14's partial access ("Select photos") is honoured. |
| Permissions | `INTERNET`; `POST_NOTIFICATIONS` (asked when push is turned on); `RECORD_AUDIO` (asked at the first dictation, used only while the mic is on); `MODIFY_AUDIO_SETTINGS` (normal permission the WebView's microphone needs); `READ_MEDIA_IMAGES`, `READ_MEDIA_VIDEO`, `READ_MEDIA_VISUAL_USER_SELECTED`, `ACCESS_MEDIA_LOCATION` and, up to Android 12, `READ_EXTERNAL_STORAGE` (asked when Camera backup is turned on; ACCESS_MEDIA_LOCATION keeps a photo's location in the original it uploads); `ACCESS_NETWORK_STATE` (WorkManager's Wi-Fi-only constraint). No location, contacts, SMS, call log, `QUERY_ALL_PACKAGES` (the `<queries>` name only the speech service, browsers and Custom Tabs), or exact alarms. |
| SMS permissions (`RECEIVE_SMS`) | **Not in a release yet**: a release build leaves it out unless built with `-PtavyaSms=true`. The declaration (cross-device SMS sync), its review instructions, video script and the options if Google refuses: `sms-permission-declaration.md`. The CEO approves the submission first. |
| Digital assistant (`ACTION_ASSIST`) | No declaration form exists for it: an app that handles `ACTION_ASSIST` may be chosen as the assistant app by the person, in system settings. The app cannot pick itself, does not ask in a dialog, and does no always-on listening (no `VoiceInteractionService`, no hotword). |
| App Links | `LinkActivity` claims `https://tavya.io` (`autoVerify`); Play App Signing's SHA-256 goes into tavya.io Installation → Phone apps → Links so `/.well-known/assetlinks.json` lists it (features/phone-apps). |
| Government, financial features, health, news, COVID-19 | Not applicable. |
| Content rating | `listing.md` § Content rating. |

## Demo account (for both stores)

**Created 2026-11-28** (task #1079) on tavya.io, outside the owner's organization and touching no customer data. Email and password: vault item `vi_mx0tt0gkc3d08d90ad` ("App Review demo account (tavya.io)", organization `org_personal`; wiki ops/secrets-and-accounts). Enter them in App Store Connect (App Review Information → Sign-In Information) and Play Console (App content → App access).

- **User** `App Review` (email confirmed; the address is in the vault item), an ordinary user: no installation role, member of no other organization, no connected apps, payment cards, vault items or GitHub.
- **Organization** Harbor Studio (`harbor-studio`, `org_mx0tsol57011fc2663`), invented like the store screenshots' (karmax `tests/helpers/demo-organization.ts`), on the free plan; its agents run on DeepSeek V4.1 Flash (Installation → Managed compute → Included model; name what that row shows if it changed) on the free compute credit. If that runs short before a review, an installation operator gifts it a plan (Settings → Plan & billing → Operator, or `POST /api/organizations/<id>/subscription/gift {"plan":"individual"}`).
- **Projects**, each on a repository tavya hosts: Website (README, `docs/size-guide.md`), Research (README, `interviews/`, `pricing/`), Operations (README, `offsite/brief.md`).
- **Tasks**: "Summarize this week's customer interviews…" (Research, at Review), "Which analytics provider should we use for the shop?…" (Website, Needs input: the dictation and push example), "Write an agenda for the Lisbon offsite…" (Operations).
- Before each new submission, sign in once: answer or archive what the last reviewer left, and check the tasks above still show Review and Needs input.
- Push reaches the reviewer only once Installation → Phone apps has the Firebase key (features/phone-apps § Publishing, step 3).

What it does not have: repositories on GitHub, connected apps, payment cards, other members. A reviewer can create tasks and spend the organization's compute; nothing else is reachable from it.

## Risks we know of

- **Camera backup is unverified on a real phone** (built and tested in CI: Android on an emulator with MediaStore and real uploads to a stand-in server; iOS compiled for the simulator, its engine's tests on the simulator; PhotoKit, BGProcessingTask and the background session only by reading). Try it on the first TestFlight build and the Play internal build before submitting: turn it on, take photos with the app closed, check they arrive.
- **Play's Photo and Video Permissions policy** asks apps whose core use is not media to use the photo picker. Backup is an allowed core use, but reviewers judge "core": if Play refuses, the fallback is to ship Camera backup in the Play build only after the declaration is accepted (the rest of the app does not need these permissions).
- **Play's SMS policy** may refuse codes from texts (it allows `RECEIVE_SMS` only under listed exceptions, and separately forbids "account or device authentication via broad access to SMS"): `sms-permission-declaration.md` § If Google refuses.
- **App Review 2.5.4 (background modes)**: "processing" is used only for Camera backup's uploads, which the notes say; it must not be used for anything else.

- **The Share Extension opens the app through the responder chain** (`openURL:options:completionHandler:` found by selector), which Apple does not document for extensions. If App Review objects, or a future iOS blocks it, nothing is lost: the extension has already saved the share into the app group and says "Saved. Open tavya to finish."; the app picks it up the next time it is opened (`receiveShare()` at launch and on every return to the front). The fix is then to drop the call and keep that message.
- **4.2 (minimum functionality)**: the app is the hosted console in a web view. The notes list the six things it adds; the strongest are the Share Extension, Siri/App Intents and offline files, which a website cannot do.
- **Offline launch on iOS is unverified on a device.** The app opening into its kept files without a network depends on `WKAppBoundDomains` letting the service worker run (features/offline-files; checked by reading, not on an iPhone). Try it on the first TestFlight build before submitting; if it fails, drop "In airplane mode, reopen the app" from the notes (the kept files still open from Files while the app runs).
- **Review files framed from another host on iOS are unverified on a device.** On tavya.io, Review's HTML and PDF files are framed from `tavya-review-artifacts.tavya.workers.dev`, which `WKAppBoundDomains` does not list. Open one on the first TestFlight build; if it stays blank, add that host to `WKAppBoundDomains` (features/phone-apps, TestFlight).
- **4.2.2/2.5.6 web view rules**: other sites open in Safari (Capacitor's navigation policy); only tavya.io is shown in the app (`WKAppBoundDomains`).
- **Choosing tavya as the Android assistant replaces Google's assistant**: said in the setting's tooltip and in the App access notes.
