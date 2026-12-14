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
  assert.match(fs.readFileSync(path.join(root, 'renderer', 'sync-status.js'), 'utf8'), /Ready for \/reload/);
  assert.doesNotMatch(renderer, /Incoming data waits until WoW is closed/);
});

test('partial manual and automatic sync results do not report complete success', () => {
  const { syncOutcome } = require('../renderer/sync-status.js');
  for (const automatic of [false, true]) {
    const outcome = syncOutcome([{ retryRequired: false }, { retryRequired: true }], '2026-12-14T20:00:00Z', automatic);
    assert.equal(outcome.error, true);
    assert.equal(outcome.state, 'Sync incomplete');
    assert.doesNotMatch(outcome.className, /ok/);
    assert.match(outcome.text, /Partially synchronised.*retry automatically/);
    assert.doesNotMatch(outcome.text, /Completed|Automatically synchronised/);
    assert.equal(syncOutcome([{ retryRequired: false }], '2026-12-14T20:00:00Z', automatic).state, 'Ready for /reload');
  }
});
