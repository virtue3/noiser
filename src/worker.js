/* Noiser worker: runs the pipeline off the main thread. */
(function () {
  'use strict';
  var Codec = self.NoiserCodec, Pipeline = self.NoiserPipeline, DSP = self.NoiserDSP;
  var file = null, info = null, currentJob = 0, previewState = DSP.createState();

  function reportError(e, extra) {
    var msg = { type: 'error', message: e && e.friendly ? e.message : 'Something went wrong while processing: ' + (e && e.message ? e.message : e) };
    for (var k in extra) msg[k] = extra[k];
    self.postMessage(msg);
  }

  self.onmessage = async function (ev) {
    var m = ev.data;
    try {
      if (m.type === 'open') {
        currentJob = 0; file = m.file; info = null;
        info = await Codec.parseAudioFile(file);
        self.postMessage({ type: 'opened', info: info, token: m.token });
      } else if (m.type === 'process') {
        if (!info) return;
        var job = currentJob = m.job;
        var result = await Pipeline.fullPass(file, info, m.settings, {
          cancelled: function () { return currentJob !== job; },
          progress: function (p) {
            p.type = 'progress'; p.job = job;
            self.postMessage(p, [p.peak.buffer, p.rms.buffer, p.clicks.buffer]);
          }
        });
        if (result && currentJob === job) self.postMessage({ type: 'done', job: job, blob: result.blob, stats: result.stats });
      } else if (m.type === 'cancel') {
        currentJob = 0;
      } else if (m.type === 'preview') {
        if (!info) return;
        var r = await Pipeline.previewSegment(file, info, m.start, m.frames, m.settings, previewState);
        var transfer = [];
        r.orig.forEach(function (a) { transfer.push(a.buffer); });
        r.clean.forEach(function (a) { transfer.push(a.buffer); });
        self.postMessage({ type: 'preview', id: m.id, start: m.start, frames: m.frames, orig: r.orig, clean: r.clean }, transfer);
      }
    } catch (e) {
      reportError(e, { token: m.token, job: m.job, id: m.id, during: m.type });
    }
  };
})();
