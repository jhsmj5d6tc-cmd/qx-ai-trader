'use strict';
const fs = require('node:fs');
const html = fs.readFileSync(require('node:path').join(__dirname, 'index.html'), 'utf8');
const scripts = [...html.matchAll(/<script(?![^>]*\\bsrc=)[^>]*>([\\s\\S]*?)<\\/script>/gi)];
if (!scripts.length) throw new Error('No inline application script found.');
for (const [index, match] of scripts.entries()) {
  // Parse only; do not execute browser code in CI.
  new Function(match[1]);
  console.log('Inline script', index + 1, 'syntax OK');
}
