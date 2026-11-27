/*
 * Noiser codec: locate the PCM sample data inside WAV / AIFF / CAF files and
 * convert between raw bytes and float samples. Files are never re-encoded as a
 * whole: the output is the input's bytes with only the repaired samples patched.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NoiserCodec = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function fail(msg) { var e = new Error(msg); e.friendly = true; throw e; }

  async function read(blob, off, len) {
    var end = Math.min(blob.size, off + len);
    if (off >= end) return new DataView(new ArrayBuffer(0));
    return new DataView(await blob.slice(off, end).arrayBuffer());
  }

  function fourcc(dv, o) {
    return String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
  }

  function u64(dv, o, le) {
    var a = dv.getUint32(o, le), b = dv.getUint32(o + 4, le);
    return le ? b * 4294967296 + a : a * 4294967296 + b;
  }

  function ext80(dv, o) {
    var exp = dv.getUint16(o) & 0x7fff;
    var hi = dv.getUint32(o + 2), lo = dv.getUint32(o + 6);
    if (exp === 0 && hi === 0 && lo === 0) return 0;
    return (hi * 4294967296 + lo) * Math.pow(2, exp - 16383 - 63);
  }

  var COMPRESSED = 'This file uses compressed audio. Bounce it from Logic as WAV or AIFF (PCM) instead.';

  async function parseWav(blob, rf64) {
    var size = blob.size, pos = 12, fmt = null, data = null, ds64Data = null;
    while (pos + 8 <= size) {
      var h = await read(blob, pos, 8);
      var id = fourcc(h, 0), sz = h.getUint32(4, true);
      if (id === 'ds64') {
        var d = await read(blob, pos + 8, 16);
        if (d.byteLength >= 16) ds64Data = u64(d, 8, true);
      } else if (id === 'fmt ') {
        var f = await read(blob, pos + 8, Math.min(sz, 40));
        if (f.byteLength < 16) fail('This WAV file has a damaged header.');
        fmt = { tag: f.getUint16(0, true), channels: f.getUint16(2, true), rate: f.getUint32(4, true), blockAlign: f.getUint16(12, true), bits: f.getUint16(14, true) };
        if (fmt.tag === 0xfffe && f.byteLength >= 26) fmt.tag = f.getUint16(24, true);
      } else if (id === 'data') {
        var bytes = sz;
        if (rf64 && sz === 0xffffffff && ds64Data != null) bytes = ds64Data;
        if (bytes === 0 || bytes === 0xffffffff || pos + 8 + bytes > size) bytes = size - (pos + 8);
        data = { offset: pos + 8, bytes: bytes };
        if (fmt) break;
        sz = bytes;
      }
      pos += 8 + sz + (sz & 1);
    }
    if (!fmt || !data) fail('This WAV file has no audio data in it.');
    if (fmt.tag !== 1 && fmt.tag !== 3) fail(COMPRESSED);
    var bps = fmt.channels ? (fmt.blockAlign / fmt.channels) || fmt.bits / 8 : 0;
    return finish({
      container: 'wav', sampleRate: fmt.rate, channels: fmt.channels, bytesPerSample: bps,
      kind: fmt.tag === 3 ? 'float' : (bps === 1 ? 'uint8' : 'int'), littleEndian: true,
      bits: fmt.bits, dataOffset: data.offset, dataBytes: data.bytes
    });
  }

  async function parseAiff(blob, aifc) {
    var size = blob.size, pos = 12, comm = null, ssnd = null;
    while (pos + 8 <= size) {
      var h = await read(blob, pos, 8);
      var id = fourcc(h, 0), sz = h.getUint32(4);
      if (id === 'COMM') {
        var c = await read(blob, pos + 8, Math.min(sz, 22));
        if (c.byteLength < 18) fail('This AIFF file has a damaged header.');
        comm = { channels: c.getInt16(0), frames: c.getUint32(2), bits: c.getInt16(6), rate: ext80(c, 8), comp: aifc && c.byteLength >= 22 ? fourcc(c, 18) : 'NONE' };
      } else if (id === 'SSND') {
        var s = await read(blob, pos + 8, 8);
        var off = s.byteLength >= 4 ? s.getUint32(0) : 0;
        var bytes = sz - 8 - off;
        if (sz === 0 || pos + 8 + sz > size) bytes = size - (pos + 16 + off);
        ssnd = { offset: pos + 16 + off, bytes: bytes };
        if (sz === 0) break;
      }
      if (comm && ssnd) break;
      pos += 8 + sz + (sz & 1);
    }
    if (!comm || !ssnd) fail('This AIFF file has no audio data in it.');
    var kind = 'int', le = false, bps = Math.ceil(comm.bits / 8);
    switch (comm.comp) {
      case 'NONE': case 'twos': case 'in24': case 'in32': break;
      case 'sowt': le = true; break;
      case 'fl32': case 'FL32': kind = 'float'; bps = 4; break;
      case 'fl64': case 'FL64': kind = 'float'; bps = 8; break;
      default: fail(COMPRESSED);
    }
    var info = finish({
      container: 'aiff', sampleRate: comm.rate, channels: comm.channels, bytesPerSample: bps,
      kind: kind, littleEndian: le, bits: kind === 'float' ? bps * 8 : comm.bits, dataOffset: ssnd.offset, dataBytes: ssnd.bytes
    });
    if (comm.frames > 0 && comm.frames < info.frames) info.frames = comm.frames;
    return info;
  }

  async function parseCaf(blob) {
    var size = blob.size, pos = 8, desc = null, data = null;
    while (pos + 12 <= size) {
      var h = await read(blob, pos, 12);
      var id = fourcc(h, 0), neg = h.getInt32(4) < 0, sz = u64(h, 4, false);
      if (id === 'desc') {
        var d = await read(blob, pos + 12, 32);
        if (d.byteLength < 32) fail('This CAF file has a damaged header.');
        desc = { rate: d.getFloat64(0), format: fourcc(d, 8), flags: d.getUint32(12), bytesPerPacket: d.getUint32(16), channels: d.getUint32(24), bits: d.getUint32(28) };
      } else if (id === 'data') {
        var bytes = neg || pos + 12 + sz > size ? size - (pos + 12) : sz;
        data = { offset: pos + 16, bytes: bytes - 4 };
        if (neg) break;
        sz = bytes;
      }
      if (desc && data) break;
      pos += 12 + sz;
    }
    if (!desc || !data) fail('This CAF file has no audio data in it.');
    if (desc.format !== 'lpcm') fail(COMPRESSED);
    var bps = desc.channels ? desc.bytesPerPacket / desc.channels : 0;
    return finish({
      container: 'caf', sampleRate: desc.rate, channels: desc.channels, bytesPerSample: bps,
      kind: (desc.flags & 1) ? 'float' : 'int', littleEndian: !!(desc.flags & 2),
      bits: desc.bits, dataOffset: data.offset, dataBytes: data.bytes
    });
  }

  function finish(info) {
    var b = info.bytesPerSample;
    var ok = info.kind === 'float' ? (b === 4 || b === 8) : (b === 1 || b === 2 || b === 3 || b === 4);
    if (!ok || !(info.channels >= 1) || !(info.sampleRate >= 4000)) fail('This file uses a sample format Noiser does not understand.');
    info.frameBytes = b * info.channels;
    info.frames = Math.floor(Math.max(0, info.dataBytes) / info.frameBytes);
    if (!info.frames) fail('This file has no audio in it.');
    return info;
  }

  // Returns a description of where and how the samples are stored, or throws
  // an Error with .friendly = true and a message fit to show the user.
  async function parseAudioFile(blob) {
    var h = await read(blob, 0, 12);
    if (h.byteLength < 12) fail('This file is too small to be audio.');
    var id = fourcc(h, 0), kind = fourcc(h, 8);
    if ((id === 'RIFF' || id === 'RF64') && kind === 'WAVE') return parseWav(blob, id === 'RF64');
    if (id === 'FORM' && (kind === 'AIFF' || kind === 'AIFC')) return parseAiff(blob, kind === 'AIFC');
    if (id === 'caff') return parseCaf(blob);
    fail('Noiser reads WAV, AIFF and CAF files. Bounce the recording from Logic as WAV or AIFF and drop that here.');
  }

  // Decode nFrames interleaved frames starting at u8[byteOff] into outs[c][outOff...].
  function decodeFrames(u8, byteOff, nFrames, info, outs, outOff) {
    var bps = info.bytesPerSample, fb = info.frameBytes, le = info.littleEndian, kind = info.kind;
    var dv = kind === 'float' ? new DataView(u8.buffer, u8.byteOffset, u8.byteLength) : null;
    for (var c = 0; c < info.channels; c++) {
      var out = outs[c], p = byteOff + c * bps, i;
      if (kind === 'float') {
        if (bps === 4) for (i = 0; i < nFrames; i++, p += fb) out[outOff + i] = dv.getFloat32(p, le);
        else for (i = 0; i < nFrames; i++, p += fb) out[outOff + i] = dv.getFloat64(p, le);
      } else if (kind === 'uint8') {
        for (i = 0; i < nFrames; i++, p += fb) out[outOff + i] = (u8[p] - 128) / 128;
      } else if (bps === 1) {
        for (i = 0; i < nFrames; i++, p += fb) out[outOff + i] = (u8[p] << 24 >> 24) / 128;
      } else if (bps === 2) {
        if (le) for (i = 0; i < nFrames; i++, p += fb) out[outOff + i] = ((u8[p] | (u8[p + 1] << 8)) << 16 >> 16) / 32768;
        else for (i = 0; i < nFrames; i++, p += fb) out[outOff + i] = ((u8[p + 1] | (u8[p] << 8)) << 16 >> 16) / 32768;
      } else if (bps === 3) {
        if (le) for (i = 0; i < nFrames; i++, p += fb) out[outOff + i] = ((u8[p] | (u8[p + 1] << 8) | (u8[p + 2] << 16)) << 8 >> 8) / 8388608;
        else for (i = 0; i < nFrames; i++, p += fb) out[outOff + i] = ((u8[p + 2] | (u8[p + 1] << 8) | (u8[p] << 16)) << 8 >> 8) / 8388608;
      } else {
        if (le) for (i = 0; i < nFrames; i++, p += fb) out[outOff + i] = (u8[p] | (u8[p + 1] << 8) | (u8[p + 2] << 16) | (u8[p + 3] << 24)) / 2147483648;
        else for (i = 0; i < nFrames; i++, p += fb) out[outOff + i] = (u8[p + 3] | (u8[p + 2] << 8) | (u8[p + 1] << 16) | (u8[p] << 24)) / 2147483648;
      }
    }
  }

  // Overwrite `count` samples of channel ch, starting at the frame stored at
  // u8[byteOff], with src[srcOff...].
  function encodeSamples(u8, byteOff, info, ch, src, srcOff, count) {
    var bps = info.bytesPerSample, fb = info.frameBytes, le = info.littleEndian, kind = info.kind;
    var p = byteOff + ch * bps, i, v;
    if (kind === 'float') {
      var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
      for (i = 0; i < count; i++, p += fb) {
        if (bps === 4) dv.setFloat32(p, src[srcOff + i], le); else dv.setFloat64(p, src[srcOff + i], le);
      }
      return;
    }
    if (kind === 'uint8') {
      for (i = 0; i < count; i++, p += fb) {
        v = Math.round(src[srcOff + i] * 128) + 128;
        u8[p] = v < 0 ? 0 : v > 255 ? 255 : v;
      }
      return;
    }
    var scale = Math.pow(2, 8 * bps - 1), max = scale - 1;
    for (i = 0; i < count; i++, p += fb) {
      v = Math.round(src[srcOff + i] * scale);
      if (v > max) v = max; else if (v < -scale) v = -scale;
      for (var b = 0; b < bps; b++) u8[le ? p + b : p + bps - 1 - b] = (v >> (8 * b)) & 255;
    }
  }

  function describe(info) {
    var rate = info.sampleRate % 1000 === 0 ? (info.sampleRate / 1000) + ' kHz' : (info.sampleRate / 1000).toFixed(1) + ' kHz';
    var ch = info.channels === 1 ? 'mono' : info.channels === 2 ? 'stereo' : info.channels + ' channels';
    return [info.container.toUpperCase(), info.bits + '-bit' + (info.kind === 'float' ? ' float' : ''), rate, ch];
  }

  return { parseAudioFile: parseAudioFile, decodeFrames: decodeFrames, encodeSamples: encodeSamples, describe: describe };
});
