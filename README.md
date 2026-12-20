<p align="center">
  <img src="assets/QuickAssist-144x144.png" alt="QuickAssist logo" width="96" height="96">
</p>

<h1 align="center">QuickAssist</h1>

<p align="center">
  Talk to Home Assistant Assist from your Pebble Time 2 with voice commands and text replies.
</p>

<p align="center">
  <a href="https://apps.repebble.com/9c105d58803741d5b9ec03af">Pebble Appstore</a> ·
  <a href="https://github.com/tylxr59/QuickAssist/releases/latest">Latest release</a> ·
  <a href="LICENSE">MIT License</a>
</p>

---

QuickAssist starts listening the moment you open it. Pebble's dictation transcribes your voice, sends the text straight to the Home Assistant Assist pipeline you choose, and shows the reply on your watch. Press SELECT to keep the conversation going.

<p align="center">
  <img src="docs/setup.png" alt="QuickAssist setup screen" width="190">
  <img src="docs/thinking.png" alt="QuickAssist processing a request" width="190">
  <img src="docs/reply.png" alt="QuickAssist showing a reply" width="190">
</p>

## Quick start

Requires a Pebble Time 2 (`emery`), working Pebble dictation, and a Home Assistant instance with Assist pipelines reachable from your phone. (Pebble handles speech-to-text and replies are text-only, so pick a pipeline matching your dictation language.)

1. Install **QuickAssist** from the [Pebble Appstore](https://apps.repebble.com/9c105d58803741d5b9ec03af) or grab the `.pbw` from [Releases](https://github.com/tylxr59/QuickAssist/releases/latest).
2. In your Home Assistant profile, create a **Long-Lived Access Token**.
3. Open QuickAssist settings in the Pebble phone app, enter your HA base URL (e.g. `https://home.example.com` or `http://192.168.1.20:8123`, without `/api/websocket`) and token, then tap **Connect**.
4. Choose your voice assistant from the list, optionally adjust the auto-close timeout (default 30s), and tap **Save**.

*Upgrading from HomeAssist or QuickAssist 1.0/1.1?* Version 1.2+ uses a new app identity and storage keys, so re-enter your HA URL and token once and remove the older app.

## Controls

- **Launch:** Immediately starts dictation while verifying companion readiness.
- **SELECT:** Follow up in the same conversation.
- **UP / DOWN:** Scroll the reply (resets the auto-close timer).
- **BACK:** Cancel dictation or exit (exiting starts a fresh conversation next launch).

Commands run immediately after recognition without an extra confirmation prompt.

## Faster replies with Home Assistant transcription

By default Pebble's dictation transcribes your voice. Set **Transcription** to **Home Assistant** in settings to stream the watch microphone to your Assist pipeline instead. This is experimental and needs watch firmware 4.44.3 or later, a pipeline with speech-to-text, and microphone permission for QuickAssist in the Pebble app. If the phone refuses the microphone, QuickAssist uses Pebble's dictation.

Speech-to-text is usually the slowest step. For a local server without a GPU, we recommend the Parakeet-based engine in [Wyoming Whisper](https://github.com/rhasspy/wyoming-faster-whisper) 3.13 or later:

```sh
--language en --stt-library sherpa
```

Remove any `--model` option, which would override the engine's own model. Add `--sherpa-streaming` to transcribe while you speak. That is faster still, but it misheard more commands in our tests:

| Engine | Time to text after speech, same 8-core CPU | Commands exactly right |
|---|---|---|
| Whisper `small` | 16 s | 79 of 96 |
| `--stt-library sherpa` | 2.5 s | 80 of 96 |
| `--stt-library sherpa --sherpa-streaming` | 0.33 s | 72 of 96 |

That CPU is old, so expect much lower times on a newer one. If Whisper already runs on a GPU, `sherpa` may not help, because this engine runs on the CPU: with Whisper `small` on a GTX 1650 and `sherpa` on a 24-thread Xeon E5-2697 v2, Whisper took 1.55 s and `sherpa` 1.62 s, while `--sherpa-streaming` took 0.23 s. The clips were synthetic English voices with background noise and the watch's audio compression, so check accuracy with your own voice and device names.

Two more tips: press SELECT when you finish speaking to skip Home Assistant's 0.7-second silence check, and turn on **Prefer handling commands locally** in your voice assistant so device commands don't wait for an AI model. **Show timing under replies** shows where the time goes.

## Privacy and troubleshooting

QuickAssist has no backend of its own; your phone talks directly to Home Assistant and stores your URL/token locally in Pebble companion storage.

- **Connection failed:** Make sure the Pebble app has **Internet** (or **Local network**) permission for QuickAssist, and check reverse-proxy WebSocket support and HTTPS certificates from your phone.
- **Timeout or lost connection after speaking:** A command may have already executed in Home Assistant; QuickAssist intentionally never auto-retries uncertain commands.
- **Long messages:** Transcripts cap at 1,024 UTF-8 bytes and replies truncate visibly around 8 KB.

## License

MIT. See [LICENSE](LICENSE). Inspired by [Home Assistant on your Wrist](https://github.com/caco3/pebble-home-assistant-on-your-wrist).
