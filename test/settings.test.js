'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function fakeTimers() {
  let id = 0, now = 100000;
  const pending = new Map();
  return {
    now: () => now,
    set(fn, ms) { pending.set(++id, {fn, due: now + (ms || 0), ms: ms || 0}); return id; },
    clear(handle) { pending.delete(handle); },
    advance(ms) {
      now += ms;
      while (true) {
        let nextKey = null, nextEntry = null;
        for (const [k, v] of pending.entries()) {
          if (v.due <= now && (!nextEntry || v.due < nextEntry.due)) { nextKey = k; nextEntry = v; }
        }
        if (nextKey === null) break;
        pending.delete(nextKey);
        nextEntry.fn();
      }
    },
    pending
  };
}

function harness(options = {}) {
  const handlers = {}, sent = [], ops = [], store = {...options.store}, openedUrls = [], pendingSends = [];
  let warms = 0, closes = 0;
  // Real message key IDs match build/js/message_keys.json (10000..10012).
  const keys = {
    Type: 10000, RequestId: 10001, Text: 10002, Ready: 10003, Assistant: 10004,
    ChunkIndex: 10005, ChunkLast: 10006, Url: 10007, Token: 10008, Pipeline: 10009,
    IdleTimeout: 10010, ConfigRevision: 10011, SessionId: 10012, Stream: 10013, Timing: 10014
  };
  const timers = options.useFakeTimers ? fakeTimers() : null;
  class Client {
    perform(settings, command, cb) {
      if (options.discoveryThrows && !command) throw new TypeError('Illegal invocation');
      const op = {settings: {...settings}, command, cb};
      ops.push(op);
      return () => cb(new Error('Cancelled'));
    }
    warm() { warms++; }
    close() { closes++; }
  }
  const FakeDate = timers ? Object.assign(function(...args) { return new Date(...args); }, {now: () => timers.now()}) : Date;
  const context = {
    Date: FakeDate,
    require(name) {
      if (name === 'message_keys') return keys;
      if (name === './ha') return {Client, endpoint: require('../src/pkjs/ha').endpoint, createApi: require('../src/pkjs/ha').createApi};
      if (name === './timers' && timers) return timers;
      if (name === './protocol' && timers) {
        // Load protocol inside the same fake-Date context so expiresAt matches fakeTimers!
        const mod = {exports: {}};
        const src = fs.readFileSync(path.resolve('src/pkjs/protocol.js'), 'utf8');
        vm.runInNewContext('(function(require, module, exports){' + src + '\n})', {Date: FakeDate, require: n => n === './timers' ? timers : require(n)})(n => n === './timers' ? timers : require(n), mod, mod.exports);
        return mod.exports;
      }
      return require(path.resolve('src/pkjs', name));
    },
    Pebble: {
      platform: options.platform || 'android',
      addEventListener(name, fn) { handlers[name] = fn; },
      sendAppMessage(m, ok, fail) {
        sent.push(m);
        if (options.manualSend) { pendingSends.push({m, ok, fail}); return; }
        if (ok) ok();
      },
      openURL(url) { openedUrls.push(url); }
    },
    WebSocket: function() {},
    localStorage: {
      getItem(k) {
        if (options.readFails && (options.readFails === true || options.readFails === k)) throw new Error('StorageReadError');
        return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null;
      },
      setItem(k, v) {
        if (options.storageFails && (options.storageFails === true || options.storageFails === k)) throw new Error('QuotaExceededError');
        store[k] = String(v);
      },
      removeItem(k) { delete store[k]; }
    },
    setTimeout: timers ? timers.set : setTimeout,
    clearTimeout: timers ? timers.clear : clearTimeout
  };
  vm.runInNewContext(fs.readFileSync('src/pkjs/index.js', 'utf8'), context);
  function decodedPage(idx = -1) {
    const u = openedUrls.at(idx);
    return u ? decodeURIComponent(u.slice(u.indexOf(',') + 1)) : '';
  }
  function latestRev() {
    const cfg = [...sent].reverse().find(m => m.Type === 1);
    return cfg ? cfg.RequestId : 1;
  }
  return {
    handlers, sent, ops, store, openedUrls, decodedPage, pendingSends, timers, keys, latestRev,
    get warms() { return warms; },
    get closes() { return closes; },
    save(pipeline = 'p1', url = 'http://ha.test', idleTimeout, token = 'secret') {
      handlers.showConfiguration();
      handlers.webviewclosed({response: JSON.stringify({Url: url, Token: token, Pipeline: pipeline, IdleTimeout: idleTimeout})});
    },
    command(id, text = 'hello', rev, session = 99) {
      const payload = {Type: 2, RequestId: id, Text: text, SessionId: session, ConfigRevision: rev !== undefined ? rev : latestRev()};
      handlers.appmessage({payload});
    },
    hello(session = 99) {
      const payload = {Type: 0};
      if (session !== undefined) payload.SessionId = session;
      handlers.appmessage({payload});
    },
    ack(id) { handlers.appmessage({payload: {Type: 5, RequestId: id, ChunkIndex: 0}}); }
  };
}

test('saved configuration requires an explicit valid assistant, cleans legacy clay-settings, and sends no credentials to watch', () => {
  const h = harness({store: {'clay-settings': '{"Token":"leaked"}'}});
  assert.equal(h.store['clay-settings'], undefined, 'legacy clay-settings must be removed on startup');
  h.handlers.ready(); assert.equal(h.sent.at(-1).Ready, 0);
  h.save('p1'); assert.equal(h.ops.length, 1); h.ops[0].cb(null, [{id: 'p1', name: 'Local'}]);
  assert.equal(h.sent.at(-1).Ready, 1);
  h.handlers.showConfiguration(); assert.match(h.decodedPage(), /Local/);
  assert.ok(!JSON.stringify(h.sent).includes('secret')); assert.ok(!JSON.stringify(h.sent).includes('http://ha.test'));
});

