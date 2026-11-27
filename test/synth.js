// Synthetic "vinyl transfer" generator for tests: music-like stereo signal with
// sharp transients, surface noise, and clicks whose positions are known.
'use strict';

function prng(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gauss(rnd) {
  let u = 0, v = 0;
  while (u === 0) u = rnd();
  v = rnd();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

// opts: { fs, seconds, seed, mono (identical channels, like a mono LP), noiseDb, drums, saw }
function makeMusic(opts) {
  const fs = opts.fs || 44100, N = Math.round((opts.seconds || 10) * fs);
  const rnd = prng(opts.seed || 1);
  const L = new Float64Array(N), R = new Float64Array(N);
  const add = (buf, i, v) => { if (i >= 0 && i < N) buf[i] += v; };

  // Chords: harmonic tones with soft attacks.
  const chords = [[220, 277.18, 329.63, 440], [196, 246.94, 293.66, 392], [174.61, 220, 261.63, 349.23], [164.81, 207.65, 246.94, 329.63]];
  const chordLen = Math.round(2.0 * fs);
  for (let c = 0; c * chordLen < N; c++) {
    const notes = chords[c % chords.length];
    notes.forEach((f0, vi) => {
      const pan = 0.2 + 0.6 * (vi / (notes.length - 1));
      const start = c * chordLen + Math.round(rnd() * 0.02 * fs);
      const partials = Math.min(14, Math.floor(15000 / f0));
      for (let h = 1; h <= partials; h++) {
        const amp = 0.05 / Math.pow(h, 1.3), ph = rnd() * 6.283, f = f0 * h * (1 + (rnd() - 0.5) * 0.002);
        const w = 2 * Math.PI * f / fs;
        for (let i = 0; i < chordLen; i++) {
          const t = i / fs;
          const env = Math.min(1, t / 0.015) * Math.exp(-t * (0.6 + 0.15 * h));
          const v = amp * env * Math.sin(w * i + ph + 0.003 * h * Math.sin(2 * Math.PI * 5.5 * t));
          add(L, start + i, v * (1 - pan)); add(R, start + i, v * pan);
        }
      }
    });
  }
  // Bass.
  const bassNotes = [55, 49, 43.65, 41.2];
  const beat = Math.round(0.5 * fs);
  for (let b = 0; b * beat < N; b++) {
    const f0 = bassNotes[Math.floor(b / 4) % 4] * (b % 4 === 3 ? 1.5 : 1);
    for (let i = 0; i < beat; i++) {
      const t = i / fs, env = Math.min(1, t / 0.004) * Math.exp(-t * 3);
      const v = 0.16 * env * (Math.sin(2 * Math.PI * f0 * t) + 0.4 * Math.sin(4 * Math.PI * f0 * t) + 0.15 * Math.sin(6 * Math.PI * f0 * t));
      add(L, b * beat + i, v); add(R, b * beat + i, v);
    }
  }
  if (opts.saw !== false) {
    // Buzzy lead (bright sawtooth, like brass or a bowed string): its LPC
    // residual is spiky, which is the classic source of false click detections.
    const lead = [440, 523.25, 587.33, 659.25, 587.33, 523.25];
    const noteLen = Math.round(0.75 * fs);
    for (let k = 0; k * noteLen < N; k++) {
      const f0 = lead[k % lead.length];
      const partials = Math.floor(14000 / f0);
      for (let h = 1; h <= partials; h++) {
        const w = 2 * Math.PI * f0 * h / fs, amp = 0.05 / h;
        for (let i = 0; i < noteLen; i++) {
          const t = i / fs, env = Math.min(1, t / 0.01) * Math.min(1, (noteLen - i) / (0.03 * fs));
          const v = amp * env * Math.sin(w * i);
          add(L, k * noteLen + i, v * 0.7); add(R, k * noteLen + i, v * 0.3);
        }
      }
    }
  }
  if (opts.drums !== false) {
    for (let b = 0; b * beat < N; b++) {
      const at = b * beat;
      if (b % 2 === 0) { // kick
        let ph = 0;
        for (let i = 0; i < 0.2 * fs; i++) {
          const t = i / fs; ph += 2 * Math.PI * (50 + 90 * Math.exp(-t * 30)) / fs;
          const v = 0.3 * Math.exp(-t * 14) * Math.sin(ph);
          add(L, at + i, v); add(R, at + i, v);
        }
      } else { // snare: sub-millisecond attack, noisy body
        let lp = 0;
        for (let i = 0; i < 0.15 * fs; i++) {
          const t = i / fs, env = Math.min(1, t / 0.0004) * Math.exp(-t * 28);
          lp += 0.5 * (gauss(rnd) - lp);
          const v = 0.22 * env * (lp + 0.5 * Math.sin(2 * Math.PI * 190 * t));
          add(L, at + i, v * 0.9); add(R, at + i, v * 1.0);
        }
      }
      for (let e = 0; e < 2; e++) { // hi-hat: very fast attack, bright
        const ht = at + e * (beat >> 1); let prev = 0;
        for (let i = 0; i < 0.04 * fs; i++) {
          const t = i / fs, g = gauss(rnd), hp = g - prev; prev = g;
          const v = 0.05 * Math.min(1, t / 0.0002) * Math.exp(-t * 110) * hp;
          add(L, ht + i, v * 0.4); add(R, ht + i, v * 0.8);
        }
      }
    }
  }
  if (opts.mono) for (let i = 0; i < N; i++) { const m = 0.5 * (L[i] + R[i]); L[i] = m; R[i] = m; }
  // Gentle top-end roll-off, then surface noise (independent per channel).
  const noise = Math.pow(10, (opts.noiseDb == null ? -58 : opts.noiseDb) / 20);
  let zl = 0, zr = 0, nl = 0, nr = 0;
  for (let i = 0; i < N; i++) {
    zl += 0.75 * (L[i] - zl); zr += 0.75 * (R[i] - zr);
    nl += 0.35 * (gauss(rnd) - nl); nr += 0.35 * (gauss(rnd) - nr);
    L[i] = zl + noise * 2.2 * nl; R[i] = zr + noise * 2.2 * nr;
  }
  return { fs, L: Float32Array.from(L), R: Float32Array.from(R) };
}

// Adds clicks in place. Returns truth: [{ pos, len, amp }].
function addClicks(sig, opts) {
  const fs = sig.fs, N = sig.L.length, rnd = prng((opts.seed || 7) + 1000);
  const count = Math.round((opts.perSecond || 10) * N / fs);
  const minAmp = opts.minAmp || 0.003, maxAmp = opts.maxAmp || 0.5;
  const truth = [];
  const sc = fs / 44100;
  for (let c = 0; c < count; c++) {
    const pos = Math.floor(rnd() * (N - 400 * sc)) + Math.round(100 * sc);
    const amp = minAmp * Math.pow(maxAmp / minAmp, rnd());
    const gR = rnd() < 0.6 ? -(0.3 + 0.7 * rnd()) : (rnd() * 2 - 1); // groove damage is mostly vertical
    const sign = rnd() < 0.5 ? -1 : 1;
    let len;
    if (rnd() < 0.5) { // short bipolar pulse
      len = Math.round((3 + Math.floor(rnd() * 6)) * sc);
      for (let i = 0; i < len; i++) {
        const v = sign * amp * Math.sin(2 * Math.PI * (i + 0.5) / len) * Math.sin(Math.PI * (i + 0.5) / len);
        sig.L[pos + i] += v; sig.R[pos + i] += v * gR;
      }
    } else { // damped ringing
      const f = 2000 + rnd() * 6000, tau = (0.1 + 0.3 * rnd()) * 1e-3 * fs;
      len = Math.min(Math.round(60 * sc), Math.round(tau * 4));
      for (let i = 0; i < len; i++) {
        const v = sign * amp * Math.exp(-i / tau) * Math.cos(2 * Math.PI * f * i / fs);
        sig.L[pos + i] += v; sig.R[pos + i] += v * gR;
      }
    }
    truth.push({ pos, len, amp });
  }
  truth.sort((a, b) => a.pos - b.pos);
  return truth;
}

module.exports = { makeMusic, addClicks, prng, gauss };
