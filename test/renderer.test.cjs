'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');

test('desktop renderer uses Discord login and cannot regress to token login', () => {
  const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
  assert.match(html, /Discord account/);
  assert.match(html, /Connect Discord/);
  assert.doesNotMatch(html, /Companion token|Save connection|personal companion token/i);
});

test('desktop displays the packaged application version', () => {
  const main = fs.readFileSync(path.join(root, 'src', 'main.cjs'), 'utf8');
  const preload = fs.readFileSync(path.join(root, 'src', 'preload.cjs'), 'utf8');
  const renderer = fs.readFileSync(path.join(root, 'renderer', 'app.js'), 'utf8');
  assert.match(main, /app:version/);
  assert.match(preload, /app:version/);
  assert.match(renderer, /getVersion/);
});

test('desktop describes automatic TSM-style reload sync', () => {
  const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
  const renderer = fs.readFileSync(path.join(root, 'renderer', 'app.js'), 'utf8');
  assert.match(html, /Closing WoW is not required/);
  assert.match(renderer, /Ready for \/reload/);
  assert.doesNotMatch(renderer, /Incoming data waits until WoW is closed/);
});
