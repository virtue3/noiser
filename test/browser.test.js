// Runs the built page's self-test in headless Chrome over the DevTools protocol
// (no dependencies; needs Node 22+ for the built-in WebSocket).
// Run: node test/browser.test.js [screenshot.png]
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const candidates = [
  process.env.CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium'
].filter(Boolean);
const chrome = candidates.find(p => fs.existsSync(p));
if (!chrome) { console.error('No Chrome/Edge found; set CHROME=/path/to/browser'); process.exit(2); }

// PAGE=https://... tests a deployed copy instead of the local build.
const page = process.env.PAGE || 'file:///' + path.resolve(__dirname, '..', 'dist', 'noiser.html').replace(/\\/g, '/');
const port = 9300 + Math.floor(Math.random() * 500);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'noiser-chrome-'));
const shot = process.argv[2];
const width = +process.env.WIDTH || 1100, height = +process.env.HEIGHT || 1000;

const proc = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', '--autoplay-policy=no-user-gesture-required',
  `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, `--window-size=${width},${height}`, 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async function () {
  let target;
  for (let i = 0; i < 50 && !target; i++) {
    await sleep(200);
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(t => t.type === 'page'); } catch (e) { /* not up yet */ }
  }
  if (!target) throw new Error('browser did not start');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const waiting = new Map(), logs = [];
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
    else if (m.method === 'Runtime.consoleAPICalled') logs.push('console.' + m.params.type + ': ' + m.params.args.map(a => a.value || a.description).join(' '));
    else if (m.method === 'Runtime.exceptionThrown') logs.push('EXCEPTION: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
  };
  const send = (method, params) => new Promise(res => { const k = ++id; waiting.set(k, res); ws.send(JSON.stringify({ id: k, method, params })); });
  const evaluate = async expr => (await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result?.result?.value;
  await send('Runtime.enable'); await send('Page.enable');
  await send('Page.navigate', { url: page + '#selftest' });

  let title = '';
  for (let i = 0; i < 150; i++) { await sleep(200); title = await evaluate('document.title'); if (/SELFTEST/.test(title)) break; }
  const result = await evaluate('document.getElementById("selftest").textContent');
  console.log(title, result);
  console.log('headline:', await evaluate('document.getElementById("headline").textContent'), '|', await evaluate('document.getElementById("sub").textContent'));

  // Playback: start, switch modes, and make sure the playhead advances.
  await evaluate('document.getElementById("selftest").hidden = true; document.getElementById("play").click()');
  await sleep(1500);
  const t1 = await evaluate('document.getElementById("play").getAttribute("aria-label")');
  await evaluate('document.querySelector(\'[data-mode="diff"]\').click()');
  await sleep(1200);
  const now = await evaluate('document.getElementById("tNow").textContent');
  console.log('playback:', t1, 'time', now);
  if (shot) {
    const png = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(shot, Buffer.from(png.result.data, 'base64'));
    console.log('screenshot:', shot);
  }
  await evaluate('document.getElementById("play").click()');
  // Optional: push a real-sized recording through (BIGFILE=/path/to.wav).
  if (process.env.BIGFILE) {
    const big = path.resolve(process.env.BIGFILE), size = fs.statSync(big).size;
    const doc = await send('DOM.getDocument', {});
    const node = await send('DOM.querySelector', { nodeId: doc.result.root.nodeId, selector: '#fileInput' });
    const t0 = Date.now();
    await send('DOM.setFileInputFiles', { nodeId: node.result.nodeId, files: [big] });
    await sleep(1500);
    console.log('big file:', await evaluate('document.getElementById("fileMeta").textContent'));
    // Audition while the full pass is still running.
    const p0 = Date.now();
    await evaluate('document.getElementById("play").click()');
    let started = -1;
    for (let i = 0; i < 100 && started < 0; i++) { await sleep(100); if (await evaluate('document.getElementById("tNow").textContent') !== '0:00') started = Date.now() - p0; }
    console.log('playhead reached 0:01 after', started, 'ms (while: ' + await evaluate('document.getElementById("headline").textContent') + ')');
    await evaluate('document.getElementById("play").click()');
    let head = '';
    for (let i = 0; i < 3000; i++) { await sleep(500); head = await evaluate('document.getElementById("headline").textContent'); if (/repaired|No clicks/.test(head)) break; }
    const secs = (Date.now() - t0) / 1000;
    const outSize = await evaluate('fetch(document.getElementById("download").href).then(r => r.blob()).then(b => b.size)');
    const heap = await evaluate('performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1e6) : -1');
    console.log(`big file done in ${secs.toFixed(1)} s: ${head} | ${await evaluate('document.getElementById("sub").textContent')}`);
    console.log(`output ${outSize} bytes (input ${size}) ${outSize === size ? 'OK' : 'MISMATCH'}; main-thread JS heap ${heap} MB`);
    if (shot) {
      const png2 = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(shot.replace(/\.png$/, '-big.png'), Buffer.from(png2.result.data, 'base64'));
    }
    if (outSize !== size) logs.push('EXCEPTION: big file output size mismatch');
  }
  if (logs.length) console.log(logs.join('\n'));
  const ok = title === 'SELFTEST PASS' && t1 === 'Pause' && now !== '0:00' && !logs.some(l => /EXCEPTION|console.error/.test(l));
  console.log(ok ? 'BROWSER TEST PASSED' : 'BROWSER TEST FAILED');
  ws.close(); proc.kill();
  await sleep(300);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* profile still locked; harmless */ }
  process.exit(ok ? 0 : 1);
})().catch(e => { console.error(e); proc.kill(); process.exit(1); });
