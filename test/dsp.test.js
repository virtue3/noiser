// Regression test for the detector/repair on synthetic material with known
// click positions. Run: node test/dsp.test.js
'use strict';
const assert = require('assert');
const { evaluate } = require('./dsp.eval.js');
const st = { sensitivity: 5 };
const ac = { saw: false };

// Clean music must be left essentially alone...
let r = evaluate('acoustic clean', { seconds: 12, seed: 1, ...ac }, null, st);
assert.ok(r.events.length <= 6 && r.damageDb < -45, 'acoustic clean: too many false repairs');
r = evaluate('mono-LP clean', { seconds: 12, seed: 2, mono: true, ...ac }, null, st);
assert.ok(r.events.length <= 6, 'mono clean: too many false repairs');
// ...including buzzy sources, whose pitch pulses look a lot like clicks.
r = evaluate('buzzy clean', { seconds: 12, seed: 1 }, null, st);
assert.ok(r.events.length <= 25 && r.damageDb < -38, 'buzzy clean: too many false repairs');
r = evaluate('96k clean', { seconds: 6, seed: 5, fs: 96000, ...ac }, null, st);
assert.ok(r.events.length <= 4, '96k clean: too many false repairs');

// Clearly audible clicks (-30 dBFS and up) must be found and reduced.
r = evaluate('acoustic clicks', { seconds: 12, seed: 1, ...ac }, { perSecond: 10, seed: 3 }, st);
assert.ok(r.loudRecall >= 0.8 && r.gainDb > 6 && r.falseEv <= 6, 'acoustic clicks');
r = evaluate('mono-LP clicks', { seconds: 12, seed: 2, mono: true, ...ac }, { perSecond: 10, seed: 4 }, st);
assert.ok(r.loudRecall >= 0.85 && r.gainDb > 6, 'mono-LP clicks');
r = evaluate('buzzy clicks', { seconds: 12, seed: 1 }, { perSecond: 10, seed: 3 }, st);
assert.ok(r.loudRecall >= 0.7 && r.gainDb > 3, 'buzzy clicks');
r = evaluate('96k clicks', { seconds: 6, seed: 5, fs: 96000, ...ac }, { perSecond: 10, seed: 6 }, st);
assert.ok(r.loudRecall >= 0.8 && r.gainDb > 6, '96k clicks');

// More sensitivity must never find fewer clicks.
const lo = evaluate('sens 3', { seconds: 8, seed: 1, ...ac }, { perSecond: 10, seed: 3 }, { sensitivity: 3 });
const hi = evaluate('sens 8', { seconds: 8, seed: 1, ...ac }, { perSecond: 10, seed: 3 }, { sensitivity: 8 });
assert.ok(hi.recall >= lo.recall, 'sensitivity is not monotonic');
console.log('ALL PASSED');
