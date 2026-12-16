#!/usr/bin/env node
'use strict';

// Parse every inline <script> block in an HTML file with vm.Script.
// Catches JS syntax errors in index.html that browsers would silently skip.

const fs = require('fs');
const vm = require('vm');
const path = require('path');

const file = process.argv[2] || path.join(__dirname, '..', 'index.html');
const html = fs.readFileSync(file, 'utf8');
const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
let m, n = 0, fail = 0;

while ((m = re.exec(html)) !== null) {
  const attrs = m[1] || '';
  if (/\bsrc\s*=/.test(attrs)) continue;
  const code = m[2];
  if (!code.trim()) continue;
  n++;
  try {
    new vm.Script(code, { filename: `inline-script-${n}.js` });
  } catch (e) {
    fail++;
    console.error(`FAIL script #${n} (html offset ${m.index}): ${e.message}`);
  }
}

console.log(`checked ${n} inline scripts in ${path.basename(file)}, ${fail} failed`);

// CSP extraction moved the dashboard's single script to /assets/app.js. Parse it
// too, or a syntax error there would only surface in the browser.
const external = path.join(__dirname, '..', 'public', 'app.js');
if (fs.existsSync(external)) {
  try {
    new vm.Script(fs.readFileSync(external, 'utf8'), { filename: 'public/app.js' });
    console.log('checked public/app.js, 0 failed');
  } catch (e) {
    console.error('FAIL public/app.js:', e.message);
    fail++;
  }
}

process.exit(fail ? 1 : 0);
