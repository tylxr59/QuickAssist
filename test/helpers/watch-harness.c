#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
typedef void Window;
typedef void TextLayer;
typedef void StatusBarLayer;
typedef void Layer;
typedef void ScrollLayer;
typedef void DictationSession;
typedef struct { bool active; uint32_t due; void (*callback)(void *); void *context; } AppTimer;
typedef void *ClickRecognizerRef;
typedef int AppMessageResult;
typedef int DictationSessionStatus;
typedef int DictionaryResult;
typedef enum { TUPLE_BYTE_ARRAY = 0, TUPLE_CSTRING = 1, TUPLE_UINT = 2, TUPLE_INT = 3 } TupleType;
enum { APP_MSG_OK, APP_MSG_BUSY, BUTTON_ID_SELECT, BUTTON_ID_UP, BUTTON_ID_DOWN };
enum { DICT_OK = 0, DICT_NOT_ENOUGH_STORAGE = 1 };
enum { DictationSessionStatusSuccess, DictationSessionStatusFailureTranscriptionRejected,
  DictationSessionStatusFailureSystemAborted, DictationSessionStatusFailureNoSpeechDetected };
enum { MESSAGE_KEY_Type, MESSAGE_KEY_RequestId, MESSAGE_KEY_Text, MESSAGE_KEY_Ready,
  MESSAGE_KEY_Assistant, MESSAGE_KEY_ChunkIndex, MESSAGE_KEY_ChunkLast, MESSAGE_KEY_IdleTimeout,
  MESSAGE_KEY_ConfigRevision, MESSAGE_KEY_SessionId, MESSAGE_KEY_Stream, MESSAGE_KEY_Timing };