test('pypkjs settings page omits saved token and displays emulator logging warning while mobile prefills token', () => {
  const store = {
    'quickassist-settings': JSON.stringify({url: 'https://ha.test', token: 'top-secret-token', pipeline: 'p1', idleTimeout: 30}),
    'quickassist-pipelines': JSON.stringify([{id: 'p1', name: 'Local'}]),
    'quickassist-validated': JSON.stringify(true)
  };
  const emu = harness({store, platform: 'pypkjs'});
  emu.handlers.showConfiguration();
  const emuHtml = emu.decodedPage();
  assert.ok(!emuHtml.includes('top-secret-token'), 'pypkjs must not embed saved token in HTTP-served HTML');
  assert.match(emuHtml, /disposable test credentials only/i);
  const mobile = harness({store, platform: 'android'});
  mobile.handlers.showConfiguration();
  assert.ok(mobile.decodedPage().includes('top-secret-token'), 'mobile WebView data URI prefills saved token');
});

test('P0 #2: duplicate COMMAND suppression blocks replays across sessions, after busy rejection, past 32 IDs, and validates IDs', () => {
  const h = harness();
  h.save('p1'); h.ops[0].cb(null, [{id: 'p1', name: 'Local'}]);
  h.hello(99);
  h.command(101, 'first', undefined, 99);
  const op1 = h.ops.at(-1);
  // Duplicate COMMAND A while active is silently ignored.
  const sentBeforeDup = h.sent.length;
  h.command(101, 'first', undefined, 99);
  assert.equal(h.ops.at(-1), op1);
  assert.equal(h.sent.length, sentBeforeDup);
  // COMMAND B receives busy rejection while op1 is active.
  h.command(102, 'second', undefined, 99);
  assert.equal(h.ops.at(-1), op1);
  assert.match(h.sent.at(-1).Text, /still processing/);
  // op1 completes.
  op1.cb(null, {text: 'Hi', conversationId: 'c1'});
  // Delayed duplicate of previously rejected COMMAND B must NEVER execute!
  const opsBeforeRejectedDup = h.ops.length;
  h.command(102, 'second', undefined, 99);
  assert.equal(h.ops.length, opsBeforeRejectedDup, 'previously rejected COMMAND ID must never replay');
  // Run 40 sequential commands to verify monotonic watermark has no 32-entry eviction hole.
  for (let i = 103; i <= 142; i++) {
    h.command(i, 'cmd ' + i, undefined, 99);
    h.ops.at(-1).cb(null, {text: 'ok', conversationId: 'c1'});
  }
  const opsBeforeOldReplay = h.ops.length;
  h.command(101, 'first', undefined, 99);
  assert.equal(h.ops.length, opsBeforeOldReplay, 'old command ID past 32 entries must still be blocked');
  // Duplicate HELLO with same session while idle preserves conversation!
  h.hello(99);
  h.command(143, 'follow up', undefined, 99);
  assert.equal(h.ops.at(-1).command.conversationId, 'c1');
  h.ops.at(-1).cb(new Error('Timed out. The command may have run'));
  // New session HELLO retires session 99; delayed duplicate COMMAND from session 99 must NEVER execute!
  h.hello(100);
  const opsBeforeCrossSession = h.ops.length;
  h.command(143, 'follow up', undefined, 99);
  h.command(200, 'late from old session', undefined, 99);
  assert.equal(h.ops.length, opsBeforeCrossSession, 'delayed command from retired session must never replay');
  // Delayed HELLO from retired session 99 must not hijack active session 100.
  h.hello(99);
  h.command(1, 'fresh session cmd', undefined, 100);
  assert.equal(h.ops.length, opsBeforeCrossSession + 1);
  assert.equal(h.ops.at(-1).command.conversationId, null);
  h.ops.at(-1).cb(null, {text: 'ok', conversationId: 'c2'});
  // Invalid / out-of-range int32 IDs or missing SessionId/ConfigRevision are rejected before HA.
  const opsBeforeInvalid = h.ops.length;
  h.handlers.appmessage({payload: {Type: 2, RequestId: 0x80000000, SessionId: 100, ConfigRevision: h.latestRev(), Text: 'hi'}});
  h.handlers.appmessage({payload: {Type: 2, RequestId: 0, SessionId: 100, ConfigRevision: h.latestRev(), Text: 'hi'}});
  h.handlers.appmessage({payload: {Type: 2, RequestId: 5, ConfigRevision: h.latestRev(), Text: 'hi'}});
  h.handlers.appmessage({payload: {Type: 2, RequestId: 6, SessionId: 100, Text: 'hi'}});
  assert.equal(h.ops.length, opsBeforeInvalid);
});

test('cold launch where HELLO preceded PKJS ready adopts watch SessionId on first COMMAND', () => {
  const store = {
    'quickassist-settings': JSON.stringify({url: 'https://ha.test', token: 'secret', pipeline: 'p1', idleTimeout: 30}),
    'quickassist-pipelines': JSON.stringify([{id: 'p1', name: 'Local'}]),
    'quickassist-validated': JSON.stringify(true),
    'quickassist-revision': JSON.stringify(3)
  };
  const h = harness({store});
  h.handlers.ready();
  const rev = h.latestRev();
  assert.equal(rev, 4, 'boot bumps persisted revision so pre-restart commands can never replay');
  // No HELLO received yet; first COMMAND carries SessionId=777 and current ConfigRevision.
  h.command(1025, 'lights on', rev, 777);
  assert.equal(h.ops.length, 1);
  h.ops[0].cb(null, {text: 'Done', conversationId: 'c1'});
  // Subsequent HELLO with same session 777 preserves conversation and revision.
  h.hello(777);
  assert.equal(h.latestRev(), rev);
  h.command(1026, 'more', rev, 777);
  assert.equal(h.ops.at(-1).command.conversationId, 'c1');
});

