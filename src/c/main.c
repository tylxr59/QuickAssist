#include <pebble.h>

#define MAX_TRANSCRIPT 1024
#define MAX_REPLY 8192
#define MAX_INT32 0x7FFFFFFFu
#define PERSIST_KEY_SESSION 1
#define PERSIST_KEY_STREAM 2
#define MAX_LISTEN_MS 45000
#define SCREEN_WIDTH 200
#define TEXT_INSET 16
#define TEXT_WIDTH 168
#define VIEW_TOP 28
#define VIEW_HEIGHT 140
enum { HELLO, CONFIG, COMMAND, CHUNK, ERROR, ACK, WARM, LISTEN, FINISH, CANCEL, HEARD };
static Window *s_window;
static TextLayer *s_title, *s_text, *s_footer;
static StatusBarLayer *s_status;
static Layer *s_controls;
static ScrollLayer *s_scroll;
static DictationSession *s_dictation;
static AppTimer *s_timer, *s_start_timer, *s_idle_timer, *s_working_timer;
static uint32_t s_idle_seconds = 30;
static char s_pending[MAX_TRANSCRIPT + 1];
static char s_reply[MAX_REPLY + 1];
static size_t s_reply_len;
static char s_assistant[96] = "QuickAssist";
static uint32_t s_request, s_config_revision, s_session;
static uint16_t s_next_chunk;
static bool s_ready, s_busy, s_listening, s_auto_started, s_received_config, s_had_config, s_complete;
static bool s_has_pending, s_disconnected, s_uncertain, s_initial_launch = true;
static bool s_can_up, s_can_down;
// Home Assistant transcription: the phone companion forwards live microphone audio.
static bool s_stream_wanted;   // Phone setting, remembered so the next launch can listen right away.
static bool s_stream_blocked;  // The phone refused the microphone; use phone dictation until relaunch.
static bool s_stream_pending;  // The phone refused before the companion was up; try again on CONFIG.
static bool s_streaming, s_stream_live, s_stream_sent;
static uint8_t s_control;      // FINISH or CANCEL waiting for the outbox.
static uint32_t s_control_request;
static bool s_show_timing, s_via_ha;
static uint32_t s_listen_at, s_live_at, s_end_at, s_text_at;

static void user_activity(ClickRecognizerRef recognizer, void *context);

