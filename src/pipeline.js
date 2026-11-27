/*
 * Noiser pipeline: streams a file through the declicker in bounded memory.
 *
 * fullPass   - whole file -> cleaned Blob (same container, same bytes, only
 *              repaired samples patched) plus overview data for the UI.
 * previewSegment - a few seconds, original and cleaned, for auditioning.
 */
(function (root, factory) {
  var node = typeof module === 'object' && module.exports;
  var api = factory(node ? require('./dsp.js') : root.NoiserDSP, node ? require('./codec.js') : root.NoiserCodec);
  if (node) module.exports = api;
  else root.NoiserPipeline = api;
})(typeof self !== 'undefined' ? self : this, function (DSP, Codec) {
  'use strict';

  var OVERVIEW_BINS = 2400;

  async function readFrames(file, info, startFrame, nFrames) {
    var a = Math.max(0, startFrame), b = Math.min(info.frames, startFrame + nFrames);
    if (b <= a) return { u8: new Uint8Array(0), first: a, count: 0 };
    var off = info.dataOffset + a * info.frameBytes;
    var buf = await file.slice(off, off + (b - a) * info.frameBytes).arrayBuffer();
    return { u8: new Uint8Array(buf), first: a, count: Math.floor(buf.byteLength / info.frameBytes) };
  }

  /*
   * hooks.progress({ framesDone, binStart, peak, rms, clicks }) after each chunk
   *   (peak/rms: Float32Array slices of the overview from binStart; clicks:
   *   Float64Array of [frame, length, peakChange] triples)
   * hooks.cancelled() -> true to abandon the pass (resolves to null).
   */
  async function fullPass(file, info, settings, hooks) {
    hooks = hooks || {};
    var P = DSP.makeParams(info.sampleRate, settings);
    var nCh = info.channels, fb = info.frameBytes, frames = info.frames;
    var M = P.margin, CH = P.block * 64, B = M + CH + M;
    var work = [], c, i;
    for (c = 0; c < nCh; c++) work.push(new Float32Array(B));
    // raw holds the file bytes for work indices [M, B): CH + M frames.
    var raw = new Uint8Array((CH + M) * fb);
    var st = DSP.createState();
    var nBins = Math.min(OVERVIEW_BINS, frames);
    var binPeak = new Float32Array(nBins), binSq = new Float64Array(nBins), binN = new Float64Array(nBins);
    var parts = [file.slice(0, info.dataOffset)];
    var carry = []; for (c = 0; c < nCh; c++) carry.push([]);
    var stats = { clicks: 0, samplesChanged: 0, rejected: 0, frames: frames, channels: nCh };

    async function load(frame0, n, workIdx) {
      // Read n frames starting at file frame frame0 into work[workIdx...] and raw.
      var r = await readFrames(file, info, frame0, n);
      var rawOff = (workIdx - M) * fb;
      raw.fill(0, rawOff, rawOff + n * fb);
      for (var q = 0; q < nCh; q++) work[q].fill(0, workIdx, workIdx + n);
      if (r.count) {
        raw.set(r.u8.subarray(0, r.count * fb), rawOff + (r.first - frame0) * fb);
        Codec.decodeFrames(r.u8, 0, r.count, info, work, workIdx + (r.first - frame0));
      }
    }

    await load(0, CH + M, M);
    var filePos = 0;
    for (;;) {
      if (hooks.cancelled && hooks.cancelled()) return null;
      var nOut = Math.min(CH, frames - filePos);

      // Overview of the original signal for the waveform display.
      var b0 = Math.floor(filePos * nBins / frames), b1 = Math.min(nBins, Math.ceil((filePos + nOut) * nBins / frames));
      for (var b = b0; b < b1; b++) {
        var f0 = Math.max(filePos, Math.floor(b * frames / nBins)), f1 = Math.min(filePos + nOut, Math.floor((b + 1) * frames / nBins));
        // A bin can straddle two chunks, so accumulate and re-send it.
        var pk = binPeak[b], sq = binSq[b];
        for (c = 0; c < nCh; c++) {
          var x = work[c];
          for (i = f0 - filePos + M; i < f1 - filePos + M; i++) { var v = x[i]; sq += v * v; if (v < 0) v = -v; if (v > pk) pk = v; }
        }
        binPeak[b] = pk; binSq[b] = sq; binN[b] += Math.max(0, f1 - f0) * nCh;
      }
      var peak = binPeak.slice(b0, b1), rms = new Float32Array(b1 - b0);
      for (b = b0; b < b1; b++) rms[b - b0] = binN[b] ? Math.sqrt(binSq[b] / binN[b]) : 0;

      var res = DSP.processRange(work, M, M + CH, P, st);
      stats.rejected += res.rejected;

      // Patch repaired samples into a copy of the original bytes.
      var out = raw.slice(0, nOut * fb);
      for (c = 0; c < nCh; c++) {
        var list = carry[c].concat(res.intervals[c]);
        carry[c] = [];
        for (i = 0; i < list.length; i++) {
          var s = list[i][0], e = list[i][1];
          var a = Math.max(s, M), z = Math.min(e, M + nOut);
          if (a < z) {
            Codec.encodeSamples(out, (a - M) * fb, info, c, work[c], a, z - a);
            stats.samplesChanged += z - a;
          }
          if (e > M + CH) carry[c].push([Math.max(s, M + CH) - CH, e - CH, list[i][2]]);
        }
      }
      parts.push(new Blob([out]));

      var ev = [];
      for (i = 0; i < res.events.length; i++) {
        var es = res.events[i][0] - M;
        if (es < nOut) ev.push(filePos + es, res.events[i][1] - res.events[i][0], res.events[i][2]);
      }
      stats.clicks += ev.length / 3;

      filePos += CH;
      if (hooks.progress) {
        hooks.progress({ framesDone: Math.min(filePos, frames), binStart: b0, peak: peak, rms: rms, clicks: new Float64Array(ev) });
      }
      if (filePos >= frames) break;

      for (c = 0; c < nCh; c++) work[c].copyWithin(0, CH);
      raw.copyWithin(0, CH * fb);
      await load(filePos + M, CH, 2 * M);
    }
    parts.push(file.slice(info.dataOffset + frames * fb));
    return { blob: new Blob(parts, { type: file.type || 'application/octet-stream' }), stats: stats };
  }

  // Original and cleaned audio for frames [start, start + n).
  async function previewSegment(file, info, start, n, settings, st) {
    var P = DSP.makeParams(info.sampleRate, settings);
    var nCh = info.channels;
    // Start on the same block grid the full pass uses, one block early, so
    // the preview hears what the export will contain and a click straddling
    // the start of this segment is repaired as it would be mid-stream.
    var first = Math.max(0, Math.floor(start / P.block) * P.block - P.block);
    var M = P.margin;
    var pre = M + (start - first);
    var L = Math.ceil((start + n - first) / P.block) * P.block;
    var B = M + L + M;
    var work = [], c;
    for (c = 0; c < nCh; c++) work.push(new Float32Array(B));
    var r = await readFrames(file, info, first - M, B);
    if (r.count) Codec.decodeFrames(r.u8, 0, r.count, info, work, r.first - (first - M));
    var orig = [], clean = [];
    for (c = 0; c < nCh; c++) orig.push(work[c].slice(pre, pre + n));
    var res = DSP.processRange(work, M, pre + n, P, st || DSP.createState());
    for (c = 0; c < nCh; c++) clean.push(work[c].slice(pre, pre + n));
    return { orig: orig, clean: clean, events: res.events.length };
  }

  return { fullPass: fullPass, previewSegment: previewSegment, OVERVIEW_BINS: OVERVIEW_BINS };
});