test('P0 #1 (R2): duplicate commands are blocked across PKJS restarts AND past 33+ intervening sessions', () => {
  const store = {
    'quickassist-settings': JSON.stringify({url: 'https://ha.test', token: 'secret', pipeline: 'p1', idleTimeout: 30}),
    'quickassist-pipelines': JSON.stringify([{id: 'p1', name: 'Local'}]),
    'quickassist-validated': JSON.stringify(true),
    'quickassist-revision': JSON.stringify(10)
  };
  const h1 = harness({store});
  h1.handlers.ready();
  const rev1 = h1.latestRev();
  // First HELLO after cold boot preserves rev1 so active startup dictation is not cancelled!
  h1.hello(1);
  assert.equal(h1.latestRev(), rev1);
  h1.command(500, 'unlock door', rev1, 1);
  assert.equal(h1.ops.length, 1);
  h1.ops[0].cb(new Error('Connection lost. The command may have run'));

  // Simulate PKJS restart with identical persisted store; delayed duplicate COMMAND must NEVER execute!
  const h2 = harness({store: h1.store});
  h2.handlers.ready();
  assert.ok(h2.latestRev() > rev1);
  h2.command(500, 'unlock door', rev1, 1);
  assert.equal(h2.ops.length, 0, 'pre-restart command must be rejected after PKJS restart');

  // Simulate 35 intervening sessions; delayed HELLO(1) & COMMAND(1) must be ignored AND session 36 must stay active!
  const revStart = h2.latestRev();
  h2.hello(1);
  h2.command(10, 'turn on lamp', revStart, 1);
  assert.equal(h2.ops.length, 1);
  h2.ops[0].cb(null, {text: 'ok', conversationId: 'c1'});
  for (let s = 2; s <= 36; s++) h2.hello(s);
  const rev36 = h2.latestRev();
  const sentBeforeStale = h2.sent.length;
  h2.hello(1); // stale evicted session HELLO
  h2.command(10, 'turn on lamp', revStart, 1); // stale session command
  // Stale session must emit ZERO ERRORs and must NOT retire session 36!
  assert.equal(h2.sent.length, sentBeforeStale, 'stale session must not emit cross-session ERROR or CONFIG');
  assert.equal(h2.ops.length, 1);
  // Session 36 remains active and works cleanly!
  h2.command(10, 'legit session 36 cmd', rev36, 36);
  assert.equal(h2.ops.length, 2, 'session 36 must stay active after delayed HELLO from session 1');
  h2.ops[1].cb(null, {text: 'Session 36 ok', conversationId: 'c36'});
  assert.equal(h2.sent.at(-1).SessionId, 36);
  h2.hello(36);
  h2.command(11, 'session 36 follow up', rev36, 36);
  assert.equal(h2.ops.at(-1).command.conversationId, 'c36');
});

test('P0 (R3/R4): revision read/corrupt/write failures fail closed and settings write failure never reports ready or cleared', () => {
  const baseStore = {
    'quickassist-settings': JSON.stringify({url: 'https://ha.test', token: 'secret', pipeline: 'p1', idleTimeout: 30}),
    'quickassist-pipelines': JSON.stringify([{id: 'p1', name: 'Local'}]),
    'quickassist-validated': JSON.stringify(true),
    'quickassist-revision': JSON.stringify(10)
  };
  // 1. Write failure fails closed.
  const w = harness({store: {...baseStore}, storageFails: true});
  w.handlers.ready();
  assert.equal(w.sent.at(-1).Ready, 0);
  assert.match(w.sent.at(-1).Text, /storage unavailable/i);
  w.hello(50);
  w.command(1, 'unlock door', w.latestRev(), 50);
  assert.equal(w.ops.length, 0);

  // 2. Read failure on quickassist-revision fails closed (NEVER resets revision to 1!).
  const rFail = harness({store: {...baseStore}, readFails: 'quickassist-revision'});
  rFail.handlers.ready();
  assert.equal(rFail.sent.at(-1).Ready, 0);
  assert.equal(rFail.sent.at(-1).RequestId, 0);
  assert.equal(JSON.parse(rFail.store['quickassist-revision']), 10, 'must not overwrite revision with 1 after failed read');
  rFail.command(1, 'unlock door', 1, 50);
  assert.equal(rFail.ops.length, 0);

  // 3. Corrupt revision fails closed.
  const corrupt = harness({store: {...baseStore, 'quickassist-revision': 'corrupt-json'}});
  corrupt.handlers.ready();
  assert.equal(corrupt.sent.at(-1).Ready, 0);
  corrupt.command(1, 'unlock door', 1, 50);
  assert.equal(corrupt.ops.length, 0);

  // 4. Failed settings write when clearing credentials reports storage error instead of false success.
  const opts = {store: {...baseStore}, storageFails: 'quickassist-settings'};
  const cFail = harness(opts);
  cFail.handlers.ready();
  cFail.handlers.webviewclosed({response: JSON.stringify({Url: '', Token: '', Pipeline: '', IdleTimeout: 30})});
  assert.equal(cFail.sent.at(-1).Ready, 0);
  assert.match(cFail.sent.at(-1).Text, /storage unavailable/i);

  // 5. Injecting pipeline write failure BEFORE save() (while validated === true on disk) invalidates disk validation first!
  const preOpts = {store: {...baseStore}};
  const preFail = harness(preOpts);
  preFail.handlers.ready();
  assert.equal(JSON.parse(preFail.store['quickassist-validated']), true);
  preOpts.storageFails = 'quickassist-pipelines';
  preFail.save('p1', 'https://new-ha.test');
  assert.equal(preFail.sent.at(-1).Ready, 0);
  assert.match(preFail.sent.at(-1).Text, /storage unavailable/i);
  assert.equal(JSON.parse(preFail.store['quickassist-validated']), false, 'validated must be invalidated BEFORE pipeline/settings write');
  const afterPreFailRestart = harness({store: {...preFail.store}});
  afterPreFailRestart.handlers.ready();
  assert.equal(afterPreFailRestart.sent.at(-1).Ready, 0, 'restarted runtime must NOT report ready after partial settings write');

  // 6. Failed pipeline write at end of discovery is not cleared by revision-only HELLO!
  const pOpts = {store: {...baseStore}};
  const pFail = harness(pOpts);
  pFail.handlers.ready();
  pFail.save('p1', 'https://new-ha.test');
  pOpts.storageFails = 'quickassist-pipelines';
  pFail.ops.at(-1).cb(null, [{id: 'p1', name: 'New'}]);
  assert.equal(pFail.sent.at(-1).Ready, 0, 'failed pipeline persist must not report Ready: 1');
  assert.match(pFail.sent.at(-1).Text, /storage unavailable/i);
  pFail.hello(10);
  pFail.hello(10);
  assert.equal(pFail.sent.at(-1).Ready, 0, 'revision-only write must not clear settings persistence failure');
  assert.equal(JSON.parse(pFail.store['quickassist-validated']), false);
});

