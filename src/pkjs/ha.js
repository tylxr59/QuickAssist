'use strict';
// Self-contained factory also serialized into the bundled settings page.
function createApi(defaultTimers) {
function validIpv4(addr) {
  var parts = addr.split('.');
  if (parts.length !== 4) return false;
  for (var i = 0; i < 4; i++) {
    var p = parts[i];
    if (!/^\d{1,3}$/.test(p) || (p.length > 1 && p.charAt(0) === '0') || Number(p) > 255) return false;
  }
  return true;
}
function validIpv6(addr) {
  if (!addr || addr.indexOf(':::') !== -1) return false;
  var halves = addr.split('::');
  if (halves.length > 2) return false;
  var count = 0;
  for (var h = 0; h < halves.length; h++) {
    if (!halves[h]) continue;
    var parts = halves[h].split(':');
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (part.indexOf('.') !== -1) {
        // Embedded IPv4 is only valid as the final token and counts as two 16-bit groups.
        if (h !== halves.length - 1 || i !== parts.length - 1 || !validIpv4(part)) return false;
        count += 2;
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return false;
        count += 1;
      }
    }
  }
  return halves.length === 1 ? count === 8 : count < 8;
}
function validHost(host) {
  if (!host || host.length > 253) return false;
  if (host.charAt(0) === '[') {
    return host.charAt(host.length - 1) === ']' && validIpv6(host.slice(1, -1));
  }
  var labels = host.split('.');
  var last = labels[labels.length - 1];
  // Numeric or hex final label (e.g. 192.168.1.1, 0x7f.0.0.1, 127.0.0.0x, ha.0x) must be strict dotted-decimal IPv4.
  if (/^(?:\d+|0[xX][0-9a-fA-F]*)$/.test(last)) return validIpv4(host);
  for (var i = 0; i < labels.length; i++) {
    if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(labels[i])) return false;
  }
  return true;
}
function validPath(p) {
  if (!p) return true;
  if (/[\x00-\x1f\x7f\\]/.test(p)) return false;
  for (var i = 0; i < p.length; i++) {
    if (p.charAt(i) === '%' && !/^[0-9a-fA-F]{2}$/.test(p.slice(i + 1, i + 3))) return false;
  }
  return true;
}
function endpoint(base) {
  base = String(base || '').trim().replace(/\/+$/, '');
  if (/[\x00-\x1f\x7f]/.test(base)) {
    throw new Error('Enter an HTTP or HTTPS Home Assistant base URL without query, fragment, or credentials.');
  }
  var m = /^(https?):\/\/(\[[^\]]+\]|[^/?#\s@:\\[\]]+)(?::(\d+))?(\/[^?#\s\\]*)?$/.exec(base);
  if (!m || !validHost(m[2]) || !validPath(m[4])) {
    throw new Error('Enter an HTTP or HTTPS Home Assistant base URL without query, fragment, or credentials.');
  }
  var host = m[2], port = m[3];
  if (port !== undefined) {
    var p = Number(port);
    if (!(p >= 1 && p <= 65535)) {
      throw new Error('Enter an HTTP or HTTPS Home Assistant base URL without query, fragment, or credentials.');
    }
  }
  return (m[1] === 'https' ? 'wss://' : 'ws://') + host + (port !== undefined ? ':' + port : '') + (m[4] || '') + '/api/websocket';
}
function readable(output) {
  var speech = output && output.response && output.response.speech;
  if (speech && speech.plain && speech.plain.speech) return speech.plain.speech;
  if (speech && speech.ssml && speech.ssml.speech) {
    return speech.ssml.speech.replace(/<[^>]*>/g, ' ').replace(/&#(x[0-9a-f]+|\d+);/gi, function(_, n) {
      var code = n.charAt(0).toLowerCase() === 'x' ? parseInt(n.slice(1), 16) : parseInt(n, 10);
      return code > 0 && code <= 65535 ? String.fromCharCode(code) : '';
    }).replace(/&(amp|lt|gt|quot|apos);/g, function(_, n) {
      return {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'"}[n];
    }).replace(/\s+/g, ' ').trim();
  }
  return output && output.response && output.response.response_type === 'error' ? 'The assistant could not handle that request.' : 'Done. The assistant returned no text.';
}
// These codes mean speech recognition failed, so Home Assistant never reached the command itself.
function speechError(code) {
  if (code === 'stt-no-text-recognized') return 'No speech detected. Press the middle button to try again.';
  if (code === 'stt-provider-missing' || code === 'stt-provider-unsupported-metadata') return 'This assistant cannot transcribe speech. Add speech-to-text to it in Home Assistant, or turn off Home Assistant transcription in QuickAssist settings.';
  if (code === 'stt-stream-failed') return 'Home Assistant could not transcribe that. Press the middle button to try again.';
  return '';
}
// Optional connection pre-warming and short idle reuse avoid repeated TLS/auth
// handshakes. Never reconnect or replay after a command dispatch is attempted.
function Client(Socket, timers, options) {
  this.Socket = Socket;
  this.timers = timers || defaultTimers;
  this.keepAliveMs = options && options.keepAliveMs || 0;
  this.pool = null;
}
Client.prototype.keepAliveDelay = function() {
  return typeof this.keepAliveMs === 'function' ? this.keepAliveMs() : (this.keepAliveMs || 0);
};
Client.prototype.clearTimer = function(handle) {
  if (handle !== undefined && handle !== null) this.timers.clear(handle);
};
Client.prototype.destroyPool = function(pool) {
  if (!pool) return;
  if (this.pool === pool) this.pool = null;
  this.clearTimer(pool.idleTimer); pool.idleTimer = null;
  this.clearTimer(pool.pingTimer); pool.pingTimer = null;
  pool.pingId = null;
  var ws = pool.ws; pool.ws = null;
  if (ws) {
    ws.onmessage = ws.onerror = ws.onclose = null;
    try { ws.close(); } catch (_) {}
  }
};
Client.prototype.close = function() {
  if (this.pool) this.destroyPool(this.pool);
};
Client.prototype.armIdle = function(pool, ms) {
  var self = this;
  this.clearTimer(pool.idleTimer); pool.idleTimer = null;
  if (!(ms > 0)) { this.destroyPool(pool); return; }
  pool.idleTimer = this.timers.set(function() {
    if (self.pool === pool && !pool.active) self.destroyPool(pool);
  }, ms);
};
Client.prototype.openPool = function(wsUrl, token, reused) {
  var self = this;
  var ws = new this.Socket(wsUrl);
  var pool = {
    ws: ws, url: wsUrl, token: token, authenticated: false, nextId: 1,
    reused: !!reused, lastActivity: Date.now(), idleTimer: null,
    pingId: null, pingTimer: null, active: null
  };
  this.pool = pool;
  function handleSocketFailure(err) {
    var op = pool.active;
    pool.active = null;
    self.destroyPool(pool);
    if (!op) return;
    if (op.reused && !op.sent) {
      self.attachFresh(op);
      return;
    }
    op.finish(err);
  }
  ws.onmessage = function(event) {
    if (pool.ws !== ws) return;
    pool.lastActivity = Date.now();
    var m;
    try { m = JSON.parse(event.data); } catch (_) { handleSocketFailure(new Error('Invalid Home Assistant response.')); return; }
    if (m.type === 'auth_required') {
      try { ws.send(JSON.stringify({type: 'auth', access_token: pool.token})); }
      catch (_) { handleSocketFailure(new Error(pool.active && pool.active.command ? 'Connection failed. The command may have run; check Home Assistant.' : 'Connection failed. Check URL, certificate, and phone network.')); }
      return;
    }
    if (m.type === 'auth_invalid') {
      var op = pool.active; pool.active = null;
      self.destroyPool(pool);
      if (op) op.finish(new Error('Authentication failed. Replace the token in settings.'));
      return;
    }
    if (m.type === 'auth_ok' && !pool.authenticated) {
      pool.authenticated = true;
      self.clearTimer(pool.idleTimer); pool.idleTimer = null;
      if (pool.active) { self.dispatch(pool, pool.active); return; }
      self.armIdle(pool, Math.max(self.keepAliveDelay(), 20000));
      return;
    }
    if (m.type === 'pong' && pool.pingId !== null && m.id === pool.pingId) {
      self.clearTimer(pool.pingTimer); pool.pingTimer = null; pool.pingId = null;
      if (pool.active && !pool.active.sent) self.dispatch(pool, pool.active);
      return;
    }
    var active = pool.active;
    if (!pool.authenticated || !active || !active.sent || m.id !== active.id) return;
    if (m.type === 'result') {
      if (!m.success) {
        var code = m.error && m.error.code;
        var err = new Error(speechError(code) || (code === 'pipeline-not-found' ? 'Assistant removed. Select another in settings.' : 'Home Assistant rejected the request. Check permissions and assistant settings.'));
        if (code) err.code = code;
        pool.active = null;
        if (code !== 'pipeline-not-found' && self.keepAliveDelay() > 0 && (ws.readyState === undefined || ws.readyState === 1)) self.armIdle(pool, self.keepAliveDelay());
        else self.destroyPool(pool);
        active.finish(err);
        return;
      }
      if (!active.command) {
        pool.active = null;
        if (self.keepAliveDelay() > 0 && (ws.readyState === undefined || ws.readyState === 1)) self.armIdle(pool, self.keepAliveDelay());
        else self.destroyPool(pool);
        if (!m.result || !Array.isArray(m.result.pipelines)) { active.finish(new Error('Invalid assistant list.')); return; }
        active.finish(null, m.result.pipelines);
        return;
      }
      // A successful result only acknowledges subscription, not command completion.
    }
    if (active.command && m.type === 'event' && m.event) {
      if (m.event.type === 'error') {
        var evCode = m.event.data && m.event.data.code;
        var evErr = new Error(speechError(evCode) || 'Assistant failed: ' + (m.event.data && m.event.data.message || 'check Home Assistant.'));
        if (evCode) evErr.code = evCode;
        pool.active = null;
        if (self.keepAliveDelay() > 0 && (ws.readyState === undefined || ws.readyState === 1)) self.armIdle(pool, self.keepAliveDelay());
        else self.destroyPool(pool);
        active.finish(evErr);
        return;
      }
      if (active.command.audio) {
        if (m.event.type === 'run-start' && !active.streaming) self.streamAudio(pool, active, m.event.data);
        if (m.event.type === 'stt-vad-end') self.speechEnded(active, '');
        if (m.event.type === 'stt-end') self.speechEnded(active, m.event.data && m.event.data.stt_output && m.event.data.stt_output.text || '');
        // Forwarding audio can fail synchronously and finish the operation.
        if (active.finished) return;
      }
      if (m.event.type === 'intent-end') active.output = m.event.data && m.event.data.intent_output;
      if (m.event.type === 'run-end') {
        pool.active = null;
        if (self.keepAliveDelay() > 0 && (ws.readyState === undefined || ws.readyState === 1)) self.armIdle(pool, self.keepAliveDelay());
        else self.destroyPool(pool);
        if (!active.output) { active.finish(new Error('Assistant finished without a response.')); return; }
        active.finish(null, {text: readable(active.output), conversationId: active.output.conversation_id || null});
      }
    }
  };
  ws.onerror = function() {
    handleSocketFailure(new Error(pool.active && pool.active.command ? 'Connection failed. The command may have run; check Home Assistant.' : 'Connection failed. Check URL, certificate, and phone network.'));
  };
  ws.onclose = function() {
    handleSocketFailure(new Error(pool.active && pool.active.command ? 'Connection lost. The command may have run; check Home Assistant.' : 'Home Assistant disconnected. Check URL and token.'));
  };
  return pool;
};
Client.prototype.streamAudio = function(pool, op, data) {
  var self = this;
  var handler = data && data.runner_data && data.runner_data.stt_binary_handler_id;
  if (typeof handler !== 'number' || !(handler >= 0 && handler <= 255)) {
    pool.active = null; this.destroyPool(pool);
    op.finish(new Error('Home Assistant did not accept audio. Update Home Assistant and try again.'));
    return;
  }
  op.streaming = true;
  op.command.audio.attach(function(chunk) {
    if (op.finished || op.audioDone || !pool.ws) return;
    if (!chunk) op.audioDone = true;
    var size = chunk ? chunk.byteLength : 0;
    // Home Assistant reads the first byte as the handler; a frame with nothing else ends the audio.
    var frame = new Uint8Array(size + 1);
    frame[0] = handler;
    if (size) frame.set(new Uint8Array(chunk), 1);
    try { pool.ws.send(frame.buffer); }
    catch (_) {
      if (pool.active === op) pool.active = null;
      self.destroyPool(pool);
      op.finish(new Error('Connection lost. The command may have run; check Home Assistant.'));
      return;
    }
    if (!chunk) op.deadline(60000);
  });
};
// Home Assistant may hear the end of speech itself, or only report the transcript afterwards.
Client.prototype.speechEnded = function(op, text) {
  op.command.audio.end();
  if (op.finished) return;
  op.deadline(60000);
  if (op.command.onHeard) op.command.onHeard(text);
};
Client.prototype.dispatch = function(pool, op) {
  if (op.finished) return;
  var remaining = op.deadlineAt - Date.now();
  if (remaining <= 0) {
    pool.active = null;
    this.destroyPool(pool);
    op.finish(new Error(op.command ? 'Timed out before sending. Please try again.' : 'Connection timed out. Check the URL and phone network.'));
    return;
  }
  op.id = pool.nextId++;
  // A spoken command gets its 60 seconds once speech ends; until then only the overall budget applies.
  op.deadline(op.command && op.command.audio ? remaining : Math.min(op.command ? 60000 : 10000, remaining));
  var request = op.command && op.command.audio
    ? {id: op.id, type: 'assist_pipeline/run', pipeline: op.settings.pipeline, start_stage: 'stt', end_stage: 'intent', input: {sample_rate: 16000}}
    : op.command
    ? {id: op.id, type: 'assist_pipeline/run', pipeline: op.settings.pipeline, start_stage: 'intent', end_stage: 'intent', input: {text: op.command.text}}
    : {id: op.id, type: 'assist_pipeline/pipeline/list'};
  if (op.command && op.command.conversationId) request.conversation_id = op.command.conversationId;
  // Mark commands as attempted before ws.send() so a thrown send can never replay an uncertain physical action.
  if (op.command) op.sent = true;
  try {
    pool.ws.send(JSON.stringify(request));
    op.sent = true;
  } catch (_) {
    pool.active = null;
    this.destroyPool(pool);
    if (!op.command && op.reused && !op.sent) { this.attachFresh(op); return; }
    op.finish(new Error(op.command ? 'Connection failed. The command may have run; check Home Assistant.' : 'Connection failed. Check URL, certificate, and phone network.'));
  }
};
Client.prototype.attachFresh = function(op) {
  if (op.finished) return;
  var remaining = op.deadlineAt - Date.now();
  if (remaining <= 0) {
    op.finish(new Error(op.command ? 'Timed out before sending. Please try again.' : 'Connection timed out. Check the URL and phone network.'));
    return;
  }
  op.reused = false;
  var pool;
  try { pool = this.openPool(op.wsUrl, op.settings.token, false); }
  catch (_) { op.finish(new Error('Cannot connect. Check your Home Assistant URL.')); return; }
  pool.active = op;
  op.pool = pool;
  op.deadline(Math.min(10000, remaining));
};
Client.prototype.warm = function(settings) {
  if (!settings || !settings.url || !settings.token) return;
  var wsUrl;
  try { wsUrl = endpoint(settings.url); } catch (_) { return; }
  var pool = this.pool;
  if (pool) {
    if (pool.url !== wsUrl || pool.token !== settings.token) {
      if (!pool.active) this.destroyPool(pool);
      else return;
    } else if (pool.active) {
      return;
    } else if (pool.ws && pool.ws.readyState !== undefined && pool.ws.readyState > 1) {
      this.destroyPool(pool);
    } else if (!pool.authenticated) {
      return;
    } else {
      this.armIdle(pool, Math.max(this.keepAliveDelay(), 20000));
      if (Date.now() - pool.lastActivity >= 5000 && pool.pingId === null) {
        var self = this;
        pool.pingId = pool.nextId++;
        try {
          pool.ws.send(JSON.stringify({id: pool.pingId, type: 'ping'}));
          pool.pingTimer = this.timers.set(function() {
            if (self.pool !== pool) return;
            var pending = pool.active; pool.active = null;
            self.destroyPool(pool);
            if (pending && !pending.sent) self.attachFresh(pending);
            else if (!pending) self.warm(settings);
          }, 2000);
        } catch (_) {
          this.destroyPool(pool);
          this.warm(settings);
        }
      }
      return;
    }
  }
  try {
    var fresh = this.openPool(wsUrl, settings.token, false);
    this.armIdle(fresh, 10000);
  } catch (_) {}
};
Client.prototype.perform = function(settings, command, callback) {
  var self = this, wsUrl;
  try { wsUrl = endpoint(settings.url); }
  catch (_) { callback(new Error('Cannot connect. Check your Home Assistant URL.')); return function() {}; }
  var maxBudget = command ? (command.audio ? 110000 : 65000) : 10000;
  var deadlineAt = command && command.expiresAt ? Math.min(command.expiresAt, Date.now() + maxBudget) : Date.now() + maxBudget;
  var op = {
    settings: settings, wsUrl: wsUrl, command: command, callback: callback,
    id: 0, sent: false, reused: false, output: null, timer: null, pool: null, finished: false,
    deadlineAt: deadlineAt,
    deadline: function(ms) {
      self.clearTimer(op.timer);
      var clamped = Math.max(1, Math.min(ms, op.deadlineAt - Date.now()));
      op.timer = self.timers.set(function() {
        var p = op.pool; op.pool = null;
        if (p) { if (p.active === op) p.active = null; self.destroyPool(p); }
        op.finish(new Error(command ? (op.sent ? 'Timed out. The command may have run; check Home Assistant before trying again.' : 'Timed out before sending. Please try again.') : 'Connection timed out. Check the URL and phone network.'));
      }, clamped);
    },
    finish: function(err, result) {
      if (op.finished) return;
      op.finished = true;
      self.clearTimer(op.timer); op.timer = null;
      op.pool = null;
      callback(err, result);
    }
  };
  var pool = this.pool;
  if (pool && !pool.active && pool.url === wsUrl && pool.token === settings.token &&
      pool.ws && (pool.ws.readyState === undefined || pool.ws.readyState <= 1)) {
    this.clearTimer(pool.idleTimer); pool.idleTimer = null;
    op.reused = true;
    op.pool = pool;
    pool.active = op;
    if (pool.authenticated) {
      if (pool.pingId !== null) op.deadline(10000);
      else this.dispatch(pool, op);
    } else {
      op.deadline(10000);
    }
  } else {
    if (pool && !pool.active) this.destroyPool(pool);
    this.attachFresh(op);
  }
  return function() {
    var p = op.pool; op.pool = null;
    // Cancel speech explicitly: Home Assistant can take seconds to notice a closed connection.
    if (p && command && command.audio && op.sent && !op.finished && p.ws) {
      try { p.ws.send(JSON.stringify({id: p.nextId++, type: 'unsubscribe_events', subscription: op.id})); } catch (_) {}
    }
    if (p) { if (p.active === op) p.active = null; self.destroyPool(p); }
    op.finish(new Error('Configuration changed. Start a new command.'));
  };
};
return {Client: Client, endpoint: endpoint, readable: readable};
}
var api = createApi(require('./timers'));
api.createApi = createApi;
module.exports = api;
