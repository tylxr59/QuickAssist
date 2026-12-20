'use strict';
var keys = require('message_keys');
var audio = require('./audio');
var ha = require('./ha');
var protocol = require('./protocol');
var timers = require('./timers');
var settingsPage = require('./settings-page');
var T = protocol.TYPE;
var MAX_INT32 = 2147483647;
function isPositiveInt32(v) {
  return typeof v === 'number' && isFinite(v) && Math.floor(v) === v && v > 0 && v <= MAX_INT32;
}
function read(name, fallback) { try { return JSON.parse(localStorage.getItem(name)) || fallback; } catch (_) { return fallback; } }
function cleanupLegacyClay() { try { localStorage.removeItem('clay-settings'); } catch (_) {} }
function persistRevision(rev) {
  if (!isPositiveInt32(rev)) return false;
  try {
    localStorage.setItem('quickassist-revision', JSON.stringify(rev));
    return true;
  } catch (_) {
    return false;
  }
}
function loadStartupRevision() {
  var raw;
  try { raw = localStorage.getItem('quickassist-revision'); }
  catch (_) { return {ok: false, value: 0}; }
  if (raw === null || raw === undefined) return {ok: true, value: 0};
  var parsed;
  try { parsed = JSON.parse(raw); } catch (_) { return {ok: false, value: 0}; }
  if (!isPositiveInt32(parsed)) return {ok: false, value: 0};
  return {ok: true, value: parsed};
}
cleanupLegacyClay();
// QuickAssist owns its phone settings independently of the former HomeAssist app.
var settings = read('quickassist-settings', {});
var pipelines = read('quickassist-pipelines', []);
var status = read('quickassist-status', 'Open phone settings, connect to Home Assistant, and select an assistant.');
var validated = read('quickassist-validated', false);
var startupRev = loadStartupRevision();
var configRevision = startupRev.ok ? (startupRev.value >= MAX_INT32 ? 1 : startupRev.value + 1) : 0;
var revisionPersisted = startupRev.ok ? persistRevision(configRevision) : false;
var settingsPersisted = true;
function idleTimeout(value) {
  var seconds = Number(value);
  return isFinite(seconds) && seconds >= 5 && seconds <= 300 && seconds % 5 === 0 ? seconds : 30;
}
var client = new ha.Client(WebSocket, timers, {keepAliveMs: function() { return Math.min(idleTimeout(settings.idleTimeout), 45) * 1000; }});
var conversationId = null, cancelOperation = null, busy = false, discovering = false, generation = 0;
var watchSession = null, sessionMaxCommandId = 0, rejectedSessionMax = {}, evictedSessionFloor = 0;
var sendQueue = [], inFlight = null;
var configToken = 0, configDelivery = null;
var pipelineRemovalRef = null;
// feed: newest microphone recording. listening: the spoken command using one, until speech ends.
var feed = null, listening = null;
// Chunks arrive about every 100 ms, so a gap this long means the microphone is off.
var AUDIO_QUIET_MS = 3000;
// Once it is known to be off, only a FINISH or the last chunk can still be on its way.
var AUDIO_STOPPED_MS = 1000;
function recordRejectedCommand(sid, id) {
  if (sid <= evictedSessionFloor) return;
  var prev = rejectedSessionMax[sid] || 0;
  if (id > prev) rejectedSessionMax[sid] = id;
  var keysList = Object.keys(rejectedSessionMax);
  if (keysList.length > 16) {
    keysList.sort(function(a, b) { return Number(a) - Number(b); });
    while (keysList.length > 16) {
      var oldest = Number(keysList.shift());
      if (oldest > evictedSessionFloor) evictedSessionFloor = oldest;
      delete rejectedSessionMax[oldest];
    }
  }
}
function pruneRejectedBelow(sid) {
  var keysList = Object.keys(rejectedSessionMax);
  for (var i = 0; i < keysList.length; i++) {
    if (Number(keysList[i]) < sid) delete rejectedSessionMax[keysList[i]];
  }
}
function sameConfig(a, b) {
  return a && b && a.Type === T.CONFIG && b.Type === T.CONFIG &&
    a.RequestId === b.RequestId && a.Ready === b.Ready &&
    a.IdleTimeout === b.IdleTimeout && a.Stream === b.Stream && a.Timing === b.Timing && a.Assistant === b.Assistant && a.Text === b.Text &&
    a.SessionId === b.SessionId && a.ConfigRevision === b.ConfigRevision;
}
function pruneQueue() {
  sendQueue = sendQueue.filter(function(item) {
    if (item.gen !== undefined && item.gen !== generation) return false;
    if (item.configToken !== undefined && (!configDelivery || configDelivery.token !== item.configToken)) return false;
    return true;
  });
}
function flushQueue() {
  while (!inFlight && sendQueue.length) {
    var item = sendQueue.shift();
    if (item.gen !== undefined && item.gen !== generation) continue;
    if (item.configToken !== undefined && (!configDelivery || configDelivery.token !== item.configToken)) continue;
    if (item.expiresAt && Date.now() >= item.expiresAt) {
      if (item.fail) item.fail(new Error('Delivery budget expired'));
      continue;
    }
    inFlight = item;
    var settled = false;
    var wait = item.expiresAt ? Math.max(1, Math.min(10000, item.expiresAt - Date.now())) : 10000;
    var guard = timers.set(function() {
      settle(item.fail, new Error('AppMessage timed out'));
    }, wait);
    function settle(fn, arg) {
      if (settled) return;
      settled = true;
      timers.clear(guard);
      if (inFlight === item) inFlight = null;
      if (fn) fn(arg);
      flushQueue();
    }
    try {
      Pebble.sendAppMessage(item.dict, function(e) { settle(item.ok, e); }, function(e) { settle(item.fail, e); });
    } catch (err) {
      settle(item.fail, err);
    }
    return;
  }
}
function send(dict, ok, fail, meta) {
  sendQueue.push({
    dict: dict,
    ok: ok,
    fail: fail,
    gen: meta ? meta.gen : undefined,
    configToken: meta ? meta.configToken : undefined,
    expiresAt: meta && meta.expiresAt ? meta.expiresAt : 0
  });
  flushQueue();
}
function sendError(id, sessionId, text, gen, ok, fail) {
  var dict = {Type: T.ERROR, RequestId: id, Text: text};
  if (isPositiveInt32(sessionId)) dict.SessionId = sessionId;
  send(dict, ok, fail, {gen: gen !== undefined ? gen : generation});
}
var transfer = new protocol.Transfer(
  function(dict, ok, fail, meta) {
    send(dict, ok, fail, {gen: generation, expiresAt: meta && meta.expiresAt ? meta.expiresAt : 0});
  },
  timers,
  function(id, sid) { sendError(id, sid, 'Reply transfer failed. The command may have run; check Home Assistant.', generation); },
  {timeoutMs: 0}
);
function selected() { return pipelines.filter(function(p) { return p.id === settings.pipeline; })[0]; }
function ready() { return !!(revisionPersisted && settingsPersisted && isPositiveInt32(configRevision) && validated && settings.url && settings.token && selected()); }
function warm() { if (ready() && !busy && !discovering && client.warm) client.warm(settings); }
function ensureRevisionPersisted() {
  if (revisionPersisted && isPositiveInt32(configRevision)) return true;
  if (!isPositiveInt32(configRevision)) {
    var re = loadStartupRevision();
    if (!re.ok) { revisionPersisted = false; return false; }
    configRevision = re.value >= MAX_INT32 ? 1 : re.value + 1;
  }
  revisionPersisted = persistRevision(configRevision);
  return revisionPersisted;
}
function bumpRevision() {
  if (!isPositiveInt32(configRevision)) return ensureRevisionPersisted();
  configRevision = configRevision >= MAX_INT32 ? 1 : configRevision + 1;
  revisionPersisted = persistRevision(configRevision);
  return revisionPersisted;
}
function buildConfigMessage() {
  var p = selected();
  var unreadyText = !revisionPersisted || !settingsPersisted || !isPositiveInt32(configRevision)
    ? 'Phone storage unavailable. Reopen QuickAssist to try again.'
    : !settings.url || !settings.token
      ? 'Open QuickAssist settings on your phone to connect your voice assistant.'
      : status.slice(0, 350);
  var msg = {
    Type: T.CONFIG,
    RequestId: isPositiveInt32(configRevision) ? configRevision : 0,
    Ready: ready() ? 1 : 0,
    IdleTimeout: idleTimeout(settings.idleTimeout),
    Stream: settings.stream ? 1 : 0,
    Timing: settings.timing ? 1 : 0,
    Assistant: p ? p.name.slice(0, 30) : '',
    Text: ready() ? 'Ready' : unreadyText
  };
  if (pipelineRemovalRef && !ready()) {
    msg.SessionId = pipelineRemovalRef.sessionId;
    msg.ConfigRevision = pipelineRemovalRef.requestId;
  }
  return msg;
}
function dispatchConfig(d) {
  if (configDelivery !== d) return;
  d.attempts++;
  send(
    d.dict,
    function() {
      if (configDelivery !== d) return;
      timers.clear(d.retryTimer); d.retryTimer = null;
      configDelivery = null;
      var callbacks = d.callbacks.slice();
      d.callbacks = [];
      for (var i = 0; i < callbacks.length; i++) callbacks[i]();
    },
    function() {
      if (configDelivery !== d) return;
      if (d.attempts >= 3) { configDelivery = null; return; }
      var delay = d.attempts === 1 ? 250 : 500;
      d.retryTimer = timers.set(function() {
        d.retryTimer = null;
        dispatchConfig(d);
      }, delay);
    },
    {configToken: d.token}
  );
}
function notify(onSuccess) {
  var dict = buildConfigMessage();
  if (configDelivery && sameConfig(configDelivery.dict, dict)) {
    if (onSuccess) configDelivery.callbacks.push(onSuccess);
    return;
  }
  if (configDelivery) {
    timers.clear(configDelivery.retryTimer);
    configDelivery.retryTimer = null;
    configDelivery = null;
  }
  var next = {token: ++configToken, dict: dict, attempts: 0, retryTimer: null, callbacks: onSuccess ? [onSuccess] : []};
  configDelivery = next;
  pruneQueue();
  dispatchConfig(next);
}
function persist() {
  if (!isPositiveInt32(configRevision)) { revisionPersisted = false; settingsPersisted = false; return false; }
  try {
    // Invalidate stored validation FIRST so a partial write can never pair new credentials with stale validated pipelines.
    localStorage.setItem('quickassist-validated', JSON.stringify(false));
    localStorage.setItem('quickassist-pipelines', JSON.stringify(pipelines));
    localStorage.setItem('quickassist-settings', JSON.stringify(settings));
    localStorage.setItem('quickassist-status', JSON.stringify(status));
    localStorage.setItem('quickassist-revision', JSON.stringify(configRevision));
    if (validated) localStorage.setItem('quickassist-validated', JSON.stringify(true));
    revisionPersisted = true;
    settingsPersisted = true;
  } catch (_) {
    settingsPersisted = false;
  }
  cleanupLegacyClay();
  return revisionPersisted && settingsPersisted;
}
function reset(keepWarm) {
  generation++; conversationId = null; busy = false; discovering = false;
  pipelineRemovalRef = null;
  transfer.cancel();
  pruneQueue();
  stopListening();
  var cancel = cancelOperation; cancelOperation = null;
  if (cancel) cancel();
  if (!keepWarm && client.close) client.close();
}
function stopListening() {
  if (listening) timers.clear(listening.timer);
  listening = null;
}
// Drops a spoken command before its speech ended. Closing the socket makes Home Assistant cancel the run.
function abandonListening() {
  var cancel = cancelOperation;
  stopListening();
  cancelOperation = null; busy = false; generation++;
  pruneQueue();
  if (cancel) cancel();
}
// The watch stops the microphone both when the user is done and when something interrupts them.
// Only its FINISH message makes the speech so far a complete command. Stop events and CANCEL can be
// lost with the connection, so a command whose audio goes quiet is dropped here as well.
function settleAudio() {
  var l = listening;
  if (!l) return;
  timers.clear(l.timer);
  var left = l.feed.stopped && !l.finish ? AUDIO_STOPPED_MS - (Date.now() - l.feed.stoppedAt)
    : (l.finish ? AUDIO_STOPPED_MS : AUDIO_QUIET_MS) - (Date.now() - l.feed.lastAt);
  if (l.finish && (l.feed.stopped || left <= 0)) { stopListening(); l.feed.end(); return; }
  if (left > 0) { l.timer = timers.set(settleAudio, left); return; }
  abandonListening();
  sendError(l.id, l.sessionId, 'Listening was interrupted. If you had finished speaking, check Home Assistant before trying again.');
}
function flag(value) { return value === true || value === 1; }
function parseSettingsResponse(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  var dict;
  try { dict = JSON.parse(raw); }
  catch (_) {
    try { dict = JSON.parse(decodeURIComponent(raw)); } catch (__) { return null; }
  }
  if (!dict || typeof dict !== 'object' || Array.isArray(dict)) return null;
  function unwrap(v) {
    if (v && typeof v === 'object') {
      if (Array.isArray(v) || !Object.prototype.hasOwnProperty.call(v, 'value')) return {invalid: true};
      return {value: v.value};
    }
    return {value: v};
  }
  function readField(name) {
    var hasNamed = Object.prototype.hasOwnProperty.call(dict, name);
    var numKey = keys[name];
    var hasNumeric = numKey !== undefined && Object.prototype.hasOwnProperty.call(dict, numKey);
    if (!hasNamed && !hasNumeric) return {present: false};
    var named = hasNamed ? unwrap(dict[name]) : null;
    var numeric = hasNumeric ? unwrap(dict[numKey]) : null;
    if ((named && named.invalid) || (numeric && numeric.invalid)) return {invalid: true};
    if (named && numeric && named.value !== numeric.value) return {invalid: true};
    return {present: true, value: named ? named.value : numeric.value};
  }
  var urlF = readField('Url'), tokenF = readField('Token'), pipeF = readField('Pipeline'), idleF = readField('IdleTimeout');
  var streamF = readField('Stream'), timingF = readField('Timing');
  if (!urlF.present || !tokenF.present || urlF.invalid || tokenF.invalid || pipeF.invalid || idleF.invalid || streamF.invalid || timingF.invalid) return null;
  if (typeof urlF.value !== 'string' || typeof tokenF.value !== 'string') return null;
  if (pipeF.present && typeof pipeF.value !== 'string') return null;
  var url = urlF.value.trim(), token = tokenF.value.trim();
  if ((url && !token) || (!url && token)) return null;
  var pipeline = pipeF.present ? pipeF.value.trim() : '';
  if (url && token) {
    try { ha.endpoint(url); } catch (_) { return null; }
    if (!pipeline) return null;
  }
  var idle = idleF.present ? idleTimeout(idleF.value) : idleTimeout(settings.idleTimeout);
  var next = {url: url, token: token, pipeline: url && token ? pipeline : '', idleTimeout: idle};
  if (streamF.present ? flag(streamF.value) : settings.stream) next.stream = true;
  if (timingF.present ? flag(timingF.value) : settings.timing) next.timing = true;
  return next;
}
function discover() {
  validated = false;
  status = 'Checking your selected assistant…';
  if (!persist()) { notify(); return; }
  notify();
  var gen = generation;
  busy = true; discovering = true;
  function complete(err, list) {
    if (gen !== generation) return;
    cancelOperation = null; busy = false; discovering = false;
    if (err) status = err.message;
    else {
      pipelines = list.filter(function(p) { return p && typeof p.id === 'string' && typeof p.name === 'string'; });
      validated = true;
      if (!selected()) settings.pipeline = '';
      status = !pipelines.length ? 'No assistants found. Configure a voice assistant in Home Assistant.' : selected() ? 'Connected. Assistant: ' + selected().name : 'Open settings, connect, select an assistant, and save.';
    }
    persist(); notify();
  }
  try {
    var cancel = client.perform(settings, null, complete);
    if (discovering && gen === generation) cancelOperation = cancel;
  } catch (_) {
    complete(new Error('Could not start assistant discovery. Reopen QuickAssist and save settings again.'));
  }
}
function run(id, sessionId, command, budget) {
  busy = true;
  var gen = generation;
  var expiresAt = Date.now() + budget;
  command.conversationId = conversationId; command.expiresAt = expiresAt;
  cancelOperation = client.perform(settings, command, function(err, result) {
    if (gen !== generation) return;
    busy = false; cancelOperation = null; stopListening();
    if (err) {
      if (err.code === 'pipeline-not-found') {
        settings.pipeline = '';
        conversationId = null;
        status = 'Assistant removed. Open settings to select another assistant.';
        bumpRevision();
        if (client.close) client.close();
        persist();
        pipelineRemovalRef = {sessionId: sessionId, requestId: id};
        // Deliver definitive ERROR (with 1 fast retry) before unready CONFIG; CONFIG also carries correlated removal metadata.
        var errText = err.message.slice(0, 350);
        var finishPipelineRemoval = function() { if (gen === generation) notify(); };
        sendError(id, sessionId, errText, gen, finishPipelineRemoval, function() {
          if (gen !== generation) return;
          timers.set(function() {
            if (gen !== generation) return;
            sendError(id, sessionId, errText, gen, finishPipelineRemoval, finishPipelineRemoval);
          }, 150);
        });
        return;
      }
      sendError(id, sessionId, err.message.slice(0, 350), gen);
      return;
    }
    conversationId = result.conversationId;
    transfer.start(id, result.text, expiresAt, sessionId);
  });
}
function listen(id, sessionId) {
  var current = feed;
  if (!current || current.claimed || current.overflow) { sendError(id, sessionId, 'No audio arrived from the watch. Press the middle button to try again.'); return; }
  var gen = generation, heard = null;
  current.claimed = true;
  var own = listening = {id: id, sessionId: sessionId, feed: current, finish: false, timer: null};
  run(id, sessionId, {
    audio: current,
    onHeard: function(text) {
      if (gen !== generation) return;
      stopListening();
      // After FINISH the watch already knows speech is over, so an empty HEARD would only delay the reply.
      if (!text && own.finish) return;
      text = text ? protocol.chunks(text, 1000)[0] : '';
      if (text === heard) return;
      heard = text;
      var dict = {Type: T.HEARD, RequestId: id, SessionId: sessionId, Text: text};
      // Without this the watch keeps listening, so give a failed delivery one more try.
      send(dict, null, function() { send(dict, null, null, {gen: gen}); }, {gen: gen});
    }
  }, 120000);
  settleAudio();
}
Pebble.addEventListener('ready', function() {
  ensureRevisionPersisted();
  if (revisionPersisted && settingsPersisted && !validated && settings.url && settings.token) discover();
  else notify(warm);
});
Pebble.addEventListener('showConfiguration', function() {
  if (!busy && !discovering && client.close) client.close();
  var omitToken = typeof Pebble !== 'undefined' && Pebble.platform === 'pypkjs';
  Pebble.openURL(settingsPage.buildUrl(settings, pipelines, {omitToken: omitToken}));
});
Pebble.addEventListener('webviewclosed', function(e) {
  if (!e || !e.response || e.response === 'CANCELLED') return;
  var next = parseSettingsResponse(e.response);
  if (!next) return;
  reset(false);
  bumpRevision();
  if (next.url !== settings.url || next.token !== settings.token) { pipelines = []; }
  settings = next;
  if (!settings.url && !settings.token) {
    pipelines = []; validated = false;
    status = 'Open QuickAssist settings on your phone. Enter URL and token, connect, select an assistant, and save.';
    persist(); notify(); return;
  }
  discover();
});
Pebble.addEventListener('audiostreamstart', function() { feed = new audio.Feed(); feed.lastAt = Date.now(); });
Pebble.addEventListener('audiostream', function(e) { if (feed) { feed.lastAt = Date.now(); feed.write(e.data); } });
Pebble.addEventListener('audiostreamstop', function() {
  if (!feed) return;
  feed.stopped = true; feed.stoppedAt = Date.now();
  if (listening && listening.feed === feed) settleAudio();
});
Pebble.addEventListener('appmessage', function(e) {
  var p = e.payload, type = protocol.value(p, keys, 'Type');
  var id = protocol.value(p, keys, 'RequestId');
  if (type === T.ACK) { transfer.ack(id, protocol.value(p, keys, 'ChunkIndex')); return; }
  if (type === T.WARM) { warm(); return; }
  if (type === T.HELLO) {
    var helloSession = protocol.value(p, keys, 'SessionId');
    if (!isPositiveInt32(helloSession)) return;
    if (helloSession <= evictedSessionFloor) return;
    if (watchSession !== null && helloSession < watchSession) return;
    if (watchSession === helloSession) {
      // Duplicate HELLO for the same watch session is always idempotent.
      ensureRevisionPersisted();
      notify(warm); return;
    }
    if (watchSession !== null) {
      // Advance persisted revision on session transition so commands from any prior session can never replay.
      bumpRevision();
    } else {
      ensureRevisionPersisted();
    }
    watchSession = helloSession;
    sessionMaxCommandId = rejectedSessionMax[helloSession] || 0;
    pruneRejectedBelow(helloSession);
    delete rejectedSessionMax[helloSession];
    // Opening the watch during setup must not cancel assistant discovery.
    if (discovering) { conversationId = null; pipelineRemovalRef = null; transfer.cancel(); pruneQueue(); }
    else reset(!busy);
    notify(warm); return;
  }
  if (type === T.FINISH || type === T.CANCEL) {
    if (!listening || listening.id !== id || listening.sessionId !== protocol.value(p, keys, 'SessionId')) return;
    if (type === T.CANCEL) abandonListening();
    else { listening.finish = true; settleAudio(); }
    return;
  }
  if (type !== T.COMMAND && type !== T.LISTEN) return;
  transfer.expireIfNeeded();
  if (!isPositiveInt32(id)) return;
  var cmdSession = protocol.value(p, keys, 'SessionId');
  if (!isPositiveInt32(cmdSession)) return;
  if (cmdSession <= evictedSessionFloor) return;
  // Older sessions are always silently ignored so stale traffic never disrupts the active watch session.
  if (watchSession !== null && cmdSession < watchSession) return;
  var rev = protocol.value(p, keys, 'ConfigRevision');
  if (!isPositiveInt32(configRevision) || !isPositiveInt32(rev) || rev !== configRevision) {
    if (watchSession === null || cmdSession >= watchSession) {
      sendError(id, cmdSession, 'Settings changed. Please speak your command again.', generation);
      notify();
    }
    return;
  }
  // If an older delayed HELLO captured a cold PKJS session before the newer watch's first COMMAND arrived,
  // recover cleanly because cmdSession is strictly newer and carries this runtime's current ConfigRevision.
  if (watchSession === null || cmdSession > watchSession) {
    if (watchSession !== null && (busy || transfer.active)) {
      var prevRej = rejectedSessionMax[cmdSession] || 0;
      if (id <= prevRej) return;
      recordRejectedCommand(cmdSession, id);
      sendError(id, cmdSession, 'Another request is still processing.', generation);
      return;
    }
    if (watchSession !== null) {
      conversationId = null;
      pipelineRemovalRef = null;
      transfer.cancel();
      pruneQueue();
    }
    watchSession = cmdSession;
    sessionMaxCommandId = rejectedSessionMax[cmdSession] || 0;
    pruneRejectedBelow(cmdSession);
    delete rejectedSessionMax[cmdSession];
  }
  // Monotonic per-session watermark prevents replaying accepted OR previously rejected command IDs.
  if (id <= sessionMaxCommandId) return;
  sessionMaxCommandId = id;
  if (!revisionPersisted || !settingsPersisted) {
    sendError(id, cmdSession, 'Phone storage unavailable. Reopen QuickAssist to try again.', generation);
    notify(); return;
  }
  if (busy || transfer.active) { sendError(id, cmdSession, 'Another request is still processing.', generation); return; }
  if (!ready()) { sendError(id, cmdSession, 'Open phone settings and select an available assistant.', generation); return; }
  if (type === T.LISTEN) { listen(id, cmdSession); return; }
  var text = protocol.value(p, keys, 'Text');
  if (typeof text !== 'string' || !text.trim() || protocol.bytes(text) > 1024) { sendError(id, cmdSession, 'Dictation is empty or too long. Please try a shorter command.', generation); return; }
  run(id, cmdSession, {text: text}, 75000);
});