typedef union {
  uint8_t uint8; uint16_t uint16; uint32_t uint32;
  int8_t int8; int16_t int16; int32_t int32;
  char *cstring;
} Value;
typedef struct { TupleType type; uint16_t length; Value *value; } Tuple;
typedef struct { Tuple tuples[14]; Value values[14]; bool present[14]; } DictionaryIterator;
static DictionaryIterator out;
static bool outbox_busy, outbox_send_fail, session_available = true, bt_connected = true;
static int starts, stops, commands, hellos, acks, warms, show_calls, reschedules;
static uint32_t last_deadline, now, last_command_rev, last_command_session, last_hello_session;
static AppTimer timers[128];
static int timer_count, exits, pulses, error_buzzes;
static char command_text[1025], shown[8193], last_footer[64];
static const char *visible_ptr = NULL;
static void show_pending(void);
static void show(const char *text) {
  show_calls++;
  visible_ptr = text;
  snprintf(shown, sizeof(shown), "%s", text);
}
static void footer(const char *text) { snprintf(last_footer, sizeof(last_footer), "%s", text); }
static void text_layer_set_text(TextLayer *layer, const char *text) {}
static bool connection_service_peek_pebble_app_connection(void) { return bt_connected; }
static void app_timer_cancel(AppTimer *timer) { timer->active = false; }
static AppTimer *app_timer_register(uint32_t ms, void (*callback)(void *), void *context) {
  assert(timer_count < 128);
  AppTimer *timer = &timers[timer_count++];
  *timer = (AppTimer){true, now + ms, callback, context};
  last_deadline = ms; return timer;
}
static bool app_timer_reschedule(AppTimer *timer, uint32_t ms) {
  if (!timer || !timer->active) return false;
  timer->due = now + ms;
  last_deadline = ms;
  reschedules++;
  return true;
}
static void advance(uint32_t ms) {
  now += ms;
  for (int i = 0; i < timer_count; i++) {
    if (timers[i].active && timers[i].due <= now) {
      timers[i].active = false;
      timers[i].callback(timers[i].context);
    }
  }
}
static void window_stack_pop_all(bool animated) { exits++; }
typedef struct { const uint32_t *durations; uint32_t num_segments; } VibePattern;
static void vibes_enqueue_custom_pattern(VibePattern pattern) {
  if (pattern.num_segments == 1) pulses++; else error_buzzes++;
}
static DictationSession *dictation_session_create(uint32_t size, void (*cb)(DictationSession *, DictationSessionStatus, char *, void *), void *ctx) { return session_available ? (DictationSession *)1 : NULL; }
static void dictation_session_enable_confirmation(DictationSession *session, bool enabled) {}
static void dictation_session_enable_error_dialogs(DictationSession *session, bool enabled) {}
static DictationSessionStatus dictation_session_start(DictationSession *session) { starts++; return DictationSessionStatusSuccess; }
static void dictation_session_stop(DictationSession *session) { stops++; }
typedef enum { MicStreamStartOk, MicStreamStartErrBusy } MicStreamStartResult;
typedef enum { MicStreamStopReasonStopped, MicStreamStopReasonFocusLost, MicStreamStopReasonInterrupted, MicStreamStopReasonPhone } MicStreamStopReason;
typedef struct { void (*started)(void *); void (*stopped)(MicStreamStopReason, void *); } MicStreamHandlers;
static int mic_starts, mic_stops, listens, finishes, cancels;
static bool mic_active, mic_busy, saved_stream;
static uint32_t last_control_request, last_listen_rev;
static MicStreamStartResult mic_stream_to_phone_start(MicStreamHandlers handlers, void *context) {
  if (mic_busy) return MicStreamStartErrBusy;
  assert(!mic_active && handlers.stopped); mic_starts++; mic_active = true; return MicStreamStartOk;
}
static void mic_stream_to_phone_stop(void) { if (mic_active) mic_stops++; mic_active = false; }
static void persist_write_bool(uint32_t key, bool value) { saved_stream = value; }
static void time_ms(time_t *sec, uint16_t *ms) { *sec = now / 1000; *ms = now % 1000; }
static AppMessageResult app_message_outbox_begin(DictionaryIterator **it) {
  if (outbox_busy) return APP_MSG_BUSY;
  memset(&out, 0, sizeof(out)); *it = &out; return APP_MSG_OK;
}
static DictionaryResult dict_write_uint8(DictionaryIterator *it, int key, uint8_t value) {
  it->present[key] = true; it->values[key].uint8 = value;
  it->tuples[key] = (Tuple){TUPLE_UINT, 1, &it->values[key]};
  return DICT_OK;
}
static DictionaryResult dict_write_uint16(DictionaryIterator *it, int key, uint16_t value) {
  it->present[key] = true; it->values[key].uint16 = value;
  it->tuples[key] = (Tuple){TUPLE_UINT, 2, &it->values[key]};
  return DICT_OK;
}
static DictionaryResult dict_write_uint32(DictionaryIterator *it, int key, uint32_t value) {
  it->present[key] = true; it->values[key].uint32 = value;
  it->tuples[key] = (Tuple){TUPLE_UINT, 4, &it->values[key]};
  return DICT_OK;
}
static DictionaryResult dict_write_int32(DictionaryIterator *it, int key, int32_t value) {
  it->present[key] = true; it->values[key].int32 = value;
  it->tuples[key] = (Tuple){TUPLE_INT, 4, &it->values[key]};
  return DICT_OK;
}
static DictionaryResult dict_write_cstring(DictionaryIterator *it, int key, const char *text) {
  snprintf(command_text, sizeof(command_text), "%s", text);
  it->present[key] = true; it->values[key].cstring = (char *)text;
  it->tuples[key] = (Tuple){TUPLE_CSTRING, (uint16_t)(strlen(text) + 1), &it->values[key]};
  return DICT_OK;
}
static AppMessageResult app_message_outbox_send(void) {
  if (outbox_send_fail) return APP_MSG_BUSY;
  uint8_t t = out.values[MESSAGE_KEY_Type].uint8;
  if (t == 0) { hellos++; last_hello_session = out.values[MESSAGE_KEY_SessionId].uint32; }
  if (t == 2) {
    commands++;
    last_command_rev = out.values[MESSAGE_KEY_ConfigRevision].uint32;
    last_command_session = out.values[MESSAGE_KEY_SessionId].uint32;
  }
  if (t == 5) acks++;
  if (t == 6) warms++;
  if (t == 7) { listens++; last_listen_rev = out.values[MESSAGE_KEY_ConfigRevision].uint32; }
  if (t == 8) finishes++;
  if (t == 9) cancels++;
  if (t == 8 || t == 9) last_control_request = out.values[MESSAGE_KEY_RequestId].uint32;
  return APP_MSG_OK;
}
static Tuple *dict_find(DictionaryIterator *it, int key) { return it->present[key] ? &it->tuples[key] : NULL; }
static void window_single_click_subscribe(int button, void (*handler)(ClickRecognizerRef, void *)) {}
static void window_raw_click_subscribe(int button, void (*down)(ClickRecognizerRef, void *), void (*up)(ClickRecognizerRef, void *), void *context) {}

/* WATCH_CODE */

