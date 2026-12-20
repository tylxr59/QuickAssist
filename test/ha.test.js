'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {Client, endpoint, readable} = require('../src/pkjs/ha');
function clock() {
  let id = 0; const pending = new Map();
  return {
    set(fn, ms) { pending.set(++id, {fn, ms: ms || 0}); return id; },
    clear(id) { pending.delete(id); },
    tick() { const callbacks = [...pending.values()].map(e => e.fn); pending.clear(); callbacks.forEach(fn => fn()); },
    tickNext() {
      let bestKey = null, best = null;
      for (const [k, v] of pending.entries()) if (!best || v.ms < best.ms) { bestKey = k; best = v; }
      if (bestKey !== null) { pending.delete(bestKey); best.fn(); }
    },
    pending
  };
}
function harness(command, options) {
  let socket, sockets = [], calls = [];
  class Socket {
    constructor(url) { this.url = url; this.sent = []; this.readyState = 1; socket = this; sockets.push(this); }
    send(s) { this.sent.push(JSON.parse(s)); }
    close() { this.closed = true; this.readyState = 3; if (this.onclose) this.onclose(); }
    receive(m) { this.onmessage({data: JSON.stringify(m)}); }
  }
  const timers = clock();
  const client = new Client(Socket, timers, options);
  const settings = {url: 'https://ha.test/prefix/', token: 'secret', pipeline: 'p1'};
  const cancel = command === undefined ? null : client.perform(settings, command, (err, result) => calls.push({err, result}));
  return {get ws() {return socket;}, sockets, client, settings, timers, calls, cancel, auth(s = socket) { s.receive({type: 'auth_required'}); s.receive({type: 'auth_ok'}); }};
}
test('URL conversion preserves path/IPv6 and rejects malformed hosts, ports, credentials, query, and schemes', () => {
  assert.equal(endpoint(' http://ha.test:8123/proxy/ '), 'ws://ha.test:8123/proxy/api/websocket');
  assert.equal(endpoint('http://192.168.1.20:8123'), 'ws://192.168.1.20:8123/api/websocket');
  assert.equal(endpoint('http://[::1]:8123/ha'), 'ws://[::1]:8123/ha/api/websocket');
  assert.equal(endpoint('https://[2001:db8::1]'), 'wss://[2001:db8::1]/api/websocket');
  assert.equal(endpoint('https://[::ffff:192.0.2.1]'), 'wss://[::ffff:192.0.2.1]/api/websocket');
  assert.equal(endpoint('https://[64:ff9b::192.0.2.33]:8123/ha%20proxy'), 'wss://[64:ff9b::192.0.2.33]:8123/ha%20proxy/api/websocket');
  assert.equal(endpoint('https://[2001:0db8:85a3:0000:0000:8a2e:0370:7334]'), 'wss://[2001:0db8:85a3:0000:0000:8a2e:0370:7334]/api/websocket');
  for (const url of [
    'ftp://ha', 'https://user:pass@ha', 'https://ha/?token=x', 'https://ha/#x', '',
    'https://ha.test:bad', 'http://:8123', 'https://ha.test:99999', 'https://ha.test:0',
    'https://.ha.test', 'https://ha..test', 'http://[bad]/',
    'https://[1:2]', 'https://[:::]', 'https://[1::2::3]', 'https://ha%zz.test',
    'https://ha\\evil.test', 'http://999.1.1.1', 'http://01.2.3.4',
    'http://0x7f.0.0.1', 'http://0177.0.0.1', 'http://0x7f000001',
    'http://127.0.0.0x', 'http://ha.0x', 'http://ha.0X',
    'https://[::ffff:999.0.2.1]', 'https://ha.test/%zz', 'https://ha.test/%2',
    'https://ha.test/a\x00b'
  ]) assert.throws(() => endpoint(url), 'Expected rejection for ' + url);
});
test('authenticates before fetching assistants and closes exactly once', () => {
  const h = harness(null);
  assert.equal(h.ws.sent.length, 0); h.auth();
  assert.deepEqual(h.ws.sent, [{type: 'auth', access_token: 'secret'}, {id: 1, type: 'assist_pipeline/pipeline/list'}]);
  h.ws.receive({type: 'result', id: 1, success: true, result: {pipelines: [{id: 'p1', name: 'Local'}]}});
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0].result[0].id, 'p1'); assert.equal(h.timers.pending.size, 0); assert.ok(h.ws.closed);
});
test('auth failures, permissions, malformed list and invalid JSON fail safely', () => {
  const bad = harness(null); bad.ws.receive({type: 'auth_invalid'}); assert.match(bad.calls[0].err.message, /Authentication/);
  const denied = harness(null); denied.auth(); denied.ws.receive({type: 'result', id: 1, success: false, error: {code: 'unauthorized'}}); assert.match(denied.calls[0].err.message, /permissions/);
  const list = harness(null); list.auth(); list.ws.receive({type: 'result', id: 1, success: true, result: {}}); assert.match(list.calls[0].err.message, /Invalid/);
  const json = harness(null); json.ws.onmessage({data: '{'}); assert.match(json.calls[0].err.message, /Invalid/);
});
test('runs only intent stage, waits for run-end, ignores unrelated events and preserves conversation', () => {
  const h = harness({text: 'lights on', conversationId: 'conversation-1'}); h.auth();
  assert.deepEqual(h.ws.sent[1], {id: 1, type: 'assist_pipeline/run', pipeline: 'p1', start_stage: 'intent', end_stage: 'intent', input: {text: 'lights on'}, conversation_id: 'conversation-1'});
  h.ws.receive({type: 'result', id: 1, success: true}); assert.equal(h.calls.length, 0);
  h.ws.receive({type: 'event', id: 2, event: {type: 'error'}}); assert.equal(h.calls.length, 0);
  h.ws.receive({type: 'event', id: 1, event: {type: 'intent-end', data: {intent_output: {conversation_id: 'conversation-2', response: {speech: {plain: {speech: 'Lights on'}}}}}}});
  assert.equal(h.calls.length, 0);
  h.ws.receive({type: 'event', id: 1, event: {type: 'run-end'}});
  assert.deepEqual(h.calls[0].result, {text: 'Lights on', conversationId: 'conversation-2'});
});
test('timeout, disconnect, pipeline errors and cancellation never replay commands', () => {
  for (const fail of [h => h.timers.tick(), h => h.ws.onclose(), h => h.ws.onerror(), h => h.cancel(), h => h.ws.receive({type: 'event', id: 1, event: {type: 'error', data: {message: 'Agent unavailable'}}})]) {
    const h = harness({text: 'unlock door'}); h.auth(); fail(h); if (h.ws.onclose) h.ws.onclose();
    assert.equal(h.calls.length, 1); assert.ok(h.calls[0].err); assert.equal(h.ws.sent.filter(m => m.type === 'assist_pipeline/run').length, 1);
  }
  const missing = harness({text: 'hi'}, {keepAliveMs: 30000}); missing.auth();
  missing.ws.receive({id: 1, type: 'result', success: false, error: {code: 'pipeline-not-found'}});
  assert.match(missing.calls[0].err.message, /Select another/);
  assert.equal(missing.calls[0].err.code, 'pipeline-not-found');
  assert.ok(missing.ws.closed, 'pipeline-not-found must close pooled socket');
  const evFail = harness({text: 'hi'}); evFail.auth();
  evFail.ws.receive({id: 1, type: 'event', event: {type: 'error', data: {code: 'intent-failed', message: 'No intent matched'}}});
  assert.equal(evFail.calls[0].err.code, 'intent-failed');
  assert.match(evFail.calls[0].err.message, /No intent matched/);
});
test('reused socket throwing during ws.send() never replays an uncertain command', () => {
  const h = harness(undefined, {keepAliveMs: 30000});
  h.client.warm(h.settings); h.auth();
  const origSend = h.ws.send.bind(h.ws);
  h.ws.send = function(s) {
    origSend(s);
    throw new Error('Socket write error after framing');
  };
  const r = [];
  h.client.perform(h.settings, {text: 'unlock front door'}, (err, res) => r.push({err, res}));
  assert.equal(h.sockets.length, 1, 'must NOT open a second socket on thrown command send');
  assert.equal(h.sockets[0].sent.filter(m => m.type === 'assist_pipeline/run').length, 1);
  assert.equal(r.length, 1);
  assert.match(r[0].err.message, /may have run/);
});
test('expired shared budget fails cleanly before dispatching command', () => {
  const h = harness(undefined, {keepAliveMs: 30000});
  h.client.warm(h.settings); h.auth();
  const r = [];
  h.client.perform(h.settings, {text: 'turn on lights', expiresAt: Date.now() - 10}, (err, res) => r.push({err, res}));
  assert.equal(h.ws.sent.filter(m => m.type === 'assist_pipeline/run').length, 0);
  assert.equal(r.length, 1);
  assert.match(r[0].err.message, /Timed out before sending/);
});
test('pre-warmed socket dispatches commands immediately and reuses connection for follow-ups until idle expiry', () => {
  const h = harness(undefined, {keepAliveMs: 30000});
  h.client.warm(h.settings);
  assert.equal(h.sockets.length, 1);
  h.auth();
  const r1 = [];
  h.client.perform(h.settings, {text: 'lights on'}, (err, res) => r1.push({err, res}));
  assert.equal(h.sockets.length, 1);
  assert.equal(h.ws.sent.length, 2);
  assert.equal(h.ws.sent[1].id, 1);
  assert.equal(h.ws.sent[1].type, 'assist_pipeline/run');
  h.ws.receive({type: 'result', id: 1, success: true});
  h.ws.receive({type: 'event', id: 1, event: {type: 'intent-end', data: {intent_output: {conversation_id: 'c1', response: {speech: {plain: {speech: 'On'}}}}}}});
  h.ws.receive({type: 'event', id: 1, event: {type: 'run-end'}});
  assert.equal(r1[0].res.text, 'On');
  assert.ok(!h.ws.closed);

  // Follow-up command reuses same authenticated socket with monotonic ID 2.
  const r2 = [];
  h.client.perform(h.settings, {text: 'dim 50%', conversationId: 'c1'}, (err, res) => r2.push({err, res}));
  assert.equal(h.sockets.length, 1);
  assert.equal(h.ws.sent[2].id, 2);
  h.ws.receive({type: 'event', id: 2, event: {type: 'intent-end', data: {intent_output: {conversation_id: 'c1', response: {speech: {plain: {speech: 'Dimmed'}}}}}}});
  h.ws.receive({type: 'event', id: 2, event: {type: 'run-end'}});
  assert.equal(r2[0].res.text, 'Dimmed');
  assert.ok(!h.ws.closed);

  // Idle timer cleanly closes the socket to save phone battery.
  h.timers.tick();
  assert.ok(h.ws.closed);
});
test('warm socket pings after idle and recovers silently from dead socket before command, but never replays after send', () => {
  const h = harness(undefined, {keepAliveMs: 30000});
  h.client.warm(h.settings); h.auth();
  // Simulate socket idle for > 5 seconds.
  h.client.pool.lastActivity = Date.now() - 6000;
  h.client.warm(h.settings);
  assert.equal(h.ws.sent.at(-1).type, 'ping');
  const firstSocket = h.ws;
  // Command arrives while ping is in-flight; ping times out -> opens fresh socket cleanly (command never sent on dead socket!).
  const r = [];
  h.client.perform(h.settings, {text: 'lock door'}, (err, res) => r.push({err, res}));
  assert.equal(firstSocket.sent.filter(m => m.type === 'assist_pipeline/run').length, 0);
  h.timers.tickNext(); // 2s ping timeout fires before 10s op deadline
  assert.ok(firstSocket.closed);
  assert.equal(h.sockets.length, 2);
  h.auth(h.sockets[1]);
  assert.equal(h.sockets[1].sent.filter(m => m.type === 'assist_pipeline/run').length, 1);
  // Now socket drops AFTER command was sent -> must NEVER retry!
  h.sockets[1].onclose();
  assert.equal(h.sockets.length, 2);
  assert.equal(r.length, 1);
  assert.match(r[0].err.message, /may have run/);
});
test('plain, SSML, empty and error replies are readable', () => {
  assert.equal(readable({response: {speech: {ssml: {speech: '<speak>Kitchen &amp; hall &#33;</speak>'}}}}), 'Kitchen & hall !');
  assert.match(readable({response: {response_type: 'error'}}), /could not/);
  assert.match(readable({}), /no text/);
});

