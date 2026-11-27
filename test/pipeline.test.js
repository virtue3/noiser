// End-to-end tests of codec + pipeline in Node. Run: node test/pipeline.test.js
'use strict';
const assert = require('assert');
const Codec = require('../src/codec.js');
const Pipeline = require('../src/pipeline.js');
const { makeMusic, addClicks } = require('./synth.js');

// ---- writers for the formats under test ------------------------------------
function pcmBytes(chs, bps, kind, le) {
  const n = chs[0].length, nCh = chs.length, out = new Uint8Array(n * nCh * bps), dv = new DataView(out.buffer);
  for (let i = 0; i < n; i++) for (let c = 0; c < nCh; c++) {
    const p = (i * nCh + c) * bps, v = chs[c][i];
    if (kind === 'float') { if (bps === 4) dv.setFloat32(p, v, le); else dv.setFloat64(p, v, le); continue; }
    const scale = 2 ** (8 * bps - 1);
    let q = Math.max(-scale, Math.min(scale - 1, Math.round(v * scale)));
    if (kind === 'uint8') { out[p] = q + 128; continue; }
    for (let b = 0; b < bps; b++) out[le ? p + b : p + bps - 1 - b] = (q >> (8 * b)) & 255;
  }
  return out;
}
const str = s => Uint8Array.from(s, ch => ch.charCodeAt(0));
function u32(v, le) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v, le); return b; }
function u16(v, le) { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v, le); return b; }
function cat(...parts) { const n = parts.reduce((a, p) => a + p.length, 0), o = new Uint8Array(n); let k = 0; for (const p of parts) { o.set(p, k); k += p.length; } return o; }

function wav(chs, fs, bps, float, extra) {
  const data = pcmBytes(chs, bps, float ? 'float' : bps === 1 ? 'uint8' : 'int', true);
  const fmt = cat(u16(float ? 3 : 1, true), u16(chs.length, true), u32(fs, true), u32(fs * chs.length * bps, true), u16(chs.length * bps, true), u16(bps * 8, true));
  const junk = cat(str('JUNK'), u32(6, true), new Uint8Array(6));
  const tail = extra ? cat(str('LIST'), u32(10, true), str('INFOabcdef')) : new Uint8Array(0);
  const body = cat(str('WAVE'), junk, str('fmt '), u32(16, true), fmt, str('data'), u32(data.length, true), data, data.length & 1 ? new Uint8Array(1) : new Uint8Array(0), tail);
  return cat(str('RIFF'), u32(body.length, true), body);
}
function ext80(v) { const b = new Uint8Array(10), dv = new DataView(b.buffer); const e = Math.floor(Math.log2(v)); dv.setUint16(0, 16383 + e); const m = v / 2 ** e; dv.setUint32(2, Math.floor(m * 2 ** 31)); dv.setUint32(6, 0); return b; }
function aiff(chs, fs, bps, comp) {
  const le = comp === 'sowt', float = comp === 'fl32';
  const data = pcmBytes(chs, bps, float ? 'float' : 'int', le);
  let comm = cat(u16(chs.length), u32(chs[0].length), u16(bps * 8), ext80(fs));
  if (comp) comm = cat(comm, str(comp), new Uint8Array([0, 0]));
  const ssnd = cat(u32(0), u32(0), data);
  const body = cat(str(comp ? 'AIFC' : 'AIFF'), str('COMM'), u32(comm.length), comm, str('SSND'), u32(ssnd.length), ssnd, ssnd.length & 1 ? new Uint8Array(1) : new Uint8Array(0));
  return cat(str('FORM'), u32(body.length), body);
}
function caf(chs, fs, bps, le) {
  const data = pcmBytes(chs, bps, 'int', le);
  const desc = new Uint8Array(32), dv = new DataView(desc.buffer);
  dv.setFloat64(0, fs); desc.set(str('lpcm'), 8); dv.setUint32(12, le ? 2 : 0); dv.setUint32(16, bps * chs.length); dv.setUint32(20, 1); dv.setUint32(24, chs.length); dv.setUint32(28, bps * 8);
  const size64 = n => cat(u32(0), u32(n));
  return cat(str('caff'), u16(1), u16(0), str('desc'), size64(32), desc, str('data'), size64(data.length + 4), u32(0), data);
}

