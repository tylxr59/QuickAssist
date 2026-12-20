'use strict';
var ha = require('./ha');

function safeJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function clampIdle(value) {
  var s = Number(value);
  return isFinite(s) && s >= 5 && s <= 300 && s % 5 === 0 ? s : 30;
}

function buildHtml(settings, pipelines, options) {
  settings = settings || {};
  pipelines = Array.isArray(pipelines) ? pipelines : [];
  options = options || {};
  var omitToken = !!options.omitToken;
  var hadSaved = !!(settings.url || settings.token);
  var initData = {
    url: settings.url || '',
    token: omitToken ? '' : (settings.token || ''),
    pipeline: settings.pipeline || '',
    idleTimeout: clampIdle(settings.idleTimeout),
    stream: !!settings.stream,
    timing: !!settings.timing,
    hadSaved: hadSaved,
    isEmulator: omitToken,
    tokenOmitted: !!(omitToken && settings.token),
    pipelines: pipelines.filter(function(p) { return p && typeof p.id === 'string' && typeof p.name === 'string'; })
      .map(function(p) { return {id: p.id, name: p.name}; })
  };
  var apiSource = ha.createApi.toString().replace(/<\/script/gi, '<\\/script');
  var css = [
    '*{box-sizing:border-box}',
    'body{margin:0;padding:16px;font:16px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#f4f4f5;color:#18181b}',
    'main{max-width:520px;margin:0 auto}',
    'h1{margin:0 0 8px;font-size:24px;font-weight:700}',
    '.card{background:#fff;border-radius:12px;padding:16px;margin:12px 0;box-shadow:0 1px 2px rgba(0,0,0,.06)}',
    '#connection-status{margin:0 0 12px;padding:10px 12px;border-radius:8px;background:#e4e4e7;font-size:14px}',
    'label{display:block;font-size:14px;font-weight:600;margin:12px 0 4px}',
    'label:first-child{margin-top:0}',
    'input[type=url],input[type=password],select{width:100%;padding:10px 12px;font-size:16px;border:1px solid #d4d4d8;border-radius:8px;background:#fff;color:#18181b}',
    'input[type=range]{width:100%;margin:8px 0}',
    '.check{display:flex;gap:10px;align-items:center;margin:0}',
    '.hint+.check{margin-top:16px}',
    'code{overflow-wrap:anywhere}',
    'input[type=checkbox]{width:20px;height:20px;flex:none;margin:0;accent-color:#ea580c}',
    '.row{display:flex;justify-content:space-between;align-items:center}',
    '.hint{margin:8px 0 0;font-size:13px;color:#52525b}',
    '.warn{margin:0 0 12px;padding:10px 12px;border-radius:8px;background:#fef3c7;color:#92400e;font-size:13px;border:1px solid #f59e0b}',
    'button{width:100%;padding:12px 16px;margin-top:12px;font-size:16px;font-weight:600;border:0;border-radius:8px;cursor:pointer}',
    '#connect{background:#27272a;color:#fff}',
    '#save{background:#ea580c;color:#fff}',
    'button:disabled{opacity:.45;cursor:not-allowed}',
    '.hidden{display:none}'
  ].join('');
  var script = '(function(){' +
    '"use strict";' +
    'var INIT=' + safeJson(initData) + ';' +
    'var createApi=' + apiSource + ';' +
    'var api=createApi({set:function(fn,d){return setTimeout(fn,d);},clear:function(h){if(h!==undefined&&h!==null)clearTimeout(h);}});' +
    'var client=new api.Client(WebSocket);' +
    'var form=document.getElementById("main-form");' +
    'var urlEl=document.getElementById("url");' +
    'var tokenEl=document.getElementById("token");' +
    'var connectBtn=document.getElementById("connect");' +
    'var pipeWrap=document.getElementById("pipeline-wrap");' +
    'var select=document.getElementById("pipeline");' +
    'var idleEl=document.getElementById("idle");' +
    'var idleVal=document.getElementById("idle-val");' +
    'var streamEl=document.getElementById("stream");' +
    'var timingEl=document.getElementById("timing");' +
    'var sttHint=document.getElementById("stt-hint");' +
    'function showSttHint(){sttHint.classList.toggle("hidden",streamEl.value!=="1");}' +
    'streamEl.value=INIT.stream?"1":"0";timingEl.checked=INIT.timing;showSttHint();' +
    'streamEl.addEventListener("change",showSttHint);' +
    'var statusEl=document.getElementById("connection-status");' +
    'var emuWarn=document.getElementById("emu-warn");' +
    'var saveBtn=document.getElementById("save");' +
    'urlEl.value=INIT.url;tokenEl.value=INIT.token;idleEl.value=String(INIT.idleTimeout);idleVal.textContent=INIT.idleTimeout+" s";' +
    'if(INIT.isEmulator){emuWarn.className="warn";}' +
    'if(INIT.tokenOmitted){tokenEl.placeholder="Re-enter disposable test token";}' +
    'var preferredPipeline=INIT.pipeline,verified=null,cancel=null,sequence=0,loading=false;' +
    'function creds(){return {url:String(urlEl.value||"").trim(),token:String(tokenEl.value||"").trim()};}' +
    'function matches(){var c=creds();return !!(verified&&verified.url===c.url&&verified.token===c.token);}' +
    'function clearing(){var c=creds();return INIT.hadSaved&&!c.url&&!c.token;}' +
    'function canSave(){return !loading&&(clearing()||(matches()&&!!select.value));}' +
    'function updateSave(){saveBtn.disabled=!canSave();}' +
    'function setPipeVisible(v){pipeWrap.className=v?"":"hidden";}' +
    'function cancelPending(){sequence++;var p=cancel;cancel=null;if(p)p();loading=false;connectBtn.disabled=false;}' +
    'function populate(list,preferred){' +
      'while(select.firstChild)select.removeChild(select.firstChild);' +
      'var ph=document.createElement("option");ph.value="";ph.textContent="Select an assistant\\u2026";select.appendChild(ph);' +
      'list.forEach(function(p){var o=document.createElement("option");o.value=p.id;o.textContent=p.name;select.appendChild(o);});' +
      'select.value=list.some(function(p){return p.id===preferred;})?preferred:"";' +
    '}' +
    'function edited(){' +
      'cancelPending();verified=null;select.value="";setPipeVisible(false);updateSave();' +
      'statusEl.textContent=clearing()?"Save to remove your Home Assistant connection.":"Credentials changed. Connect to load your voice assistants.";' +
    '}' +
    'function loadAssistants(){' +
      'cancelPending();verified=null;updateSave();' +
      'var s=creds(),pref=select.value||preferredPipeline;' +
      'setPipeVisible(false);' +
      'if(!s.url||!s.token){statusEl.textContent="Enter your Home Assistant URL and token first.";return;}' +
      'try{api.endpoint(s.url);}catch(err){statusEl.textContent=err.message;return;}' +
      'loading=true;connectBtn.disabled=true;statusEl.textContent="Connecting to Home Assistant\\u2026";' +
      'var cur=sequence;' +
      'function complete(err,list){' +
        'if(cur!==sequence)return;' +
        'cancel=null;loading=false;connectBtn.disabled=false;' +
        'if(err){statusEl.textContent=err.message;updateSave();return;}' +
        'var avail=list.filter(function(p){return p&&typeof p.id==="string"&&typeof p.name==="string";});' +
        'populate(avail,pref);' +
        'verified=s;preferredPipeline=select.value;setPipeVisible(true);' +
        'statusEl.textContent=avail.length?"Connected. Choose a voice assistant, then save.":"No assistants found. Configure a voice assistant in Home Assistant, then connect again.";' +
        'connectBtn.textContent="Refresh assistants";updateSave();' +
      '}' +
      'try{var p=client.perform(s,null,complete);if(loading&&cur===sequence)cancel=p;}' +
      'catch(_){complete(new Error("Could not connect. Check the URL and try again."));}' +
    '}' +
    'function returnTarget(){' +
      'var m=(window.location&&window.location.search||"").match(/[?&]return_to=([^&]+)/);' +
      'if(!m)return "pebblejs://close#";' +
      'try{var t=decodeURIComponent(m[1]);if(t==="pebblejs://close#"||/^http:\\/\\/(?:localhost|127\\.0\\.0\\.1):\\d+\\/close\\?$/.test(t))return t;}catch(_){}' +
      'return "pebblejs://close#";' +
    '}' +
    '[urlEl,tokenEl].forEach(function(el){el.addEventListener("input",edited);el.addEventListener("change",edited);});' +
    'select.addEventListener("change",function(){preferredPipeline=select.value;updateSave();});' +
    'idleEl.addEventListener("input",function(){idleVal.textContent=idleEl.value+" s";});' +
    'idleEl.addEventListener("change",function(){idleVal.textContent=idleEl.value+" s";});' +
    'connectBtn.addEventListener("click",loadAssistants);' +
    'form.addEventListener("submit",function(ev){' +
      'ev.preventDefault();' +
      'if(!canSave()){statusEl.textContent="Connect and select an assistant before saving.";return;}' +
      'var c=creds();' +
      'var payload={Url:c.url,Token:c.token,Pipeline:c.url&&c.token?select.value:"",IdleTimeout:Number(idleEl.value)||30,Stream:streamEl.value==="1"?1:0,Timing:timingEl.checked?1:0};' +
      'window.location.href=returnTarget()+encodeURIComponent(JSON.stringify(payload));' +
    '});' +
    'window.addEventListener("pagehide",cancelPending);' +
    'populate(INIT.pipelines,INIT.pipeline);setPipeVisible(false);updateSave();' +
    'if(INIT.url&&INIT.token){loadAssistants();}' +
    'else if(INIT.tokenOmitted){statusEl.textContent="Re-enter your Home Assistant token and connect, or clear URL and save to remove.";}' +
  '})();';

  return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>QuickAssist</title><style>' + css + '</style></head><body><main><h1>QuickAssist</h1>' +
    '<div id="emu-warn" class="hidden">Emulator mode: Pebble\'s local emulator callback logs saved settings in its HTTP URL and browser history. Use disposable test credentials only.</div>' +
    '<div id="connection-status">Enter your Home Assistant URL and token, then connect to choose a voice assistant.</div>' +
    '<form id="main-form" novalidate>' +
    '<div class="card">' +
    '<label for="url">Home Assistant URL</label><input id="url" name="Url" type="url" placeholder="https://home.example.com" autocomplete="url">' +
    '<label for="token">Long-lived access token</label><input id="token" name="Token" type="password" autocomplete="off">' +
    '<button id="connect" type="button">Connect</button>' +
    '<div id="pipeline-wrap" class="hidden"><label for="pipeline">Voice assistant</label><select id="pipeline" name="Pipeline"></select></div>' +
    '<label for="stream">Transcription</label>' +
    '<select id="stream" name="Stream"><option value="0">Phone dictation</option><option value="1">Home Assistant (experimental)</option></select>' +
    '<p class="hint">Home Assistant transcribes your voice as you speak, so replies come sooner. Your voice assistant needs speech-to-text, and the Pebble app must allow QuickAssist to use the watch microphone.</p>' +
    '<p id="stt-hint" class="hint hidden">Recommended local speech-to-text without a GPU: Wyoming Whisper 3.13 or later, started with <code>--stt-library sherpa</code>. Adding <code>--sherpa-streaming</code> is faster still but mishears a little more.</p>' +
    '</div>' +
    '<div class="card">' +
    '<div class="row"><label for="idle">Close after inactivity</label><span id="idle-val">30 s</span></div>' +
    '<input id="idle" name="IdleTimeout" type="range" min="5" max="300" step="5" value="30">' +
    '<p class="hint">After a successful reply, QuickAssist closes when this time passes without a button press. Scrolling restarts the timer.</p>' +
    '<label class="check" for="timing"><input id="timing" name="Timing" type="checkbox">Show timing under replies</label>' +
    '<p class="hint">Shows how long each reply took, so you can compare the two ways of transcribing.</p>' +
    '</div>' +
    '<p class="hint">Your phone must be able to reach Home Assistant. Settings are applied only when you save.</p>' +
    '<button id="save" type="submit" disabled>Save</button>' +
    '</form></main><script>' + script + '</script></body></html>';
}

function buildUrl(settings, pipelines, options) {
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(buildHtml(settings, pipelines, options));
}

module.exports = {buildHtml: buildHtml, buildUrl: buildUrl};
