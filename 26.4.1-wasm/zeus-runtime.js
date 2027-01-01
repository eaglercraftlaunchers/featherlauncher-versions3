/*
 * Zeus mod-runtime browser layer: boot snapshot storage (IndexedDB), Web Audio
 * buffer/stream playback, microphone capture, WebRTC voice peers, and WebGL2
 * bridge helpers. Loaded before the game scripts; exposes window.__zeusRuntime.
 * All functions are inert no-ops outside a browser.
 */
(function () {
  "use strict";
  if (typeof window === "undefined" && typeof self === "undefined") return;
  var G = (typeof window !== "undefined") ? window : self;
  if (G.__zeusRuntime) return;
  var rt = { version: 1 };
  G.__zeusRuntime = rt;

  // ---------------------------------------------------------------- boot snapshot
  // IndexedDB database shared by the page and the integrated-server worker so
  // both realms can register mod blocks/items/mobs/recipes before going frozen.
  var BOOT_DB = "_eaglercraftX_zeus_boot";
  function idbOpen() {
    return new Promise(function (resolve, reject) {
      try {
        var r = indexedDB.open(BOOT_DB, 1);
        r.onupgradeneeded = function () { try { r.result.createObjectStore("kv"); } catch (e) {} };
        r.onsuccess = function () { resolve(r.result); };
        r.onerror = function () { reject(r.error || new Error("idb open failed")); };
      } catch (e) { reject(e); }
    });
  }
  function idbGet(key) {
    return idbOpen().then(function (db) {
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction("kv", "readonly");
          var rq = tx.objectStore("kv").get(key);
          rq.onsuccess = function () { resolve(rq.result === undefined ? null : rq.result); };
          rq.onerror = function () { resolve(null); };
        } catch (e) { resolve(null); }
      });
    }).catch(function () { return null; });
  }
  function idbPut(key, val) {
    return idbOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        try {
          var tx = db.transaction("kv", "readwrite");
          tx.objectStore("kv").put(val, key);
          tx.oncomplete = function () { resolve(true); };
          tx.onerror = function () { reject(tx.error || new Error("idb put failed")); };
        } catch (e) { reject(e); }
      });
    });
  }
  rt.boot = {
    load: function () { return idbGet("regs").then(function (v) { return (typeof v === "string") ? v : ""; }); },
    save: function (json) { return idbPut("regs", String(json || "")); }
  };

  // ---------------------------------------------------------------- audio
  var actx = null, masterGain = null;
  var volumes = { master: 1.0 }, catVolumes = {};
  var CATS = ["master", "music", "record", "weather", "block", "hostile", "neutral", "player", "ambient", "voice", "ui"];
  function ensureCtx() {
    if (!actx) {
      var AC = G.AudioContext || G.webkitAudioContext;
      if (!AC) return null;
      try { actx = new AC({ latencyHint: "interactive" }); } catch (e) { try { actx = new AC(); } catch (e2) { return null; } }
      masterGain = actx.createGain();
      masterGain.connect(actx.destination);
    }
    if (actx.state === "suspended") { try { actx.resume().catch(function () {}); } catch (e) {} }
    return actx;
  }
  var listener = { x: 0, y: 0, z: 0, yaw: 0 };
  var buffers = {}, bufTotalBytes = 0, nextId = 1;
  var sounds = {}, streams = {};
  var MAX_BUF_BYTES = 32 * 1024 * 1024;
  var MAX_SOUNDS = 32;
  var FORMATS = { s16: 2, f32: 4, u8: 1 };
  function catGain(cat) {
    var c = (cat && catVolumes[cat] !== undefined) ? catVolumes[cat] : 1.0;
    var m = volumes.master !== undefined ? volumes.master : 1.0;
    return Math.max(0, Math.min(4, c)) * Math.max(0, Math.min(1, m));
  }
  function toFloat32(bytes, format) {
    var n = bytes.length;
    if (format === "f32") {
      var dv = new DataView(bytes.buffer, bytes.byteOffset, n);
      var cnt = Math.floor(n / 4), out = new Float32Array(cnt);
      for (var i = 0; i < cnt; i++) out[i] = dv.getFloat32(i * 4, true);
      return out;
    }
    if (format === "u8") {
      var o8 = new Float32Array(n);
      for (var j = 0; j < n; j++) o8[j] = (bytes[j] - 128) / 128;
      return o8;
    }
    var cnt2 = Math.floor(n / 2), o16 = new Float32Array(cnt2);
    var dv2 = new DataView(bytes.buffer, bytes.byteOffset, n);
    for (var k = 0; k < cnt2; k++) o16[k] = dv2.getInt16(k * 2, true) / 32768;
    return o16;
  }
  function numOr(v, d) { var x = Number(v); return isFinite(x) ? x : d; }

  rt.audio = {
    available: function () { return !!(G.AudioContext || G.webkitAudioContext); },
    setVolumes: function (obj) {
      try {
        if (obj) {
          if (obj.master !== undefined) volumes.master = numOr(obj.master, 1);
          for (var i = 0; i < CATS.length; i++) {
            var c = CATS[i]; if (obj[c] !== undefined) catVolumes[c] = numOr(obj[c], 1);
          }
        }
      } catch (e) {}
    },
    setListener: function (x, y, z, yaw) { listener.x = numOr(x, 0); listener.y = numOr(y, 0); listener.z = numOr(z, 0); listener.yaw = numOr(yaw, 0); },
    createBuffer: function (bytes, format, channels, rate) {
      var ctx = ensureCtx();
      if (!ctx) return { id: 0, err: "audio is not available here" };
      try {
        var bytesPer = FORMATS[format] || 2;
        if (channels !== 1 && channels !== 2) return { id: 0, err: "channels must be 1 or 2" };
        rate = numOr(rate, 48000);
        if (rate < 8000 || rate > 96000) return { id: 0, err: "rate must be from 8000 to 96000" };
        if (!bytes || bytes.length < bytesPer * channels) return { id: 0, err: "no samples" };
        var frames = Math.floor(bytes.length / (bytesPer * channels));
        var addBytes = frames * channels * 4;
        if (bufTotalBytes + addBytes > MAX_BUF_BYTES) return { id: 0, err: "audio buffers exceed 32 MB; release() some first" };
        var f = toFloat32(bytes, format);
        var ab = ctx.createBuffer(channels, frames, rate);
        for (var ch = 0; ch < channels; ch++) {
          var data = ab.getChannelData(ch);
          for (var i = 0; i < frames; i++) data[i] = f[i * channels + ch];
        }
        var id = nextId++;
        buffers[id] = { buf: ab, bytes: addBytes };
        bufTotalBytes += addBytes;
        return { id: id, err: null };
      } catch (e) { return { id: 0, err: String(e && e.message || e) }; }
    },
    releaseBuffer: function (id) {
      var b = buffers[id];
      if (b) { bufTotalBytes -= b.bytes; delete buffers[id]; }
    },
    play: function (bufId, gain, pan, pitch, loop, cat) {
      var ctx = ensureCtx(); var b = buffers[bufId];
      if (!ctx || !b) return 0;
      if (Object.keys(sounds).length >= MAX_SOUNDS) return 0;
      try {
        var src = ctx.createBufferSource();
        src.buffer = b.buf; src.loop = !!loop; src.playbackRate.value = Math.max(0.25, Math.min(4, numOr(pitch, 1)));
        var g = ctx.createGain(); g.gain.value = Math.max(0, Math.min(4, numOr(gain, 1))) * catGain(cat);
        var p = ctx.createStereoPanner(); p.pan.value = Math.max(-1, Math.min(1, numOr(pan, 0)));
        src.connect(g); g.connect(p); p.connect(masterGain);
        var id = nextId++;
        var s = { src: src, gain: g, panNode: p, baseGain: Math.max(0, Math.min(4, numOr(gain, 1))), basePan: numOr(pan, 0), cat: cat || "master", playing: true, pos: null };
        src.onended = function () { if (sounds[id] === s) { s.playing = false; try { delete sounds[id]; } catch (e) {} } };
        sounds[id] = s;
        src.start(0);
        return id;
      } catch (e) { return 0; }
    },
    soundSetGain: function (id, g) { var s = sounds[id]; if (s) { s.baseGain = Math.max(0, Math.min(4, numOr(g, 1))); s.gain.gain.value = s.baseGain * catGain(s.cat); } },
    soundSetPan: function (id, p) { var s = sounds[id]; if (s) { s.basePan = Math.max(-1, Math.min(1, numOr(p, 0))); s.panNode.pan.value = s.basePan; } },
    soundSetPitch: function (id, p) { var s = sounds[id]; if (s) s.src.playbackRate.value = Math.max(0.25, Math.min(4, numOr(p, 1))); },
    soundSetPosition: function (id, x, y, z, dist) {
      var s = sounds[id]; if (!s) return;
      if (x === null || x === undefined) { s.pos = null; s.gain.gain.value = s.baseGain * catGain(s.cat); s.panNode.pan.value = s.basePan; return; }
      s.pos = { x: numOr(x, 0), y: numOr(y, 0), z: numOr(z, 0), dist: Math.max(0.5, numOr(dist, 16)) };
      rt.audio.updatePos();
    },
    updatePos: function () {
      for (var k in sounds) {
        var s = sounds[k];
        if (s.pos) {
          var dx = s.pos.x - listener.x, dy = s.pos.y - listener.y, dz = s.pos.z - listener.z;
          var d = Math.sqrt(dx * dx + dy * dy + dz * dz);
          var att = Math.max(0, 1 - d / s.pos.dist);
          var yaw = listener.yaw * Math.PI / 180;
          var rx = Math.cos(yaw), rz = Math.sin(yaw);
          var pan = d > 0.001 ? Math.max(-1, Math.min(1, (dx * rx + dz * rz) / Math.max(d, 1))) : 0;
          s.gain.gain.value = s.baseGain * att * att * catGain(s.cat);
          s.panNode.pan.value = Math.max(-1, Math.min(1, s.basePan + pan * (1 - Math.abs(s.basePan))));
        } else {
          s.gain.gain.value = s.baseGain * catGain(s.cat);
        }
      }
    },
    soundStop: function (id) { var s = sounds[id]; if (s) { s.playing = false; try { s.src.stop(); } catch (e) {} delete sounds[id]; } },
    soundPlaying: function (id) { var s = sounds[id]; return !!(s && s.playing); },
    // ---- streams ----
    streamCreate: function (format, channels, rate, latency, gain, pan, cat) {
      var ctx = ensureCtx();
      if (!ctx) return 0;
      if (format !== "s16" && format !== "f32" && format !== "u8") return 0;
      channels = (channels === 2) ? 2 : 1;
      rate = numOr(rate, 48000);
      if (rate < 8000 || rate > 96000) return 0;
      try {
        var g = ctx.createGain();
        g.gain.value = Math.max(0, Math.min(4, numOr(gain, 1))) * catGain(cat);
        var p = ctx.createStereoPanner(); p.pan.value = Math.max(-1, Math.min(1, numOr(pan, 0)));
        g.connect(p); p.connect(masterGain);
        var id = nextId++;
        streams[id] = {
          ctx: ctx, format: format, channels: channels, rate: rate, latency: Math.max(0.02, Math.min(1, numOr(latency, 0.1))),
          gain: g, panNode: p, baseGain: Math.max(0, Math.min(4, numOr(gain, 1))), basePan: numOr(pan, 0), cat: cat || "master",
          nextTime: 0, queued: 0, closed: false, pos: null, tail: new Uint8Array(0)
        };
        return id;
      } catch (e) { return 0; }
    },
    streamPush: function (id, bytes) {
      var s = streams[id];
      if (!s || s.closed || !bytes) return false;
      if (s.queued >= 2.0) return false;
      try {
        var bps = FORMATS[s.format] * s.channels;
        var merged;
        if (s.tail.length) {
          merged = new Uint8Array(s.tail.length + bytes.length);
          merged.set(s.tail, 0); merged.set(bytes, s.tail.length);
        } else merged = bytes;
        var frames = Math.floor(merged.length / bps);
        var usable = frames * bps;
        s.tail = merged.slice(usable);
        if (frames <= 0) return true;
        var f = toFloat32(merged.subarray(0, usable), s.format);
        var ab = s.ctx.createBuffer(s.channels, frames, s.rate);
        for (var ch = 0; ch < s.channels; ch++) {
          var d = ab.getChannelData(ch);
          for (var i = 0; i < frames; i++) d[i] = f[i * s.channels + ch];
        }
        var src = s.ctx.createBufferSource();
        src.buffer = ab; src.connect(s.gain);
        var now = s.ctx.currentTime;
        if (s.nextTime < now + s.latency) s.nextTime = now + s.latency;
        src.start(s.nextTime);
        var dur = frames / s.rate;
        s.nextTime += dur;
        s.queued += dur;
        src.onended = function () { s.queued = Math.max(0, s.queued - dur); };
        return true;
      } catch (e) { return false; }
    },
    streamQueued: function (id) { var s = streams[id]; return s ? s.queued : 0; },
    streamClose: function (id) { var s = streams[id]; if (s) { s.closed = true; try { s.gain.disconnect(); } catch (e) {} delete streams[id]; } },
    streamSetGain: function (id, g) { var s = streams[id]; if (s) { s.baseGain = Math.max(0, Math.min(4, numOr(g, 1))); s.gain.gain.value = s.baseGain * catGain(s.cat); } },
    streamSetPan: function (id, p) { var s = streams[id]; if (s) { s.basePan = Math.max(-1, Math.min(1, numOr(p, 0))); s.panNode.pan.value = s.basePan; } },
    streamSetPosition: function (id, x, y, z, dist) {
      var s = streams[id]; if (!s) return;
      if (x === null || x === undefined) { s.pos = null; s.gain.gain.value = s.baseGain * catGain(s.cat); s.panNode.pan.value = s.basePan; return; }
      s.pos = { x: numOr(x, 0), y: numOr(y, 0), z: numOr(z, 0), dist: Math.max(0.5, numOr(dist, 16)) };
    },
    stopAll: function () {
      for (var k in sounds) { try { sounds[k].src.stop(); } catch (e) {} }
      sounds = {};
      for (var j in streams) { try { streams[j].gain.disconnect(); } catch (e) {} }
      streams = {};
      for (var b in buffers) rt.audio.releaseBuffer(b);
    }
  };

  // Positional update loop (only while something is positional).
  try {
    setInterval(function () { try { rt.audio.updatePos(); } catch (e) {} }, 50);
  } catch (e) {}

  // ---------------------------------------------------------------- mic
  var mic = { stream: null, src: null, proc: null, gain: null, muted: false, active: false, level: 0, rate: 48000, onFrame: null, owner: "", lastGesture: 0 };
  try {
    G.addEventListener("pointerdown", function () { mic.lastGesture = Date.now(); }, true);
    G.addEventListener("keydown", function () { mic.lastGesture = Date.now(); }, true);
  } catch (e) {}

  rt.mic = {
    gestureOk: function () { return Date.now() - mic.lastGesture < 4000; },
    start: function (owner, echo, noise, agc) {
      if (!G.navigator || !G.navigator.mediaDevices || !G.navigator.mediaDevices.getUserMedia)
        return { ok: false, err: "this browser does not give the game a microphone" };
      if (!G.isSecureContext) return { ok: false, err: "needs an https page" };
      if (Date.now() - mic.lastGesture >= 4000)
        return { ok: false, err: "call mic.start right after a click or key press" };
      if (mic.active) return { ok: true, err: null };
      mic.owner = owner || "";
      mic.muted = false;
      mic.active = true;
      var p = G.navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: !!echo, noiseSuppression: !!noise, autoGainControl: !!agc }, video: false });
      p.then(function (stream) {
        if (!mic.active) { try { stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {} return; }
        var ctx = ensureCtx();
        mic.stream = stream;
        mic.rate = 48000;
        try {
          var inWindow = (G.top !== G.self);
          mic.src = ctx.createMediaStreamSource(stream);
          mic.proc = ctx.createScriptProcessor(1024, 1, 1);
          mic.gain = ctx.createGain(); mic.gain.gain.value = 0; // keep silent locally
          var targetRate = ctx.sampleRate || 48000;
          mic.rate = targetRate;
          mic.src.connect(mic.proc); mic.proc.connect(mic.gain); mic.gain.connect(ctx.destination);
          mic.proc.onaudioprocess = function (ev) {
            try {
              var f = ev.inputBuffer.getChannelData(0);
              var sum = 0;
              for (var i = 0; i < f.length; i++) sum += f[i] * f[i];
              var rms = Math.sqrt(sum / f.length);
              mic.level = Math.max(0, Math.min(1, rms * 4));
              if (!mic.muted && mic.onFrame) {
                var out = new Int16Array(f.length);
                for (var j = 0; j < f.length; j++) {
                  var v = Math.max(-1, Math.min(1, f[j]));
                  out[j] = Math.round(v * 32767);
                }
                mic.onFrame(out);
              }
            } catch (e) {}
          };
        } catch (e) {}
        rt.mic._cb(true, null, mic.rate);
        try { if (rt.rtc && rt.rtc.onMicStarted) rt.rtc.onMicStarted(stream); } catch (e) {}
      }).catch(function (err) {
        mic.active = false; mic.stream = null;
        var name = err && err.name ? err.name : "";
        var msg = "could not start the microphone";
        if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
          if (G.top !== G.self && name === "NotAllowedError" && typeof err.message === "string" && /frame|permission policy/i.test(err.message))
            msg = "this page does not let the game use the microphone";
          else msg = "blocked: the player said no";
        } else if (name === "NotFoundError" || name === "DevicesNotFoundError") msg = "no microphone found";
        else if (name === "NotReadableError" || name === "TrackStartError") msg = "another program is using it";
        else if (name === "OverconstrainedError") msg = "no microphone matches";
        else if (err) msg = String(err.message || err);
        rt.mic._cb(false, msg, 0);
      });
      return { ok: true, err: null };
    },
    _cb: null, // filled by Java
    cb: function (ok, err, rate) {
      var f = rt.mic._cb;
      if (f) { try { f(!!ok, err || "", numOr(rate, 0)); } catch (e) {} }
    },
    stop: function () {
      mic.active = false; mic.muted = false; mic.level = 0; mic.onFrame = null;
      try { if (mic.proc) { mic.proc.onaudioprocess = null; mic.proc.disconnect(); } } catch (e) {}
      try { if (mic.src) mic.src.disconnect(); } catch (e) {}
      try { if (mic.gain) mic.gain.disconnect(); } catch (e) {}
      try { if (mic.stream) mic.stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
      mic.stream = null; mic.src = null; mic.proc = null; mic.gain = null;
      try { if (rt.rtc && rt.rtc.onMicStopped) rt.rtc.onMicStopped(); } catch (e) {}
    },
    active: function () { return !!mic.active; },
    setMuted: function (m) { mic.muted = !!m; },
    muted: function () { return !!mic.muted; },
    level: function () { return mic.active ? mic.level : 0; },
    rate: function () { return mic.active ? mic.rate : 0; },
    getStream: function () { return mic.stream; },
    owner: function () { return mic.owner; }
  };

  // ---------------------------------------------------------------- rtc
  var peers = {}, voices = {}, streams2 = {};
  function voiceFor(track, stream, cat, peerId) {
    var ctx = ensureCtx();
    if (!ctx) return 0;
    try {
      var src = ctx.createMediaStreamSource(new MediaStream([track]));
      var g = ctx.createGain(); g.gain.value = catGain(cat);
      var p = ctx.createStereoPanner();
      var an = ctx.createAnalyser(); an.fftSize = 512;
      src.connect(an); src.connect(g); g.connect(p); p.connect(masterGain);
      var id = nextId++;
      var buf = new Float32Array(an.fftSize);
      voices[id] = { id: "voice" + id, src: src, gain: g, panNode: p, an: an, buf: buf, baseGain: 1, basePan: 0, cat: cat || "voice", active: true, track: track, stream: stream, peerId: peerId, pos: null };
      track.onended = function () { var v = voices[id]; if (v) { v.active = false; try { v.gain.disconnect(); } catch (e) {} } };
      return id;
    } catch (e) { return 0; }
  }
  function updateVoicesPos() {
    for (var k in voices) {
      var v = voices[k];
      if (v.pos) {
        var dx = v.pos.x - listener.x, dy = v.pos.y - listener.y, dz = v.pos.z - listener.z;
        var d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        var att = Math.max(0, 1 - d / v.pos.dist);
        var yaw = listener.yaw * Math.PI / 180;
        var rx = Math.cos(yaw), rz = Math.sin(yaw);
        var pan = d > 0.001 ? Math.max(-1, Math.min(1, (dx * rx + dz * rz) / Math.max(d, 1))) : 0;
        v.gain.gain.value = v.baseGain * att * att * catGain(v.cat);
        v.panNode.pan.value = Math.max(-1, Math.min(1, v.basePan + pan * (1 - Math.abs(v.basePan))));
      } else {
        v.gain.gain.value = v.baseGain * catGain(v.cat);
      }
    }
  }
  try { setInterval(updateVoicesPos, 50); } catch (e) {}

  rt.rtc = {
    available: function () { return typeof G.RTCPeerConnection === "function"; },
    connect: function (iceServers, relayOnly, micOn, cat) {
      if (typeof G.RTCPeerConnection !== "function") return { id: 0, err: "WebRTC is not available here" };
      if (Object.keys(peers).length >= 32) return { id: 0, err: "too many voice connections (limit 32)" };
      try {
        var cfg = { iceServers: Array.isArray(iceServers) ? iceServers.slice(0, 8) : [], iceTransportPolicy: relayOnly ? "relay" : "all" };
        var pc = new G.RTCPeerConnection(cfg);
        var id = nextId++;
        var p = { id: id, pc: pc, state: "new", mic: !!micOn, cat: cat || "voice", onaudio: null, onstate: null, pendingIce: [] };
        pc.onconnectionstatechange = function () {
          p.state = pc.connectionState;
          if (p.onstate) { try { p.onstate(String(p.state)); } catch (e) {} }
        };
        pc.oniceconnectionstatechange = function () {
          if (pc.connectionState === "new" || pc.connectionState === "connecting") {
            var s = pc.iceConnectionState;
            if (s === "failed") { p.state = "failed"; if (p.onstate) { try { p.onstate("failed"); } catch (e) {} } }
          }
        };
        pc.ontrack = function (ev) {
          try {
            var track = ev.track, stream = ev.streams && ev.streams[0];
            var vid = voiceFor(track, stream, p.cat, id);
            if (vid && p.onaudio) p.onaudio(vid);
          } catch (e) {}
        };
        peers[id] = p;
        if (p.mic) rt.rtc.attachMic(p);
        return { id: id, err: null };
      } catch (e) { return { id: 0, err: String(e && e.message || e) }; }
    },
    attachMic: function (p) {
      try {
        var st = rt.mic.getStream();
        if (st && p && !p.micTrack) {
          var track = st.getAudioTracks()[0];
          if (track) { p.micTrack = p.pc.addTrack(track, st); }
        }
      } catch (e) {}
    },
    onMicStarted: function () {
      for (var k in peers) { var p = peers[k]; if (p.mic && !p.micTrack) rt.rtc.attachMic(p); }
    },
    onMicStopped: function () {
      for (var k in peers) {
        var p = peers[k];
        if (p.micTrack) { try { p.pc.removeTrack(p.micTrack); } catch (e) {} p.micTrack = null; }
      }
    },
    _waitIce: function (pc) {
      return new Promise(function (resolve) {
        if (pc.iceGatheringState === "complete") { resolve(); return; }
        var done = false;
        function fin() { if (done) return; done = true; try { pc.removeEventListener("icegatheringstatechange", chk); } catch (e) {} resolve(); }
        function chk() { if (pc.iceGatheringState === "complete") fin(); }
        try { pc.addEventListener("icegatheringstatechange", chk); } catch (e) {}
        setTimeout(fin, 5000);
      });
    },
    _offer: function (id, cb) {
      var p = peers[id]; if (!p) { cb(null, "no such connection"); return; }
      try {
        p.pc.createOffer().then(function (off) { return p.pc.setLocalDescription(off).then(function () { return rt.rtc._waitIce(p.pc); }).then(function () { return p.pc.localDescription ? p.pc.localDescription.sdp : off.sdp; }); })
          .then(function (sdp) { try { cb(String(sdp), null); } catch (e) {} })
          .catch(function (e) { try { cb(null, String(e && e.message || e)); } catch (x) {} });
      } catch (e) { cb(null, String(e && e.message || e)); }
    },
    _answer: function (id, offer, cb) {
      var p = peers[id]; if (!p) { cb(null, "no such connection"); return; }
      try {
        p.pc.setRemoteDescription({ type: "offer", sdp: String(offer) })
          .then(function () { return p.pc.createAnswer(); })
          .then(function (ans) { return p.pc.setLocalDescription(ans).then(function () { return rt.rtc._waitIce(p.pc); }).then(function () { return ans.sdp; }); })
          .then(function (sdp) { try { cb(String(sdp), null); } catch (e) {} })
          .catch(function (e) { try { cb(null, String(e && e.message || e)); } catch (x) {} });
      } catch (e) { cb(null, String(e && e.message || e)); }
    },
    _accept: function (id, answer, cb) {
      var p = peers[id]; if (!p) { cb(false, "no such connection"); return; }
      try {
        p.pc.setRemoteDescription({ type: "answer", sdp: String(answer) })
          .then(function () { cb(true, null); })
          .catch(function (e) { cb(false, String(e && e.message || e)); });
      } catch (e) { cb(false, String(e && e.message || e)); }
    },
    close: function (id) {
      var p = peers[id]; if (!p) return;
      try { p.pc.close(); } catch (e) {}
      delete peers[id];
      for (var vk in voices) { if (voices[vk].peerId === id) { rt.rtc.voiceStop(vk); } }
    },
    peerState: function (id) { var p = peers[id]; return p ? p.state : "closed"; },
    peerSetCallbacks: function (id, onState, onAudio) { var p = peers[id]; if (p) { p.onstate = onState; p.onaudio = onAudio; } },
    // voices
    voiceActive: function (id) { var v = voices[id]; return !!(v && v.active); },
    voiceLevel: function (id) {
      var v = voices[id]; if (!v || !v.active) return 0;
      try {
        v.an.getFloatTimeDomainData(v.buf);
        var sum = 0; for (var i = 0; i < v.buf.length; i++) sum += v.buf[i] * v.buf[i];
        return Math.max(0, Math.min(1, Math.sqrt(sum / v.buf.length) * 4));
      } catch (e) { return 0; }
    },
    voiceSetGain: function (id, g) { var v = voices[id]; if (v) { v.baseGain = Math.max(0, Math.min(4, numOr(g, 1))); } },
    voiceSetPan: function (id, p) { var v = voices[id]; if (v) { v.basePan = Math.max(-1, Math.min(1, numOr(p, 0))); } },
    voiceSetPosition: function (id, x, y, z, dist) {
      var v = voices[id]; if (!v) return;
      if (x === null || x === undefined) { v.pos = null; return; }
      v.pos = { x: numOr(x, 0), y: numOr(y, 0), z: numOr(z, 0), dist: Math.max(0.5, numOr(dist, 16)) };
    },
    voiceStop: function (id) {
      var v = voices[id]; if (!v) return;
      v.active = false;
      try { v.src.disconnect(); v.gain.disconnect(); v.panNode.disconnect(); } catch (e) {}
      delete voices[id];
    },
    voiceId: function (id) { var v = voices[id]; return v ? v.id : null; },
    stopAll: function () {
      for (var k in peers) { try { peers[k].pc.close(); } catch (e) {} }
      peers = {};
      for (var vk in voices) rt.rtc.voiceStop(vk);
    }
  };

  // ---------------------------------------------------------------- clipboard
  var clipShadow = "";
  rt.clip = {
    set: function (text) {
      clipShadow = String(text == null ? "" : text);
      try {
        if (G.navigator && G.navigator.clipboard && G.navigator.clipboard.writeText) {
          G.navigator.clipboard.writeText(clipShadow).catch(function () {});
          return;
        }
      } catch (e) {}
      try {
        var ta = document.createElement("textarea");
        ta.value = clipShadow; ta.style.position = "fixed"; ta.style.opacity = "0";
        document.body.appendChild(ta); ta.select();
        document.execCommand("copy");
        ta.remove();
      } catch (e) {}
    },
    get: function () {
      // Browsers only allow async clipboard reads; return the last text this page knows
      // (set via clipboard.set) and refresh the cache in the background. Returns "" when
      // the browser refuses, as documented.
      try {
        if (G.navigator && G.navigator.clipboard && G.navigator.clipboard.readText) {
          G.navigator.clipboard.readText().then(function (s) { if (typeof s === "string") clipShadow = s; }, function () {});
        }
      } catch (e) {}
      return clipShadow;
    }
  };

  // ---------------------------------------------------------------- WebGL2 bridge
  var glCtx = null;
  var glObjects = {};   // id -> raw object or constant sentinel
  var glMain = null;    // { color, depth, width, height } set by the game each frame
  var glActive = false; // inside render_world / render_overlay
  var glMainFbo = null;
  var glSaved = null;
  var glScratchVao = null;

  function rawGl() {
    if (glCtx) return glCtx;
    try {
      var c = document.querySelector("canvas._eaglercraftX_canvas_element");
      if (!c) return null;
      glCtx = c.getContext("webgl2");
    } catch (e) {}
    return glCtx;
  }
  var GL_CONST = {
    DEPTH_BUFFER_BIT: 0x100, STENCIL_BUFFER_BIT: 0x400, COLOR_BUFFER_BIT: 0x4000,
    POINTS: 0, LINES: 1, LINE_LOOP: 2, LINE_STRIP: 3, TRIANGLES: 4, TRIANGLE_STRIP: 5, TRIANGLE_FAN: 6,
    ZERO: 0, ONE: 1, SRC_COLOR: 0x300, ONE_MINUS_SRC_COLOR: 0x301, SRC_ALPHA: 0x302, ONE_MINUS_SRC_ALPHA: 0x303,
    DST_ALPHA: 0x304, ONE_MINUS_DST_ALPHA: 0x305, DST_COLOR: 0x306, ONE_MINUS_DST_COLOR: 0x307,
    SRC_ALPHA_SATURATE: 0x308, CONSTANT_COLOR: 0x8001, ONE_MINUS_CONSTANT_COLOR: 0x8002, CONSTANT_ALPHA: 0x8003, ONE_MINUS_CONSTANT_ALPHA: 0x8004,
    FUNC_ADD: 0x8006, FUNC_SUBTRACT: 0x800A, FUNC_REVERSE_SUBTRACT: 0x800B, MIN: 0x8007, MAX: 0x8008,
    BLEND_EQUATION: 0x8009, BLEND_EQUATION_RGB: 0x8009, BLEND_EQUATION_ALPHA: 0x883D,
    BLEND_DST_RGB: 0x80C8, BLEND_SRC_RGB: 0x80C9, BLEND_DST_ALPHA: 0x80CA, BLEND_SRC_ALPHA: 0x80CB, BLEND_COLOR: 0x8005,
    ARRAY_BUFFER: 0x8892, ELEMENT_ARRAY_BUFFER: 0x8893, ARRAY_BUFFER_BINDING: 0x8894, ELEMENT_ARRAY_BUFFER_BINDING: 0x8895,
    STREAM_DRAW: 0x88E0, STATIC_DRAW: 0x88E4, DYNAMIC_DRAW: 0x88E8, STREAM_READ: 0x88E1, STREAM_COPY: 0x88E2, STATIC_READ: 0x88E5, STATIC_COPY: 0x88E6, DYNAMIC_READ: 0x88E9, DYNAMIC_COPY: 0x88EA,
    BUFFER_SIZE: 0x8764, BUFFER_USAGE: 0x8765,
    CURRENT_VERTEX_ATTRIB: 0x8626, VERTEX_ATTRIB_ARRAY_ENABLED: 0x8622, VERTEX_ATTRIB_ARRAY_SIZE: 0x8623, VERTEX_ATTRIB_ARRAY_STRIDE: 0x8624, VERTEX_ATTRIB_ARRAY_TYPE: 0x8625, VERTEX_ATTRIB_ARRAY_NORMALIZED: 0x886A, VERTEX_ATTRIB_ARRAY_POINTER: 0x8645, VERTEX_ATTRIB_ARRAY_BUFFER_BINDING: 0x889F, VERTEX_ATTRIB_ARRAY_DIVISOR: 0x88FE, VERTEX_ATTRIB_ARRAY_INTEGER: 0x88FD,
    CULL_FACE: 0x8B44, BLEND: 0x0BE2, DITHER: 0x0BD0, STENCIL_TEST: 0x0B90, DEPTH_TEST: 0x0B71, SCISSOR_TEST: 0x0C11, POLYGON_OFFSET_FILL: 0x8037, SAMPLE_ALPHA_TO_COVERAGE: 0x809E, SAMPLE_COVERAGE: 0x80A0, RASTERIZER_DISCARD: 0x8C89, PRIMITIVE_RESTART_FIXED_INDEX: 0x8D69, SAMPLE_MASK: 0x8A50,
    NEVER: 0x200, LESS: 0x201, EQUAL: 0x202, LEQUAL: 0x203, GREATER: 0x204, NOTEQUAL: 0x205, GEQUAL: 0x206, ALWAYS: 0x207,
    FRONT: 0x408, BACK: 0x405, FRONT_AND_BACK: 0x408, CW: 0x900, CCW: 0x901,
    BYTE: 0x1400, UNSIGNED_BYTE: 0x1401, SHORT: 0x1402, UNSIGNED_SHORT: 0x1403, INT: 0x1404, UNSIGNED_INT: 0x1405, FLOAT: 0x1406, HALF_FLOAT: 0x140B, INT_2_10_10_10_REV: 0x8D9F, UNSIGNED_INT_2_10_10_10_REV: 0x8368, UNSIGNED_INT_10F_11F_11F_REV: 0x8C3B,
    DEPTH_COMPONENT: 0x1902, DEPTH_STENCIL: 0x84F9, UNSIGNED_INT_24_8: 0x84FA, FLOAT_32_UNSIGNED_INT_24_8_REV: 0x8DAD,
    ALPHA: 0x1906, RGB: 0x1907, RGBA: 0x1908, LUMINANCE: 0x1909, LUMINANCE_ALPHA: 0x190A, RED: 0x1903, RG: 0x8227, R8: 0x8229, RG8: 0x822B, RGB8: 0x8051, RGBA8: 0x8058, RGB10_A2: 0x8059, R16F: 0x822D, RG16F: 0x822F, RGB16F: 0x881B, RGBA16F: 0x881A, R32F: 0x822E, RG32F: 0x8230, RGB32F: 0x8815, RGBA32F: 0x8814, DEPTH_COMPONENT16: 0x81A5, DEPTH_COMPONENT24: 0x81A6, DEPTH_COMPONENT32F: 0x8CAC, DEPTH24_STENCIL8: 0x88F0, DEPTH32F_STENCIL8: 0x8CAD, SRGB8: 0x8C41, SRGB8_ALPHA8: 0x8C43, R8UI: 0x8232, RGBA8UI: 0x8D7C, R32UI: 0x8236, RGBA32UI: 0x8D70, R16UI: 0x8234, RG16UI: 0x823A, RGBA16UI: 0x8D76, R32I: 0x8235, RG32I: 0x823B, RGB32I: 0x8D02, RGBA32I: 0x8D82,
    TEXTURE_2D: 0x0DE1, TEXTURE_CUBE_MAP: 0x8513, TEXTURE_3D: 0x806F, TEXTURE_2D_ARRAY: 0x8C1A,
    TEXTURE0: 0x84C0, ACTIVE_TEXTURE: 0x84E0, TEXTURE_BINDING_2D: 0x8069, TEXTURE_BINDING_CUBE_MAP: 0x8514, TEXTURE_BINDING_3D: 0x806A, TEXTURE_BINDING_2D_ARRAY: 0x8C1D,
    TEXTURE_MAG_FILTER: 0x2800, TEXTURE_MIN_FILTER: 0x2801, TEXTURE_WRAP_S: 0x2802, TEXTURE_WRAP_T: 0x2803, TEXTURE_WRAP_R: 0x8072, TEXTURE_MAX_LOD: 0x813B, TEXTURE_BASE_LEVEL: 0x813C, TEXTURE_MAX_LEVEL: 0x813D, TEXTURE_COMPARE_MODE: 0x884C, TEXTURE_COMPARE_FUNC: 0x884D, TEXTURE_MAX_ANISOTROPY_EXT: 0x84FE,
    NEAREST: 0x2600, LINEAR: 0x2601, NEAREST_MIPMAP_NEAREST: 0x2700, LINEAR_MIPMAP_NEAREST: 0x2701, NEAREST_MIPMAP_LINEAR: 0x2702, LINEAR_MIPMAP_LINEAR: 0x2703,
    REPEAT: 0x2901, CLAMP_TO_EDGE: 0x812F, MIRRORED_REPEAT: 0x8370, CLAMP_TO_BORDER: 0x812D,
    TEXTURE_COMPARE_MODE_NONE: 0, COMPARE_REF_TO_TEXTURE: 0x884E,
    UNPACK_ALIGNMENT: 0x0CF5, PACK_ALIGNMENT: 0x0D05, UNPACK_ROW_LENGTH: 0x0CF2, PACK_ROW_LENGTH: 0x0D02, UNPACK_SKIP_PIXELS: 0x0CF4, UNPACK_SKIP_ROWS: 0x0CF3, PACK_SKIP_PIXELS: 0x0D04, PACK_SKIP_ROWS: 0x0D03, UNPACK_FLIP_Y_WEBGL: 0x9240, UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241, UNPACK_COLORSPACE_CONVERSION_WEBGL: 0x9243,
    FRAMEBUFFER: 0x8D40, READ_FRAMEBUFFER: 0x8CA8, DRAW_FRAMEBUFFER: 0x8CA9, RENDERBUFFER: 0x8D41, FRAMEBUFFER_BINDING: 0x8CA6, DRAW_FRAMEBUFFER_BINDING: 0x8CA6, RENDERBUFFER_BINDING: 0x8CA7,
    COLOR_ATTACHMENT0: 0x8CE0, COLOR_ATTACHMENT1: 0x8CE1, COLOR_ATTACHMENT2: 0x8CE2, COLOR_ATTACHMENT3: 0x8CE3, COLOR_ATTACHMENT4: 0x8CE4, COLOR_ATTACHMENT5: 0x8CE5,
    DEPTH_ATTACHMENT: 0x8D00, STENCIL_ATTACHMENT: 0x8D20, DEPTH_STENCIL_ATTACHMENT: 0x821A, NONE: 0,
    FRAMEBUFFER_COMPLETE: 0x8CD5, FRAMEBUFFER_INCOMPLETE_ATTACHMENT: 0x8CD6, FRAMEBUFFER_INCOMPLETE_MISSING_ATTACHMENT: 0x8CD7, FRAMEBUFFER_UNSUPPORTED: 0x8CDD, FRAMEBUFFER_UNDEFINED: 0x8219, FRAMEBUFFER_INCOMPLETE_DIMENSIONS: 0x8CD9,
    MAX_TEXTURE_SIZE: 0x0D33, MAX_CUBE_MAP_TEXTURE_SIZE: 0x851C, MAX_VERTEX_ATTRIBS: 0x8869, MAX_VERTEX_UNIFORM_VECTORS: 0x8DFB, MAX_VARYING_VECTORS: 0x8DFC, MAX_COMBINED_TEXTURE_IMAGE_UNITS: 0x8B4D, MAX_TEXTURE_IMAGE_UNITS: 0x8872, MAX_VERTEX_TEXTURE_IMAGE_UNITS: 0x8B4C, MAX_SAMPLES: 0x8D57, MAX_COLOR_ATTACHMENTS: 0x8CDF, MAX_DRAW_BUFFERS: 0x8824, MAX_UNIFORM_BLOCK_SIZE: 0x8A30, MAX_TEXTURE_MAX_ANISOTROPY_EXT: 0x84FF,
    VENDOR: 0x1F00, RENDERER: 0x1F01, VERSION: 0x1F02, SHADING_LANGUAGE_VERSION: 0x8B8C, MAX_ARRAY_TEXTURE_LAYERS: 0x88FF,
    FRAGMENT_SHADER: 0x8B30, VERTEX_SHADER: 0x8B31, COMPILE_STATUS: 0x8B81, LINK_STATUS: 0x8B82, VALIDATE_STATUS: 0x8B83, INFO_LOG_LENGTH: 0x8B84, ACTIVE_UNIFORMS: 0x8B86, ACTIVE_ATTRIBUTES: 0x8B89, DELETE_STATUS: 0x8B80, SHADER_TYPE: 0x8B4F,
    HIGH_FLOAT: 0x8DF2, MEDIUM_FLOAT: 0x8DF1, LOW_FLOAT: 0x8DF0, HIGH_INT: 0x8DF5, MEDIUM_INT: 0x8DF4, LOW_INT: 0x8DF3,
    NO_ERROR: 0, INVALID_ENUM: 0x500, INVALID_VALUE: 0x501, INVALID_OPERATION: 0x502, OUT_OF_MEMORY: 0x505, INVALID_FRAMEBUFFER_OPERATION: 0x506, CONTEXT_LOST_WEBGL: 0x9242,
    RASTERIZER_DISCARD: 0x8C89, TRANSFORM_FEEDBACK: 0x8E22, PIXEL_PACK_BUFFER: 0x88EB, PIXEL_UNPACK_BUFFER: 0x88EC, UNIFORM_BUFFER: 0x8A11, COPY_READ_BUFFER: 0x8F36, COPY_WRITE_BUFFER: 0x8F37, TRANSFORM_FEEDBACK_BUFFER: 0x8C8E,
    SYNC_GPU_COMMANDS_COMPLETE: 0x9117, ALREADY_SIGNALED: 0x911A, TIMEOUT_EXPIRED: 0x911B, CONDITION_SATISFIED: 0x911C, WAIT_FAILED: 0x911D,
    READ_ONLY: 0x88B8, WRITE_ONLY: 0x88B9, READ_WRITE: 0x88BA, READ_BUFFER: 0x0C02, DRAW_BUFFER0: 0x8825,
    TEXTURE_WRAP_R: 0x8072, MAX_ELEMENT_INDEX: 0x8D6B, MAX_ELEMENTS_INDICES: 0x80E9, MAX_ELEMENTS_VERTICES: 0x80E8,
    ANY_SAMPLES_PASSED: 0x8C2F, ANY_SAMPLES_PASSED_CONSERVATIVE: 0x8D6A, SAMPLES: 0x80A9, SAMPLE_BUFFERS: 0x80A8,
    RED_INTEGER: 0x8D94, RG_INTEGER: 0x8228, RGB_INTEGER: 0x8D98, RGBA_INTEGER: 0x8D99, UNSIGNED_INT_8_8_8_8: 0x8035, UNSIGNED_INT_8_8_8_8_REV: 0x8367,
    SIGNED_NORMALIZED: 0x8F9C, RGB16UI: 0x8D78, RGB16I: 0x8D89, RGB32UI: 0x8D71, RGB32I: 0x8D83
  };
  var glHandleSeq = 2000000000;
  function glHandle(o) {
    if (o === null || o === undefined) return 0;
    var id = ++glHandleSeq;
    glObjects[id] = o;
    return id;
  }
  function glResolve(v) {
    if (typeof v === "number" && glObjects[v] !== undefined) return glObjects[v];
    return v;
  }
  function isBufferHandle(v) { var o = glObjects[v]; return o && (typeof WebGLBuffer !== "undefined" && o instanceof WebGLBuffer); }

  rt.gl = {
    available: function () { return !!rawGl(); },
    // called from Java each frame: color/depth raw WebGLTexture + size + reversedZ flag
    setMain: function (color, depth, w, h, reversedZ, depthFunc) {
      glMain = { color: color, depth: depth, width: w, height: h, reversedZ: !!reversedZ, depthFunc: depthFunc | 0 || 0x206 };
      glMainFbo = null;
      glActive = true;
    },
    clearMain: function () { glActive = false; glMain = null; },
    mainFramebuffer: function () { bindMain(); },
    size: function () { var gl = rawGl(); return gl ? [gl.drawingBufferWidth, gl.drawingBufferHeight] : [0, 0]; },
    call: function (name, args) {
      var gl = rawGl();
      if (!gl) return null;
      try {
        if (name === "gameTexture") {
          var which = String(args[0]);
          if (!glMain) return 0;
          return glHandle(which === "depth" ? glMain.depth : glMain.color);
        }
        if (name === "mainFramebuffer") { bindMain(); return null; }
        if (name === "program") { var pr = jsProgram(String(args[0]), String(args[1])); rt.gl._lastErr = (pr && typeof pr === "object") ? pr.err : null; return (typeof pr === "number") ? pr : 0; }
        if (name === "size") return [gl.drawingBufferWidth, gl.drawingBufferHeight];
        var fn = gl[name];
        if (typeof fn !== "function") return null;
        // resolve handles in argument positions for object-taking methods
        var rargs = [];
        var objArgs = { deleteBuffer: [0], deleteTexture: [0], deleteProgram: [0], deleteShader: [0], deleteFramebuffer: [0], deleteRenderbuffer: [0], deleteVertexArray: [0], deleteSampler: [0], deleteQuery: [0],
          bindBuffer: [1], bindTexture: [1], bindFramebuffer: [1], bindRenderbuffer: [1], bindVertexArray: [0], bindSampler: [1], useProgram: [0],
          bindBufferBase: [2], bindBufferRange: [2], bindTransformFeedback: [1],
          attachShader: [0, 1], detachShader: [0, 1], linkProgram: [0], compileShader: [0], shaderSource: [0],
          getUniformLocation: [0], getAttribLocation: [0], getActiveUniform: [0], getActiveAttrib: [0], getShaderParameter: [0], getProgramParameter: [0], getShaderInfoLog: [0], getProgramInfoLog: [0],
          getUniformBlockIndex: [0], getActiveUniformBlockParameter: [0], getActiveUniformBlockName: [0], getUniformIndices: [0], getActiveUniforms: [0],
          framebufferTexture2D: [1, 4], framebufferTextureLayer: [1, 4], framebufferRenderbuffer: [1, 3], uniformBlockBinding: [0],
          vertexAttribPointer: [1], vertexAttribIPointer: [1], enableVertexAttribArray: [], disableVertexAttribArray: [],
          uniform1f: [0], uniform1i: [0], uniform1ui: [0], uniform2f: [0], uniform2i: [0], uniform2ui: [0], uniform3f: [0], uniform3i: [0], uniform3ui: [0], uniform4f: [0], uniform4i: [0], uniform4ui: [0],
          uniform1fv: [0], uniform1iv: [0], uniform1uiv: [0], uniform2fv: [0], uniform2iv: [0], uniform2uiv: [0], uniform3fv: [0], uniform3iv: [0], uniform3uiv: [0], uniform4fv: [0], uniform4iv: [0], uniform4uiv: [0],
          uniformMatrix2fv: [0], uniformMatrix3fv: [0], uniformMatrix4fv: [0], uniformMatrix2x3fv: [0], uniformMatrix2x4fv: [0], uniformMatrix3x2fv: [0], uniformMatrix3x4fv: [0], uniformMatrix4x2fv: [0], uniformMatrix4x3fv: [0]
        };
        var oi = objArgs[name] || [];
        for (var i = 0; i < args.length; i++) {
          var a = args[i];
          if (oi.indexOf(i) >= 0) a = glResolve(a);
          rargs.push(a);
        }
        var r = fn.apply(gl, rargs);
        if (r === undefined || r === null) return null;
        if (typeof r === "number" || typeof r === "string" || typeof r === "boolean") return r;
        if (typeof Float32Array !== "undefined" && (r instanceof Float32Array || r instanceof Int32Array || r instanceof Uint32Array || r instanceof Uint8Array || r instanceof Int16Array || r instanceof Uint16Array)) return r;
        if (Array.isArray(r)) return r;
        // object return (buffer/texture/shader/program/location/vao/sampler/fbo)
        return glHandle(r);
      } catch (e) {
        return null;
      }
    },
    // Runs fn() while preserving/restoring the game's GL state; releases mod objects.
    begin: function () {
      var gl = rawGl();
      if (!gl) return;
      var prevFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);
      var prevVao = gl.getParameter(gl.VERTEX_ARRAY_BINDING);
      var prevProg = gl.getParameter(gl.CURRENT_PROGRAM);
      var prevArrayBuf = gl.getParameter(gl.ARRAY_BUFFER_BINDING);
      var prevElemBuf = gl.getParameter(gl.ELEMENT_ARRAY_BUFFER_BINDING);
      var prevActiveTex = gl.getParameter(gl.ACTIVE_TEXTURE);
      var prevTex2d = [];
      var units = Math.min(8, gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS) || 8);
      for (var u = 0; u < units; u++) { gl.activeTexture(gl.TEXTURE0 + u); prevTex2d.push(gl.getParameter(gl.TEXTURE_BINDING_2D)); }
      gl.activeTexture(prevActiveTex);
      var names = ["DEPTH_TEST", "BLEND", "CULL_FACE", "SCISSOR_TEST", "STENCIL_TEST", "POLYGON_OFFSET_FILL", "RASTERIZER_DISCARD", "SAMPLE_ALPHA_TO_COVERAGE"];
      var enabled = {};
      for (var n = 0; n < names.length; n++) { var c = gl[names[n]]; if (c !== undefined) enabled[names[n]] = gl.isEnabled(c); }
      var params = {};
      var pnames = ["DEPTH_FUNC", "DEPTH_WRITEMASK", "CULL_FACE_MODE", "FRONT_FACE", "BLEND_SRC_RGB", "BLEND_DST_RGB", "BLEND_SRC_ALPHA", "BLEND_DST_ALPHA", "BLEND_EQUATION_RGB", "BLEND_EQUATION_ALPHA", "COLOR_WRITEMASK", "LINE_WIDTH", "VIEWPORT", "SCISSOR_BOX", "POLYGON_OFFSET_FACTOR", "POLYGON_OFFSET_UNITS", "DEPTH_CLEAR_VALUE", "COLOR_CLEAR_VALUE"];
      for (var p = 0; p < pnames.length; p++) { var pc = gl[pnames[p]]; if (pc !== undefined) { try { params[pnames[p]] = gl.getParameter(pc); } catch (e) {} } }
      glSaved = { prevFbo: prevFbo, prevVao: prevVao, prevProg: prevProg, prevArrayBuf: prevArrayBuf, prevElemBuf: prevElemBuf, prevActiveTex: prevActiveTex, prevTex2d: prevTex2d, enabled: enabled, params: params };
      // Start the mod in a clean isolated state: scratch VAO (protects the game VAO from
      // vertexAttribPointer), main FBO (render_world/overlay), depth test on like the world.
      if (!glScratchVao) glScratchVao = gl.createVertexArray();
      gl.bindVertexArray(glScratchVao);
      bindMain();
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.CULL_FACE);
      gl.enable(gl.DEPTH_TEST);
      if (glMain && glMain.depthFunc) gl.depthFunc(glMain.depthFunc);
      gl.depthMask(true);
      gl.colorMask(true, true, true, true);
    },
    end: function () {
      var gl = rawGl();
      if (!gl || !glSaved) return;
      var s = glSaved; glSaved = null;
      try {
        gl.bindFramebuffer(gl.FRAMEBUFFER, s.prevFbo);
        gl.bindVertexArray(s.prevVao);
        gl.useProgram(s.prevProg);
        gl.bindBuffer(gl.ARRAY_BUFFER, s.prevArrayBuf);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, s.prevElemBuf);
        var units = s.prevTex2d.length;
        for (var u = 0; u < units; u++) { gl.activeTexture(gl.TEXTURE0 + u); gl.bindTexture(gl.TEXTURE_2D, s.prevTex2d[u]); }
        gl.activeTexture(s.prevActiveTex);
        for (var n in s.enabled) { var c = gl[n]; if (s.enabled[n]) gl.enable(c); else gl.disable(c); }
        var pp = s.params;
        if (pp.DEPTH_FUNC !== undefined) gl.depthFunc(pp.DEPTH_FUNC);
        if (pp.DEPTH_WRITEMASK !== undefined) gl.depthMask(pp.DEPTH_WRITEMASK);
        if (pp.CULL_FACE_MODE !== undefined) gl.cullFace(pp.CULL_FACE_MODE);
        if (pp.FRONT_FACE !== undefined) gl.frontFace(pp.FRONT_FACE);
        if (pp.BLEND_SRC_RGB !== undefined) gl.blendFuncSeparate(pp.BLEND_SRC_RGB, pp.BLEND_DST_RGB, pp.BLEND_SRC_ALPHA, pp.BLEND_DST_ALPHA);
        if (pp.BLEND_EQUATION_RGB !== undefined) gl.blendEquationSeparate(pp.BLEND_EQUATION_RGB, pp.BLEND_EQUATION_ALPHA);
        if (pp.COLOR_WRITEMASK !== undefined) gl.colorMask(!!pp.COLOR_WRITEMASK[0], !!pp.COLOR_WRITEMASK[1], !!pp.COLOR_WRITEMASK[2], !!pp.COLOR_WRITEMASK[3]);
        if (pp.LINE_WIDTH !== undefined) gl.lineWidth(pp.LINE_WIDTH);
        if (pp.VIEWPORT !== undefined) gl.viewport(pp.VIEWPORT[0], pp.VIEWPORT[1], pp.VIEWPORT[2], pp.VIEWPORT[3]);
        if (pp.SCISSOR_BOX !== undefined) gl.scissor(pp.SCISSOR_BOX[0], pp.SCISSOR_BOX[1], pp.SCISSOR_BOX[2], pp.SCISSOR_BOX[3]);
        if (pp.POLYGON_OFFSET_FACTOR !== undefined) gl.polygonOffset(pp.POLYGON_OFFSET_FACTOR, pp.POLYGON_OFFSET_UNITS);
        if (pp.DEPTH_CLEAR_VALUE !== undefined) gl.clearDepth(pp.DEPTH_CLEAR_VALUE);
        if (pp.COLOR_CLEAR_VALUE !== undefined) gl.clearColor(pp.COLOR_CLEAR_VALUE[0], pp.COLOR_CLEAR_VALUE[1], pp.COLOR_CLEAR_VALUE[2], pp.COLOR_CLEAR_VALUE[3]);
        // drain mod errors
        var guard = 0; while (gl.getError() !== 0 && guard++ < 64) {}
        if (G.__eaglerZeusGlInvalidate) { try { G.__eaglerZeusGlInvalidate(); } catch (e) {} }
      } catch (e) {}
    },
    releaseAll: function () {
      var gl = rawGl();
      if (!gl) { glObjects = {}; return; }
      try {
        for (var id in glObjects) {
          var o = glObjects[id];
          try {
            if (o instanceof WebGLBuffer) gl.deleteBuffer(o);
            else if (o instanceof WebGLTexture) gl.deleteTexture(o);
            else if (o instanceof WebGLProgram) gl.deleteProgram(o);
            else if (o instanceof WebGLShader) gl.deleteShader(o);
            else if (o instanceof WebGLFramebuffer) gl.deleteFramebuffer(o);
            else if (o instanceof WebGLRenderbuffer) gl.deleteRenderbuffer(o);
            else if (o instanceof WebGLVertexArrayObject) gl.deleteVertexArray(o);
            else if (typeof WebGLSampler !== "undefined" && o instanceof WebGLSampler) gl.deleteSampler(o);
          } catch (e) {}
        }
      } catch (e) {}
      glObjects = {};
      try { if (glMainFbo) { gl.deleteFramebuffer(glMainFbo); glMainFbo = null; } } catch (e) {}
      try { if (glScratchVao) { gl.deleteVertexArray(glScratchVao); glScratchVao = null; } } catch (e) {}
    },
    constLookup: function (name) { return GL_CONST[name]; }
  };
  function bindMain() {
    var gl = rawGl();
    if (!gl || !glMain) return;
    if (!glMainFbo) {
      glMainFbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, glMainFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, glMain.color, 0);
      if (glMain.depth) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, glMain.depth, 0);
      gl.viewport(0, 0, glMain.width, glMain.height);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, glMainFbo);
      gl.viewport(0, 0, glMain.width, glMain.height);
    }
  }
  var glErrorCount = 0;
  function jsProgram(vs, fs) {
    var gl = rawGl();
    try {
      var v = gl.createShader(gl.VERTEX_SHADER); gl.shaderSource(v, vs); gl.compileShader(v);
      if (!gl.getShaderParameter(v, gl.COMPILE_STATUS)) { glErrorCount++; return { err: "vertex shader: " + gl.getShaderInfoLog(v) }; }
      var f = gl.createShader(gl.FRAGMENT_SHADER); gl.shaderSource(f, fs); gl.compileShader(f);
      if (!gl.getShaderParameter(f, gl.COMPILE_STATUS)) { glErrorCount++; return { err: "fragment shader: " + gl.getShaderInfoLog(f) }; }
      var p = gl.createProgram(); gl.attachShader(p, v); gl.attachShader(p, f); gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) { glErrorCount++; return { err: "link: " + gl.getProgramInfoLog(p) }; }
      return glHandle(p);
    } catch (e) { glErrorCount++; return { err: String(e && e.message || e) }; }
  }
  rt.gl.program = function (vs, fs) { var r = jsProgram(vs, fs); if (r && typeof r === "object") rt.gl._lastErr = r.err; return (typeof r === "number") ? r : 0; };
  rt.gl.lastError = function () { return rt.gl._lastErr || null; };

  // ---------------------------------------------------------------- file picker + download
  rt.files = {
    _cb: null,
    gestureOk: function () { return Date.now() - mic.lastGesture < 4000; },
    open: function (accept, multiple, maxSize) {
      return new Promise(function (resolve) {
        try {
          var inp = document.createElement("input");
          inp.type = "file"; inp.style.display = "none";
          if (accept) inp.accept = String(accept);
          inp.multiple = !!multiple;
          inp.onchange = function () {
            var list = inp.files ? Array.prototype.slice.call(inp.files) : [];
            if (!list.length) { resolve([]); return; }
            var out = [], pending = list.length;
            list.forEach(function (f) {
              if (f.size > maxSize) { pending = -999; resolve({ err: "file is too big (" + f.size + " bytes)" }); return; }
              var r = new FileReader();
              r.onload = function () {
                if (pending < 0) return;
                out.push({ name: f.name, size: f.size, type: f.type || "", data: new Uint8Array(r.result) });
                if (--pending === 0) resolve(out);
              };
              r.onerror = function () { if (pending < 0) return; pending = -999; resolve({ err: "could not read " + f.name }); };
              r.readAsArrayBuffer(f);
            });
          };
          document.body.appendChild(inp);
          inp.click();
          setTimeout(function () { try { inp.remove(); } catch (e) {} }, 60000);
        } catch (e) { resolve({ err: String(e && e.message || e) }); }
      });
    },
    save: function (name, bytes, type) {
      try {
        var blob = new Blob([bytes], { type: type || "application/octet-stream" });
        var a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = name;
        document.body.appendChild(a);
        a.click();
        setTimeout(function () { try { URL.revokeObjectURL(a.href); a.remove(); } catch (e) {} }, 5000);
        return true;
      } catch (e) { return false; }
    }
  };

  // ---------------------------------------------------------------- WebAssembly mods
  var wasmMods = {}; // modId -> { inst, memory, alloc, invoke, host, keep, pendingRet, args }
  function capMemory(bytes) {
    // Rewrite the memory section so the module's memory can never grow past 256 MB (4096 pages).
    try {
      var u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      if (!(u8[0] === 0 && u8[1] === 0x61 && u8[2] === 0x73 && u8[3] === 0x6d)) return null;
      var pos = 8, out = [], changed = false;
      out.push(u8.subarray(0, 8));
      function readU32() {
        var r = 0, sh = 0, b;
        do { b = u8[pos++]; r |= (b & 0x7f) << sh; sh += 7; } while (b & 0x80);
        return r >>> 0;
      }
      function wU32(arr, v) { do { var b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; arr.push(b); } while (v); }
      while (pos < u8.length) {
        var id = u8[pos++];
        var size = readU32();
        var start = pos;
        var end = pos + size;
        if (id === 5) {
          var sec = []; var count = readU32(); wU32(sec, count);
          for (var i = 0; i < count; i++) {
            var flags = u8[pos++];
            var min = readU32();
            var max = (flags & 1) ? readU32() : 65536;
            var cap = 4096;
            if (min > cap) return { err: "ran out of memory (mods can use up to 256 MB)" };
            var nmax = Math.min(max, cap);
            if (flags === 0 || max > cap) {
              sec.push(1); wU32(sec, min); wU32(sec, nmax); changed = true;
            } else {
              sec.push(flags); wU32(sec, min); wU32(sec, nmax);
            }
          }
          out.push(new Uint8Array([5])); var sz = []; wU32(sz, sec.length); out.push(new Uint8Array(sz)); out.push(new Uint8Array(sec));
          pos = end;
        } else {
          out.push(new Uint8Array([id])); var sz2 = []; wU32(sz2, size); out.push(new Uint8Array(sz2)); out.push(u8.subarray(start, end));
          pos = end;
        }
      }
      var total = 0; for (var k = 0; k < out.length; k++) total += out[k].length;
      var res = new Uint8Array(total), o = 0;
      for (var j = 0; j < out.length; j++) { res.set(out[j], o); o += out[j].length; }
      return { bytes: changed ? res : u8 };
    } catch (e) { return { err: String(e && e.message || e) }; }
  }
  var WASM_ZEUS_IMPORTS = ["get","set","call","invoke","len","snapshot","result","keep","release","ret","log"];
  var WASI_OK = ["fd_write","fd_read","fd_fdstat_get","fd_filestat_get","fd_seek","fd_close","fd_prestat_get","fd_prestat_dir_name","args_sizes_get","args_get","environ_sizes_get","environ_get","clock_time_get","clock_res_get","random_get","poll_oneoff","sched_yield","proc_exit"];
  rt.wasm = {
    registerHost: function (modId, hostFn, keepFn) {
      wasmMods[modId] = { host: hostFn, keep: keepFn ? function (h) { return keepFn(h) | 0; } : null, inst: null };
    },
    load: function (modId, bytesIn, modName) {
      var rec = wasmMods[modId] || (wasmMods[modId] = {});
      try {
        var bytes = bytesIn instanceof Uint8Array ? bytesIn : new Uint8Array(bytesIn);
        if (bytes.length > 8 * 1024 * 1024) return { ok: false, err: "the WebAssembly module is " + Math.ceil(bytes.length / 1024) + " KB; the limit is 8 MB" };
        var capped = capMemory(bytes);
        if (capped && capped.err) return { ok: false, err: capped.err };
        var modBytes = capped && capped.bytes ? capped.bytes : bytes;
        var wasmModule;
        try { wasmModule = new WebAssembly.Module(modBytes); }
        catch (ce) {
          var m = String(ce && ce.message || ce);
          if (/atomic|shared/i.test(m)) return { ok: false, err: "WebAssembly threads (atomics) are not supported" };
          if (/\bgc\b|struct|array|rec type/i.test(m)) return { ok: false, err: "WebAssembly GC is not supported" };
          return { ok: false, err: "the WebAssembly module could not be compiled: " + m };
        }
        var imports = WebAssembly.Module.imports(wasmModule);
        var allowedZeus = {}; for (var zi = 0; zi < WASM_ZEUS_IMPORTS.length; zi++) allowedZeus[WASM_ZEUS_IMPORTS[zi]] = true;
        var allowedWasi = {}; for (var wi = 0; wi < WASI_OK.length; wi++) allowedWasi[WASI_OK[wi]] = true;
        var wasiIn = [], zeusIn = [];
        for (var ii = 0; ii < imports.length; ii++) {
          var im = imports[ii];
          if (im.module === "zeus") {
            if (!allowedZeus[im.name]) return { ok: false, err: "the module imports zeus." + im.name + ", which Zeus does not provide" };
            zeusIn.push(im.name);
          } else if (im.module === "wasi_snapshot_preview1" || im.module === "wasi_unstable") {
            if (!allowedWasi[im.name]) continue; // provided as ENOSYS stub
            wasiIn.push(im.name);
          } else {
            return { ok: false, err: "the module imports " + im.module + "." + im.name + ", which Zeus does not provide" };
          }
        }
        var exportsList = WebAssembly.Module.exports(wasmModule);
        var ex = {}; for (var ei = 0; ei < exportsList.length; ei++) ex[exportsList[ei].name] = exportsList[ei].kind;
        if (ex["memory"] !== "memory") return { ok: false, err: "the module must define and export its memory as \"memory\"" };
        if (exportsList.some(function (e) { return e.kind === "memory" && e.name !== "memory"; })) return { ok: false, err: "the module must define and export its memory as \"memory\"" };
        if (ex["zeus_init"] !== "function") return { ok: false, err: "the module must export a function \"zeus_init\"" };
        if (ex["zeus_alloc"] !== "function") return { ok: false, err: "the module must export a function \"zeus_alloc\"" };
        var host = rec.host;
        function mem() { return new Uint8Array(rec.inst.exports.memory.buffer); }
        function readBytes(ptr, len) { var m = mem(); return m.slice(ptr >>> 0, (ptr >>> 0) + (len >>> 0)); }
        function callHost(op, payload) {
          if (!host) return new Uint8Array([1, 1, 0, 0, 0]);
          var r = host(op, payload);
          return (r instanceof Uint8Array) ? r : new Uint8Array(r || []);
        }
        function shortBytes(res) {
          var out = new Uint8Array(res ? res.length : 0);
          if (res) out.set(res, 0);
          return out;
        }
        var zimports = {
          get: function (obj, key, keyLen) {
            var keyB = readBytes(key, keyLen);
            var payload = new Uint8Array(8 + keyB.length);
            var dv = new DataView(payload.buffer); dv.setInt32(0, obj | 0, true); payload.set(keyB, 4);
            var res = callHost("get", payload);
            rec.lastResult = res;
            return res.length;
          },
          set: function (obj, kv, kvLen) {
            var kvB = readBytes(kv, kvLen);
            var payload = new Uint8Array(4 + kvB.length);
            new DataView(payload.buffer).setInt32(0, obj | 0, true); payload.set(kvB, 4);
            var res = callHost("set", payload);
            rec.lastResult = res;
            return res.length;
          },
          call: function (fn, args, argsLen) {
            var argsB = readBytes(args, argsLen);
            var payload = new Uint8Array(8 + argsB.length);
            var dv = new DataView(payload.buffer); dv.setInt32(0, fn | 0, true); dv.setUint32(4, argsB.length, true); payload.set(argsB, 8);
            var res = callHost("call", payload);
            rec.lastResult = res;
            return res.length;
          },
          invoke: function (obj, name, nameLen, args, argsLen) {
            var nameB = readBytes(name, nameLen), argsB = readBytes(args, argsLen);
            var payload = new Uint8Array(8 + nameB.length + argsB.length);
            var dv = new DataView(payload.buffer); dv.setInt32(0, obj | 0, true); dv.setUint32(4, nameB.length, true);
            payload.set(nameB, 8); payload.set(argsB, 8 + nameB.length);
            var res = callHost("invoke", payload);
            rec.lastResult = res;
            return res.length;
          },
          len: function (obj) {
            var payload = new Uint8Array(4); new DataView(payload.buffer).setInt32(0, obj | 0, true);
            var res = callHost("len", payload);
            rec.lastResult = res;
            return res.length;
          },
          snapshot: function (obj) {
            var payload = new Uint8Array(4); new DataView(payload.buffer).setInt32(0, obj | 0, true);
            var res = callHost("snapshot", payload);
            rec.lastResult = res;
            return res.length;
          },
          result: function (dst) {
            var r = rec.lastResult || new Uint8Array(0);
            var m = mem();
            m.set(r, dst >>> 0);
          },
          keep: function (h) { try { return rec.keep ? rec.keep(h | 0) : 0; } catch (e) { return 0; } },
          release: function (h) { try { var p = new Uint8Array(4); new DataView(p.buffer).setInt32(0, h | 0, true); callHost("release", p); } catch (e) {} },
          ret: function (vals, len) { rec.pendingRet = readBytes(vals, len); },
          log: function (level, text, len) {
            var b = readBytes(text, len);
            var payload = new Uint8Array(4 + b.length);
            new DataView(payload.buffer).setInt32(0, level | 0, true); payload.set(b, 4);
            try { callHost("log", payload); } catch (e) {}
          }
        };
        // WASI
        var wasiLines = { 1: [], 2: [] };
        function wasiLog(fd, bytes) {
          var s = new TextDecoder().decode(bytes);
          var buf = wasiLines[fd] || (wasiLines[fd] = []);
          var parts = s.split("\n");
          for (var i = 0; i < parts.length - 1; i++) {
            var line = buf.join("") + parts[i]; buf.length = 0;
            var lb = new TextEncoder().encode(line);
            var payload = new Uint8Array(4 + lb.length);
            new DataView(payload.buffer).setInt32(0, fd === 2 ? 2 : 0, true); payload.set(lb, 4);
            if (host) try { host("log", payload); } catch (e) {}
          }
          if (parts[parts.length - 1]) buf.push(parts[parts.length - 1]);
        }
        var wasi = {
          fd_write: function (fd, iovs, iovsLen, nwritten) {
            try {
              var m = mem(), dv = new DataView(rec.inst.exports.memory.buffer);
              var total = 0, chunks = [];
              for (var i = 0; i < iovsLen; i++) {
                var base = dv.getUint32((iovs + i * 8) >>> 0, true);
                var len = dv.getUint32((iovs + i * 8 + 4) >>> 0, true);
                var chunk = m.slice(base, base + len);
                chunks.push(chunk); total += len;
              }
              var all = new Uint8Array(total), o = 0;
              for (var c = 0; c < chunks.length; c++) { all.set(chunks[c], o); o += chunks[c].length; }
              if (fd === 1 || fd === 2) wasiLog(fd, all);
              dv.setUint32(nwritten >>> 0, total, true);
              return 0;
            } catch (e) { return 21; }
          },
          fd_read: function (fd, iovs, iovsLen, nread) {
            try { new DataView(rec.inst.exports.memory.buffer).setUint32(nread >>> 0, 0, true); return 0; } catch (e) { return 21; }
          },
          fd_fdstat_get: function (fd, buf) {
            try {
              var dv = new DataView(rec.inst.exports.memory.buffer);
              for (var i = 0; i < 24; i++) dv.setUint8((buf + i) >>> 0, 0);
              dv.setUint8((buf + 0) >>> 0, 2); // character_device
              dv.setUint16((buf + 2) >>> 0, 0, true); // fdflags
              dv.setBigUint64((buf + 8) >>> 0, 0xFFFFFFFFFFFFFFFFn, true);
              dv.setBigUint64((buf + 16) >>> 0, 0xFFFFFFFFFFFFFFFFn, true);
              return 0;
            } catch (e) { return 21; }
          },
          fd_filestat_get: function (fd, buf) {
            try {
              var dv = new DataView(rec.inst.exports.memory.buffer);
              for (var i = 0; i < 64; i++) dv.setUint8((buf + i) >>> 0, 0);
              dv.setUint8((buf + 16) >>> 0, 2);
              return 0;
            } catch (e) { return 21; }
          },
          fd_seek: function () { return 70; },
          fd_close: function () { return 8; },
          fd_prestat_get: function () { return 8; },
          fd_prestat_dir_name: function () { return 8; },
          args_sizes_get: function (argc, bufSize) {
            try { var dv = new DataView(rec.inst.exports.memory.buffer); var id = String(modName || modId); dv.setUint32(argc >>> 0, 1, true); dv.setUint32(bufSize >>> 0, id.length + 1, true); return 0; } catch (e) { return 21; }
          },
          args_get: function (argv, buf) {
            try {
              var dv = new DataView(rec.inst.exports.memory.buffer), m = mem();
              var id = new TextEncoder().encode(String(modName || modId));
              dv.setUint32(argv >>> 0, buf >>> 0, true);
              m.set(id, buf >>> 0); m[(buf >>> 0) + id.length] = 0;
              return 0;
            } catch (e) { return 21; }
          },
          environ_sizes_get: function (argc, bufSize) { try { var dv = new DataView(rec.inst.exports.memory.buffer); dv.setUint32(argc >>> 0, 0, true); dv.setUint32(bufSize >>> 0, 0, true); return 0; } catch (e) { return 21; } },
          environ_get: function () { return 0; },
          clock_time_get: function (id, precision, out) {
            try {
              var ns = BigInt(Date.now()) * 1000000n;
              new DataView(rec.inst.exports.memory.buffer).setBigUint64(out >>> 0, ns, true);
              return 0;
            } catch (e) { return 21; }
          },
          clock_res_get: function (id, out) { try { new DataView(rec.inst.exports.memory.buffer).setBigUint64(out >>> 0, 1000000n, true); return 0; } catch (e) { return 21; } },
          random_get: function (buf, len) {
            try {
              if (len > 1024 * 1024) return 29;
              var m = mem(); var arr = m.subarray(buf >>> 0, (buf >>> 0) + (len >>> 0));
              if (G.crypto && G.crypto.getRandomValues) {
                for (var i = 0; i < arr.length; i += 65536) G.crypto.getRandomValues(arr.subarray(i, Math.min(arr.length, i + 65536)));
              } else for (var j = 0; j < arr.length; j++) arr[j] = (Math.random() * 256) | 0;
              return 0;
            } catch (e) { return 21; }
          },
          poll_oneoff: function (inPtr, outPtr, nsubs, nevents) { try { new DataView(rec.inst.exports.memory.buffer).setUint32(nevents >>> 0, 0, true); return 0; } catch (e) { return 21; } },
          sched_yield: function () { return 0; },
          proc_exit: function (code) { throw { __zeusExit: true, code: code | 0 }; }
        };
        var wasiProxy = new Proxy(wasi, { get: function (t, k) { if (k in t) return t[k]; return function () { return 52; }; } });
        var importObj = { zeus: zimports };
        var wasiName = null;
        for (var iw = 0; iw < imports.length; iw++) if (imports[iw].module === "wasi_snapshot_preview1") { wasiName = "wasi_snapshot_preview1"; break; }
        if (!wasiName) for (var iw2 = 0; iw2 < imports.length; iw2++) if (imports[iw2].module === "wasi_unstable") { wasiName = "wasi_unstable"; break; }
        importObj["wasi_snapshot_preview1"] = wasiProxy;
        importObj["wasi_unstable"] = wasiProxy;
        var inst;
        try { inst = new WebAssembly.Instance(wasmModule, importObj); }
        catch (ie) { return { ok: false, err: "the WebAssembly module could not be started: " + String(ie && ie.message || ie) }; }
        rec.inst = inst;
        rec.exports = inst.exports;
        try {
          if (rec.exports.memory.buffer.byteLength > 256 * 1024 * 1024) return { ok: false, err: "ran out of memory (mods can use up to 256 MB)" };
          if (typeof rec.exports._initialize === "function") rec.exports._initialize();
          rec.exports.zeus_init();
        } catch (e) {
          if (e && e.__zeusExit) return { ok: true, exited: true };
          return { ok: false, err: "zeus_init failed: " + String(e && e.message || e) };
        }
        return { ok: true, err: null };
      } catch (e) {
        return { ok: false, err: String(e && e.message || e) };
      }
    },
    invokeCallback: function (modId, cbId, argsBytes) {
      var rec = wasmMods[modId];
      if (!rec || !rec.exports) return new Uint8Array([1, 0, 0, 0, 0]);
      try {
        var ex = rec.exports;
        var args = argsBytes instanceof Uint8Array ? argsBytes : new Uint8Array(argsBytes || []);
        var ptr = ex.zeus_alloc(args.length >>> 0) >>> 0;
        var m = new Uint8Array(ex.memory.buffer);
        m.set(args, ptr);
        rec.pendingRet = null;
        var rc = 0;
        try { rc = ex.zeus_invoke(cbId | 0, ptr, args.length) | 0; }
        catch (e) {
          if (e && e.__zeusExit) return new Uint8Array([1, 0, 0, 0, 0]);
          var msg = new TextEncoder().encode(String(e && e.message || e));
          var out = new Uint8Array(5 + msg.length);
          out[0] = 1; new DataView(out.buffer).setUint32(1, msg.length, true); out.set(msg, 5);
          return out;
        }
        var ret = rec.pendingRet || new Uint8Array(0);
        if (rc !== 0) {
          // error: ret holds one string message (encoded list) - pass through as error payload
          var out2 = new Uint8Array(1 + ret.length);
          out2[0] = 1; out2.set(ret, 1);
          return out2;
        }
        var out3 = new Uint8Array(1 + ret.length);
        out3[0] = 0; out3.set(ret, 1);
        return out3;
      } catch (e) {
        var msg2 = new TextEncoder().encode(String(e && e.message || e));
        var o = new Uint8Array(5 + msg2.length); o[0] = 1; new DataView(o.buffer).setUint32(1, msg2.length, true); o.set(msg2, 5);
        return o;
      }
    },
    unload: function (modId) { try { delete wasmMods[modId]; } catch (e) {} },
    any: function (modId) { var r = wasmMods[modId]; return !!(r && r.exports); }
  };
  // fix: invokeCallback error payload must be a list: status byte then encoded list (u32 count + string value)
})();
