'use strict';
const fs = require('node:fs');
const path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
if (!/<\/html>\s*$/i.test(html)) throw new Error('Unexpected content after closing HTML document.');
const scripts = html.split('<script>').slice(1).map(part => part.split('</script>')[0]);
if (!scripts.length) throw new Error('No inline application script found.');
for (const [index, source] of scripts.entries()) {
  // Parse only; never execute browser code in CI.
  new Function(source);
  console.log('Inline script', index + 1, 'syntax OK');
}
