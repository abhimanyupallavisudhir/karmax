# Google Play: SMS permissions declaration (codes from texts)

Draft for Play Console → App content → **Sensitive permissions and APIs → SMS and Call Log permissions**, for `RECEIVE_SMS` (wiki features/sms-codes; task #1855). **The submission goes to the CEO first**: nothing here is sent to Google until they approve it.

Facts checked 2026-12-29 against Play's [SMS and Call Log permissions policy](https://support.google.com/googleplay/android-developer/answer/10208820) and its [declaration form help](https://support.google.com/googleplay/android-developer/answer/9214102). Re-check both before submitting.

## How a release gets the permission

A release build leaves `RECEIVE_SMS` and `SmsReceiver` out (`mobile/android/app/src/withoutSms/AndroidManifest.xml`), so no Play release waits on this review. To ship it: fill the form below, upload a release built with `-PtavyaSms=true` (or `TAVYA_SMS=true` in the release job's environment) to a track, and submit. Play reviews the declaration with that release (Google says up to several weeks). Debug builds and CI always have it.

## The form

| Field | Answer |
| --- | --- |
| Is SMS/Call Log access core to the app? | Yes, for the feature below; it is off until the person turns it on, and the rest of the app works without it. |
| Core functionality (Play's list) | **Cross-device synchronization or transfer of SMS or calls** (the exception for "apps that enable the user to sync texts and calls across multiple devices"). |
| Permissions | `RECEIVE_SMS` only. Not `READ_SMS`, `SEND_SMS`, `RECEIVE_MMS`, the call log or the default SMS handler role. |

**Describe how your app uses the permission** (paste):

```
tavya runs a person's tasks with AI agents. When a website texts the person a one-time sign-in code while an agent works for them, the agent needs that code. With "Forward from this phone" turned on (Profile → Agents → Codes from your phone; off by default, and turned on only by the person, after Android's permission prompt), the app passes each incoming text that may hold a code (it names a code and has digits) to the person's own tavya account, where it fills in the question the agent asked them, on their other devices too. Every other text never leaves the phone. tavya keeps only the code, and only while the person has a question open asking for one; everything else is dropped without being stored. The app does not read the message store, send texts, or become the SMS app; the person still receives every text as usual. Turning it off, or removing the phone from the list, stops it at once.
```

**Instructions for review** (paste; the demo account is in `review-notes.md` § Demo account):

```
1. Sign in with the demo account (App access). 2. Menu → your name → Profile → Agents → Codes from your phone → "Forward from this phone" → Allow. 3. Open the task "Sign in to the shop's analytics" (project Website): it asks for an "Example sign-in code". Tap "Resend code" so the question is fresh (a code answers only a question asked in the last hour). 4. Text the phone "Your Example verification code is 482910" (or the emulator's Extended controls → Phone → Send message). The question answers itself with 482910 and the agent continues. 5. A text without a code ("See you at 7") is not sent: Profile → Agents still shows the last code's time. 6. Remove stops it.
```

**Video** (required: a link on YouTube, unlisted, or another host Play accepts; ≤ 1 minute is enough). Record on a real phone or the emulator, with the screen's text readable:

1. Profile → Agents → Codes from your phone: "No phone yet".
2. Tap **Forward from this phone** → Android's "Allow tavya to send and view SMS messages?" prompt → Allow. The row "Android phone" appears.
3. Open a task asking for a code ("Example sign-in code", Time-limited).
4. Send the phone a text "Your Example verification code is 482910" (another phone, or the emulator's Send message). Show it arriving in Messages as usual.
5. Back in tavya: the question shows the answer "482910 · Forwarded from my phone by tavya", and the agent continues.
6. Send "See you at 7": nothing happens in tavya.
7. Profile → Agents → **Remove** on the phone: forwarding stops (a code texted now is not sent).

Before recording, the demo organization needs a task with a code question: create it from the console as the demo user ("Sign in to the shop's analytics", asking for a code field).

## Data safety and the privacy policy (change together, before the release that adds it)

- `privacy.md` § What the apps send (the row "Codes from texts") and § Data safety: **Messages → SMS or MMS: Collected, optional, App functionality, not shared**; not processed ephemerally (a code becomes the person's answer in the task).
- Privacy Policy § Phone apps (`src/launch/legal.ts`): the bullet "Codes from texts" (policy 2026-12-29.1, live with iPhone forwarding, before any release with the permission).

## If Google refuses

Report it to the CEO with Google's words (the rejection email and the Policy status page), then the options, best first:

1. **Appeal** with a clearer video, if the refusal is about the demo rather than the use (Play's appeal form).
2. **SMS User Consent API** (no permission, no declaration): Android shows a one-tap "Allow tavya to read this message?" sheet for the next text with a code, within 5 minutes of the app asking. Needs the app open while waiting, and one tap per code: the code still needs no typing. Build it as the Play fallback: the app starts listening when a code question opens.
3. **Without Play**: a separate sideloaded app. Not built (task #1855's instruction): Play Protect's enhanced fraud protection blocks sideloaded apps asking for `RECEIVE_SMS` in Singapore, Thailand, Brazil, India, Malaysia and more countries, and Android's developer verification applies to sideloading from 2026–27.
4. **iPhone-style forwarding on Android**: an automation app the person already has (e.g. Tasker, MacroDroid, both on Play with their own SMS declarations) posting to the phone's link (`/api/sms/<token>`), like the iPhone Shortcut. Works today without any release; tavya can document it.

Not an option: reading codes from notifications (Android 15+ hides one-time codes from notification listeners that are not trusted by the system).
