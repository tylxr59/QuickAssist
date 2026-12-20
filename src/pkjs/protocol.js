'use strict';
var TYPE = {HELLO: 0, CONFIG: 1, COMMAND: 2, CHUNK: 3, ERROR: 4, ACK: 5, WARM: 6, LISTEN: 7, FINISH: 8, CANCEL: 9, HEARD: 10};
var CHUNK_BYTES = 1800;
var MAX_REPLY_BYTES = 8100;
var TRUNCATED_SUFFIX = '\n[Reply truncated]';
var TRUNCATED_BYTES = 18;
function value(payload, keys, name) { return payload[name] !== undefined ? payload[name] : payload[keys[name]]; }
function bytes(s) {
  s = String(s);
  var total = 0;
  for (var i = 0, len = s.length; i < len; i++) {
    var code = s.charCodeAt(i);
    if (code < 0x80) total += 1;
    else if (code < 0x800) total += 2;
    else if (code >= 0xD800 && code <= 0xDBFF && i + 1 < len) {
      var next = s.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) { total += 4; i++; }
      else total += 3;
    } else total += 3;
  }
  return total;
}
function chunks(text, maxBytes) {
  text = String(text);
  var limit = maxBytes > 0 ? maxBytes : CHUNK_BYTES;
  var parts = [], chunkStart = 0, chunkPrefix = '', chunkBytes = 0, total = 0, truncated = false;
  var i = 0, len = text.length;
  for (; i < len; i++) {
    var code = text.charCodeAt(i), size, step = 0, bad = false;
    if (code === 0) {
      // Strip embedded NUL bytes so C-string AppMessage payloads never truncate mid-reply.
      chunkPrefix += text.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (code < 0x80) size = 1;
    else if (code < 0x800) size = 2;
    else if (code >= 0xD800 && code <= 0xDBFF && i + 1 < len) {
      var next = text.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) { size = 4; step = 1; }
      else { size = 3; bad = true; }
    } else if (code >= 0xD800 && code <= 0xDFFF) {
      size = 3; bad = true;
    } else size = 3;
    if (total + size > MAX_REPLY_BYTES) { truncated = true; break; }
    if (chunkBytes + size > limit && chunkBytes > 0) {
      parts.push(chunkPrefix + text.slice(chunkStart, i));
      chunkPrefix = ''; chunkStart = i; chunkBytes = 0;
    }
    if (bad) {
      chunkPrefix += text.slice(chunkStart, i) + '\uFFFD';
      chunkStart = i + 1;
    }
    chunkBytes += size; total += size;
    if (step) i++;
  }
  var tail = chunkPrefix + text.slice(chunkStart, i);
  if (truncated) {
    if (chunkBytes + TRUNCATED_BYTES > limit && tail) {
      parts.push(tail); tail = TRUNCATED_SUFFIX;
    } else tail += TRUNCATED_SUFFIX;
  }
  if (tail || !parts.length) parts.push(tail);
  return parts;
}
function Transfer(send, timers, failure, options) {
  var opts = typeof options === 'number' ? {chunkSize: options} : (options || {});
  this.send = send;
  this.timers = timers || require('./timers');
  this.failure = failure;
  this.chunkSize = opts.chunkSize || CHUNK_BYTES;
  this.timeoutMs = opts.timeoutMs !== undefined ? opts.timeoutMs : 2500;
  this.active = null;
}
Transfer.prototype.cancel = function() {
  if (!this.active) return;
  if (this.active.timer !== undefined && this.active.timer !== null) this.timers.clear(this.active.timer);
  if (this.active.expireTimer !== undefined && this.active.expireTimer !== null) this.timers.clear(this.active.expireTimer);
  this.active = null;
};
Transfer.prototype.expireIfNeeded = function() {
  var a = this.active;
  if (!a || !a.expiresAt || Date.now() < a.expiresAt) return false;
  var id = a.id, sid = a.sessionId;
  this.cancel();
  this.failure(id, sid);
  return true;
};
Transfer.prototype.advance = function(a) {
  this.timers.clear(a.timer);
  a.timer = null;
  if (++a.index === a.parts.length) { this.cancel(); return; }
  a.attempts = 0; this.next();
};
Transfer.prototype.start = function(id, text, expiresAt, sessionId) {
  var self = this;
  this.cancel();
  var a = {id: id, sessionId: sessionId || 0, parts: chunks(text, this.chunkSize), index: 0, attempts: 0, timer: null, expireTimer: null, expiresAt: expiresAt || 0};
  this.active = a;
  if (a.expiresAt) {
    var remaining = a.expiresAt - Date.now();
    if (remaining <= 0) { this.cancel(); this.failure(id, a.sessionId); return; }
    a.expireTimer = this.timers.set(function() {
      if (self.active === a) { self.cancel(); self.failure(a.id, a.sessionId); }
    }, remaining);
  }
  this.next();
};
Transfer.prototype.next = function() {
  var self = this, a = this.active;
  if (!a) return;
  if (a.expiresAt && Date.now() >= a.expiresAt) { this.cancel(); this.failure(a.id, a.sessionId); return; }
  if (++a.attempts > 3) { this.cancel(); this.failure(a.id, a.sessionId); return; }
  var idx = a.index, attempt = a.attempts;
  if (this.timeoutMs > 0) {
    var wait = this.timeoutMs;
    if (a.expiresAt) wait = Math.max(1, Math.min(wait, a.expiresAt - Date.now()));
    a.timer = this.timers.set(function() { if (self.active === a && a.index === idx && a.attempts === attempt) self.next(); }, wait);
  }
  var msg = {Type: TYPE.CHUNK, RequestId: a.id, Text: a.parts[idx], ChunkIndex: idx, ChunkLast: idx === a.parts.length - 1 ? 1 : 0};
  if (a.sessionId) msg.SessionId = a.sessionId;
  this.send(
    msg,
    function() { if (self.active === a && a.index === idx && a.attempts === attempt) self.advance(a); },
    function() {
      if (self.active !== a || a.index !== idx || a.attempts !== attempt) return;
      self.timers.clear(a.timer); a.timer = null;
      if (a.attempts >= 3 || (a.expiresAt && Date.now() + 150 >= a.expiresAt)) {
        self.cancel(); self.failure(a.id, a.sessionId); return;
      }
      a.timer = self.timers.set(function() { if (self.active === a && a.index === idx && a.attempts === attempt) self.next(); }, 150);
    },
    a.expiresAt ? {expiresAt: a.expiresAt} : undefined
  );
};
Transfer.prototype.ack = function(id, index) {
  var a = this.active;
  if (!a || a.id !== id || a.index !== index) return;
  this.advance(a);
};
module.exports = {TYPE: TYPE, CHUNK_BYTES: CHUNK_BYTES, value: value, bytes: bytes, chunks: chunks, Transfer: Transfer};