test('P0 (R5/R6): newer session commands rejected while busy never replay even past 16-session eviction limit', () => {
  const store = {
    'quickassist-settings': JSON.stringify({url: 'https://ha.test', token: 'secret', pipeline: 'p1', idleTimeout: 30}),
    'quickassist-pipelines': JSON.stringify([{id: 'p1', name: 'Local'}]),
    'quickassist-validated': JSON.stringify(true),
    'quickassist-revision': JSON.stringify(10)
  };
  const h = harness({store});
  h.handlers.ready();
  const rev = h.latestRev();
  h.hello(10);
  h.command(1, 'session 10 op', rev, 10);
  assert.equal(h.ops.length, 1);
  // Submit 17 commands from sessions 11..27 while session 10 is busy (exceeds 16-entry map and evicts session 11).
  for (let s = 11; s <= 27; s++) {
    h.command(500, 'unlock door ' + s, rev, s);
    assert.match(h.sent.at(-1).Text, /still processing/);
  }
  assert.equal(h.ops.length, 1);
  // Session 10 completes.
  h.ops[0].cb(null, {text: 'Done', conversationId: 'c10'});
  // Replaying evicted session 11's rejected command MUST NOT execute!
  h.command(500, 'unlock door 11', rev, 11);
  assert.equal(h.ops.length, 1, 'evicted busy-rejected session 11 must never replay');
  // Replaying still-tracked session 27's rejected command 500 MUST NOT execute!
  h.command(500, 'unlock door 27', rev, 27);
  assert.equal(h.ops.length, 1, 'busy-rejected session 27 command 500 must never replay');
  // Fresh higher ID 501 from session 27 DOES execute cleanly!
  h.command(501, 'turn on lamp', rev, 27);
  assert.equal(h.ops.length, 2);
});

test('P1 (R4): newer watch session recovers cleanly if an older delayed HELLO captured a cold PKJS session', () => {
  const store = {
    'quickassist-settings': JSON.stringify({url: 'https://ha.test', token: 'secret', pipeline: 'p1', idleTimeout: 30}),
    'quickassist-pipelines': JSON.stringify([{id: 'p1', name: 'Local'}]),
    'quickassist-validated': JSON.stringify(true),
    'quickassist-revision': JSON.stringify(10)
  };
  const h = harness({store});
  h.handlers.ready();
  const rev = h.latestRev();
  // Delayed old HELLO(10) arrives first while watchSession is null.
  h.hello(10);
  // Newer watch session 50 (whose initial HELLO was dropped before PKJS boot) sends COMMAND with current rev.
  h.command(1025, 'lights on', rev, 50);
  assert.equal(h.ops.length, 1, 'strictly newer watch session with current revision must recover from stale HELLO capture');
  h.ops[0].cb(null, {text: 'On', conversationId: 'c50'});
  // Old session 10 is now permanently blocked.
  h.command(1026, 'stale from 10', rev, 10);
  assert.equal(h.ops.length, 1);
});

test('P1 #3 (R2/R3): malformed HELLO (including RequestId-only without SessionId) does not retire current session', () => {
  const store = {
    'quickassist-settings': JSON.stringify({url: 'https://ha.test', token: 'secret', pipeline: 'p1', idleTimeout: 30}),
    'quickassist-pipelines': JSON.stringify([{id: 'p1', name: 'Local'}]),
    'quickassist-validated': JSON.stringify(true)
  };
  const h = harness({store});
  h.handlers.ready();
  const rev = h.latestRev();
  h.hello(42);
  h.command(1, 'first', rev, 42);
  h.ops[0].cb(null, {text: 'ok', conversationId: 'c1'});
  // Malformed HELLOs including {Type: 0, RequestId: 1} without SessionId must be ignored.
  for (const payload of [
    {Type: 0, SessionId: -1},
    {Type: 0, SessionId: 0},
    {Type: 0, SessionId: 0x80000000},
    {Type: 0, SessionId: 'bad'},
    {Type: 0, RequestId: 1},
    {Type: 0}
  ]) {
    h.handlers.appmessage({payload});
  }
  h.command(2, 'follow up', rev, 42);
  assert.equal(h.ops.length, 2);
  assert.equal(h.ops[1].command.conversationId, 'c1');
});

test('P2 (R3): pipeline-not-found retries failed ERROR once and still delivers definitive CONFIG on failure', () => {
  const store = {
    'quickassist-settings': JSON.stringify({url: 'https://ha.test', token: 'secret', pipeline: 'p1', idleTimeout: 30}),
    'quickassist-pipelines': JSON.stringify([{id: 'p1', name: 'Local'}]),
    'quickassist-validated': JSON.stringify(true)
  };
  const h = harness({store, manualSend: true, useFakeTimers: true});
  h.handlers.ready(); h.pendingSends.shift().ok();
  const rev = h.latestRev();
  h.hello(10); h.pendingSends.shift().ok();
  h.command(1, 'hi', rev, 10);
  const err = new Error('Assistant removed. Select another in settings.');
  err.code = 'pipeline-not-found';
  h.ops[0].cb(err);
  // First ERROR attempt fails -> retries after 150ms -> second ERROR fails -> unready CONFIG with "Assistant removed" is sent.
  const firstErr = h.pendingSends.shift();
  assert.equal(firstErr.m.Type, 4);
  assert.equal(firstErr.m.SessionId, 10);
  firstErr.fail();
  assert.equal(h.pendingSends.length, 0);
  h.timers.advance(150);
  const retryErr = h.pendingSends.shift();
  assert.equal(retryErr.m.Type, 4);
  retryErr.fail();
  const cfg = h.pendingSends.shift();
  assert.equal(cfg.m.Type, 1);
  assert.equal(cfg.m.Ready, 0);
  assert.equal(cfg.m.SessionId, 10);
  assert.equal(cfg.m.ConfigRevision, 1);
  assert.match(cfg.m.Text, /Assistant removed/);
});

