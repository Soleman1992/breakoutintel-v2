#!/usr/bin/env node
'use strict';

// Syntax-check every backend .js file with `node --check`.
// Used by `npm run verify` and CI so a syntax error can never merge unnoticed.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const roots = process.argv.slice(2).length ? process.argv.slice(2) : ['src', 'scripts', 'tests'];
const files = [];

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.isFile() && entry.name.endsWith('.js')) files.push(full);
  }
}

for (const root of roots) {
  if (!fs.existsSync(root)) {
    console.error(`checkSyntax: path not found: ${root}`);
    process.exit(1);
  }
  walk(root);
}

let failed = 0;
for (const file of files) {
  const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (res.status !== 0) {
    failed++;
    console.error(`FAIL ${file}\n${res.stderr || ''}`);
  }
}

console.log(`checked ${files.length} JS files, ${failed} failed`);
process.exit(failed ? 1 : 0);
