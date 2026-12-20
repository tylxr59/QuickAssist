# AGENTS.md

## Stack

Pebble Time 2 (`emery`) watchapp: native C UI and `DictationSession` (`src/c/`) + PebbleKitJS Home Assistant WebSocket client and self-contained HTML settings page (`src/pkjs/`).

## Commands

```sh
npm ci
npm test              # node --test test/*.test.js (mocked HA WebSockets & transport)
npm run build         # writes build/QuickAssist.pbw
npm run install:emery # emulator with --vnc
pebble install --phone <phone-ip> build/QuickAssist.pbw
npm run --silent release:notes -- <version>
```

## Conventions and pitfalls

- **Target platform.** `emery` only. Real speech dictation cannot be verified in the emulator.
- **Startup dictation & readiness race.** Dictation starts immediately on launch in parallel with the `HELLO`/`CONFIG` handshake. If dictation finishes before `CONFIG` arrives, the watch holds the transcript until the first ready `CONFIG` arrives. Duplicate ready `CONFIG` messages for the same revision must NOT cancel or restart active dictation; unready configs, settings changes, and startup timeouts discard held transcripts.
- **Never auto-retry uncertain commands.** HA commands can actuate real physical devices. On timeout or disconnect, surface an error and never silently resend.
- **Advance `RequestId` on errors and settings changes.** Late replies for older request IDs must be ignored so they never overwrite current UI.
- **Settings page Connect vs Save.** The self-contained settings page (`src/pkjs/settings-page.js`) uses a serialized HA client factory to connect and populate the assistant picker inline without closing or saving. Nothing is persisted until Save, after which PKJS re-validates the chosen pipeline and resets conversation state.
- **AppMessage protocol.** Keys are explicit in `package.json` (`HELLO=0`, `CONFIG=1`, `COMMAND=2`, `CHUNK=3`, `ERROR=4`, `ACK=5`, `WARM=6`, `LISTEN=7`, `FINISH=8`, `CANCEL=9`, `HEARD=10`). PKJS accepts both numeric and named keys. Keep limits enforced: 1,024 UTF-8 byte transcripts, ~8 KB chunked replies with visible truncation marker.
- **Home Assistant transcription (experimental, off by default).** The watch streams its microphone to PKJS (`mic_stream_to_phone_start`), which forwards it as binary WebSocket frames to an `stt`→`intent` pipeline run. Keep these rules:
  - Open the microphone at launch, but send `LISTEN` only after `CONFIG`. The phone can refuse the microphone outright until it has registered PKJS, so a refusal before `CONFIG` is retried once when `CONFIG` arrives. Only a later refusal means no permission.
  - Only `FINISH` or Home Assistant's own end-of-speech detection may complete a command. A microphone that stops for any other reason (notification, exit, lost connection) must cancel the run, because half a sentence can be a different command. PKJS also cancels after 3 seconds without audio, or 1 second after the microphone is known to be off.
  - Cancel with `unsubscribe_events` before closing the socket. Closing alone took up to 8 seconds to register in emulator tests.
  - If the phone refuses the microphone, the watch uses phone dictation until relaunch. Test with `pebble emu-mic` and `pebble emu-permission`.
- **UI references.** See `docs/ui-design.md` when touching watch layout.

## Releases

1. Bump `version` in `package.json` and add the matching section to `CHANGELOG.md`.
2. Push a matching `v<version>` tag. CI runs tests, builds the PBW, and publishes a GitHub Release with the `CHANGELOG.md` entry plus generated notes.
3. **Publish every new GitHub release to the Pebble Appstore by default** unless the user requests GitHub only. Download the tagged GitHub PBW, check its version and UUID, and confirm the signed-in developer owns the [existing listing](pebble-appstore.md). Use `pebble publish --pbw` with that exact file, `--is-published`, and `--release-notes` from the matching changelog entry. Preserve existing screenshots.
4. Verify the version in the dashboard and on the public download page. [Pebble caches listings for up to ten minutes](https://developer.repebble.com/guides/appstore-publishing/publishing-an-app/). If the dashboard already shows the release, recheck the public listing without uploading again. Report both release links and any remaining delay.
5. To rebuild an existing tag, run **Actions → Release PBW → Run workflow** with that tag. Never reuse tags for new code.
