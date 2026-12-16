#!/usr/bin/env node
'use strict';

// Cross-platform test launcher. Node 20 on CI does not expand the shell glob in
// `node --test "tests/**/*.test.js"`, so resolve the files here instead.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const testsDir = path.join(__dirname, '..', 'tests');

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile() && entry.name.endsWith('.test.js')) out.push(full);
  }
  return out;
}

const files = walk(testsDir).sort();
if (!files.length) {
  console.error(`No test files found under ${testsDir}`);
  process.exit(1);
}

const res = spawnSync(process.execPath, ['--test', ...files], {
  stdio: 'inherit',
  cwd: path.join(__dirname, '..'),
});

process.exit(res.status == null ? 1 : res.status);