const {Feed, MAX_BUFFERED_BYTES} = require('../src/pkjs/audio');
const pcm = (...b) => new Uint8Array(b).buffer;
function audioHarness() {
  const feed = new Feed(), heard = [], frames = [];
  const h = harness({audio: feed, conversationId: 'c1', onHeard: t => heard.push(t)}, {keepAliveMs: 30000});
  h.ws.send = function(s) { if (typeof s === 'string') this.sent.push(JSON.parse(s)); else frames.push([...new Uint8Array(s)]); };
  const event = (type, data) => h.ws.receive({type: 'event', id: 1, event: {type, data}});
  return Object.assign(h, {feed, heard, frames, event, start() { event('run-start', {runner_data: {stt_binary_handler_id: 5}}); }});
}
test('spoken commands stream buffered then live audio and run speech-to-text through intent in one request', () => {
  const h = audioHarness();
  h.feed.write(pcm(1, 2)); h.auth(); h.feed.write(pcm(3, 4));
  assert.deepEqual(h.ws.sent[1], {id: 1, type: 'assist_pipeline/run', pipeline: 'p1', start_stage: 'stt', end_stage: 'intent', input: {sample_rate: 16000}, conversation_id: 'c1'});
  assert.deepEqual(h.frames, [], 'audio waits for the binary handler');
  h.start(); h.feed.write(pcm(6));
  assert.deepEqual(h.frames, [[5, 1, 2], [5, 3, 4], [5, 6]]);
  h.event('stt-vad-end', {timestamp: 900});
  h.feed.write(pcm(7)); h.feed.end();
  assert.deepEqual(h.frames.slice(3), [[5]], 'exactly one end marker and no audio after it');
  h.event('stt-end', {stt_output: {text: 'lights on'}});
  assert.deepEqual(h.heard, ['', 'lights on']);
  h.event('intent-end', {intent_output: {conversation_id: 'c2', response: {speech: {plain: {speech: 'Lights on'}}}}});
  h.event('run-end');
  assert.deepEqual(h.calls[0].result, {text: 'Lights on', conversationId: 'c2'});
});
test('speech ended before Home Assistant is ready is delivered in order', () => {
  const h = audioHarness();
  h.feed.write(pcm(1)); h.feed.end(); h.auth(); h.start();
  assert.deepEqual(h.frames, [[5, 1], [5]]);
});
test('speech recognition errors are definitive; lost connections stay uncertain and audio is never resent', () => {
  for (const [code, expected] of [['stt-no-text-recognized', /No speech detected/], ['stt-provider-missing', /cannot transcribe/], ['stt-stream-failed', /could not transcribe/]]) {
    const h = audioHarness(); h.auth(); h.start(); h.event('error', {code, message: 'raw'});
    assert.match(h.calls[0].err.message, expected); assert.doesNotMatch(h.calls[0].err.message, /may have run/);
  }
  const rejected = audioHarness(); rejected.auth();
  rejected.ws.receive({id: 1, type: 'result', success: false, error: {code: 'stt-provider-missing'}});
  assert.match(rejected.calls[0].err.message, /cannot transcribe/);
  const noHandler = audioHarness(); noHandler.auth(); noHandler.event('run-start', {});
  assert.match(noHandler.calls[0].err.message, /did not accept audio/); assert.ok(noHandler.ws.closed);
  const lost = audioHarness(); lost.auth(); lost.start(); lost.feed.write(pcm(1)); lost.ws.onclose(); lost.feed.write(pcm(2));
  assert.match(lost.calls[0].err.message, /may have run/); assert.equal(lost.sockets.length, 1); assert.equal(lost.frames.length, 1);
  const cancelled = audioHarness(); cancelled.auth(); cancelled.start(); cancelled.cancel(); cancelled.feed.end();
  assert.deepEqual(cancelled.ws.sent.at(-1), {id: 2, type: 'unsubscribe_events', subscription: 1}, 'the run is cancelled explicitly');
  assert.ok(cancelled.ws.closed); assert.deepEqual(cancelled.frames, []);
  const unsent = audioHarness(); unsent.cancel(); assert.deepEqual(unsent.ws.sent, []);
});
test('an oversized recording is discarded whole rather than trimmed', () => {
  const feed = new Feed(), got = [];
  feed.write(new ArrayBuffer(MAX_BUFFERED_BYTES)); feed.write(pcm(1));
  assert.ok(feed.overflow); feed.attach(c => got.push(c)); assert.deepEqual(got, []);
});
