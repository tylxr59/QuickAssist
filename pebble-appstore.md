# Pebble Appstore Listing

Status: Published

Listing: [QuickAssist on the Pebble Appstore](https://apps.repebble.com/9c105d58803741d5b9ec03af)

Keep this file synchronized with the listing copy so Pebble Appstore text changes remain visible in version history.

## Name

QuickAssist

## Description

Proposed copy:

Speak to Home Assistant from your Pebble Time 2.

Open QuickAssist, speak your request, and read your assistant's reply on your wrist. Control devices and ask questions through your chosen Home Assistant voice assistant, then press the middle button to continue the conversation.

Features:

- Starts listening on launch while connecting to the phone.
- Uses your selected Home Assistant voice assistant.
- Optional Home Assistant transcription (experimental): streams your voice straight to your voice assistant's speech-to-text, so Home Assistant starts working while you speak. Press the middle button when you're done to skip the silence wait.
- Shows scrollable text replies with follow-up conversation support until you exit.
- Connects to Home Assistant and loads available voice assistants directly in the phone settings page.
- Shows connection, authentication, and assistant errors on the watch, and can show how long each step took.

Requires Pebble Time 2, a compatible Pebble phone companion, and a reachable Home Assistant instance with Assist configured. Setup requires your Home Assistant URL and a long-lived access token with permission to list and run Assist pipelines. Enter these in the app's phone settings, tap Connect, choose your voice assistant, and save. Home Assistant transcription also needs watch firmware 4.44.3 or later, a voice assistant with speech-to-text, and microphone permission for QuickAssist in the Pebble app.

By default Pebble's dictation transcribes your speech; turn on Transcribe with Home Assistant in settings to have your voice assistant do it instead. Home Assistant handles the request either way. Replies are text only. Commands are submitted immediately after recognition without a confirmation step. If something interrupts you mid-sentence, the command is cancelled rather than run. Credentials are stored in the phone companion. Local Home Assistant URLs require phone access to your home network or VPN.
