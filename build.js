// Bundles everything into one self-contained file: docs/index.html
// (docs/ is what GitHub Pages serves, so the built file is committed.)
// Run: node build.js
'use strict';
const fs = require('fs');
const path = require('path');
const src = f => fs.readFileSync(path.join(__dirname, 'src', f), 'utf8');

const worker = ['dsp.js', 'codec.js', 'pipeline.js', 'worker.js'].map(src).join('\n;\n');
const app = src('app.js');
for (const [name, code] of [['worker', worker], ['app', app]]) {
  if (/<\/script/i.test(code)) throw new Error(name + ' code contains a closing script tag');
}
// Function replacers so "$" sequences in the code are not treated as patterns.
const html = src('index.html')
  .replace('/*__WORKER__*/', () => worker)
  .replace('/*__APP__*/', () => app);

fs.mkdirSync(path.join(__dirname, 'docs'), { recursive: true });
const out = path.join(__dirname, 'docs', 'index.html');
fs.writeFileSync(out, html);
console.log('wrote ' + out + ' (' + (html.length / 1024).toFixed(0) + ' KB)');