test('P1 #2 (R2): expired queued transfer releases independently at 75s even while CONFIG is still in flight', () => {
  const store = {
    'quickassist-settings': JSON.stringify({url: 'https://ha.test', token: 'secret', pipeline: 'p1', idleTimeout: 30}),
    'quickassist-pipelines': JSON.stringify([{id: 'p1', name: 'Local'}]),
    'quickassist-validated': JSON.stringify(true)
  };
  const h = harness({store, manualSend: true, useFakeTimers: true});
  h.handlers.ready(); h.pendingSends.shift().ok();
  const rev = h.latestRev();
  h.hello(1); h.pendingSends.shift().ok();
  h.command(10, 'slow reply', rev, 1);
  // At 64s HA returns multi-chunk reply (expiresAt = 75s).
  h.timers.advance(64000);
  h.ops.at(-1).cb(null, {text: 'a'.repeat(4000), conversationId: 'c1'});
  // At 73s chunk 0 succeeds and a CONFIG begins delivery (stays in flight past 81s).
  h.timers.advance(9000);
  h.hello(1); // queues CONFIG behind in-flight chunk 0
  h.pendingSends.shift().ok(); // chunk 0 succeeds -> CONFIG starts delivery, chunk 1 queued behind CONFIG
  const inFlightConfig = h.pendingSends.shift();
  assert.equal(inFlightConfig.m.Type, 1);
  // Advance 8s to t=81s while CONFIG is STILL in flight -> transfer expired independently at t=75s!
  h.timers.advance(8000);
  // New COMMAND at t=81s must NOT be rejected with "Another request is still processing."!
  h.command(11, 'new command', rev, 1);
  assert.equal(h.ops.length, 2, 'expired queued transfer must not block new commands at t=81s');
});

test('CONFIG coalescing preserves recovery retries and gates ready() warming on confirmed delivery', () => {
  const store = {
    'quickassist-settings': JSON.stringify({url: 'https://ha.test', token: 'secret', pipeline: 'p1', idleTimeout: 30}),
    'quickassist-pipelines': JSON.stringify([{id: 'p1', name: 'Local'}]),
    'quickassist-validated': JSON.stringify(true)
  };
  const h = harness({store, manualSend: true, useFakeTimers: true});
  h.handlers.ready();
  assert.equal(h.warms, 0, 'ready() must not speculatively warm before CONFIG ACKs');
  assert.equal(h.sent.length, 1);
  h.hello(55);
  assert.equal(h.sent.length, 1);
  h.pendingSends.shift().fail();
  h.timers.advance(249); assert.equal(h.sent.length, 1);
  h.timers.advance(1); assert.equal(h.sent.length, 2);
  h.pendingSends.shift().ok();
  assert.ok(h.warms >= 1);
  const warmsBefore = h.warms;
  h.handlers.appmessage({payload: {Type: 6}});
  assert.equal(h.warms, warmsBefore + 1);
  assert.equal(h.sent.length, 2);
});

test('P1 #5: queue enforces expiresAt before dispatch and clamps watchdog, releasing expired transfer cleanly', () => {
  const store = {
    'quickassist-settings': JSON.stringify({url: 'https://ha.test', token: 'secret', pipeline: 'p1', idleTimeout: 30}),
    'quickassist-pipelines': JSON.stringify([{id: 'p1', name: 'Local'}]),
    'quickassist-validated': JSON.stringify(true)
  };
  const h = harness({store, manualSend: true, useFakeTimers: true});
  h.handlers.ready(); h.pendingSends.shift().ok();
  h.hello(1); h.pendingSends.shift().ok();
  h.command(10, 'long reply', 1, 1);
  // Queue a slow CONFIG right before HA returns at t=73s (2s remaining in 75s budget).
  h.timers.advance(73000);
  h.hello(1); // puts CONFIG in flight
  const configSend = h.pendingSends.shift();
  h.ops.at(-1).cb(null, {text: 'a'.repeat(4000), conversationId: 'c1'});
  // Now 9 more seconds pass (t=82s, well past 75s expiresAt) before CONFIG settles.
  h.timers.advance(9000);
  const sentBeforeFlush = h.sent.length;
  configSend.ok();
  // Expired chunk must NOT be dispatched; transfer must release active state and send failure ERROR.
  assert.equal(h.sent.slice(sentBeforeFlush).filter(m => m.Type === 3).length, 0, 'expired queued chunk must not dispatch');
  assert.equal(h.sent.at(-1).Type, 4);
  h.pendingSends.shift().ok(); // flush ERROR
  // Subsequent command must be accepted (transfer.active was released!).
  h.command(11, 'next cmd', 1, 1);
  assert.equal(h.ops.length, 2);
});

test('unified 10s queue watchdog handles 2.7s BLE ACKs without false retry and prunes cancelled queued chunks', () => {
  const store = {
    'quickassist-settings': JSON.stringify({url: 'https://ha.test', token: 'secret', pipeline: 'p1', idleTimeout: 30}),
    'quickassist-pipelines': JSON.stringify([{id: 'p1', name: 'Local'}]),
    'quickassist-validated': JSON.stringify(true)
  };
  const h = harness({store, manualSend: true, useFakeTimers: true});
  h.handlers.ready(); h.pendingSends.shift().ok();
  h.hello(1); h.pendingSends.shift().ok();
  h.command(10, 'long reply', 1, 1);
  h.ops.at(-1).cb(null, {text: 'a'.repeat(4000), conversationId: 'c1'});
  assert.equal(h.sent.at(-1).ChunkIndex, 0);
  h.timers.advance(2700);
  assert.equal(h.pendingSends.length, 1);
  h.pendingSends.shift().ok();
  assert.equal(h.sent.at(-1).ChunkIndex, 1);
  h.hello(2);
  h.pendingSends.shift().ok();
  assert.equal(h.sent.at(-1).Type, 1);
});

