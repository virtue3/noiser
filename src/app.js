/* Noiser UI. Runs on the main thread; all audio work happens in two workers
   (one for the whole-file pass, one for audition previews). */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var workerUrl = URL.createObjectURL(new Blob([$('worker-src').textContent], { type: 'text/javascript' }));
  var css = getComputedStyle(document.documentElement);
  var color = function (name) { return css.getPropertyValue(name).trim(); };
  var COL = { wave: color('--wave'), rms: color('--wave-rms'), click: color('--click'), line: color('--line'), text: color('--text'), faint: color('--faint'), accent: color('--accent') };

  var S = {
    file: null, info: null, token: 0, job: 0,
    settings: { sensitivity: 5, maxClickMs: 3 },
    nBins: 0, peak: null, rms: null, clickCount: null,
    framesDone: 0, clicks: 0, done: false, stats: null, outUrl: null,
    mode: 'clean', hoverX: -1, dirty: true, onDone: null, onPreview: null
  };
  var passWorker = null, previewWorker = null;

  // ---- formatting ----------------------------------------------------------------
  function fmtTime(sec) {
    sec = Math.max(0, Math.floor(sec));
    var h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
    return (h ? h + ':' + (m < 10 ? '0' : '') : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }
  function fmtInt(n) { return Math.round(n).toLocaleString('en-US'); }
  function describe(info) {
    var rate = (info.sampleRate / 1000).toFixed(info.sampleRate % 1000 === 0 ? 0 : 1) + ' kHz';
    var ch = info.channels === 1 ? 'mono' : info.channels === 2 ? 'stereo' : info.channels + ' channels';
    return [info.container.toUpperCase(), info.bits + '-bit' + (info.kind === 'float' ? ' float' : ''), rate, ch, fmtTime(info.frames / info.sampleRate)].join(' · ');
  }
  function outputName(name) {
    var dot = name.lastIndexOf('.');
    return dot > 0 ? name.slice(0, dot) + ' (declicked)' + name.slice(dot) : name + ' (declicked)';
  }

  // ---- file loading ------------------------------------------------------------------
  function showError(el, msg) { el.textContent = msg; el.hidden = !msg; }

  function makeWorkers() {
    if (passWorker) passWorker.terminate();
    if (previewWorker) previewWorker.terminate();
    passWorker = new Worker(workerUrl);
    previewWorker = new Worker(workerUrl);
    passWorker.onmessage = onPassMessage;
    previewWorker.onmessage = onPreviewMessage;
    passWorker.onerror = previewWorker.onerror = function (e) {
      showError(S.info ? $('workError') : $('error'), 'Something went wrong while processing: ' + (e.message || 'worker failed'));
    };
  }

  function openFile(file) {
    if (!file) return;
    pause();
    S.token++;
    S.pendingFile = file;
    showError($('error'), ''); showError($('workError'), '');
    makeWorkers();
    passWorker.postMessage({ type: 'open', file: file, token: S.token });
    previewWorker.postMessage({ type: 'open', file: file, token: S.token });
  }

  function onOpened(info) {
    S.file = S.pendingFile; S.info = info;
    S.nBins = Math.min(2400, info.frames);
    S.peak = new Float32Array(S.nBins); S.rms = new Float32Array(S.nBins); S.clickCount = new Float32Array(S.nBins);
    player.pos = 0;
    $('fileName').textContent = S.file.name || 'Recording';
    $('fileMeta').textContent = describe(info);
    $('tTotal').textContent = fmtTime(info.frames / info.sampleRate);
    $('intro').hidden = true; $('work').hidden = false;
    startPass();
  }

  function startPass() {
    if (!S.info) return;
    S.job++; S.done = false; S.framesDone = 0; S.clicks = 0; S.stats = null;
    S.clickCount.fill(0);
    if (S.outUrl) { URL.revokeObjectURL(S.outUrl); S.outUrl = null; }
    passWorker.postMessage({ type: 'process', job: S.job, settings: { sensitivity: S.settings.sensitivity, maxClickMs: S.settings.maxClickMs } });
    updateStatus(); S.dirty = true;
  }

  function onPassMessage(ev) {
    var m = ev.data;
    if (m.type === 'opened') { if (m.token === S.token) onOpened(m.info); return; }
    if (m.type === 'error') {
      if (m.during === 'open') {
        if (m.token !== S.token) return;
        if (S.info) showError($('workError'), m.message); else showError($('error'), m.message);
      } else showError($('workError'), m.message);
      return;
    }
    if (m.job !== S.job) return;
    if (m.type === 'progress') {
      S.peak.set(m.peak, m.binStart); S.rms.set(m.rms, m.binStart);
      var frames = S.info.frames, nBins = S.nBins, c = m.clicks;
      for (var i = 0; i < c.length; i += 3) {
        var b = Math.min(nBins - 1, Math.floor(c[i] * nBins / frames));
        S.clickCount[b]++;
      }
      S.clicks += c.length / 3;
      S.framesDone = m.framesDone;
      updateStatus(); S.dirty = true;
    } else if (m.type === 'done') {
      S.done = true; S.stats = m.stats; S.clicks = m.stats.clicks; S.framesDone = S.info.frames;
      S.outUrl = URL.createObjectURL(m.blob);
      S.outBlob = m.blob;
      updateStatus(); S.dirty = true;
      if (S.onDone) S.onDone(m);
    }
  }

  function updateStatus() {
    var dl = $('download');
    if (!S.done) {
      var pct = S.info ? Math.floor(100 * S.framesDone / S.info.frames) : 0;
      $('headline').textContent = 'Analysing… ' + pct + '%';
      $('sub').textContent = S.clicks ? fmtInt(S.clicks) + (S.clicks === 1 ? ' click' : ' clicks') + ' found so far' : 'Listening works while this runs.';
      $('bar').hidden = false; $('barFill').style.width = pct + '%';
      dl.setAttribute('aria-disabled', 'true'); dl.removeAttribute('download'); dl.href = '#';
      return;
    }
    var st = S.stats;
    $('bar').hidden = true;
    if (!st.clicks) {
      $('headline').textContent = 'No clicks found';
      $('sub').textContent = 'If you can still hear some, raise the sensitivity.';
    } else {
      $('headline').textContent = fmtInt(st.clicks) + (st.clicks === 1 ? ' click repaired' : ' clicks repaired');
      var frac = 100 * st.samplesChanged / (st.frames * st.channels);
      var sub = (frac < 0.01 ? frac.toFixed(4) : frac.toFixed(2)) + '% of the audio changed. Everything else is bit-for-bit the original.';
      if (st.rejected) sub += ' ' + fmtInt(st.rejected) + ' longer ' + (st.rejected === 1 ? 'event' : 'events') + ' left alone.';
      $('sub').textContent = sub;
    }
    dl.setAttribute('aria-disabled', st.clicks ? 'false' : 'true');
    if (st.clicks) { dl.href = S.outUrl; dl.download = outputName(S.file.name || 'recording.wav'); }
  }

  // ---- waveform ----------------------------------------------------------------------
  var canvas = $('wave'), g = canvas.getContext('2d');
  var LANE = 36, GAP = 8;

  function draw() {
    var dpr = window.devicePixelRatio || 1;
    var W = canvas.clientWidth, H = canvas.clientHeight;
    if (!W || !H) return;
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) { canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    if (!S.info) return;
    var nBins = S.nBins, waveH = H - LANE - GAP, mid = waveH / 2, x, b;
    g.fillStyle = COL.line;
    g.fillRect(0, mid, W, 1);
    g.fillRect(0, H - 1, W, 1);
    var peaks = new Float32Array(W), rmss = new Float32Array(W), clicks = new Float32Array(W), maxClicks = 4;
    for (x = 0; x < W; x++) {
      var b0 = Math.floor(x * nBins / W), b1 = Math.max(b0 + 1, Math.floor((x + 1) * nBins / W));
      var p = 0, r = 0, c = 0;
      for (b = b0; b < b1 && b < nBins; b++) { if (S.peak[b] > p) p = S.peak[b]; if (S.rms[b] > r) r = S.rms[b]; c += S.clickCount[b]; }
      peaks[x] = p; rmss[x] = r; clicks[x] = c;
      if (c > maxClicks) maxClicks = c;
    }
    // A gentle power curve keeps quiet passages visible.
    g.fillStyle = COL.wave; g.globalAlpha = 0.55;
    for (x = 0; x < W; x++) { var hp = Math.pow(Math.min(1, peaks[x]), 0.6) * (mid - 2); if (hp > 0) g.fillRect(x, mid - hp, 1, 2 * hp + 1); }
    g.fillStyle = COL.rms; g.globalAlpha = 0.9;
    for (x = 0; x < W; x++) { var hr = Math.pow(Math.min(1, rmss[x]), 0.6) * (mid - 2); if (hr > 0) g.fillRect(x, mid - hr, 1, 2 * hr + 1); }
    g.globalAlpha = 1; g.fillStyle = COL.click;
    for (x = 0; x < W; x++) {
      if (!(clicks[x] > 0)) continue;
      // Height shows how many clicks fall in this column: the rough patches stand out.
      var hc = LANE * (0.2 + 0.8 * Math.sqrt(clicks[x] / maxClicks));
      g.fillRect(x, H - 1 - hc, 1, hc);
    }
    if (!S.done) { // progress edge
      var px = S.framesDone / S.info.frames * W;
      g.fillStyle = COL.accent; g.globalAlpha = 0.5; g.fillRect(px, 0, 1.5, H); g.globalAlpha = 1;
    }
    if (S.hoverX >= 0) { g.fillStyle = COL.faint; g.fillRect(S.hoverX, 0, 1, H); }
    var playX = currentFrame() / S.info.frames * W;
    g.fillStyle = COL.text; g.fillRect(Math.min(W - 1.5, playX), 0, 1.5, H);
  }

  function frameAtX(clientX) {
    var rect = canvas.getBoundingClientRect();
    var t = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return Math.floor(t * (S.info.frames - 1));
  }
  canvas.addEventListener('pointerdown', function (e) {
    if (!S.info) return;
    canvas.setPointerCapture(e.pointerId);
    seek(frameAtX(e.clientX));
  });
  canvas.addEventListener('pointermove', function (e) {
    if (!S.info) return;
    var rect = canvas.getBoundingClientRect();
    S.hoverX = Math.max(0, Math.min(rect.width - 1, e.clientX - rect.left));
    $('hoverTime').textContent = fmtTime(frameAtX(e.clientX) / S.info.sampleRate);
    if (e.buttons & 1) seekSoon(frameAtX(e.clientX));
    S.dirty = true;
  });
  canvas.addEventListener('pointerleave', function () { S.hoverX = -1; $('hoverTime').textContent = ''; S.dirty = true; });
  window.addEventListener('resize', function () { S.dirty = true; });

  // ---- playback ------------------------------------------------------------------------
  // Three synchronised streams (original, cleaned, removed) play at once; the
  // mode buttons just crossfade between them, so A/B switching is seamless.
  var MODES = ['orig', 'clean', 'diff'];
  var player = { ctx: null, gains: null, playing: false, token: 0, startFrame: 0, ctxStart: null, nextFrame: 0, until: 0, sources: [], pending: false, pos: 0, timer: 0 };

  function ensureCtx() {
    if (!player.ctx) {
      var AC = window.AudioContext || window.webkitAudioContext;
      player.ctx = new AC();
      player.gains = {};
      MODES.forEach(function (m) {
        var gn = player.ctx.createGain();
        gn.gain.value = m === S.mode ? 1 : 0;
        gn.connect(player.ctx.destination);
        player.gains[m] = gn;
      });
    }
    if (player.ctx.state === 'suspended') player.ctx.resume();
  }

  function currentFrame() {
    if (!S.info) return 0;
    if (player.playing && player.ctxStart != null) {
      var f = player.startFrame + (player.ctx.currentTime - player.ctxStart) * S.info.sampleRate;
      return Math.max(player.startFrame, Math.min(S.info.frames, f));
    }
    return player.playing ? player.startFrame : player.pos;
  }

  function stopSources() {
    player.sources.forEach(function (s) { try { s.onended = null; s.stop(); s.disconnect(); } catch (e) { /* already stopped */ } });
    player.sources = [];
    clearTimeout(player.timer);
  }

  function play(fromFrame) {
    if (!S.info) return;
    ensureCtx();
    stopSources();
    if (fromFrame >= S.info.frames - 1) fromFrame = 0;
    player.token++; player.playing = true; player.pending = false;
    player.startFrame = fromFrame; player.ctxStart = null; player.nextFrame = fromFrame; player.until = 0;
    requestChunk();
    setPlayIcon();
  }

  function pause() {
    if (!player.playing) return;
    player.pos = currentFrame();
    player.playing = false; player.token++;
    stopSources();
    setPlayIcon(); S.dirty = true;
  }

  function seek(frame) {
    player.pos = frame;
    if (player.playing) play(frame);
    S.dirty = true;
  }
  var seekTimer = 0;
  function seekSoon(frame) {
    player.pos = frame; if (player.playing) { player.startFrame = frame; player.ctxStart = null; stopSources(); }
    clearTimeout(seekTimer);
    seekTimer = setTimeout(function () { if (player.playing) play(frame); }, 120);
    S.dirty = true;
  }

  function requestChunk() {
    if (!player.playing || player.pending || player.nextFrame >= S.info.frames) return;
    var rate = S.info.sampleRate;
    // A short first chunk starts playback quickly; later ones are longer.
    var want = player.nextFrame === player.startFrame ? Math.round(rate * 0.75) : Math.round(rate * 3);
    var n = Math.min(want, S.info.frames - player.nextFrame);
    player.pending = true;
    previewWorker.postMessage({ type: 'preview', id: player.token, start: player.nextFrame, frames: n, settings: { sensitivity: S.settings.sensitivity, maxClickMs: S.settings.maxClickMs } });
  }

  function toBuffer(arrs, rate) {
    var ctx = player.ctx;
    for (var f = 1; ; f *= 2) {
      try {
        var n = Math.ceil(arrs[0].length / f);
        var buf = ctx.createBuffer(arrs.length, n, rate / f);
        for (var c = 0; c < arrs.length; c++) {
          var dst = buf.getChannelData(c), src = arrs[c];
          if (f === 1) dst.set(src);
          else for (var i = 0; i < n; i++) { var acc = 0, k = 0; for (var j = i * f; j < (i + 1) * f && j < src.length; j++, k++) acc += src[j]; dst[i] = acc / k; }
        }
        return buf;
      } catch (e) {
        // Some browsers refuse very high sample rates: audition at half rate.
        if (rate / (f * 2) < 8000) throw e;
      }
    }
  }

  function onPreviewMessage(ev) {
    var m = ev.data;
    if (m.type === 'error') { if (m.during === 'preview') { player.pending = false; showError($('workError'), m.message); pause(); } return; }
    if (m.type !== 'preview') return;
    if (S.onPreview) S.onPreview(m);
    if (m.id !== player.token || !player.playing) return;
    player.pending = false;
    var ctx = player.ctx, rate = S.info.sampleRate;
    var nCh = Math.min(2, m.orig.length), orig = m.orig.slice(0, nCh), clean = m.clean.slice(0, nCh), diff = [];
    for (var c = 0; c < nCh; c++) {
      var d = new Float32Array(orig[c].length), o = orig[c], cl = clean[c];
      for (var i = 0; i < d.length; i++) d[i] = o[i] - cl[i];
      diff.push(d);
    }
    var t = player.ctxStart == null ? ctx.currentTime + 0.06 : player.until;
    if (player.ctxStart == null || t < ctx.currentTime + 0.01) {
      t = ctx.currentTime + 0.06;
      player.ctxStart = t - (m.start - player.startFrame) / rate;
    }
    var sets = { orig: orig, clean: clean, diff: diff };
    MODES.forEach(function (mode) {
      var src = ctx.createBufferSource();
      src.buffer = toBuffer(sets[mode], rate);
      src.connect(player.gains[mode]);
      src.start(t);
      player.sources.push(src);
      src.onended = function () { var k = player.sources.indexOf(src); if (k >= 0) player.sources.splice(k, 1); src.disconnect(); };
    });
    player.until = t + m.frames / rate;
    player.nextFrame = m.start + m.frames;
    var ahead = player.until - ctx.currentTime;
    if (ahead < 5) requestChunk();
    else player.timer = setTimeout(requestChunk, (ahead - 4) * 1000);
  }

  var HINTS = {
    orig: 'The recording as it is.',
    clean: 'With the clicks repaired. This is what the download contains.',
    diff: 'Only what is being taken out. Ticks and pops are right; if you hear notes, voices or drums in here, lower the sensitivity.'
  };
  function setMode(mode) {
    S.mode = mode;
    Array.prototype.forEach.call(document.querySelectorAll('.seg button'), function (b) { b.setAttribute('aria-pressed', b.dataset.mode === mode ? 'true' : 'false'); });
    $('modeHint').textContent = HINTS[mode];
    if (player.ctx) {
      var now = player.ctx.currentTime;
      MODES.forEach(function (m) {
        var p = player.gains[m].gain;
        p.cancelScheduledValues(now); p.setValueAtTime(p.value, now);
        p.linearRampToValueAtTime(m === mode ? 1 : 0, now + 0.015);
      });
    }
  }

  var ICON_PLAY = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z"/></svg>';
  var ICON_PAUSE = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4.2" height="14" rx="1"/><rect x="13.8" y="5" width="4.2" height="14" rx="1"/></svg>';
  function setPlayIcon() {
    $('play').innerHTML = player.playing ? ICON_PAUSE : ICON_PLAY;
    $('play').setAttribute('aria-label', player.playing ? 'Pause' : 'Play');
  }
  function togglePlay() { if (player.playing) pause(); else play(player.pos); }

  // ---- controls --------------------------------------------------------------------------
  var passTimer = 0, replayTimer = 0;
  function settingsChanged() {
    S.settings.sensitivity = parseFloat($('sens').value);
    S.settings.maxClickMs = parseFloat($('maxms').value);
    $('sensOut').textContent = String(S.settings.sensitivity);
    $('maxmsOut').textContent = S.settings.maxClickMs + ' ms';
    if (!S.info) return;
    clearTimeout(replayTimer);
    replayTimer = setTimeout(function () { if (player.playing) play(currentFrame()); }, 150);
    clearTimeout(passTimer);
    passTimer = setTimeout(startPass, 450);
  }
  $('sens').addEventListener('input', settingsChanged);
  $('maxms').addEventListener('input', settingsChanged);
  $('play').addEventListener('click', togglePlay);
  Array.prototype.forEach.call(document.querySelectorAll('.seg button'), function (b) {
    b.addEventListener('click', function () { setMode(b.dataset.mode); });
  });
  $('download').addEventListener('click', function (e) { if ($('download').getAttribute('aria-disabled') === 'true') e.preventDefault(); });

  var drop = $('drop'), input = $('fileInput');
  drop.addEventListener('click', function () { input.click(); });
  drop.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
  $('another').addEventListener('click', function () { input.click(); });
  input.addEventListener('change', function () { if (input.files[0]) openFile(input.files[0]); input.value = ''; });
  var dragDepth = 0;
  window.addEventListener('dragenter', function (e) { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
  window.addEventListener('dragleave', function () { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
  window.addEventListener('dragover', function (e) { e.preventDefault(); });
  window.addEventListener('drop', function (e) {
    e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragging');
    var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) openFile(f);
  });
  window.addEventListener('keydown', function (e) {
    if (!S.info || e.metaKey || e.ctrlKey || e.altKey) return;
    var tag = e.target && e.target.tagName;
    if (e.code === 'Space' && tag !== 'BUTTON' && tag !== 'A') { e.preventDefault(); togglePlay(); }
    else if (e.key === '1') setMode('orig');
    else if (e.key === '2') setMode('clean');
    else if (e.key === '3') setMode('diff');
  });

  // ---- frame loop --------------------------------------------------------------------------
  var lastSec = -1;
  function tick() {
    if (S.info) {
      var f = currentFrame();
      if (player.playing && f >= S.info.frames - 1 && player.nextFrame >= S.info.frames) { pause(); player.pos = 0; f = 0; }
      var sec = Math.floor(f / S.info.sampleRate);
      if (sec !== lastSec) { lastSec = sec; $('tNow').textContent = fmtTime(sec); }
      if (S.dirty || player.playing) { S.dirty = false; draw(); }
    }
    requestAnimationFrame(tick);
  }
  setPlayIcon(); setMode('clean');
  requestAnimationFrame(tick);

  // ---- self-test (open the page with #selftest) -------------------------------------------
  // Exercises the real workers end to end in a browser: builds a clicky WAV,
  // runs it through, and checks that only a few samples changed.
  function selfTest() {
    var out = $('selftest'), fs = 44100, n = fs * 5, nClicks = 0;
    var bytes = new Uint8Array(44 + n * 4), dv = new DataView(bytes.buffer);
    var hdr = 'RIFF....WAVEfmt ';
    for (var i = 0; i < hdr.length; i++) bytes[i] = hdr.charCodeAt(i);
    dv.setUint32(4, 36 + n * 4, true); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 2, true);
    dv.setUint32(24, fs, true); dv.setUint32(28, fs * 4, true); dv.setUint16(32, 4, true); dv.setUint16(34, 16, true);
    bytes.set([100, 97, 116, 97], 36); dv.setUint32(40, n * 4, true);
    var seed = 12345;
    function rnd() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 - 0.5; }
    for (i = 0; i < n; i++) {
      var t = i / fs;
      var v = 0.25 * Math.sin(2 * Math.PI * 220 * t) + 0.15 * Math.sin(2 * Math.PI * 331 * t) + 0.1 * Math.sin(2 * Math.PI * 554 * t) + 0.004 * rnd();
      var l = v, r = v;
      var k = i % 11025;
      if (i > 2000 && k < 4) { var cv = (k % 2 ? -0.4 : 0.4); l += cv; r -= cv * 0.7; if (k === 0) nClicks++; }
      dv.setInt16(44 + i * 4, Math.max(-32768, Math.min(32767, Math.round(l * 32767))), true);
      dv.setInt16(46 + i * 4, Math.max(-32768, Math.min(32767, Math.round(r * 32767))), true);
    }
    var result = { planted: nClicks };
    function finish() {
      result.pass = result.sizeEqual && result.headerEqual && result.clicks >= nClicks && result.clicks <= nClicks + 4 &&
        result.samplesDiffering > 0 && result.samplesDiffering < 400 && result.previewOk === true;
      out.hidden = false; out.textContent = JSON.stringify(result);
      document.title = result.pass ? 'SELFTEST PASS' : 'SELFTEST FAIL';
    }
    S.onDone = function (m) {
      S.onDone = null;
      result.clicks = m.stats.clicks; result.sizeEqual = m.blob.size === bytes.length;
      m.blob.arrayBuffer().then(function (ab) {
        var o = new Uint8Array(ab), diff = 0, headerEqual = true;
        for (var q = 0; q < 44; q++) if (o[q] !== bytes[q]) headerEqual = false;
        for (q = 44; q < o.length; q += 2) if (o[q] !== bytes[q] || o[q + 1] !== bytes[q + 1]) diff++;
        result.headerEqual = headerEqual; result.samplesDiffering = diff;
        result.download = $('download').getAttribute('download');
        S.onPreview = function (p) {
          S.onPreview = null;
          var changed = 0;
          for (var q2 = 0; q2 < p.orig[0].length; q2++) if (p.orig[0][q2] !== p.clean[0][q2]) changed++;
          result.previewOk = p.orig.length === 2 && p.orig[0].length === 44100 && changed > 0 && changed < 200;
          result.previewChanged = changed;
          finish();
        };
        previewWorker.postMessage({ type: 'preview', id: -1, start: 0, frames: 44100, settings: S.settings });
      });
    };
    setTimeout(function () { if (!out.textContent) { result.timeout = true; finish(); } }, 20000);
    openFile(new File([bytes], 'selftest.wav', { type: 'audio/wav' }));
  }
  if (location.hash === '#selftest') selfTest();
})();
