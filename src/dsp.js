/*
 * Noiser DSP core: click detection and repair for vinyl transfers.
 *
 * Detection: a short linear-prediction (AR) model is fitted to each block of
 * audio. Music is predictable from its recent past; a click is not, so clicks
 * stand out in the prediction error. Samples whose error exceeds K times a
 * robust local noise estimate are flagged. For stereo, the side signal (L-R),
 * where music is usually much quieter than groove damage, lowers the threshold.
 *
 * Repair: flagged samples are discarded and re-synthesised by least-squares AR
 * interpolation from the clean audio on both sides (Janssen / Godsill-Rayner).
 * Nothing outside the flagged samples is modified.
 *
 * Plain script: works in a Worker (self.NoiserDSP) and in Node (module.exports).
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NoiserDSP = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var MAD_TO_SIGMA = 1.4826;
  var PEAK_TO_SIGMA = 1 / 3;
  var SIGMA_FLOOR = 2e-5; // about -94 dBFS: nothing quieter is worth chasing

  // Sensitivity 1..10 -> detection threshold in robust standard deviations.
  function thresholdForSensitivity(s) {
    s = Math.min(10, Math.max(1, s));
    return 14 * Math.pow(3.5 / 14, (s - 1) / 9);
  }

  function makeParams(fs, opts) {
    opts = opts || {};
    var sens = opts.sensitivity == null ? 5 : opts.sensitivity;
    var maxMs = opts.maxClickMs == null ? 3 : opts.maxClickMs;
    var scale = fs / 44100;
    var block = Math.pow(2, Math.round(Math.log2(2048 * scale)));
    block = Math.max(512, Math.min(16384, block));
    var K = opts.threshold || thresholdForSensitivity(sens);
    var maxWidth = Math.max(4, Math.round(maxMs * fs / 1000));
    return {
      fs: fs,
      K: K,
      Klo: Math.max(K * 0.5, 3),
      Kside: Math.max(K * 0.5, 3),
      useSide: opts.useSide !== false,
      block: block,
      sub: block / 8,
      pd: scale < 1.5 ? 24 : 32,                               // detection AR order
      pi: Math.max(32, Math.min(96, Math.round(48 * scale))),  // interpolation AR order
      ctx: block / 2,                                          // context each side of a repair
      maxWidth: maxWidth,
      maxUnknown: Math.max(512, 2 * maxWidth),
      pad: Math.max(1, Math.round(2 * scale)),
      leftMax: Math.max(4, Math.round(12 * scale)),
      margin: 3 * block                                        // context callers must supply each side
    };
  }

  // ---- small numeric helpers -------------------------------------------------

  var HANN_N = 4096;
  var HANN = new Float64Array(HANN_N);
  for (var hi = 0; hi < HANN_N; hi++) HANN[hi] = 0.5 - 0.5 * Math.cos(2 * Math.PI * (hi + 0.5) / HANN_N);

  // Hann-windowed autocorrelation of x[start .. start+len), lags 0..p, into r.
  function autocorr(x, start, len, p, buf, r) {
    var step = HANN_N / len;
    for (var i = 0; i < len; i++) buf[i] = x[start + i] * HANN[(i * step) | 0];
    for (var lag = 0; lag <= p; lag++) {
      var acc = 0;
      var n = len - lag;
      for (var k = 0; k < n; k++) acc += buf[k] * buf[k + lag];
      r[lag] = acc;
    }
    r[0] = r[0] * (1 + 1e-5) + 1e-20;
  }

  // Levinson-Durbin. Fills a[0..p] with the prediction-error filter (a[0] = 1),
  // so that e[n] = sum_k a[k] * x[n-k].
  function levinson(r, p, a, tmp) {
    a[0] = 1;
    for (var z = 1; z <= p; z++) a[z] = 0;
    var err = r[0];
    if (!(err > 0)) return;
    var floor = err * 1e-10;
    for (var i = 1; i <= p; i++) {
      var acc = r[i];
      for (var j = 1; j < i; j++) acc += a[j] * r[i - j];
      var k = -acc / err;
      for (j = 1; j < i; j++) tmp[j] = a[j] + k * a[i - j];
      for (j = 1; j < i; j++) a[j] = tmp[j];
      a[i] = k;
      err *= 1 - k * k;
      if (!(err > floor)) break;
    }
  }

  // k-th smallest of v[0..n) (v is reordered).
  function quickselect(v, n, k) {
    var lo = 0, hi = n - 1;
    while (lo < hi) {
      var pivot = v[(lo + hi) >> 1];
      var i = lo, j = hi;
      while (i <= j) {
        while (v[i] < pivot) i++;
        while (v[j] > pivot) j--;
        if (i <= j) { var t = v[i]; v[i] = v[j]; v[j] = t; i++; j--; }
      }
      if (k <= j) hi = j;
      else if (k >= i) lo = i;
      else break;
    }
    return v[k];
  }

  // ---- detection ---------------------------------------------------------------

  function ensureState(st, nSig, len, nBlocks, P) {
    var key = nSig + ':' + len + ':' + nBlocks + ':' + P.block + ':' + P.pd + ':' + P.pi + ':' + P.maxUnknown;
    if (st.key === key) return;
    st.key = key;
    st.err = []; st.med = []; st.coef = []; st.mx = []; st.sigma = [];
    st.unit = new Float32Array(nBlocks * 4);
    st.sel = new Float32Array(16);
    for (var s = 0; s < nSig; s++) {
      st.err.push(new Float32Array(len));
      st.med.push(new Float32Array(nBlocks * 8 + 1));
      st.mx.push(new Float32Array(nBlocks * 8));
      st.sigma.push(new Float32Array(nBlocks * 8 + 1));
      st.coef.push(new Float64Array(nBlocks * (P.pd + 1)));
    }
    st.side = new Float32Array(len);
    st.frame = new Float64Array(P.block + P.pd);
    st.subScratch = new Float32Array(P.sub);
    var pmax = Math.max(P.pd, P.pi);
    st.r = new Float64Array(pmax + 1);
    st.a = new Float64Array(pmax + 1);
    st.tmp = new Float64Array(pmax + 1);
    st.B = new Float64Array(pmax + 1);
    var wmax = 2 * P.ctx + 2 * P.maxUnknown + P.maxWidth + 64;
    st.y = new Float64Array(wmax);
    st.ybuf = new Float64Array(wmax);
    st.mask = new Uint8Array(wmax);
    st.R = new Float64Array(P.maxUnknown * P.maxUnknown);
    st.rhs = new Float64Array(P.maxUnknown);
    st.uidx = new Int32Array(P.maxUnknown);
  }

  // Fit AR(pd) to one block, store its prediction error and sub-block medians.
  function analyzeBlock(x, from, blk, P, st, sig) {
    var pd = P.pd, block = P.block, sub = P.sub;
    var bs = from + blk * block;
    var a = st.a, err = st.err[sig];
    autocorr(x, bs - pd, block + pd, pd, st.frame, st.r);
    levinson(st.r, pd, a, st.tmp);
    st.coef[sig].set(a.subarray(0, pd + 1), blk * (pd + 1));
    var be = bs + block;
    for (var n = bs; n < be; n++) {
      var e = x[n];
      for (var k = 1; k <= pd; k++) e += a[k] * x[n - k];
      err[n] = e;
    }
    var scratch = st.subScratch, med = st.med[sig], mx = st.mx[sig];
    for (var j = 0; j < 8; j++) {
      var s0 = bs + j * sub, top = 0;
      for (var i = 0; i < sub; i++) {
        var v = err[s0 + i]; if (v < 0) v = -v;
        scratch[i] = v; if (v > top) top = v;
      }
      mx[blk * 8 + j] = top;
      med[blk * 8 + j] = quickselect(scratch, sub, sub >> 1);
    }
  }

  function medianOf(src, lo, hi, sel) {
    var n = hi - lo + 1;
    for (var i = 0; i < n; i++) sel[i] = src[lo + i];
    return quickselect(sel, n, n >> 1);
  }

  /*
   * Local noise scale per sub-block: the larger of
   *  (a) a robust sigma from the median absolute error, looking one sub-block
   *      ahead. A musical transient keeps the error high after its onset, a
   *      click does not, so this protects drum hits and consonants;
   *  (b) a third of the typical error PEAK per ~12 ms over the surrounding
   *      ~70 ms. Buzzy sources (voice, brass, bowed strings, synths) have an
   *      error made of one sharp pulse per pitch period; a median never sees
   *      those pulses, but this does. For plain noise (b) is about equal to (a).
   * A click therefore has to stick out of both the noise floor and whatever
   * pulses the music itself keeps producing.
   */
  function finalizeSigma(st, sig, nBlocks) {
    var med = st.med[sig], mx = st.mx[sig], out = st.sigma[sig], unit = st.unit, sel = st.sel;
    var nU = nBlocks * 4, nSub = nBlocks * 8, i;
    med[nSub] = med[nSub - 1];
    for (i = 0; i < nU; i++) unit[i] = mx[2 * i] > mx[2 * i + 1] ? mx[2 * i] : mx[2 * i + 1];
    for (var j = 0; j < nSub; j++) {
      var u = j >> 1;
      var a = medianOf(unit, Math.max(0, u - 6), u, sel);
      var b = medianOf(unit, u, Math.min(nU - 1, u + 6), sel);
      var pk = (a > b ? a : b) * PEAK_TO_SIGMA;
      var m = med[j] > med[j + 1] ? med[j] : med[j + 1];
      var s = m * MAD_TO_SIGMA;
      if (pk > s) s = pk;
      out[j] = s > SIGMA_FLOOR ? s : SIGMA_FLOOR;
    }
    out[nSub] = out[nSub - 1];
  }

  function madSigma(med, j) {
    var m = med[j] > med[j + 1] ? med[j] : med[j + 1];
    m *= MAD_TO_SIGMA;
    return m > SIGMA_FLOOR ? m : SIGMA_FLOOR;
  }

  // Find click regions [s, e) in channel c. Seeds are restricted to [from, to)
  // (and to dirty blocks when a mask is given).
  function findRegions(x, c, sideSig, from, to, P, st, dirty, counters) {
    var err = st.err[c], sgm = st.sigma[c], med = st.med[c];
    var errS = sideSig >= 0 ? st.err[sideSig] : null;
    var sgmS = sideSig >= 0 ? st.sigma[sideSig] : null;
    var block = P.block, sub = P.sub, pd = P.pd, len = x.length;
    var K = P.K, Klo = P.Klo, Kside = P.Kside;
    var seeds = [];
    var nSub = Math.ceil((to - from) / sub);
    for (var j = 0; j < nSub; j++) {
      if (dirty && !dirty[j >> 3]) continue;
      var sg = sgm[j];
      // When the side signal flags a click, the channel itself only has to
      // clear its plain noise floor, not the music's own pulses.
      var thr = K * sg, thr2 = Kside * madSigma(med, j);
      var thrS = errS ? K * sgmS[j] : 0;
      var n0 = from + j * sub;
      var n1 = Math.min(n0 + sub, to);
      for (var n = n0; n < n1; n++) {
        var v = err[n]; if (v < 0) v = -v;
        if (v > thr) seeds.push(n);
        else if (errS && v > thr2) {
          var w = errS[n]; if (w < 0) w = -w;
          if (w > thrS) seeds.push(n);
        }
      }
    }
    if (!seeds.length) return [];

    var limit = from + (Math.ceil((to - from) / block) + 1) * block; // err valid below this
    var regions = [];
    var i = 0;
    while (i < seeds.length) {
      var s = seeds[i], t = s;
      i++;
      // Seeds only mark where a click sticks out furthest. Its ringing tail is
      // quieter, so follow the error down to the plain noise floor, bridging
      // short dips, and absorb any further seeds on the way.
      var growLim = Math.min(limit - 1, s + P.maxWidth + pd);
      for (;;) {
        var gap = 0;
        for (var g = t + 1; g <= growLim && gap < P.mergeGap; g++) {
          var vg = err[g]; if (vg < 0) vg = -vg;
          if (vg > Klo * madSigma(med, ((g - from) / sub) | 0)) { t = g; gap = 0; } else gap++;
        }
        if (i < seeds.length && seeds[i] - t <= P.mergeGap) { if (seeds[i] > t) t = seeds[i]; i++; }
        else break;
      }
      // The forward error has no pre-echo, so the start is sharp: grow it left
      // only while the error is still clearly raised.
      var s2 = s, leftLim = Math.max(from, s - P.leftMax);
      while (s2 - 1 >= leftLim) {
        var ve = err[s2 - 1]; if (ve < 0) ve = -ve;
        if (ve > Klo * madSigma(med, ((s2 - 1 - from) / sub) | 0)) s2--; else break;
      }
      // The forward error smears up to pd samples past the click's true end
      // (the predictor is still chewing on corrupt samples). The backward
      // error smears the other way, so it pins down the end.
      var blk = ((s - from) / block) | 0;
      var cofs = blk * (pd + 1), coef = st.coef[c];
      var end = s2;
      var hi = Math.min(t, len - pd - 1);
      for (var m = hi; m > s2; m--) {
        var eb = x[m];
        for (var k = 1; k <= pd; k++) eb += coef[cofs + k] * x[m + k];
        if (eb < 0) eb = -eb;
        if (eb > Klo * madSigma(med, Math.min(((m - from) / sub) | 0, med.length - 2))) { end = m; break; }
      }
      var rs = Math.max(from, s2 - P.pad);
      var re = Math.min(Math.min(len, limit), end + P.pad + 1);
      if (regions.length && rs <= regions[regions.length - 1][1]) {
        regions[regions.length - 1][1] = Math.max(regions[regions.length - 1][1], re);
      } else {
        regions.push([rs, re]);
      }
    }
    // Anything wider than the limit is far more likely to be music (a drum hit,
    // a consonant) than a click: leave it alone.
    var out = [];
    for (var q = 0; q < regions.length; q++) {
      if (regions[q][1] - regions[q][0] <= P.maxWidth) out.push(regions[q]);
      else counters.rejected++;
    }
    return out;
  }

  // ---- repair --------------------------------------------------------------------

  // Least-squares AR interpolation of the given regions (sorted, disjoint) in x.
  // Returns, per region, the peak absolute change.
  function repairChannel(x, regions, P, st) {
    var p = P.pi, ctx = P.ctx, len = x.length;
    var y = st.y, mask = st.mask, a = st.a, B = st.B, R = st.R, rhs = st.rhs, uidx = st.uidx;
    var peaks = new Float32Array(regions.length);
    var i = 0;
    while (i < regions.length) {
      // Regions closer together than the model order interact: solve jointly.
      var j = i, count = regions[i][1] - regions[i][0];
      while (j + 1 < regions.length && regions[j + 1][0] - regions[j][1] < p &&
             count + (regions[j + 1][1] - regions[j + 1][0]) <= P.maxUnknown &&
             regions[j + 1][1] - regions[i][0] <= 2 * P.maxUnknown) {
        j++; count += regions[j][1] - regions[j][0];
      }
      var S = regions[i][0], E = regions[j][1];
      var w0 = Math.max(0, S - ctx), w1 = Math.min(len, E + ctx);
      var n = w1 - w0;
      if (n > y.length || count > P.maxUnknown) { i = j + 1; continue; } // cannot happen with sane params
      var q, k, d;
      for (q = 0; q < n; q++) { y[q] = x[w0 + q]; mask[q] = 0; }
      var m = 0;
      for (q = i; q <= j; q++) {
        for (k = regions[q][0]; k < regions[q][1]; k++) { mask[k - w0] = 1; uidx[m++] = k - w0; }
      }
      // Clicks later in the window are still raw: keep them out of the model fit.
      for (q = j + 1; q < regions.length && regions[q][0] < w1; q++) {
        var qe = Math.min(regions[q][1], w1);
        for (k = regions[q][0]; k < qe; k++) mask[k - w0] = 2;
      }
      // Seed every masked span with a straight line.
      q = 0;
      while (q < n) {
        if (!mask[q]) { q++; continue; }
        var g0 = q; while (q < n && mask[q]) q++;
        var left = g0 > 0 ? y[g0 - 1] : (q < n ? y[q] : 0);
        var right = q < n ? y[q] : left;
        var gl = q - g0 + 1;
        for (k = g0; k < q; k++) y[k] = left + (right - left) * (k - g0 + 1) / gl;
      }
      var bw = Math.min(p, m - 1);
      for (var iter = 0; iter < 2; iter++) {
        autocorr(y, 0, n, p, st.ybuf, st.r);
        levinson(st.r, p, a, st.tmp);
        for (d = 0; d <= p; d++) {
          var acc = 0;
          for (k = 0; k + d <= p; k++) acc += a[k] * a[k + d];
          B[d] = acc;
        }
        for (q = 0; q < m; q++) y[uidx[q]] = 0;
        // Normal equations: minimise the prediction-error energy over the unknowns.
        for (q = 0; q < m; q++) {
          var tq = uidx[q];
          var sum = 0;
          var lo = Math.max(0, tq - p), hi = Math.min(n - 1, tq + p);
          for (k = lo; k <= hi; k++) { d = k - tq; sum += B[d < 0 ? -d : d] * y[k]; }
          rhs[q] = -sum;
          var row = q * m;
          for (k = Math.max(0, q - bw); k <= q; k++) {
            d = tq - uidx[k];
            R[row + k] = d <= p ? B[d] : 0;
          }
          R[row + q] *= 1 + 1e-9;
        }
        // Banded Cholesky, in place in the lower triangle of R.
        for (q = 0; q < m; q++) {
          var rq = q * m, kmin = Math.max(0, q - bw);
          for (k = kmin; k <= q; k++) {
            var rk = k * m;
            var sacc = R[rq + k];
            for (d = Math.max(kmin, k - bw); d < k; d++) sacc -= R[rq + d] * R[rk + d];
            if (k === q) R[rq + q] = Math.sqrt(sacc > 1e-300 ? sacc : 1e-300);
            else R[rq + k] = sacc / R[rk + k];
          }
        }
        for (q = 0; q < m; q++) {
          var f = rhs[q];
          for (k = Math.max(0, q - bw); k < q; k++) f -= R[q * m + k] * rhs[k];
          rhs[q] = f / R[q * m + q];
        }
        for (q = m - 1; q >= 0; q--) {
          var b = rhs[q];
          var kmax = Math.min(m - 1, q + bw);
          for (k = q + 1; k <= kmax; k++) b -= R[k * m + q] * rhs[k];
          rhs[q] = b / R[q * m + q];
        }
        for (q = 0; q < m; q++) y[uidx[q]] = rhs[q];
      }
      for (q = i; q <= j; q++) {
        var pk = 0;
        for (k = regions[q][0]; k < regions[q][1]; k++) {
          var nv = y[k - w0];
          if (!(nv === nv)) continue; // never write a NaN into the audio
          var dv = x[k] - nv; if (dv < 0) dv = -dv;
          if (dv > pk) pk = dv;
          x[k] = nv;
        }
        peaks[q] = pk;
      }
      i = j + 1;
    }
    return peaks;
  }

  // ---- driver ----------------------------------------------------------------------

  function mergeIntervals(list) {
    if (list.length < 2) return list;
    list.sort(function (p, q) { return p[0] - q[0]; });
    var out = [list[0]];
    for (var i = 1; i < list.length; i++) {
      var last = out[out.length - 1], cur = list[i];
      if (cur[0] <= last[1]) {
        if (cur[1] > last[1]) last[1] = cur[1];
        if (cur[2] > last[2]) last[2] = cur[2];
      } else out.push(cur);
    }
    return out;
  }

  /*
   * Declick chs (array of Float32Array, equal length) in place.
   * Clicks that START in [from, to) are repaired; a repair may spill a little
   * past `to`. The caller must provide P.margin samples of context on each
   * side (from >= P.margin, to + P.margin <= length); pad with zeros at the
   * ends of the recording.
   *
   * Returns { intervals: per channel [[start, end, peak], ...],
   *           events: [[start, end, peak], ...] merged across channels,
   *           rejected: count of over-long detections left untouched }.
   */
  function processRange(chs, from, to, P, st) {
    var nCh = chs.length, len = chs[0].length;
    var block = P.block, pd = P.pd;
    if (P.mergeGap == null) P.mergeGap = pd;
    var nBlocks = Math.ceil((to - from) / block) + 1;
    if (from < P.margin || from + nBlocks * block + pd > len) throw new Error('processRange: not enough context');
    var useSide = nCh === 2 && P.useSide;
    var nSig = nCh + (useSide ? 1 : 0);
    ensureState(st, nSig, len, nBlocks, P);
    var sigs = chs.slice();
    var a0 = from - pd, a1 = from + nBlocks * block;
    var n, c, b, s;
    function computeSide() {
      var L = chs[0], Rr = chs[1], side = st.side;
      for (var q = a0; q < a1; q++) side[q] = 0.5 * (L[q] - Rr[q]);
    }
    if (useSide) { computeSide(); sigs.push(st.side); }
    for (s = 0; s < nSig; s++) {
      for (b = 0; b < nBlocks; b++) analyzeBlock(sigs[s], from, b, P, st, s);
      finalizeSigma(st, s, nBlocks);
    }
    var counters = { rejected: 0 };
    var intervals = [];
    for (c = 0; c < nCh; c++) intervals.push([]);
    var dirty = null;
    for (var pass = 0; pass < 2; pass++) {
      var nextDirty = new Uint8Array(nBlocks);
      var any = false;
      if (pass === 1) {
        // A loud pop flattens the model for its whole block and hides small
        // ticks nearby. Re-examine repaired blocks once.
        if (useSide) computeSide();
        for (s = 0; s < nSig; s++) {
          for (b = 0; b < nBlocks; b++) if (dirty[b]) analyzeBlock(sigs[s], from, b, P, st, s);
          finalizeSigma(st, s, nBlocks);
        }
      }
      for (c = 0; c < nCh; c++) {
        var regions = findRegions(chs[c], c, useSide ? nCh : -1, from, to, P, st, dirty, counters);
        if (!regions.length) continue;
        var peaks = repairChannel(chs[c], regions, P, st);
        for (n = 0; n < regions.length; n++) {
          intervals[c].push([regions[n][0], regions[n][1], peaks[n]]);
          var b0 = Math.max(0, Math.floor((regions[n][0] - from) / block));
          var b1 = Math.min(nBlocks - 1, Math.floor((regions[n][1] + pd - from) / block));
          for (b = b0; b <= b1; b++) nextDirty[b] = 1;
          any = true;
        }
      }
      if (!any) break;
      dirty = nextDirty;
    }
    var all = [];
    for (c = 0; c < nCh; c++) {
      intervals[c] = mergeIntervals(intervals[c]);
      for (n = 0; n < intervals[c].length; n++) all.push(intervals[c][n].slice());
    }
    return { intervals: intervals, events: mergeIntervals(all), rejected: counters.rejected };
  }

  return {
    makeParams: makeParams,
    thresholdForSensitivity: thresholdForSensitivity,
    processRange: processRange,
    createState: function () { return {}; }
  };
});