test('ConfigRevision mismatch rejects stale command before HA and pipeline-not-found sends ERROR before CONFIG', () => {
  const store = {
    'quickassist-settings': JSON.stringify({url: 'https://ha.test', token: 'secret', pipeline: 'p1', idleTimeout: 30}),
    'quickassist-pipelines': JSON.stringify([{id: 'p1', name: 'Local'}]),
    'quickassist-validated': JSON.stringify(true),
    'quickassist-revision': JSON.stringify(5)
  };
  const h = harness({store});
  h.handlers.ready();
  const rev = h.latestRev();
  assert.equal(rev, 6);
  h.command(1, 'stale cmd', rev - 1, 10);
  assert.equal(h.ops.length, 0);
  assert.match(h.sent.find(m => m.Type === 4).Text, /Settings changed/);
  h.command(2, 'lights on', rev, 10);
  assert.equal(h.ops.length, 1);
  const sentBeforeErr = h.sent.length;
  const err = new Error('Assistant removed. Select another in settings.');
  err.code = 'pipeline-not-found';
  h.ops[0].cb(err);
  const tail = h.sent.slice(sentBeforeErr);
  assert.equal(tail[0].Type, 4, 'definitive request ERROR must arrive BEFORE unready CONFIG');
  assert.equal(tail[1].Type, 1, 'unready CONFIG follows definitive ERROR');
  assert.equal(tail[1].Ready, 0);
  assert.equal(JSON.parse(h.store['quickassist-settings']).pipeline, '');
  assert.equal(JSON.parse(h.store['quickassist-validated']), true);
  assert.equal(JSON.parse(h.store['quickassist-revision']), rev + 1);
  assert.ok(h.closes >= 1);
  const restarted = harness({store: h.store});
  restarted.handlers.ready();
  assert.equal(restarted.ops.length, 0);
  assert.equal(restarted.sent.at(-1).Ready, 0);
});

test('P2 #7 & #5 (R2): webviewclosed rejects invalid URLs/authorities, missing/empty pipelines, and conflicting keys without overwriting valid settings', () => {
  const store = {
    'quickassist-settings': JSON.stringify({url: 'https://ha.test', token: 'secret', pipeline: 'p1', idleTimeout: 30}),
    'quickassist-pipelines': JSON.stringify([{id: 'p1', name: 'Local'}]),
    'quickassist-validated': JSON.stringify(true),
    'quickassist-revision': JSON.stringify(2)
  };
  const h = harness({store});
  h.handlers.ready();
  const revBefore = h.latestRev();
  for (const bad of [
    'not-json',
    '[]',
    JSON.stringify({IdleTimeout: 60}),
    JSON.stringify({Url: 'not a url', Token: 'dummy', Pipeline: 'p1'}),
    JSON.stringify({Url: 'https://ha.test:bad', Token: 'dummy', Pipeline: 'p1'}),
    JSON.stringify({Url: 'http://:8123', Token: 'dummy', Pipeline: 'p1'}),
    JSON.stringify({Url: 'https://ha.test:99999', Token: 'dummy', Pipeline: 'p1'}),
    JSON.stringify({Url: 'https://[1:2]', Token: 'dummy', Pipeline: 'p1'}),
    JSON.stringify({Url: 'https://[:::]', Token: 'dummy', Pipeline: 'p1'}),
    JSON.stringify({Url: 'https://[1::2::3]', Token: 'dummy', Pipeline: 'p1'}),
    JSON.stringify({Url: 'https://ha%zz.test', Token: 'dummy', Pipeline: 'p1'}),
    JSON.stringify({Url: 'https://ha\\evil.test', Token: 'dummy', Pipeline: 'p1'}),
    JSON.stringify({Url: 'https://other.test', Token: 'dummy'}),
    JSON.stringify({Url: 'https://other.test', Token: 'dummy', Pipeline: ''}),
    JSON.stringify({Url: 'https://other.test', Token: ''}),
    JSON.stringify({Url: '', Token: 'only-token'}),
    JSON.stringify({Url: ['bad'], Token: 'secret', Pipeline: 'p1'}),
    JSON.stringify({Url: 'https://a.test', 10007: 'https://b.test', Token: 'secret', Pipeline: 'p1'})
  ]) {
    h.handlers.webviewclosed({response: bad});
    assert.equal(JSON.parse(h.store['quickassist-settings']).url, 'https://ha.test');
    assert.equal(JSON.parse(h.store['quickassist-settings']).token, 'secret');
    assert.equal(JSON.parse(h.store['quickassist-settings']).pipeline, 'p1');
    assert.equal(JSON.parse(h.store['quickassist-revision']), revBefore);
    assert.equal(h.ops.length, 0);
  }
  // Percent-encoded valid JSON works.
  h.handlers.webviewclosed({response: encodeURIComponent(JSON.stringify({Url: 'https://ha.test', Token: 'secret', Pipeline: 'p1', IdleTimeout: 90}))});
  assert.equal(h.ops.length, 1);
  assert.equal(JSON.parse(h.store['quickassist-settings']).idleTimeout, 90);
  // Explicit empty Url + empty Token clears credentials cleanly.
  h.handlers.webviewclosed({response: JSON.stringify({Url: '', Token: '', Pipeline: '', IdleTimeout: 30})});
  assert.equal(JSON.parse(h.store['quickassist-settings']).url, '');
  assert.equal(JSON.parse(h.store['quickassist-settings']).token, '');
  assert.equal(JSON.parse(h.store['quickassist-validated']), false);
});

test('credential change preserves the page selection for validation; removed pipeline requires reselection', () => {
  const h = harness(); h.save('p1'); h.ops[0].cb(null, []); assert.equal(h.sent.at(-1).Ready, 0);
  const count = h.ops.length; h.handlers.webviewclosed({response: 'CANCELLED'}); assert.equal(h.ops.length, count);
  h.save('p1', 'https://new-ha.test'); assert.equal(h.ops.at(-1).settings.pipeline, 'p1');
  h.ops.at(-1).cb(new Error('Authentication failed')); assert.equal(h.sent.at(-1).Ready, 0);
});