// ---- helpers ------------------------------------------------------------------
async function decodeAll(blob, info) {
  const u8 = new Uint8Array(await blob.slice(info.dataOffset, info.dataOffset + info.frames * info.frameBytes).arrayBuffer());
  const chs = []; for (let c = 0; c < info.channels; c++) chs.push(new Float32Array(info.frames));
  Codec.decodeFrames(u8, 0, info.frames, info, chs, 0);
  return chs;
}

async function roundTrip(name, bytes, expect, truth) {
  const file = new Blob([bytes]);
  const info = await Codec.parseAudioFile(file);
  for (const k in expect) assert.strictEqual(info[k], expect[k], `${name}: ${k}`);
  let progressCalls = 0, clicksSeen = 0, binsSeen = 0;
  const res = await Pipeline.fullPass(file, info, { sensitivity: 5 }, { progress: p => { progressCalls++; clicksSeen += p.clicks.length / 3; binsSeen = Math.max(binsSeen, p.binStart + p.peak.length); assert.strictEqual(p.peak.length, p.rms.length); } });
  assert.strictEqual(res.blob.size, file.size, `${name}: output size`);
  const outBytes = new Uint8Array(await res.blob.arrayBuffer());
  // Everything outside the sample data must be untouched.
  const dataEnd = info.dataOffset + info.frames * info.frameBytes;
  for (let i = 0; i < info.dataOffset; i++) assert.strictEqual(outBytes[i], bytes[i], `${name}: header byte ${i}`);
  for (let i = dataEnd; i < bytes.length; i++) assert.strictEqual(outBytes[i], bytes[i], `${name}: trailer byte ${i}`);
  // Samples may differ only in a small number of places.
  let changed = 0;
  const bps = info.bytesPerSample;
  const changedFrames = new Set();
  for (let p = info.dataOffset; p < dataEnd; p += bps) {
    let diff = false;
    for (let b = 0; b < bps; b++) if (outBytes[p + b] !== bytes[p + b]) { diff = true; break; }
    if (diff) { changed++; changedFrames.add(Math.floor((p - info.dataOffset) / info.frameBytes)); }
  }
  assert.ok(changed <= res.stats.samplesChanged, `${name}: changed ${changed} > reported ${res.stats.samplesChanged}`);
  assert.strictEqual(clicksSeen, res.stats.clicks, `${name}: click count`);
  assert.strictEqual(binsSeen, Math.min(Pipeline.OVERVIEW_BINS, info.frames), `${name}: overview bins`);
  let hits = 0, loud = 0;
  if (truth) {
    for (const t of truth) {
      if (t.amp < 0.05) continue;
      loud++;
      if (changedFrames.has(t.pos) || changedFrames.has(t.pos + 1) || changedFrames.has(t.pos + 2)) hits++;
    }
    assert.ok(hits >= (info.channels === 2 ? 0.85 : 0.7) * loud, `${name}: only ${hits}/${loud} loud clicks repaired`);
    assert.ok(changed > 0 && changed < 0.01 * info.frames * info.channels, `${name}: changed fraction`);
  }
  console.log(`ok  ${name.padEnd(22)} ${String(res.stats.clicks).padStart(4)} clicks, ${changed} samples changed` + (truth ? `, ${hits}/${loud} loud clicks hit` : '') + `, ${progressCalls} chunks`);
  return { file, info, res };
}

