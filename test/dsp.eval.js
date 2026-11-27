// Evaluation harness for the DSP core. Run: node test/dsp.eval.js [sensitivity...]
'use strict';
const DSP = require('../src/dsp.js');
const { makeMusic, addClicks } = require('./synth.js');

function pad(arr, M) { const o = new Float32Array(arr.length + 2 * M); o.set(arr, M); return o; }

function run(sig, settings) {
  const P = DSP.makeParams(sig.fs, settings);
  const M = P.margin, N = sig.L.length;
  const chs = [pad(sig.L, M), pad(sig.R, M)];
  const t0 = performance.now();
  const res = DSP.processRange(chs, M, M + N, P, DSP.createState());
  const ms = performance.now() - t0;
  return { L: chs[0].subarray(M, M + N), R: chs[1].subarray(M, M + N), res, ms, M, P };
}

function db(x) { return 10 * Math.log10(x + 1e-30); }
function errEnergy(a, b) { let s = 0; for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; s += d * d; } return s; }
function energy(a) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * a[i]; return s; }

function evaluate(label, musicOpts, clickOpts, settings) {
  const clean = makeMusic(musicOpts);
  const dirty = { fs: clean.fs, L: clean.L.slice(), R: clean.R.slice() };
  const truth = clickOpts ? addClicks(dirty, clickOpts) : [];
  const out = run(dirty, settings);
  const N = clean.L.length, secs = N / clean.fs;
  const sigE = energy(clean.L) + energy(clean.R);
  const before = errEnergy(dirty.L, clean.L) + errEnergy(dirty.R, clean.R);
  const after = errEnergy(out.L, clean.L) + errEnergy(out.R, clean.R);
  const events = out.res.events.map(e => [e[0] - out.M, e[1] - out.M, e[2]]);
  // match
  let hit = 0, loud = 0, loudHit = 0; const buckets = {};
  const used = new Uint8Array(events.length);
  for (const t of truth) {
    let found = false;
    for (let k = 0; k < events.length; k++) {
      if (events[k][0] <= t.pos + t.len + 4 && events[k][1] >= t.pos - 4) { found = true; used[k] = 1; }
    }
    const bk = Math.floor(20 * Math.log10(t.amp) / 10) * 10;
    buckets[bk] = buckets[bk] || [0, 0]; buckets[bk][1]++;
    if (found) { hit++; buckets[bk][0]++; }
    if (t.amp >= 0.03) { loud++; if (found) loudHit++; }
  }
  let falseEv = 0; for (let k = 0; k < events.length; k++) if (!used[k]) falseEv++;
  const bstr = Object.keys(buckets).map(Number).sort((a, b) => a - b).map(k => `${k}dB:${buckets[k][0]}/${buckets[k][1]}`).join(' ');
  console.log(`${label.padEnd(26)} K=${out.P.K.toFixed(1)}  events=${String(events.length).padStart(4)}  ` +
    (truth.length ? `recall=${(100 * hit / truth.length).toFixed(0)}% [${bstr}]  ` : '') +
    `false=${falseEv} (${(falseEv / secs * 60).toFixed(0)}/min)  rejected=${out.res.rejected}  ` +
    (truth.length ? `clickNoise ${db(before / sigE).toFixed(1)} -> ${db(after / sigE).toFixed(1)} dB  ` : `damage=${db(after / sigE).toFixed(1)} dB  `) +
    `speed=${(secs / (out.ms / 1000)).toFixed(0)}x`);
  return { recall: truth.length ? hit / truth.length : 1, loudRecall: loud ? loudHit / loud : 1, damageDb: db(after / sigE), gainDb: db(before / after), falseEv, before, after, sigE, events, secs };
}

if (require.main === module) {
  const sens = process.argv.slice(2).map(Number);
  for (const s of (sens.length ? sens : [3, 5, 7, 9])) {
    console.log(`--- sensitivity ${s}`);
    const st = { sensitivity: s };
    const ac = { saw: false };
    evaluate('acoustic clean', { seconds: 12, seed: 1, ...ac }, null, st);
    evaluate('acoustic clicks', { seconds: 12, seed: 1, ...ac }, { perSecond: 10, seed: 3 }, st);
    evaluate('acoustic clicks noSide', { seconds: 12, seed: 1, ...ac }, { perSecond: 10, seed: 3 }, Object.assign({ useSide: false }, st));
    evaluate('mono-LP clean', { seconds: 12, seed: 2, mono: true, ...ac }, null, st);
    evaluate('mono-LP clicks', { seconds: 12, seed: 2, mono: true, ...ac }, { perSecond: 10, seed: 4 }, st);
    evaluate('buzzy clean', { seconds: 12, seed: 1 }, null, st);
    evaluate('buzzy clicks', { seconds: 12, seed: 1 }, { perSecond: 10, seed: 3 }, st);
    evaluate('buzzy mono-LP clicks', { seconds: 12, seed: 2, mono: true }, { perSecond: 10, seed: 4 }, st);
    evaluate('96k clean', { seconds: 6, seed: 5, fs: 96000, ...ac }, null, st);
    evaluate('96k clicks', { seconds: 6, seed: 5, fs: 96000, ...ac }, { perSecond: 10, seed: 6 }, st);
    evaluate('dense crackle', { seconds: 8, seed: 8, ...ac }, { perSecond: 80, seed: 9, maxAmp: 0.1 }, st);
  }
}
module.exports = { evaluate, run };
