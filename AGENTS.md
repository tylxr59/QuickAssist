# AGENTS.md

## Stack

Pebble Time 2 (`emery`) watchapp: native C UI and `DictationSession` (`src/c/`) + PebbleKitJS Home Assistant WebSocket client and `@rebble/clay` settings (`src/pkjs/`).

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
- **Clay settings Connect vs Save.** The settings page uses a serialized HA client factory to connect and populate the assistant picker inline without closing or saving. Nothing is persisted until Save, after which PKJS re-validates the chosen pipeline and resets conversation state.
- **AppMessage protocol.** Keys are explicit in `package.json` (`HELLO=0`, `CONFIG=1`, `COMMAND=2`, `CHUNK=3`, `ERROR=4`, `ACK=5`). PKJS accepts both numeric and named keys. Keep limits enforced: 1,024 UTF-8 byte transcripts, ~8 KB chunked replies with visible truncation marker.
- **UI references.** See `docs/ui-design.md` when touching watch layout.

## Releases

1. Bump `version` in `package.json` and add the matching section to `CHANGELOG.md`.
2. Push a matching `v<version>` tag. CI runs tests, builds the PBW, and publishes a GitHub Release with the `CHANGELOG.md` entry plus generated notes.
3. To rebuild an existing tag, run **Actions → Release PBW → Run workflow** with that tag. Never reuse tags for new code.
