'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {chunks, bytes, value, Transfer, CHUNK_BYTES} = require('../src/pkjs/protocol');
function clock() {
  let id = 0; const map = new Map();
  return {
    set(fn, ms) { map.set(++id, {fn, ms}); return id; },
    clear(id) { map.delete(id); },
    tick() { const entries = [...map.values()]; map.clear(); entries.forEach(e => e.fn()); },
    delays() { return [...map.values()].map(e => e.ms); }
  };
}
test('UTF-8 chunks preserve complete characters, strip NULs, fit chunk budget, and explicitly truncate oversized replies', () => {
  const text = 'aé🌍'.repeat(900); const parts = chunks(text);
  assert.equal(parts.join(''), text);
  assert.ok(parts.every(s => bytes(s) <= CHUNK_BYTES));
  assert.ok(parts.length <= 5);
  const smallParts = chunks(text, 400);
  assert.equal(smallParts.join(''), text);
  assert.ok(smallParts.every(s => bytes(s) <= 400));
  const large = chunks('🌍'.repeat(3000));
  assert.ok(large.every(s => bytes(s) <= CHUNK_BYTES));
  const joined = large.join('');
  assert.ok(bytes(joined) <= 8192);
  assert.match(joined, /\[Reply truncated\]$/);
  assert.equal(chunks('\ud800')[0], '\ufffd');
  assert.equal(chunks('a\ud800b')[0], 'a\ufffdb');
  assert.equal(chunks('hello\0world')[0], 'helloworld');
  assert.equal(chunks('')[0], '');
  assert.equal(bytes('aé🌍'), 7);
  assert.equal(bytes('\ud800'), 3);
});
test('numeric and named payload keys are supported', () => { assert.equal(value({2: 'abc'}, {Text: 2}, 'Text'), 'abc'); assert.equal(value({Text: 'abc'}, {}, 'Text'), 'abc'); });
test('chunks advance on native sendAppMessage success and recover quickly on failure', () => {
  const sent = [], timers = clock();
  let failOnce = true;
  const t = new Transfer((m, ok, fail) => {
    sent.push(m);
    if (m.ChunkIndex === 1 && failOnce) { failOnce = false; fail(); return; }
    ok();
  }, timers, () => assert.fail('transfer failed'), {timeoutMs: 0});
  t.start(7, 'a'.repeat(4000));
  assert.equal(sent.length, 2);
  assert.deepEqual(timers.delays(), [150]);
  timers.tick();
  assert.equal(t.active, null);
  assert.equal(sent.length, 4);
  assert.equal(sent.at(-1).ChunkLast, 1);
  assert.equal(sent.at(-1).ChunkIndex, 2);
});
test('timeoutMs=0 delegates in-flight watchdog to queue and fails immediately on 3rd failure or expired budget', () => {
  const sent = [], failed = [], timers = clock();
  let lastFail = null;
  const t = new Transfer((m, ok, fail) => { sent.push(m); lastFail = fail; }, timers, id => failed.push(id), {timeoutMs: 0});
  t.start(1, 'hello');
  assert.deepEqual(timers.delays(), [], 'no competing Transfer timer while in flight');
  lastFail(); assert.deepEqual(timers.delays(), [150]); timers.tick();
  lastFail(); assert.deepEqual(timers.delays(), [150]); timers.tick();
  lastFail(); assert.deepEqual(timers.delays(), [], '3rd failure fails immediately without extra delay');
  assert.deepEqual(failed, [1]);

  // Expired budget stops transfer immediately without sending.
  const sentBefore = sent.length;
  t.start(2, 'late', Date.now() - 1);
  assert.equal(sent.length, sentBefore);
  assert.deepEqual(failed, [1, 2]);
});
test('chunks still support explicit ACK fallback and ignore stale acknowledgements', () => {
  const sent = [], timers = clock(); const t = new Transfer(m => sent.push(m), timers, () => assert.fail('transfer failed'));
  t.start(7, 'a'.repeat(4000)); t.ack(6, 0); t.ack(7, 1); assert.equal(sent.length, 1);
  timers.tick(); assert.deepEqual(sent[0], sent[1]);
  t.ack(7, 0); t.ack(7, 0); assert.equal(sent.length, 3);
  t.ack(7, 1); t.ack(7, 2); assert.equal(t.active, null); assert.equal(sent.at(-1).ChunkLast, 1);
});
test('lost acknowledgements exhaust bounded retries; cancellation discards old transfer', () => {
  const sent = [], failed = [], timers = clock(); const t = new Transfer(m => sent.push(m), timers, id => failed.push(id));
  t.start(1, 'reply'); for (let i = 0; i < 3; i++) timers.tick();
  assert.equal(sent.length, 3); assert.deepEqual(failed, [1]);
  t.start(2, 'new'); t.cancel(); timers.tick(); assert.equal(sent.length, 4);
});