(async function main() {
  const sig = makeMusic({ seconds: 7.3, seed: 11, saw: false });
  const truth = addClicks(sig, { perSecond: 8, seed: 12 });
  const st = [sig.L, sig.R];
  const base = { sampleRate: 44100, channels: 2, frames: sig.L.length };

  const r16 = await roundTrip('wav 16-bit', wav(st, 44100, 2, false), { ...base, bytesPerSample: 2, kind: 'int', littleEndian: true, container: 'wav' }, truth);
  const r24 = await roundTrip('wav 24-bit + LIST', wav(st, 44100, 3, false, true), { ...base, bytesPerSample: 3, kind: 'int' }, truth);
  await roundTrip('wav 32-bit int', wav(st, 44100, 4, false), { ...base, bytesPerSample: 4, kind: 'int' }, truth);
  await roundTrip('wav 32-bit float', wav(st, 44100, 4, true), { ...base, bytesPerSample: 4, kind: 'float' }, truth);
  await roundTrip('aiff 16-bit', aiff(st, 44100, 2), { ...base, bytesPerSample: 2, kind: 'int', littleEndian: false, container: 'aiff' }, truth);
  await roundTrip('aiff 24-bit', aiff(st, 44100, 3), { ...base, bytesPerSample: 3, littleEndian: false }, truth);
  await roundTrip('aifc sowt 16-bit', aiff(st, 44100, 2, 'sowt'), { ...base, bytesPerSample: 2, littleEndian: true }, truth);
  await roundTrip('aifc fl32', aiff(st, 44100, 4, 'fl32'), { ...base, bytesPerSample: 4, kind: 'float', littleEndian: false }, truth);
  await roundTrip('caf 24-bit BE', caf(st, 44100, 3, false), { ...base, bytesPerSample: 3, littleEndian: false, container: 'caf' }, truth);
  await roundTrip('caf 16-bit LE', caf(st, 44100, 2, true), { ...base, bytesPerSample: 2, littleEndian: true }, truth);
  await roundTrip('wav mono 24-bit', wav([sig.L], 44100, 3, false), { sampleRate: 44100, channels: 1, frames: sig.L.length }, truth);
  await roundTrip('wav tiny (100 frames)', wav([sig.L.subarray(0, 100), sig.R.subarray(0, 100)], 44100, 2, false), { frames: 100 }, null);
  await roundTrip('wav 1 frame', wav([sig.L.subarray(0, 1)], 44100, 2, false), { frames: 1 }, null);

  // Different bit depths of the same audio should find about the same clicks.
  assert.ok(Math.abs(r16.res.stats.clicks - r24.res.stats.clicks) <= 0.1 * r24.res.stats.clicks + 2, '16 vs 24-bit click counts diverge');

  // Preview must match the full pass (it is what the user auditions).
  const outCh = await decodeAll(r24.res.blob, r24.info), inCh = await decodeAll(r24.file, r24.info);
  for (const [start, n] of [[0, 44100], [100000, 60000], [131072 - 500, 30000], [sig.L.length - 20000, 20000]]) {
    const pv = await Pipeline.previewSegment(r24.file, r24.info, start, n, { sensitivity: 5 });
    let same = 0, origOk = 0, repaired = 0, both = 0;
    for (let i = 0; i < n; i++) {
      if (pv.orig[0][i] === inCh[0][start + i]) origOk++;
      const a = Math.abs(pv.clean[0][i] - outCh[0][start + i]) < 2e-3; if (a) same++;
      const rp = pv.clean[0][i] !== pv.orig[0][i], rf = outCh[0][start + i] !== inCh[0][start + i];
      if (rp || rf) { repaired++; if (rp && rf) both++; }
    }
    assert.strictEqual(origOk, n, 'preview original mismatch');
    assert.ok(same >= n - 40, `preview@${start}: ${n - same} samples differ from full pass`);
    assert.ok(both >= 0.85 * repaired, `preview@${start}: repaired sets differ (${both}/${repaired})`);
    console.log(`ok  preview @${start} (+${n}): ${n - same} samples differ from full pass, repaired overlap ${both}/${repaired}`);
  }

  // Cancellation and bad input.
  let calls = 0;
  const cancelled = await Pipeline.fullPass(r16.file, r16.info, {}, { cancelled: () => ++calls > 1 });
  assert.strictEqual(cancelled, null);
  for (const [label, bytes] of [['mp3-ish', str('ID3\u0003' + 'x'.repeat(40))], ['empty', new Uint8Array(0)], ['wav no data', cat(str('RIFF'), u32(4, true), str('WAVE'))]]) {
    await assert.rejects(Codec.parseAudioFile(new Blob([bytes])), e => e.friendly === true, label);
  }
  console.log('ok  cancellation and rejects');

  // Throughput at 96 kHz / 24-bit.
  const hi = makeMusic({ seconds: 8, seed: 21, fs: 96000, saw: false }); addClicks(hi, { perSecond: 8, seed: 22 });
  const f = new Blob([wav([hi.L, hi.R], 96000, 3, false)]);
  const inf = await Codec.parseAudioFile(f);
  const t0 = performance.now();
  const r = await Pipeline.fullPass(f, inf, { sensitivity: 5 });
  console.log(`ok  96k/24 stereo: ${r.stats.clicks} clicks, ${(8 / ((performance.now() - t0) / 1000)).toFixed(0)}x realtime`);
  console.log('ALL PASSED');
})().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