static void show_pending(void) {
  show_calls++;
  visible_ptr = s_pending;
  snprintf(shown, sizeof(shown), "%s", s_pending);
}
static void config(bool ready, uint32_t revision) {
  DictionaryIterator it = {0};
  // Model real PebbleKitJS encoding (TUPLE_INT length 4 for JS Numbers).
  dict_write_int32(&it, MESSAGE_KEY_Type, CONFIG);
  dict_write_int32(&it, MESSAGE_KEY_Ready, ready ? 1 : 0);
  dict_write_int32(&it, MESSAGE_KEY_RequestId, (int32_t)revision);
  inbox(&it, NULL);
}
static void reset(void) {
  s_ready = s_busy = s_listening = s_auto_started = s_received_config = s_had_config = s_complete = false;
  s_has_pending = s_disconnected = s_uncertain = false;
  s_initial_launch = true;
  s_can_up = s_can_down = false;
  s_timer = s_start_timer = s_idle_timer = s_working_timer = NULL; s_idle_seconds = 30;
  now = timer_count = exits = pulses = error_buzzes = 0; s_dictation = NULL;
  s_pending[0] = '\0'; s_reply[0] = '\0'; s_reply_len = 0; s_request = 1024; s_config_revision = 0; s_session = 42;
  s_stream_wanted = s_stream_blocked = s_stream_pending = s_streaming = s_stream_live = s_stream_sent = s_show_timing = s_via_ha = false;
  s_control = 0; mic_starts = mic_stops = listens = finishes = cancels = 0; mic_active = mic_busy = saved_stream = false;
  starts = stops = commands = hellos = acks = warms = show_calls = reschedules = 0;
  last_command_rev = last_command_session = last_hello_session = 0; last_footer[0] = '\0'; visible_ptr = NULL;
  outbox_busy = outbox_send_fail = false; session_available = bt_connected = true;
}
static void reply_chunk_text(uint16_t index, bool last, char *payload) {
  DictionaryIterator it = {0};
  dict_write_int32(&it, MESSAGE_KEY_Type, CHUNK);
  dict_write_int32(&it, MESSAGE_KEY_RequestId, (int32_t)s_request);
  dict_write_int32(&it, MESSAGE_KEY_SessionId, (int32_t)s_session);
  dict_write_int32(&it, MESSAGE_KEY_ChunkIndex, index);
  dict_write_int32(&it, MESSAGE_KEY_ChunkLast, last ? 1 : 0);
  it.present[MESSAGE_KEY_Text] = true;
  it.values[MESSAGE_KEY_Text].cstring = payload;
  it.tuples[MESSAGE_KEY_Text] = (Tuple){TUPLE_CSTRING, (uint16_t)(strlen(payload) + 1), &it.values[MESSAGE_KEY_Text]};
  inbox(&it, NULL);
}
static void reply_chunk(uint16_t index, bool last) { reply_chunk_text(index, last, "Reply"); }
static void reply_error_text(char *msg) {
  DictionaryIterator it = {0};
  dict_write_int32(&it, MESSAGE_KEY_Type, ERROR);
  dict_write_int32(&it, MESSAGE_KEY_RequestId, (int32_t)s_request);
  dict_write_int32(&it, MESSAGE_KEY_SessionId, (int32_t)s_session);
  if (msg) {
    it.present[MESSAGE_KEY_Text] = true;
    it.values[MESSAGE_KEY_Text].cstring = msg;
    it.tuples[MESSAGE_KEY_Text] = (Tuple){TUPLE_CSTRING, (uint16_t)(strlen(msg) + 1), &it.values[MESSAGE_KEY_Text]};
  }
  inbox(&it, NULL);
}
static void reply_error(void) { reply_error_text(NULL); }
static void begin_command(void) {
  reset(); start_automatic(NULL); config(true, 1);
  dictation_result(NULL, 0, "hello", NULL);
}
static void configure_timeout(uint32_t seconds) {
  DictionaryIterator it = {0};
  dict_write_int32(&it, MESSAGE_KEY_Type, CONFIG);
  dict_write_int32(&it, MESSAGE_KEY_Ready, 1);
  dict_write_int32(&it, MESSAGE_KEY_RequestId, 2);
  dict_write_int32(&it, MESSAGE_KEY_IdleTimeout, (int32_t)seconds);
  inbox(&it, NULL);
}
static void stream_config(uint32_t revision, bool stream, bool timing) {
  DictionaryIterator it = {0};
  dict_write_int32(&it, MESSAGE_KEY_Type, CONFIG);
  dict_write_int32(&it, MESSAGE_KEY_Ready, 1);
  dict_write_int32(&it, MESSAGE_KEY_RequestId, (int32_t)revision);
  dict_write_int32(&it, MESSAGE_KEY_Stream, stream ? 1 : 0);
  dict_write_int32(&it, MESSAGE_KEY_Timing, timing ? 1 : 0);
  inbox(&it, NULL);
}
static void heard(char *text) {
  DictionaryIterator it = {0};
  dict_write_int32(&it, MESSAGE_KEY_Type, HEARD);
  dict_write_int32(&it, MESSAGE_KEY_RequestId, (int32_t)s_request);
  dict_write_int32(&it, MESSAGE_KEY_SessionId, (int32_t)s_session);
  it.present[MESSAGE_KEY_Text] = true;
  it.values[MESSAGE_KEY_Text].cstring = text;
  it.tuples[MESSAGE_KEY_Text] = (Tuple){TUPLE_CSTRING, (uint16_t)(strlen(text) + 1), &it.values[MESSAGE_KEY_Text]};
  inbox(&it, NULL);
}
// Launch with Home Assistant transcription on, through to live audio being passed on.
static void begin_stream(void) {
  reset(); s_stream_wanted = true; start_automatic(NULL); assert(mic_starts == 1 && listens == 0);
  stream_config(1, true, true); stream_started(NULL);
  assert(s_streaming && s_stream_sent && listens == 1 && starts == 0);
}
static void stream_tests(void) {
  // The microphone opens at launch, but LISTEN needs live audio, the current CONFIG and a free outbox.
  reset(); s_stream_wanted = true; start_automatic(NULL);
  assert(mic_starts == 1 && starts == 0 && s_listening);
  stream_started(NULL); select_click(NULL, NULL); assert(listens == 0 && finishes == 0 && mic_active);
  stream_config(7, true, false); assert(listens == 1 && last_listen_rev == 7 && last_deadline == MAX_LISTEN_MS);
  stream_config(7, true, false); outbox_sent(NULL, NULL); assert(listens == 1 && mic_active && mic_starts == 1);
  reset(); s_stream_wanted = true; start_automatic(NULL); stream_config(1, true, false);
  outbox_busy = true; stream_started(NULL); assert(listens == 0);
  outbox_busy = false; outbox_sent(NULL, NULL); assert(listens == 1);

  // The phone refuses outright until it has registered the companion, so CONFIG earns one more try.
  reset(); s_stream_wanted = true; start_automatic(NULL); mic_active = false; advance(100);
  stream_stopped(MicStreamStopReasonPhone, NULL);
  assert(s_stream_pending && !s_stream_blocked && starts == 0);
  select_click(NULL, NULL); assert(mic_starts == 1 && hellos == 0);
  advance(800); stream_config(1, true, true); assert(mic_starts == 2 && !s_stream_pending);
  stream_started(NULL); assert(listens == 1);
  advance(1100); heard("hi"); reply_chunk_text(0, true, "Ok"); assert(strstr(shown, "mic 0.9 ") != NULL);
  // A second refusal is final and uses the phone, without an old deadline cutting dictation short.
  reset(); s_stream_wanted = true; start_automatic(NULL); mic_active = false; stream_stopped(MicStreamStopReasonPhone, NULL);
  stream_config(1, true, false); mic_active = false; stream_stopped(MicStreamStopReasonPhone, NULL);
  assert(s_stream_blocked && starts == 1 && s_listening && !s_timer);
  advance(15000); assert(s_listening && stops == 0);
  // A pending retry dies with the wait for the companion: timeout, disconnect, or unready settings.
  for (int i = 0; i < 3; i++) {
    reset(); s_stream_wanted = true; start_automatic(NULL); mic_active = false; stream_stopped(MicStreamStopReasonPhone, NULL);
    if (i == 0) { advance(15000); assert(strstr(shown, "Phone companion unavailable") != NULL); }
    if (i == 1) { bt_handler(false); bt_handler(true); }
    if (i == 2) config(false, 1);
    stream_config(2, true, false); assert(mic_starts == 1 && !s_listening);
  }

  // Home Assistant hears the end of speech; the transcript, then the reply with its timing, follow.
  begin_stream(); advance(2000); heard("");
  assert(!mic_active && s_busy && !s_listening && finishes == 0 && cancels == 0);
  advance(500); heard("turn on lamp"); assert(strcmp(shown, "turn on lamp") == 0);
  advance(1200); reply_chunk_text(0, true, "Done");
  assert(s_complete && pulses == 1 && strcmp(shown, "Done\n\nHA 1.7s after you\nmic 0.0 text 0.5") == 0);
  advance(1000); select_click(NULL, NULL); assert(mic_starts == 2 && s_streaming && warms == 1);

  // A clock change mid-command hides the timing rather than showing nonsense.
  begin_stream(); advance(5000); heard("hi"); now -= 3000; reply_chunk_text(0, true, "Done");
  assert(strcmp(shown, "Done") == 0);
  // Pressing the middle button ends speech at once, and only once, even while the outbox is busy.
  begin_stream(); outbox_busy = true; select_click(NULL, NULL);
  assert(!mic_active && s_busy && finishes == 0);
  select_click(NULL, NULL); outbox_busy = false; outbox_sent(NULL, NULL); outbox_sent(NULL, NULL);
  assert(finishes == 1 && last_control_request == s_request && cancels == 0);
  outbox_failed(&out, APP_MSG_BUSY, NULL); assert(!s_busy && s_uncertain && finishes == 1);

  // A notification or other interruption must never turn half a sentence into a command.
  begin_stream(); uint32_t id = s_request; mic_active = false;
  stream_stopped(MicStreamStopReasonFocusLost, NULL);
  assert(cancels == 1 && finishes == 0 && last_control_request == id && s_request != id);
  assert(!s_listening && !s_busy && !s_timer && strstr(shown, "interrupted") != NULL);
  // The held cancellation always goes out before the next recording starts.
  begin_stream(); outbox_busy = true; mic_active = false; stream_stopped(MicStreamStopReasonFocusLost, NULL);
  select_click(NULL, NULL); stream_started(NULL); assert(cancels == 0 && listens == 1);
  outbox_busy = false; outbox_sent(NULL, NULL); assert(cancels == 1 && listens == 2);

  // A refusal falls back to phone dictation for the rest of this launch; a disconnect does not.
  reset(); s_stream_wanted = true; start_automatic(NULL); stream_config(1, true, true); mic_active = false;
  stream_stopped(MicStreamStopReasonPhone, NULL);
  assert(s_stream_blocked && starts == 1 && s_listening && !s_streaming);
  advance(3000); dictation_result(NULL, 0, "hello", NULL);
  advance(1000); reply_chunk_text(0, true, "Hi");
  assert(commands == 1 && strcmp(shown, "Hi\n\nPhone 4.0s\ntext 3.0") == 0);
  select_click(NULL, NULL); assert(mic_starts == 1 && starts == 2);
  reset(); s_stream_wanted = true; start_automatic(NULL); stream_config(1, true, false); bt_connected = false; mic_active = false;
  stream_stopped(MicStreamStopReasonPhone, NULL); assert(starts == 0 && !s_stream_blocked && !s_listening);
  reset(); s_stream_wanted = mic_busy = true; start_automatic(NULL); stream_config(1, true, false); assert(starts == 1 && !s_streaming);

  // Errors while listening stop the microphone; timeouts, settings changes and disconnects drop the command.
  begin_stream(); reply_error_text("No speech detected."); assert(!mic_active && !s_busy && cancels == 0 && strstr(shown, "No speech"));
  begin_stream(); advance(MAX_LISTEN_MS); assert(!mic_active && cancels == 1 && !s_busy && strstr(shown, "Stopped listening"));
  begin_stream(); stream_config(2, true, false); assert(!mic_active && cancels == 1 && !s_busy && !s_uncertain);
  begin_stream(); bt_handler(false); assert(!mic_active && cancels == 0 && strstr(shown, "If you had finished") != NULL);
  heard("late"); assert(strstr(shown, "late") == NULL);
  begin_stream(); outbox_failed(&out, APP_MSG_BUSY, NULL); assert(!mic_active && !s_busy && s_uncertain);
  reset(); s_stream_wanted = true; start_automatic(NULL); stream_config(1, true, false);
  advance(15000); assert(!mic_active && cancels == 0 && strstr(shown, "Phone companion unavailable") != NULL);

  // The setting is remembered for the next launch, and turning it off mid-launch switches to the phone.
  reset(); start_automatic(NULL); stream_config(1, true, false); assert(saved_stream && starts == 1 && s_listening && mic_starts == 0);
  reset(); s_stream_wanted = saved_stream = true; start_automatic(NULL); stream_config(1, false, false);
  assert(!saved_stream && !mic_active && listens == 0 && cancels == 0 && starts == 1 && s_listening);
}
int main(void) {
  stream_tests();
  // Readiness while listening must preserve the active session, including duplicates.
  reset(); start_automatic(NULL); assert(s_listening && starts == 1 && !s_received_config);
  config(true, 1); config(true, 1); assert(s_listening && stops == 0 && starts == 1);
  int shows_before = show_calls;
  dictation_result(NULL, 0, "hello", NULL);
  // Submitting immediately when ready renders once from s_pending and sends ConfigRevision + SessionId.
  assert(commands == 1 && s_busy && last_command_rev == 1 && last_command_session == 42 && show_calls == shows_before + 1);
  assert(visible_ptr == s_pending && strcmp(s_pending, "hello") == 0);
  config(true, 1); outbox_sent(NULL, NULL); assert(commands == 1 && s_busy);

  // Recognition can finish first; its borrowed string must be copied until ready.
  reset(); start_automatic(NULL);
  char text[] = "turn on lamp";
  dictation_result(NULL, 0, text, NULL); text[0] = 'X';
  assert(commands == 0 && s_has_pending && last_deadline == 15000);
  select_click(NULL, NULL); assert(starts == 1 && hellos == 0);
  config(true, 1); assert(commands == 1 && strcmp(command_text, "turn on lamp") == 0);
  assert(!s_has_pending);

  // P0 #1: Reconnect with a DIFFERENT config revision must NEVER execute held speech against the new assistant!
  reset(); config(true, 1);
  bt_handler(false);
  bt_handler(true);
  select_click(NULL, NULL);
  dictation_result(NULL, 0, "unlock door", NULL);
  assert(s_has_pending && commands == 0);
  config(true, 2);
  assert(commands == 0 && !s_has_pending);

  // Reconnect with the SAME config revision safely submits held speech.
  reset(); config(true, 1);
  bt_handler(false);
  bt_handler(true);
  select_click(NULL, NULL);
  dictation_result(NULL, 0, "turn on lamp", NULL);
  assert(s_has_pending && commands == 0);
  config(true, 1);
  assert(commands == 1 && last_command_rev == 1 && !s_has_pending);

  // P1 #3: Request IDs wrap strictly inside positive signed int32 range (<= 0x7FFFFFFF).
  reset(); config(true, 1);
  s_request = 0x7FFFFFFEu;
  dictate(); dictation_result(NULL, 0, "boundary", NULL);
  assert(commands == 1 && s_request == 1);

  // P1 #4: Settings change during active command shows explicit uncertain warning and buzzes failure.
  begin_command();
  config(true, 2);
  assert(!s_busy && s_uncertain && error_buzzes == 1 && strstr(shown, "may have run") != NULL);
  // Subsequent CONFIG updates keep uncertain warning visible until intentional user interaction.
  config(true, 3);
  assert(s_uncertain && strstr(shown, "may have run") != NULL);
  select_click(NULL, NULL);
  assert(!s_uncertain && s_listening);

  // P1 #4: Uncertain disconnect followed by changed CONFIG on reconnect preserves warning.
  begin_command();
  bt_handler(false);
  assert(s_uncertain && strstr(shown, "may have run") != NULL);
  bt_handler(true);
  config(true, 2);
  assert(s_uncertain && strstr(shown, "may have run") != NULL && strcmp(last_footer, "Speak") == 0);

  // Definitive pipeline-not-found ERROR before unready CONFIG shows setup guidance with NO uncertainty warning.
  begin_command();
  reply_error_text("Assistant removed. Select another in settings.");
  assert(!s_busy && !s_uncertain && error_buzzes == 1);
  config(false, 2);
  assert(!s_uncertain && strstr(shown, "may have run") == NULL && strcmp(last_footer, "Set up on phone") == 0);

  // Correlated unready CONFIG carrying "Assistant removed" + matching SessionId & RequestId avoids uncertainty warning.
  begin_command();
  {
    DictionaryIterator it = {0};
    dict_write_int32(&it, MESSAGE_KEY_Type, CONFIG);
    dict_write_int32(&it, MESSAGE_KEY_Ready, 0);
    dict_write_int32(&it, MESSAGE_KEY_RequestId, 2);
    dict_write_int32(&it, MESSAGE_KEY_SessionId, (int32_t)s_session);
    dict_write_int32(&it, MESSAGE_KEY_ConfigRevision, (int32_t)s_request);
    char msg[] = "Assistant removed. Open settings to select another assistant.";
    it.present[MESSAGE_KEY_Text] = true;
    it.values[MESSAGE_KEY_Text].cstring = msg;
    it.tuples[MESSAGE_KEY_Text] = (Tuple){TUPLE_CSTRING, (uint16_t)(strlen(msg) + 1), &it.values[MESSAGE_KEY_Text]};
    inbox(&it, NULL);
    assert(!s_busy && !s_uncertain && error_buzzes == 1 && strstr(shown, "Assistant removed") != NULL);
    assert(strcmp(last_footer, "Set up on phone") == 0);
  }

  // Stale CONFIG (rev < s_config_revision) is ignored during active command; uncorrelated "Assistant removed" stays uncertain.
  reset(); config(true, 3);
  dictate(); dictation_result(NULL, 0, "turn on lights", NULL);
  assert(s_busy);
  {
    DictionaryIterator stale_cfg = {0};
    dict_write_int32(&stale_cfg, MESSAGE_KEY_Type, CONFIG);
    dict_write_int32(&stale_cfg, MESSAGE_KEY_Ready, 0);
    dict_write_int32(&stale_cfg, MESSAGE_KEY_RequestId, 2);
    char msg[] = "Assistant removed. Open settings to select another assistant.";
    stale_cfg.present[MESSAGE_KEY_Text] = true;
    stale_cfg.values[MESSAGE_KEY_Text].cstring = msg;
    stale_cfg.tuples[MESSAGE_KEY_Text] = (Tuple){TUPLE_CSTRING, (uint16_t)(strlen(msg) + 1), &stale_cfg.values[MESSAGE_KEY_Text]};
    inbox(&stale_cfg, NULL);
    assert(s_busy && !s_uncertain && error_buzzes == 0);

    // Newer rev 4 with wrong rejected request ID must NOT suppress uncertainty warning.
    dict_write_int32(&stale_cfg, MESSAGE_KEY_RequestId, 4);
    dict_write_int32(&stale_cfg, MESSAGE_KEY_SessionId, (int32_t)s_session);
    dict_write_int32(&stale_cfg, MESSAGE_KEY_ConfigRevision, (int32_t)(s_request - 1));
    inbox(&stale_cfg, NULL);
    assert(!s_busy && s_uncertain && error_buzzes == 1 && strstr(shown, "may have run") != NULL);
  }

  // Failed watch session persistence (s_session == 0) blocks dictation, commands, incoming CONFIG, and BT callbacks.
  reset(); s_session = 0;
  show("Watch storage unavailable. Reopen QuickAssist to try again.");
  footer("Reconnect");
  config(true, 1);
  bt_handler(false);
  bt_handler(true);
  select_click(NULL, NULL); dictate();
  assert(!s_listening && !s_received_config && starts == 0 && commands == 0);
  assert(strstr(shown, "Watch storage unavailable") != NULL && strcmp(last_footer, "Reconnect") == 0);

  // ERROR and CHUNK with wrong or missing SessionId are ignored even when RequestId matches s_request.
  begin_command();
  {
    DictionaryIterator stale = {0};
    dict_write_int32(&stale, MESSAGE_KEY_Type, ERROR);
    dict_write_int32(&stale, MESSAGE_KEY_RequestId, (int32_t)s_request);
    dict_write_int32(&stale, MESSAGE_KEY_SessionId, (int32_t)(s_session - 1));
    inbox(&stale, NULL);
    assert(s_busy && error_buzzes == 0);

    stale.present[MESSAGE_KEY_SessionId] = false;
    inbox(&stale, NULL);
    assert(s_busy && error_buzzes == 0);

    DictionaryIterator stale_chunk = {0};
    dict_write_int32(&stale_chunk, MESSAGE_KEY_Type, CHUNK);
    dict_write_int32(&stale_chunk, MESSAGE_KEY_RequestId, (int32_t)s_request);
    dict_write_int32(&stale_chunk, MESSAGE_KEY_SessionId, (int32_t)(s_session - 1));
    dict_write_int32(&stale_chunk, MESSAGE_KEY_ChunkIndex, 0);
    dict_write_int32(&stale_chunk, MESSAGE_KEY_ChunkLast, 1);
    stale_chunk.present[MESSAGE_KEY_Text] = true;
    stale_chunk.values[MESSAGE_KEY_Text].cstring = "spoofed";
    stale_chunk.tuples[MESSAGE_KEY_Text] = (Tuple){TUPLE_CSTRING, 8, &stale_chunk.values[MESSAGE_KEY_Text]};
    inbox(&stale_chunk, NULL);
    assert(s_busy && !s_complete && pulses == 0);

    stale_chunk.present[MESSAGE_KEY_SessionId] = false;
    inbox(&stale_chunk, NULL);
    assert(s_busy && !s_complete && pulses == 0);
  }

  // P2 #8: Malformed tuples (with valid SessionId!) are safely ignored by tuple_cstr/tuple_uint.
  begin_command();
  {
    DictionaryIterator bad = {0};
    dict_write_int32(&bad, MESSAGE_KEY_Type, CHUNK);
    dict_write_int32(&bad, MESSAGE_KEY_RequestId, (int32_t)s_request);
    dict_write_int32(&bad, MESSAGE_KEY_SessionId, (int32_t)s_session);
    dict_write_int32(&bad, MESSAGE_KEY_ChunkIndex, 0);
    dict_write_int32(&bad, MESSAGE_KEY_ChunkLast, 1);
    char unterminated[4] = {'a', 'b', 'c', 'd'};
    bad.present[MESSAGE_KEY_Text] = true;
    bad.values[MESSAGE_KEY_Text].cstring = unterminated;
    bad.tuples[MESSAGE_KEY_Text] = (Tuple){TUPLE_CSTRING, 4, &bad.values[MESSAGE_KEY_Text]};
    inbox(&bad, NULL);
    assert(s_busy && !s_complete);

    bad.tuples[MESSAGE_KEY_Text] = (Tuple){TUPLE_BYTE_ARRAY, 4, &bad.values[MESSAGE_KEY_Text]};
    inbox(&bad, NULL);
    assert(s_busy && !s_complete);

    dict_write_int32(&bad, MESSAGE_KEY_ChunkIndex, -1);
    bad.tuples[MESSAGE_KEY_Text] = (Tuple){TUPLE_CSTRING, 6, &bad.values[MESSAGE_KEY_Text]};
    bad.values[MESSAGE_KEY_Text].cstring = "valid";
    inbox(&bad, NULL);
    assert(s_busy && !s_complete);

    bad.tuples[MESSAGE_KEY_ChunkIndex].length = 3;
    inbox(&bad, NULL);
    assert(s_busy && !s_complete);
  }

  // A busy startup outbox defers submission until its completion callback.
  reset(); start_automatic(NULL); dictation_result(NULL, 0, "hello", NULL);
  outbox_busy = true; config(true, 1); assert(commands == 0 && s_has_pending);
  outbox_busy = false; outbox_sent(NULL, NULL); outbox_sent(NULL, NULL);
  assert(commands == 1 && !s_has_pending);

  // A failed startup control message also releases the outbox for queued speech.
  reset(); start_automatic(NULL); dictation_result(NULL, 0, "hello", NULL);
  outbox_busy = true; config(true, 1); outbox_busy = false;
  DictionaryIterator hello = {0}; dict_write_uint8(&hello, MESSAGE_KEY_Type, HELLO);
  outbox_failed(&hello, APP_MSG_BUSY, NULL); assert(commands == 1);
  // A failed command is never replayed by another completion callback.
  outbox_failed(&out, APP_MSG_BUSY, NULL); outbox_sent(NULL, NULL);
  assert(commands == 1 && !s_busy && !s_has_pending && s_uncertain);

  // Immediate app_message_outbox_send failure advances s_request so late replies are ignored.
  reset(); start_automatic(NULL); config(true, 1);
  uint32_t req_before = s_request;
  outbox_send_fail = true;
  dictation_result(NULL, 0, "hello", NULL);
  assert(!s_busy && s_request == req_before + 2 && error_buzzes == 1);

  // Timing out drops queued speech so late readiness cannot execute it.
  reset(); start_automatic(NULL); dictation_result(NULL, 0, "hello", NULL);
  timeout(NULL); config(true, 1); assert(commands == 0 && !s_has_pending);
  assert(starts == 1 && !s_start_timer);
  reset(); start_automatic(NULL); timeout(NULL);
  assert(!s_listening && stops == 1);

  // Cancellation must not auto-reopen dictation when readiness arrives.
  reset(); start_automatic(NULL);
  dictation_result(NULL, DictationSessionStatusFailureTranscriptionRejected, NULL, NULL);
  config(true, 1); assert(commands == 0 && !s_start_timer && starts == 1);

  // Invalid setup and changed settings invalidate both queued speech and dictation.
  reset(); start_automatic(NULL); dictation_result(NULL, 0, "hello", NULL);
  config(false, 1); config(true, 1); assert(commands == 0 && !s_has_pending);
  reset(); start_automatic(NULL); config(true, 1); config(true, 2);
  assert(stops == 1 && !s_listening);
  reset(); start_automatic(NULL); config(true, 1); outbox_busy = true;
  dictation_result(NULL, 0, "hello", NULL); config(true, 2);
  outbox_busy = false; outbox_sent(NULL, NULL); assert(commands == 0);

  // Retry startup if the phone was initially unavailable for dictation creation.
  reset(); session_available = false; start_automatic(NULL); assert(starts == 0);
  session_available = true; config(true, 1); assert(s_start_timer);
  start_automatic(NULL); assert(starts == 1 && s_listening);

  // Multi-chunk transfer assembles in s_reply without mutating visible s_pending, and fires 12s working timer.
  begin_command(); assert(!s_idle_timer && s_working_timer);
  advance(12000); assert(strcmp(last_footer, "Still working…") == 0);
  reply_chunk_text(0, false, "Part1 ");
  assert(!s_idle_timer && s_busy && pulses == 0 && acks == 0);
  assert(visible_ptr == s_pending && strcmp(s_pending, "hello") == 0);
  reply_chunk_text(1, true, "Part2");
  assert(s_idle_timer && !s_busy && !s_working_timer && last_deadline == 30000 && pulses == 1 && acks == 0);
  assert(visible_ptr == s_reply && strcmp(shown, "Part1 Part2") == 0);
  advance(29999); assert(exits == 0);
  advance(1); assert(exits == 1 && !s_idle_timer);

  // Scrolling/button activity reschedules in-place without allocating new timers; duplicate chunks do not.
  begin_command(); reply_chunk(0, true);
  int timers_before = timer_count;
  advance(20000); user_activity(NULL, NULL);
  assert(timer_count == timers_before && reschedules == 1);
  advance(20000); reply_chunk(0, true); assert(pulses == 1);
  advance(9999); assert(exits == 0);
  advance(1); assert(exits == 1);

  // Bluetooth disconnect during listening cancels timer, stops dictation, and ignores stale callback.
  reset(); start_automatic(NULL); deadline(15000);
  bt_handler(false);
  assert(!s_listening && stops == 1 && !s_timer && s_disconnected);
  assert(strstr(shown, "Phone disconnected") != NULL);
  dictation_result(NULL, DictationSessionStatusFailureSystemAborted, NULL, NULL);
  assert(strstr(shown, "Phone disconnected") != NULL);

  // Bluetooth disconnect during pending transcript discards it so reconnect never executes it.
  reset(); start_automatic(NULL); dictation_result(NULL, 0, "open garage", NULL);
  bt_handler(false);
  assert(!s_has_pending && !s_timer && error_buzzes == 1);
  bt_handler(true); assert(hellos == 1 && last_hello_session == 42);
  config(true, 1); assert(commands == 0 && !s_start_timer);

  // Bluetooth disconnect during completed reply preserves reply and idle timer across disconnect and reconnect.
  begin_command(); reply_chunk_text(0, true, "72 degrees");
  bt_handler(false);
  assert(s_complete && s_idle_timer && strcmp(shown, "72 degrees") == 0 && strcmp(last_footer, "Reconnect") == 0);
  bt_handler(true); assert(hellos == 1);
  config(true, 1);
  assert(s_complete && s_idle_timer && strcmp(shown, "72 degrees") == 0 && strcmp(last_footer, "Ask again") == 0);
  assert(!s_start_timer);

  // Delayed Bluetooth disconnect preserves visible uncertain-command warning across disconnect & reconnect.
  begin_command(); reply_error_text("Connection lost. The command may have run; check Home Assistant.");
  assert(s_uncertain && !s_busy);
  bt_handler(false);
  assert(s_uncertain && strstr(shown, "may have run") != NULL && strcmp(last_footer, "Reconnect") == 0);
  bt_handler(true); config(true, 1);
  assert(s_uncertain && strstr(shown, "may have run") != NULL && strcmp(last_footer, "Speak") == 0);
  select_click(NULL, NULL); assert(!s_uncertain && s_listening);

  // Select click while BT disconnected fails fast without starting dictation.
  reset(); bt_connected = false;
  select_click(NULL, NULL);
  assert(starts == 0 && hellos == 0 && s_disconnected);

  // Following up sends WARM, cancels auto-close through dictation, processing, and errors.
  begin_command(); reply_chunk(0, true); advance(20000);
  select_click(NULL, NULL); assert(s_listening && !s_idle_timer && warms == 1);
  advance(30000); assert(exits == 0);
  dictation_result(NULL, 0, "follow up", NULL); assert(s_busy && !s_idle_timer);
  timeout(NULL); assert(!s_idle_timer && exits == 0 && pulses == 1 && error_buzzes == 1);

  // Failed requests buzz twice; failures before any speech stay silent.
  begin_command(); reply_error(); assert(error_buzzes == 1 && pulses == 0 && !s_busy);
  reset(); start_automatic(NULL); dictation_result(NULL, 0, "hello", NULL);
  timeout(NULL); assert(error_buzzes == 1);
  reset(); timeout(NULL); assert(error_buzzes == 0);
  reset(); start_automatic(NULL); dictation_result(NULL, DictationSessionStatusFailureNoSpeechDetected, NULL, NULL);
  assert(error_buzzes == 0);
  begin_command(); outbox_failed(&out, APP_MSG_BUSY, NULL); assert(error_buzzes == 1 && !s_busy);

  // Settings changes cancel the old timer and apply a validated duration.
  begin_command(); reply_chunk(0, true); configure_timeout(60);
  assert(!s_idle_timer && s_idle_seconds == 60);
  dictate(); dictation_result(NULL, 0, "hello", NULL); reply_chunk(0, true);
  advance(59999); assert(exits == 0);
  advance(1); assert(exits == 1);
  reset(); configure_timeout(0); assert(s_idle_seconds == 30);
  reset(); configure_timeout(301); assert(s_idle_seconds == 30);
  reset(); configure_timeout(42); assert(s_idle_seconds == 30);
  reset(); configure_timeout(5); assert(s_idle_seconds == 5);
  reset(); configure_timeout(300); assert(s_idle_seconds == 300);
  return 0;
}