test('opening watch during discovery preserves the pending setup operation', () => {
  const h = harness(); h.save('p1'); const op = h.ops[0];
  h.hello(1);
  op.cb(null, [{id: 'p1', name: 'Local'}]);
  assert.equal(JSON.parse(h.store['quickassist-pipelines'])[0].id, 'p1');
  h.handlers.showConfiguration(); assert.match(h.decodedPage(), /Local/);
});

test('synchronous discovery failure persists an error and can be retried', () => {
  const options = {discoveryThrows: true}, h = harness(options);
  assert.doesNotThrow(() => h.save('p1'));
  assert.match(h.sent.at(-1).Text, /Could not start assistant discovery/);
  assert.equal(h.sent.at(-1).Ready, 0);
  assert.match(JSON.parse(h.store['quickassist-status']), /Could not start/);
  h.handlers.showConfiguration();
  assert.match(h.decodedPage(), /Connect/);
  options.discoveryThrows = false;
  h.save('p1'); h.ops.at(-1).cb(null, [{id: 'p1', name: 'AI'}]);
  assert.equal(h.sent.at(-1).Ready, 1);
  h.handlers.showConfiguration();
  assert.match(h.decodedPage(), /"pipeline":"p1"/);
});

test('QuickAssist starts unconfigured with legacy storage and restores its own saved connection', () => {
  const legacy = {
    'homeassist-settings': JSON.stringify({url: 'https://legacy.test', token: 'legacy-fixture', pipeline: 'old'}),
    'homeassist-pipelines': JSON.stringify([{id: 'old', name: 'Old assistant'}]),
    'homeassist-status': JSON.stringify('Connected'),
    'homeassist-validated': JSON.stringify(true)
  };
  const h = harness({store: legacy});
  h.handlers.ready();
  assert.equal(h.sent.at(-1).Ready, 0);
  assert.equal(h.ops.length, 0);
  h.handlers.showConfiguration();
  assert.ok(!h.decodedPage().includes('legacy-fixture'));
  h.save('p1'); h.ops.at(-1).cb(null, [{id: 'p1', name: 'Quick assistant'}]);
  assert.deepEqual(JSON.parse(h.store['quickassist-settings']), {url: 'http://ha.test', token: 'secret', pipeline: 'p1', idleTimeout: 30});
  for (const key of Object.keys(legacy)) assert.equal(h.store[key], legacy[key]);
  const restarted = harness({store: h.store});
  restarted.handlers.ready();
  assert.equal(restarted.sent.at(-1).Ready, 1);
  assert.equal(restarted.sent.at(-1).Assistant, 'Quick assistant');
  restarted.command(1, 'hello', restarted.latestRev(), 77);
  assert.equal(restarted.ops[0].settings.token, 'secret');
  restarted.ops[0].cb(new Error('Test finished'));
});

test('inactivity timeout defaults to 30 seconds and persists custom settings across restarts', () => {
  const h = harness(); h.handlers.ready(); assert.equal(h.sent.at(-1).IdleTimeout, 30);
  h.handlers.showConfiguration();
  assert.match(h.decodedPage(), /"idleTimeout":30/);
  h.save('p1', 'http://ha.test', 60);
  h.ops.at(-1).cb(null, [{id: 'p1', name: 'Local'}]);
  assert.equal(h.sent.at(-1).IdleTimeout, 60);
  assert.equal(JSON.parse(h.store['quickassist-settings']).idleTimeout, 60);
  const restarted = harness({store: h.store}); restarted.handlers.ready();
  assert.equal(restarted.sent.at(-1).IdleTimeout, 60);
  restarted.handlers.showConfiguration();
  assert.match(restarted.decodedPage(), /"idleTimeout":60/);
  restarted.handlers.webviewclosed({response: 'CANCELLED'});
  assert.equal(JSON.parse(restarted.store['quickassist-settings']).idleTimeout, 60);
});

test('invalid inactivity settings fall back to 30 seconds for named and numeric message keys (10000..10012)', () => {
  const h = harness();
  for (const value of [undefined, '', 0, -5, 301, 42, 'bad']) {
    h.save('p1', 'http://ha.test', value);
    assert.equal(h.sent.at(-1).IdleTimeout, 30);
  }
  h.handlers.showConfiguration();
  h.handlers.webviewclosed({response: JSON.stringify({10007: 'http://ha.test', 10008: 'secret', 10009: 'p1', 10010: 90})});
  assert.equal(h.sent.at(-1).IdleTimeout, 90);
});

