# Changelog

## 1.6.1

- Moved the transcription choice into the Home Assistant section of settings as a **Transcription** dropdown: **Phone dictation** or **Home Assistant (experimental)**. Your current choice carries over.
- The speech-to-text server tip now appears only when Home Assistant transcription is selected, and **Show timing under replies** sits with the other watch options.

## 1.6.0

- Added experimental **Transcribe with Home Assistant**: QuickAssist can stream the watch microphone straight to your voice assistant's speech-to-text instead of using Pebble's dictation, so Home Assistant starts working while you speak. Turn it on in settings. It needs watch firmware 4.44.3 or later and microphone permission, and uses Pebble's dictation if the phone refuses the microphone.
- Press the middle button when you finish speaking to skip Home Assistant's silence check.
- Cancels the command in Home Assistant if a notification, leaving the app or a lost connection interrupts you, so half a sentence never runs.
- Added **Show timing under replies**, which shows how long each step took.
- Added speech-to-text recommendations for faster local servers to the README and settings page.

## 1.5.0

- Sped up command responses by pre-warming and reusing the Home Assistant WebSocket connection during dictation and follow-ups, with automatic idle teardown to save phone battery.
- Replaced `@rebble/clay` with a lightweight self-contained phone settings page, cutting the JS companion bundle and PBW size by ~60% for faster cold startup.
- Reduced Bluetooth traffic by 2×–8× with 1,800-byte reply chunks, native AppMessage acknowledgements, serialized message queueing, and O(N) UTF-8 chunking.
- Improved watch responsiveness and battery life with faster launch-to-dictation, fewer redraws and timer churn while scrolling, a 12-second “Still working…” indicator for slow responses, and cleaner Bluetooth disconnect/reconnect handling.
- Hardened command safety with durable per-session replay protection, strict settings/URL validation, and preserved uncertain-command warnings across disconnects and settings changes.

## 1.4.1

- Updated QuickAssist for Pebble's new app permissions: it declares the network access it needs to reach Home Assistant, and the Pebble app asks you to allow it when you install.

## 1.4.0

- Added haptic feedback when a request finishes: one short tap when a reply arrives, and two taps when a request fails or times out.

## 1.3.0

- Added automatic closing after a successful Home Assistant reply, with a default inactivity timeout of 30 seconds.
- Added a phone setting to customize the timeout from 5 to 300 seconds in 5-second increments.
- Kept replies open while you interact: button presses and scrolling restart the timer, and follow-up dictation cancels it until the next successful reply.

## 1.2.0

- Gave QuickAssist its own app identity and phone settings storage, separate from HomeAssist and QuickAssist 1.0/1.1. Enter your Home Assistant connection again after installing; the new app may appear alongside the old one. Previous companion settings are not migrated or erased.

## 1.1.0

- Rebranded the app as QuickAssist and added a house-and-voice launcher icon with a transparent background and black house outline.
- Started dictation while connecting to the phone, so you can speak sooner. Recognized speech waits until the companion is ready and is discarded if the connection times out or settings change.
- Added listing copy and setup requirements for the first Pebble Appstore submission.

## 1.0.0

- Added launch-to-dictation access to Home Assistant Assist on Pebble Time 2, with immediate command submission and scrollable text replies.
- Added phone settings for token authentication and selection of a configured voice assistant.
- Added follow-up conversation context until app exit and visible recovery instructions for connection and assistant failures.
- Fixed assistant discovery getting stuck on “Connecting” in browser-based phone companions and repaired reply-transfer timers.
- Improved onboarding with in-page connection checks and assistant selection, without closing and reopening settings.
- Refreshed the watch UI with wider replies, vertically centered short responses, and a compact voice area, preserving Pebble’s gray palette, Gothic fonts, and native clock bar.