static void draw_controls(Layer *layer, GContext *ctx) {
  const int voice_y = 201 - VIEW_TOP;
  graphics_context_set_stroke_color(ctx, GColorBlack);
  graphics_context_set_fill_color(ctx, GColorBlack);
  graphics_context_set_stroke_width(ctx, 2);
  // Only show button-side scroll cues when there is more to read.
  GPoint offset = scroll_layer_get_content_offset(s_scroll);
  GSize size = scroll_layer_get_content_size(s_scroll);
  s_can_up = offset.y < 0;
  s_can_down = size.h + offset.y > VIEW_HEIGHT;
  if (s_can_up) {
    graphics_draw_line(ctx, GPoint(190, 11), GPoint(193, 8));
    graphics_draw_line(ctx, GPoint(193, 8), GPoint(196, 11));
  }
  if (s_can_down) {
    graphics_draw_line(ctx, GPoint(190, VIEW_HEIGHT - 11), GPoint(193, VIEW_HEIGHT - 8));
    graphics_draw_line(ctx, GPoint(193, VIEW_HEIGHT - 8), GPoint(196, VIEW_HEIGHT - 11));
  }
  // A single voice anchor groups the assistant and action below the reply.
  // Static shapes avoid a repeating animation timer on the watch.
  if (s_disconnected || (s_received_config && !s_ready)) {
    graphics_draw_round_rect(ctx, GRect(24, voice_y - 14, 18, 28), 3);
    graphics_draw_line(ctx, GPoint(29, voice_y - 10), GPoint(37, voice_y - 10));
    graphics_fill_circle(ctx, GPoint(33, voice_y + 10), 1);
    return;
  }
  if (s_streaming) return; // The system draws its own microphone badge here.
  if (s_busy || !s_received_config) {
    for (int x = 23; x <= 43; x += 10) graphics_fill_circle(ctx, GPoint(x, voice_y), 2);
    return;
  }
  const int heights[] = {6, 16, 26, 12, 20, 8};
  for (unsigned int i = 0; i < ARRAY_LENGTH(heights); i++) {
    graphics_fill_rect(ctx, GRect(18 + i * 6, voice_y - heights[i] / 2, 4, heights[i]), 2, GCornersAll);
  }
}
static void redraw(void) {
  layer_mark_dirty(s_controls);
}
static void scrolled(ScrollLayer *scroll, void *context) {
  user_activity(NULL, NULL);
  GPoint offset = scroll_layer_get_content_offset(scroll);
  GSize size = scroll_layer_get_content_size(scroll);
  bool can_up = offset.y < 0, can_down = size.h + offset.y > VIEW_HEIGHT;
  if (can_up != s_can_up || can_down != s_can_down) {
    s_can_up = can_up;
    s_can_down = can_down;
    redraw();
  }
}
static void show_buffer(const char *buf) {
  // Measure directly to avoid double frame mutation and PebbleOS's clipped TextLayer cache.
  GSize size = graphics_text_layout_get_content_size(
      buf, fonts_get_system_font(FONT_KEY_GOTHIC_24),
      GRect(0, 0, TEXT_WIDTH, 30000), GTextOverflowModeWordWrap, GTextAlignmentLeft);
  // Short responses breathe in the center; long responses start at the top.
  int top = size.h < VIEW_HEIGHT ? (VIEW_HEIGHT - size.h) / 2 : 0;
  int height = size.h + 8;
  layer_set_frame(text_layer_get_layer(s_text), GRect(TEXT_INSET, top, TEXT_WIDTH, height));
  text_layer_set_text(s_text, buf);
  int content_height = top + height > VIEW_HEIGHT ? top + height : VIEW_HEIGHT;
  scroll_layer_set_content_size(s_scroll, GSize(SCREEN_WIDTH, content_height));
  scroll_layer_set_content_offset(s_scroll, GPointZero, false);
  s_can_up = false;
  s_can_down = content_height > VIEW_HEIGHT;
  redraw();
}
static void show(const char *text) {
  if (text != s_reply) snprintf(s_reply, sizeof(s_reply), "%s", text);
  show_buffer(s_reply);
}
static void show_pending(void) {
  show_buffer(s_pending);
}
static void footer(const char *text) {
  text_layer_set_text(s_footer, text);
  redraw();
}
static void cancel_idle_timer(void) {
  if (s_idle_timer) { app_timer_cancel(s_idle_timer); s_idle_timer = NULL; }
}
static void cancel_working_timer(void) {
  if (s_working_timer) { app_timer_cancel(s_working_timer); s_working_timer = NULL; }
}
static uint32_t advance_request_id(void) {
  s_request = s_request >= MAX_INT32 - 1 ? 1 : (s_request + 1);
  return s_request;
}
static bool tuple_uint(const Tuple *t, uint32_t *out) {
  if (!t || (t->type != TUPLE_UINT && t->type != TUPLE_INT)) return false;
  if (t->type == TUPLE_INT) {
    if (t->length == 1) { if (t->value->int8 < 0) return false; *out = (uint32_t)t->value->int8; return true; }
    if (t->length == 2) { if (t->value->int16 < 0) return false; *out = (uint32_t)t->value->int16; return true; }
    if (t->length == 4) { if (t->value->int32 < 0) return false; *out = (uint32_t)t->value->int32; return true; }
    return false;
  }
  if (t->length == 1) { *out = t->value->uint8; return true; }
  if (t->length == 2) { *out = t->value->uint16; return true; }
  if (t->length == 4) { *out = t->value->uint32; return true; }
  return false;
}
static bool tuple_cstr(const Tuple *t, const char **out, size_t *len) {
  if (!t || t->type != TUPLE_CSTRING || t->length == 0) return false;
  const char *s = t->value->cstring;
  if (s == NULL || s[t->length - 1] != '\0') return false;
  size_t n = 0;
  while (n < (size_t)t->length - 1 && s[n] != '\0') n++;
  *out = s;
  if (len) *len = n;
  return true;
}
static uint32_t now_ms(void) {
  time_t sec; uint16_t ms;
  time_ms(&sec, &ms);
  return (uint32_t)sec * 1000u + ms;
}
static void working_slow(void *context) {
  s_working_timer = NULL;
  if (s_busy) footer("Still working…");
}
// One short tap for a reply, two for a failed request, so the result is clear without looking.
static void buzz(bool ok) {
  static const uint32_t success[] = {60}, failure[] = {60, 120, 60};
  vibes_enqueue_custom_pattern(ok ? (VibePattern){.durations = success, .num_segments = 1}
                                  : (VibePattern){.durations = failure, .num_segments = 3});
}
static void idle_timeout(void *context) {
  s_idle_timer = NULL;
  window_stack_pop_all(true);
}
static void restart_idle_timer(void) {
  uint32_t ms = s_idle_seconds * 1000;
  if (s_idle_timer && app_timer_reschedule(s_idle_timer, ms)) return;
  cancel_idle_timer();
  s_idle_timer = app_timer_register(ms, idle_timeout, NULL);
}
static void user_activity(ClickRecognizerRef recognizer, void *context) {
  if (s_idle_timer) restart_idle_timer();
}
static void end_listening(bool cancel);
static void cancel_timer(void) { if (s_timer) { app_timer_cancel(s_timer); s_timer = NULL; } }
static void timeout(void *context) {
  s_timer = NULL;
  cancel_working_timer();
  bool was_processing = s_busy, was_streaming = s_streaming && s_stream_sent, had_command = s_busy || s_has_pending;
  if (was_processing) s_uncertain = true;
  s_has_pending = false; s_pending[0] = '\0';
  end_listening(true);
  s_busy = false; s_initial_launch = false;
  advance_request_id(); // Late results must not overwrite this error.
  show(was_processing ? "Request timed out. It may have run. Check Home Assistant before trying again." : was_streaming ? "Stopped listening. Press the middle button to try a shorter command." : "Phone companion unavailable. Check Bluetooth and press the middle button to retry.");
  footer(s_received_config ? "Speak" : "Reconnect");
  if (had_command) buzz(false);
}
static void deadline(uint32_t ms) { cancel_timer(); s_timer = app_timer_register(ms, timeout, NULL); }
static void send_signal(uint8_t msg_type) {
  DictionaryIterator *it;
  if (app_message_outbox_begin(&it) != APP_MSG_OK) return;
  if (dict_write_uint8(it, MESSAGE_KEY_Type, msg_type) != DICT_OK) return;
  if (msg_type == HELLO && s_session && dict_write_uint32(it, MESSAGE_KEY_SessionId, s_session) != DICT_OK) return;
  app_message_outbox_send();
}
static void send_hello(void) { send_signal(HELLO); }
// FINISH makes the speech so far a command; CANCEL drops it. Neither is sent before LISTEN.
static void send_control(void) {
  DictionaryIterator *it;
  if (!s_control || app_message_outbox_begin(&it) != APP_MSG_OK) return;
  if (dict_write_uint8(it, MESSAGE_KEY_Type, s_control) != DICT_OK ||
      dict_write_uint32(it, MESSAGE_KEY_RequestId, s_control_request) != DICT_OK ||
      dict_write_uint32(it, MESSAGE_KEY_SessionId, s_session) != DICT_OK) return;
  if (app_message_outbox_send() == APP_MSG_OK) s_control = 0;
}
static void queue_control(uint8_t type) {
  s_control = type; s_control_request = s_request;
  send_control();
}
// Stops whichever recognizer is running. Cancelling also drops a command Home Assistant is still hearing.
static void end_listening(bool cancel) {
  s_stream_pending = false;
  if (s_streaming) {
    bool sent = s_stream_sent;
    s_streaming = s_stream_live = s_stream_sent = false;
    mic_stream_to_phone_stop();
    if (cancel && sent) queue_control(CANCEL);
  } else if (s_listening && s_dictation) {
    s_listening = false;
    dictation_session_stop(s_dictation);
  }
  s_listening = false;
}
static void dictate(void);
static void dictation_result(DictationSession *session, DictationSessionStatus status, char *text, void *context);
static void start_automatic(void *context) { s_start_timer = NULL; dictate(); }
static void bt_handler(bool connected) {
  if (!s_session) return;
  if (!connected) {
    if (s_start_timer) { app_timer_cancel(s_start_timer); s_start_timer = NULL; }
    s_control = 0; s_stream_pending = false;
    s_ready = false; s_received_config = false; s_disconnected = true; s_initial_launch = false;
    if (s_listening) {
      bool heard_some = s_streaming && s_stream_sent;
      cancel_timer();
      end_listening(false);
      advance_request_id();
      show(heard_some ? "Phone disconnected. If you had finished speaking, check Home Assistant before trying again." : "Phone disconnected. Check Bluetooth and press the middle button to retry.");
      footer("Reconnect");
    } else if (s_has_pending) {
      cancel_timer();
      s_has_pending = false; s_pending[0] = '\0';
      advance_request_id();
      show("Phone disconnected. Check Bluetooth and press the middle button to retry.");
      footer("Reconnect");
      buzz(false);
    } else if (s_busy) {
      cancel_timer(); cancel_working_timer();
      s_busy = false; advance_request_id(); s_uncertain = true;
      show("Phone disconnected. The command may have run; check Home Assistant.");
      footer("Reconnect");
      buzz(false);
    } else if (s_complete || s_uncertain) {
      // Preserve a completed reply (and its idle timer) or uncertain-command warning across disconnect.
      footer("Reconnect");
    } else {
      cancel_timer();
      show("Phone disconnected. Check Bluetooth and press the middle button to retry.");
      footer("Reconnect");
    }
    return;
  }
  bool was_disconnected = s_disconnected;
  s_disconnected = false;
  if (was_disconnected && !s_received_config) {
    send_hello();
    if (!s_complete && !s_uncertain) {
      deadline(15000);
      footer("Connecting…");
    }
  }
}
// Asks the companion to pass the live audio to Home Assistant. It buffers what is said until then.
static void send_listen(void) {
  if (!s_streaming || !s_stream_live || s_stream_sent || !s_ready || s_control) return;
  DictionaryIterator *it;
  if (app_message_outbox_begin(&it) != APP_MSG_OK) return;
  uint32_t next_req = s_request >= MAX_INT32 - 1 ? 1 : (s_request + 1);
  bool ok = dict_write_uint8(it, MESSAGE_KEY_Type, LISTEN) == DICT_OK &&
      dict_write_uint32(it, MESSAGE_KEY_RequestId, next_req) == DICT_OK &&
      dict_write_uint32(it, MESSAGE_KEY_SessionId, s_session) == DICT_OK &&
      dict_write_uint32(it, MESSAGE_KEY_ConfigRevision, s_config_revision) == DICT_OK;
  if (!ok || app_message_outbox_send() != APP_MSG_OK) {
    cancel_timer(); end_listening(false); advance_request_id();
    show("Could not send. Check your phone connection."); footer("Speak"); return;
  }
  s_request = next_req; s_next_chunk = 0; s_reply_len = 0;
  s_stream_sent = true;
  deadline(MAX_LISTEN_MS);
}
static void stream_started(void *context) {
  if (!s_streaming) return;
  s_stream_live = true;
  s_live_at = now_ms();
  show("Speak now.\nPress the middle button when you're done."); footer("Listening…");
  send_listen();
}
static void stream_stopped(MicStreamStopReason reason, void *context) {
  if (!s_streaming) return;
  bool refused = !s_stream_live && reason == MicStreamStopReasonPhone;
  bool heard_some = s_stream_sent;
  end_listening(true);
  if (refused && connection_service_peek_pebble_app_connection()) {
    // At launch the phone can refuse simply because the companion is not registered yet.
    if (!s_received_config) { s_stream_pending = true; return; }
    // Permission not granted yet, or the phone app is too old to stream.
    s_stream_blocked = true;
    cancel_timer();
    dictate();
    return;
  }
  s_initial_launch = false;
  cancel_timer(); advance_request_id();
  show(heard_some ? "Listening was interrupted. If you had finished speaking, check Home Assistant before trying again." : "Listening was interrupted. Press the middle button to try again.");
  footer(s_received_config ? "Speak" : "Reconnect");
}
static bool start_stream(void) {
  if (!s_stream_wanted || s_stream_blocked) return false;
  if (mic_stream_to_phone_start((MicStreamHandlers){.started = stream_started, .stopped = stream_stopped}, NULL) != MicStreamStartOk) return false;
  s_streaming = s_listening = s_auto_started = true;
  s_stream_live = s_stream_sent = false;
  show("Getting the microphone ready…"); footer("Wait to speak");
  deadline(15000);
  return true;
}
// Speech is over, so the command may run from here on.
static void start_processing(void) {
  end_listening(false);
  s_end_at = s_text_at = now_ms();
  s_busy = true; s_complete = false; s_initial_launch = false;
  show("Transcribing…"); footer("Thinking…");
  deadline(80000);
  cancel_working_timer();
  s_working_timer = app_timer_register(12000, working_slow, NULL);
}
static void dictate(void) {
  if (s_busy || s_listening || s_has_pending || !s_session) return;
  cancel_idle_timer();
  s_complete = false; s_uncertain = false;
  if (s_disconnected) { show("Phone disconnected. Check Bluetooth and press the middle button to retry."); footer("Reconnect"); return; }
  if (s_received_config && !s_ready) { show("Open QuickAssist settings on your phone to connect your voice assistant."); return; }
  // A retry after an early refusal still counts from the first attempt.
  if (!s_stream_pending) s_listen_at = now_ms();
  s_stream_pending = false;
  s_text_at = s_listen_at;
  s_via_ha = start_stream();
  if (s_via_ha) return;
  if (!s_dictation) s_dictation = dictation_session_create(0, dictation_result, NULL);
  if (!s_dictation) { show("Dictation unavailable. Check the phone connection and speech service."); return; }
  dictation_session_enable_confirmation(s_dictation, false);
  dictation_session_enable_error_dialogs(s_dictation, false);
  s_listening = true;
  if (dictation_session_start(s_dictation) != DictationSessionStatusSuccess) { s_listening = false; show("Could not start dictation. Check your phone and try again."); }
  else s_auto_started = true;
}
// Retain recognition until CONFIG arrives and any startup outbox message clears.
// Once a command is submitted it is never automatically replayed.
static void send_pending(void) {
  if (!s_has_pending || !s_pending[0] || !s_ready || s_busy) return;
  DictionaryIterator *it;
  if (app_message_outbox_begin(&it) != APP_MSG_OK) return;
  uint32_t next_req = s_request >= MAX_INT32 - 1 ? 1 : (s_request + 1);
  if (dict_write_uint8(it, MESSAGE_KEY_Type, COMMAND) != DICT_OK ||
      dict_write_uint32(it, MESSAGE_KEY_RequestId, next_req) != DICT_OK ||
      dict_write_uint32(it, MESSAGE_KEY_SessionId, s_session) != DICT_OK ||
      dict_write_uint32(it, MESSAGE_KEY_ConfigRevision, s_config_revision) != DICT_OK ||
      dict_write_cstring(it, MESSAGE_KEY_Text, s_pending) != DICT_OK) {
    cancel_timer(); s_has_pending = false; s_pending[0] = '\0'; advance_request_id();
    show("Could not send. Command exceeded message size."); footer("Speak"); buzz(false); return;
  }
  s_request = next_req; s_next_chunk = 0; s_reply_len = 0; s_complete = false; s_uncertain = false;
  s_has_pending = false; s_busy = true;
  // Display from s_pending so incoming chunks can assemble into s_reply without mutating visible text.
  show_pending(); footer("Thinking…");
  if (app_message_outbox_send() != APP_MSG_OK) {
    cancel_timer(); cancel_working_timer(); s_busy = false; advance_request_id();
    show("Could not send. Check your phone connection."); footer("Speak"); buzz(false); return;
  }
  deadline(80000);
  cancel_working_timer();
  s_working_timer = app_timer_register(12000, working_slow, NULL);
}
static void dictation_result(DictationSession *session, DictationSessionStatus status, char *text, void *context) {
  if (!s_listening) return;
  s_listening = false; s_initial_launch = false;
  if (status != DictationSessionStatusSuccess) {
    show(status == DictationSessionStatusFailureTranscriptionRejected || status == DictationSessionStatusFailureSystemAborted ? "Cancelled. Press the middle button to speak." : status == DictationSessionStatusFailureNoSpeechDetected ? "No speech detected. Press the middle button to try again." : "Speech recognition failed. Check your phone connection and speech service.");
    footer("Speak"); return;
  }
  if (!text || !text[0]) { show("No speech detected. Please try again."); return; }
  s_text_at = now_ms();
  if (strlen(text) > MAX_TRANSCRIPT) { show("Command too long. Please try a shorter command."); return; }
  snprintf(s_pending, sizeof(s_pending), "%s", text);
  s_has_pending = true;
  send_pending();
  // Only render the waiting state and 15s deadline if submission was deferred.
  if (s_has_pending) {
    show_pending(); footer(s_ready ? "Sending…" : "Connecting…");
    deadline(15000);
  }
}
// Shows where the time went. Only Home Assistant transcription knows when the microphone opened and
// when speech ended, so those lines start from the end of speech.
static void append_timing(void) {
  if (!s_show_timing) return;
  uint32_t now = now_ms();
  // The phone can set the watch's clock mid-command, which would make these differences nonsense.
  if (s_via_ha ? s_live_at < s_listen_at || s_end_at < s_live_at || s_text_at < s_end_at || now < s_text_at
               : s_text_at < s_listen_at || now < s_text_at) return;
  char line[64];
  #define TENTHS(ms) (unsigned)((ms) / 1000), (unsigned)((ms) % 1000 / 100)
  int len = s_via_ha
      ? snprintf(line, sizeof(line), "\n\nHA %u.%us after you\nmic %u.%u text %u.%u", TENTHS(now - s_end_at), TENTHS(s_live_at - s_listen_at), TENTHS(s_text_at - s_end_at))
      : snprintf(line, sizeof(line), "\n\nPhone %u.%us\ntext %u.%u", TENTHS(now - s_listen_at), TENTHS(s_text_at - s_listen_at));
  #undef TENTHS
  if (len <= 0 || (size_t)len >= sizeof(line) || s_reply_len + len > MAX_REPLY) return;
  memcpy(s_reply + s_reply_len, line, len + 1);
  s_reply_len += len;
}
static void select_click(ClickRecognizerRef recognizer, void *context) {
  if (s_streaming && s_stream_sent) {
    start_processing();
    queue_control(FINISH);
    return;
  }
  if (s_busy || s_listening || s_has_pending || s_stream_pending || !s_session) return;
  if (!connection_service_peek_pebble_app_connection()) { bt_handler(false); return; }
  s_disconnected = false; s_initial_launch = false;
  if (!s_received_config) { send_hello(); deadline(15000); }
  else if (s_ready) send_signal(WARM);
  dictate();
}
static void clicks(void *context) {
  window_single_click_subscribe(BUTTON_ID_SELECT, select_click);
  window_raw_click_subscribe(BUTTON_ID_UP, user_activity, user_activity, NULL);
  window_raw_click_subscribe(BUTTON_ID_DOWN, user_activity, user_activity, NULL);
  window_raw_click_subscribe(BUTTON_ID_SELECT, user_activity, user_activity, NULL);
}
static void inbox(DictionaryIterator *it, void *context) {
  if (!s_session) return;
  uint32_t msg_type = 0;
  if (!tuple_uint(dict_find(it, MESSAGE_KEY_Type), &msg_type)) return;
  const char *msg_text = NULL;
  size_t msg_text_len = 0;
  bool has_text = tuple_cstr(dict_find(it, MESSAGE_KEY_Text), &msg_text, &msg_text_len);
  if (msg_type == CONFIG) {
    uint32_t ready_val = 0, rev = 0, idle_val = 30;
    bool now_ready = tuple_uint(dict_find(it, MESSAGE_KEY_Ready), &ready_val) && ready_val != 0;
    bool has_rev = tuple_uint(dict_find(it, MESSAGE_KEY_RequestId), &rev);
    // Reject stale CONFIG revisions (older than the highest revision already accepted in this launch).
    if (s_had_config && (!has_rev || rev < s_config_revision)) return;
    if (s_received_config && now_ready && s_ready && rev == s_config_revision) return;
    uint32_t seconds = tuple_uint(dict_find(it, MESSAGE_KEY_IdleTimeout), &idle_val) ? idle_val : 30;
    s_idle_seconds = seconds >= 5 && seconds <= 300 && seconds % 5 == 0 ? seconds : 30;
    bool first_ready = !s_had_config && now_ready;
    bool same_rev_reconnect = s_had_config && !s_received_config && now_ready && rev == s_config_revision;
    bool was_busy = s_busy;
    bool was_uncertain = s_uncertain;
    uint32_t active_req = s_request;
    s_config_revision = rev;
    s_received_config = true;
    s_had_config = true;
    s_disconnected = false;
    s_ready = now_ready;
    uint32_t stream_val = 0, timing_val = 0;
    s_show_timing = tuple_uint(dict_find(it, MESSAGE_KEY_Timing), &timing_val) && timing_val != 0;
    bool stream = tuple_uint(dict_find(it, MESSAGE_KEY_Stream), &stream_val) && stream_val != 0;
    if (stream != s_stream_wanted) {
      s_stream_wanted = stream;
      persist_write_bool(PERSIST_KEY_STREAM, stream);
    }
    const char *assistant = NULL;
    size_t assistant_len = 0;
    if (tuple_cstr(dict_find(it, MESSAGE_KEY_Assistant), &assistant, &assistant_len) && assistant_len > 0) {
      snprintf(s_assistant, sizeof(s_assistant), "%s", assistant);
    } else {
      snprintf(s_assistant, sizeof(s_assistant), "%s", "QuickAssist");
    }
    text_layer_set_text(s_title, s_assistant);
    cancel_timer();
    if (same_rev_reconnect && (s_complete || was_uncertain)) {
      footer(s_complete ? "Ask again" : "Speak");
      return;
    }
    if (!first_ready && !same_rev_reconnect) {
      cancel_idle_timer();
      cancel_working_timer();
      s_has_pending = false; s_pending[0] = '\0';
      s_complete = false;
      end_listening(true);
      s_busy = false; advance_request_id();
      if (was_busy) {
        uint32_t cfg_session = 0, rejected_req = 0;
        bool definitive_reject = !s_ready && has_text && strstr(msg_text, "Assistant removed") &&
            tuple_uint(dict_find(it, MESSAGE_KEY_SessionId), &cfg_session) && cfg_session == s_session &&
            tuple_uint(dict_find(it, MESSAGE_KEY_ConfigRevision), &rejected_req) && rejected_req == active_req;
        if (definitive_reject) {
          show(msg_text);
          footer("Set up on phone");
          buzz(false);
          return;
        }
        s_uncertain = true;
        show("Settings changed while a command was running. It may have run; check Home Assistant.");
        footer(s_ready ? "Speak" : "Set up on phone");
        buzz(false);
        return;
      }
      if (was_uncertain) {
        s_uncertain = true;
        footer(s_ready ? "Speak" : "Set up on phone");
        return;
      }
    } else {
      cancel_idle_timer();
    }
    if (!s_ready) { show(has_text ? msg_text : "Configure QuickAssist on your phone."); footer("Set up on phone"); }
    else if (s_has_pending) { deadline(15000); send_pending(); }
    else if (s_streaming && !s_stream_wanted) { end_listening(false); dictate(); }
    else if (s_streaming) { deadline(15000); send_listen(); }
    else if (s_stream_pending) dictate();
    else if (s_listening) footer("Listening…");
    else if (s_initial_launch && !s_auto_started && !s_start_timer) { footer("Speak"); s_start_timer = app_timer_register(10, start_automatic, NULL); }
    else { show("Press the middle button to speak."); footer("Speak"); }
    return;
  }
  uint32_t req_id = 0, resp_session = 0;
  if (!tuple_uint(dict_find(it, MESSAGE_KEY_RequestId), &req_id) || req_id != s_request) return;
  if (s_session && (!tuple_uint(dict_find(it, MESSAGE_KEY_SessionId), &resp_session) || resp_session != s_session)) return;
  // Any answer to the current request means Home Assistant has stopped listening.
  if (s_streaming && s_stream_sent && (msg_type == HEARD || msg_type == ERROR || msg_type == CHUNK)) start_processing();
  if (msg_type == HEARD) {
    if (!s_busy || !msg_text_len || msg_text_len > MAX_TRANSCRIPT) return;
    s_text_at = now_ms();
    snprintf(s_pending, sizeof(s_pending), "%s", msg_text);
    show_pending();
  } else if (msg_type == ERROR && s_busy) {
    cancel_working_timer(); cancel_timer(); s_busy = false; advance_request_id();
    if (has_text && strstr(msg_text, "may have run")) s_uncertain = true;
    show(has_text ? msg_text : "Home Assistant request failed."); footer("Speak"); buzz(false);
  } else if (msg_type == CHUNK) {
    uint32_t idx = 0, last = 0;
    if (!has_text || !tuple_uint(dict_find(it, MESSAGE_KEY_ChunkIndex), &idx) ||
        !tuple_uint(dict_find(it, MESSAGE_KEY_ChunkLast), &last) || idx > 0xFFFFu) return;
    uint16_t n = (uint16_t)idx;
    if (n < s_next_chunk) return;
    if (!s_busy || s_complete || n != s_next_chunk) return;
    if (n == 0) { s_reply[0] = '\0'; s_reply_len = 0; }
    if (s_reply_len + msg_text_len > MAX_REPLY) { cancel_working_timer(); cancel_timer(); s_busy = false; advance_request_id(); show("Reply exceeded the display limit."); footer("Speak"); buzz(false); return; }
    memcpy(s_reply + s_reply_len, msg_text, msg_text_len);
    s_reply_len += msg_text_len;
    s_reply[s_reply_len] = '\0';
    s_next_chunk++;
    if (last != 0) {
      cancel_working_timer();
      s_complete = true; s_busy = false; cancel_timer(); append_timing(); show(s_reply); footer("Ask again"); restart_idle_timer();
      buzz(true);
    }
  }
}
static void flush_outbox(void) { send_control(); send_listen(); send_pending(); }
static void outbox_sent(DictionaryIterator *it, void *context) { if (s_session) flush_outbox(); }
static void outbox_failed(DictionaryIterator *it, AppMessageResult reason, void *context) {
  if (!s_session) return;
  uint32_t msg_type = 0;
  uint32_t req_id = 0;
  bool current = tuple_uint(dict_find(it, MESSAGE_KEY_Type), &msg_type) &&
      tuple_uint(dict_find(it, MESSAGE_KEY_RequestId), &req_id) && req_id == s_request;
  if (current && (msg_type == LISTEN || msg_type == FINISH) && (s_busy || s_streaming)) start_processing();
  if (current && (msg_type == COMMAND || msg_type == LISTEN || msg_type == FINISH) && s_busy) {
    cancel_working_timer(); cancel_timer(); s_busy = false; advance_request_id(); s_uncertain = true;
    show("Phone delivery failed. The command may have run; check Home Assistant."); footer("Speak"); buzz(false);
  } else flush_outbox();
}
static void init(void) {
  // Open AppMessage as early as possible so startup CONFIG arrives before UI setup finishes.
  app_message_register_inbox_received(inbox); app_message_register_outbox_failed(outbox_failed);
  app_message_register_outbox_sent(outbox_sent);
  AppMessageResult msg_res = app_message_open(2048, 1280);
  uint32_t saved_session = persist_exists(PERSIST_KEY_SESSION) ? (uint32_t)persist_read_int(PERSIST_KEY_SESSION) : 0;
  time_t sec; uint16_t ms;
  time_ms(&sec, &ms);
  uint32_t now_s = ((uint32_t)sec & 0x3FFFFFFFu);
  if (saved_session >= MAX_INT32 - 1) saved_session = 0;
  uint32_t next_session = saved_session >= now_s ? (saved_session + 1) : (now_s ? now_s : 1);
  status_t persist_res = persist_write_int(PERSIST_KEY_SESSION, (int32_t)next_session);
  if (persist_res == (status_t)sizeof(int32_t)) {
    s_session = next_session;
    // 20-bit seed shifted by 10 stays strictly within positive signed int32 (<= 0x7FFFFFFF).
    s_request = (s_session & 0x000FFFFFu) << 10;
    if (!s_request) s_request = 1024;
  } else {
    s_session = 0;
  }

  // Match the system dictation window's palette and clock bar exactly.
  s_window = window_create(); window_set_background_color(s_window, GColorLightGray);
  Layer *root = window_get_root_layer(s_window);
  s_status = status_bar_layer_create();
  status_bar_layer_set_colors(s_status, GColorLightGray, GColorBlack);
  status_bar_layer_set_separator_mode(s_status, StatusBarLayerSeparatorModeNone);
  layer_add_child(root, status_bar_layer_get_layer(s_status));
  s_title = text_layer_create(GRect(60, 179, 124, 24));
  text_layer_set_background_color(s_title, GColorClear); text_layer_set_text_color(s_title, GColorBlack);
  text_layer_set_overflow_mode(s_title, GTextOverflowModeTrailingEllipsis);
  text_layer_set_font(s_title, fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD)); text_layer_set_text(s_title, s_assistant);
  layer_add_child(root, text_layer_get_layer(s_title));
  s_scroll = scroll_layer_create(GRect(0, VIEW_TOP, SCREEN_WIDTH, VIEW_HEIGHT));
  scroll_layer_set_shadow_hidden(s_scroll, true);
  s_text = text_layer_create(GRect(TEXT_INSET, 0, TEXT_WIDTH, VIEW_HEIGHT));
  text_layer_set_background_color(s_text, GColorClear); text_layer_set_text_color(s_text, GColorBlack);
  text_layer_set_font(s_text, fonts_get_system_font(FONT_KEY_GOTHIC_24));
  scroll_layer_add_child(s_scroll, text_layer_get_layer(s_text)); layer_add_child(root, scroll_layer_get_layer(s_scroll));
  s_footer = text_layer_create(GRect(60, 202, 124, 20));
  text_layer_set_background_color(s_footer, GColorClear); text_layer_set_text_color(s_footer, GColorBlack);
  text_layer_set_font(s_footer, fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD));
  layer_add_child(root, text_layer_get_layer(s_footer));
  s_controls = layer_create(GRect(0, VIEW_TOP, SCREEN_WIDTH, 228 - VIEW_TOP));
  layer_set_update_proc(s_controls, draw_controls);
  layer_add_child(root, s_controls);
  scroll_layer_set_click_config_onto_window(s_scroll, s_window);
  scroll_layer_set_callbacks(s_scroll, (ScrollLayerCallbacks){.click_config_provider = clicks, .content_offset_changed_handler = scrolled});
  window_stack_push(s_window, false);
  connection_service_subscribe((ConnectionHandlers){.pebble_app_connection_handler = bt_handler});
  if (msg_res != APP_MSG_OK) {
    s_initial_launch = false; s_session = 0;
    show("Messaging unavailable. Reopen QuickAssist to try again."); footer("Reconnect");
    return;
  }
  if (!s_session) {
    s_initial_launch = false;
    show("Watch storage unavailable. Reopen QuickAssist to try again."); footer("Reconnect");
    return;
  }
  if (!connection_service_peek_pebble_app_connection()) {
    bt_handler(false);
    return;
  }
  show("Connecting to phone…"); footer("Connecting…");
  s_dictation = dictation_session_create(0, dictation_result, NULL);
  s_stream_wanted = persist_exists(PERSIST_KEY_STREAM) && persist_read_bool(PERSIST_KEY_STREAM);
  send_hello(); deadline(15000);
  s_start_timer = app_timer_register(10, start_automatic, NULL);
}
static void deinit(void) {
  connection_service_unsubscribe();
  cancel_working_timer(); cancel_idle_timer(); cancel_timer(); if (s_start_timer) app_timer_cancel(s_start_timer);
  mic_stream_to_phone_stop();
  if (s_dictation) dictation_session_destroy(s_dictation);
  text_layer_destroy(s_text); scroll_layer_destroy(s_scroll); text_layer_destroy(s_title); text_layer_destroy(s_footer);
  layer_destroy(s_controls); status_bar_layer_destroy(s_status); window_destroy(s_window);
}
int main(void) { init(); app_event_loop(); deinit(); return 0; }