function streamHarness() {
  const h = harness({useFakeTimers: true});
  h.handlers.showConfiguration();
  h.handlers.webviewclosed({response: JSON.stringify({Url: 'http://ha.test', Token: 'secret', Pipeline: 'p1', Stream: 1, Timing: 1})});
  h.ops[0].cb(null, [{id: 'p1', name: 'Local'}]);
  h.hello(99);
  const message = (Type, RequestId, SessionId = 99) => h.handlers.appmessage({payload: {Type, RequestId, SessionId, ConfigRevision: h.latestRev()}});
  return Object.assign(h, {
    listen: (id, session) => message(7, id, session), finish: id => message(8, id), cancelListen: id => message(9, id),
    mic(...chunks) { h.handlers.audiostreamstart({sampleRate: 16000, format: 'pcm16le'}); chunks.forEach(c => h.handlers.audiostream({data: new Uint8Array(c).buffer})); },
    micStop() { h.handlers.audiostreamstop({}); },
    collect(op) { const got = []; op.command.audio.attach(c => got.push(c && [...new Uint8Array(c)])); return got; }
  });
}
test('Home Assistant transcription settings reach the watch, persist, and keep their value when absent', () => {
  const h = streamHarness();
  const cfg = h.sent.filter(m => m.Type === 1).at(-1);
  assert.equal(cfg.Stream, 1); assert.equal(cfg.Timing, 1);
  h.save('p1'); h.ops.at(-1).cb(null, [{id: 'p1', name: 'Local'}]);
  assert.equal(h.sent.at(-1).Stream, 1);
  h.handlers.webviewclosed({response: JSON.stringify({Url: 'http://ha.test', Token: 'secret', Pipeline: 'p1', Stream: 0, Timing: 0})});
  h.ops.at(-1).cb(null, [{id: 'p1', name: 'Local'}]);
  assert.equal(h.sent.at(-1).Stream, 0); assert.equal(h.sent.at(-1).Timing, 0);
  assert.equal(JSON.parse(h.store['quickassist-settings']).stream, undefined);
});
test('a spoken command uses audio captured before LISTEN, reports the transcript, and replies', () => {
  const h = streamHarness();
  h.mic([1, 2]); h.hello(99); h.listen(200);
  const op = h.ops.at(-1), got = h.collect(op);
  h.handlers.audiostream({data: new Uint8Array([3]).buffer});
  assert.deepEqual(got, [[1, 2], [3]]);
  op.command.onHeard(''); op.command.onHeard('lights on'); op.command.onHeard('lights on');
  assert.deepEqual(h.sent.filter(m => m.Type === 10).map(m => [m.RequestId, m.SessionId, m.Text]), [[200, 99, ''], [200, 99, 'lights on']]);
  h.micStop(); h.timers.advance(5000);
  assert.ok(!h.sent.some(m => m.Type === 4), 'stopping after speech ended is not an interruption');
  op.cb(null, {text: 'Done', conversationId: 'c9'});
  assert.equal(h.sent.at(-1).Text, 'Done');
  // Follow-ups continue the conversation, and the same request or recording is never used twice.
  const count = h.ops.length; h.listen(200); assert.equal(h.ops.length, count);
  h.listen(201); assert.equal(h.ops.length, count); assert.match(h.sent.at(-1).Text, /No audio/);
  h.mic([4]); h.listen(202); assert.equal(h.ops.at(-1).command.conversationId, 'c9');
});
test('only FINISH completes a command: an unexplained microphone stop cancels it', () => {
  for (const order of [['finish', 'stop'], ['stop', 'finish']]) {
    const h = streamHarness(); h.mic([1]); h.listen(300); const got = h.collect(h.ops.at(-1));
    for (const step of order) { assert.ok(!got.includes(null)); if (step === 'stop') h.micStop(); else h.finish(300); }
    assert.deepEqual(got, [[1], null]);
    h.timers.advance(5000); assert.ok(!h.sent.some(m => m.Type === 4));
  }
  const lost = streamHarness(); lost.mic([1]); lost.listen(300); const got = lost.collect(lost.ops.at(-1));
  lost.micStop(); lost.finish(299); lost.timers.advance(3000);
  assert.deepEqual(got, [[1]]); assert.match(lost.sent.at(-1).Text, /interrupted/);
  lost.mic([2]); lost.listen(301); assert.deepEqual(lost.collect(lost.ops.at(-1)), [[2]], 'a new recording works afterwards');
});
test('CANCEL drops only the matching command and frees the companion for the next one', () => {
  const h = streamHarness(); h.mic([1]); h.listen(400);
  const ops = h.ops.length; h.cancelListen(399); h.mic([9]); h.listen(401);
  assert.equal(h.ops.length, ops); assert.match(h.sent.at(-1).Text, /still processing/);
  h.cancelListen(400);
  const errors = h.sent.filter(m => m.Type === 4).length;
  h.mic([2]); h.listen(402); assert.equal(h.ops.length, ops + 1);
  assert.equal(h.sent.filter(m => m.Type === 4).length, errors, 'the watch already knows it cancelled');
});
test('a very quick press and a stale configuration are both handled before any audio is sent', () => {
  const h = streamHarness(); h.mic([1]); h.micStop(); h.listen(500); const got = h.collect(h.ops.at(-1));
  h.finish(500); assert.deepEqual(got, [[1], null]);
  const s = streamHarness(); s.mic([1]); const count = s.ops.length;
  s.handlers.appmessage({payload: {Type: 7, RequestId: 600, SessionId: 99, ConfigRevision: 12345}});
  assert.equal(s.ops.length, count); assert.match(s.sent.find(m => m.Type === 4).Text, /Settings changed/);
});

test('audio that goes quiet cancels the command even if every stop message is lost', () => {
  const h = streamHarness(), chunk = () => h.handlers.audiostream({data: new Uint8Array([7]).buffer});
  h.mic([1]); h.listen(700); const got = h.collect(h.ops.at(-1));
  for (let i = 0; i < 100; i++) { h.timers.advance(100); chunk(); }
  h.timers.advance(2999); assert.ok(!h.sent.some(m => m.Type === 4), 'steady audio and short gaps keep listening');
  h.timers.advance(1);
  assert.ok(!got.includes(null)); assert.match(h.sent.at(-1).Text, /interrupted/); assert.equal(h.sent.at(-1).RequestId, 700);
  h.mic([2]); h.listen(701); assert.equal(h.ops.at(-1).command.audio.claimed, true);
  // FINISH without a stop event still completes the command shortly after the last audio.
  const f = streamHarness(); f.mic([1]); f.listen(800); const end = f.collect(f.ops.at(-1));
  f.finish(800); assert.deepEqual(end, [[1]]); f.timers.advance(1000); assert.deepEqual(end, [[1], null]);
  // A microphone known to be off needs only a short wait for FINISH before the command is dropped.
  const off = streamHarness(); off.mic([1]); off.listen(900); off.micStop(); off.timers.advance(1000);
  assert.match(off.sent.at(-1).Text, /interrupted/);
  // The wait starts when the stop arrives, so a stalled link cannot drop a FINISH right behind it.
  const late = streamHarness(); late.mic([1]); late.listen(920); const lateGot = late.collect(late.ops.at(-1));
  late.timers.advance(2000); late.micStop(); late.timers.advance(900); late.finish(920); assert.deepEqual(lateGot, [[1], null]);
  // After FINISH only the transcript is worth sending; an empty HEARD would hold up the reply.
  const quick = streamHarness(); quick.mic([1]); quick.listen(950); const command = quick.ops.at(-1).command;
  quick.finish(950); quick.micStop(); command.onHeard(''); command.onHeard('hi');
  assert.deepEqual(quick.sent.filter(m => m.Type === 10).map(m => m.Text), ['hi']);
});
