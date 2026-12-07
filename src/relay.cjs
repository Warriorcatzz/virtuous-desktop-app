'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');

const MAX_PENDING = 128;
const MAX_RECEIPTS = 256;
const MAX_EVENT_BYTES = 6 * 1024;
const MAX_BATCH_BYTES = 64 * 1024;
const MAX_BATCH = 25;
const MAX_STATE_BYTES = 2 * 1024 * 1024;
const RETENTION_SECONDS = 7 * 86400;
const plain = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const list = value => Array.isArray(value) ? value : plain(value) && Object.keys(value).length === 0 ? [] : [];
const text = (value, limit, empty = false) => typeof value === 'string' && (empty || value.length > 0) && value.length <= limit && !/[\u0000-\u001f\u007f]/u.test(value);
const boundedBytes = (value, limit, empty = false) => text(value, limit, empty) && Buffer.byteLength(value, 'utf8') <= limit;
const content = (value, limit, required = false) => typeof value === 'string' && value.length <= limit && (!required || value.trim().length > 0) && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);
const eventId = value => text(value, 200) && /^[A-Za-z0-9._:-]+$/.test(value);
const guid = value => text(value, 80) && /^Player-\d+-.+$/.test(value);
const key = value => `${value.origin.guid}\0${value.id}\0${value.fingerprint}`;

function relayWire(value) {
  const source = value.payload || {};
  const fields = ['1', value.id, value.type, value.createdAt, value.sequence, value.origin?.guid, value.origin?.name, value.origin?.realm];
  if (value.type === 'raid.signup') fields.push(source.eventId, source.action, source.raidRole || '');
  else if (value.type === 'ticket.material.create') fields.push(source.materials, source.purpose, source.bis || '', source.notes || '');
  else if (value.type === 'ticket.absence.create') fields.push(source.firstDate, source.lastDate, source.reason);
  else if (value.type === 'ticket.reply') fields.push(source.ticketKind, source.ticketId, source.message);
  else return null;
  if (fields.some(value => value == null)) return null;
  return fields.map(value => { const field = String(value); return `${Buffer.byteLength(field, 'utf8')}:${field}`; }).join('');
}

function relayFingerprint(value) {
  const wire = relayWire(value);
  if (wire == null) return null;
  let a = 1, b = 0, rolling = 5381;
  for (const byte of Buffer.from(wire, 'utf8')) {
    a = (a + byte) % 65521; b = (b + a) % 65521;
    rolling = (rolling * 33 + byte) % 4294967296;
  }
  return ((b * 65536 + a) >>> 0).toString(16).padStart(8, '0') + rolling.toString(16).padStart(8, '0');
}

function relayEvent(value, now = Math.floor(Date.now() / 1000)) {
  if (!plain(value) || !eventId(value.id) || !Number.isSafeInteger(value.createdAt) || value.createdAt < 946684800 || value.createdAt > now + 300
    || !Number.isSafeInteger(value.sequence) || value.sequence < 1 || value.sequence > 2147483647 || typeof value.fingerprint !== 'string' || !/^[0-9a-f]{16}$/.test(value.fingerprint)
    || !plain(value.origin) || !guid(value.origin.guid) || !boundedBytes(value.origin.name, 100) || !boundedBytes(value.origin.realm, 100, true)
    || !plain(value.payload)) return null;
  const source = value.payload;
  let payload;
  if (value.type === 'raid.signup') {
    if (!text(String(source.eventId ?? ''), 80) || !['signup', 'withdraw'].includes(source.action)
      || source.raidRole != null && !['', 'Tank', 'Melee'].includes(source.raidRole)) return null;
    payload = { eventId: String(source.eventId), action: source.action, raidRole: source.raidRole || '' };
  } else if (value.type === 'ticket.material.create') {
    if (!content(source.materials, 1000, true) || !content(source.purpose, 1000, true)
      || !content(source.bis ?? '', 1000) || !content(source.notes ?? '', 1000)) return null;
    payload = { materials: source.materials, purpose: source.purpose, bis: source.bis || '', notes: source.notes || '' };
  } else if (value.type === 'ticket.absence.create') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(source.firstDate) || !/^\d{4}-\d{2}-\d{2}$/.test(source.lastDate)
      || !content(source.reason, 1000, true)) return null;
    payload = { firstDate: source.firstDate, lastDate: source.lastDate, reason: source.reason };
  } else if (value.type === 'ticket.reply') {
    if (!['material', 'absence'].includes(source.ticketKind) || !text(String(source.ticketId ?? ''), 80) || !content(source.message, 1000, true)) return null;
    payload = { ticketKind: source.ticketKind, ticketId: String(source.ticketId), message: source.message };
  } else return null;
  const result = { id: value.id, createdAt: value.createdAt, sequence: value.sequence, fingerprint: value.fingerprint,
    origin: { name: value.origin.name, realm: value.origin.realm, guid: value.origin.guid }, type: value.type, payload };
  const wire = relayWire(result);
  return Buffer.byteLength(wire, 'utf8') <= MAX_EVENT_BYTES && relayFingerprint(result) === result.fingerprint ? result : null;
}

function relayReceipt(value, now = Math.floor(Date.now() / 1000)) {
  if (!plain(value) || !eventId(value.id) || !plain(value.origin) || !guid(value.origin.guid)
    || !boundedBytes(value.origin.name, 100) || !boundedBytes(value.origin.realm, 100, true) || !['accepted', 'rejected'].includes(value.status)
    || typeof value.fingerprint !== 'string' || !/^[0-9a-f]{16}$/.test(value.fingerprint)) return null;
  const result = { id: value.id, origin: { guid: value.origin.guid, name: value.origin.name, realm: value.origin.realm }, fingerprint: value.fingerprint, status: value.status };
  if (value.message != null && !boundedBytes(value.message, 300, true)) return null;
  if (value.message) result.message = value.message;
  const at = Number.isSafeInteger(value.createdAt) ? value.createdAt : now;
  if (at < now - RETENTION_SECONDS || at > now + 300) return null;
  result.createdAt = at;
  return result;
}

function relayCapability(value, now = Date.now()) {
  if (!plain(value) || value.protocol !== 1 || value.supported !== true || !Number.isSafeInteger(value.expiresAt)) return undefined;
  const expiresAt = value.expiresAt * 1000;
  if (!Number.isFinite(expiresAt) || expiresAt <= now || expiresAt > now + 24 * 60 * 60 * 1000 + 300_000) return undefined;
  return { protocol: 1, supported: true, expiresAt: value.expiresAt };
}

function statePath(file, settings) {
  if (!settings.relayStateDir || !settings.installationId || !settings.token) return null;
  // Separate accounts and pairings without storing any session secret in the
  // spool or deriving filenames from untrusted in-game character names.
  const name = createHash('sha256').update(`${path.resolve(file)}\0${settings.installationId}\0${settings.token}`).digest('hex');
  return path.join(settings.relayStateDir, `${name}.json`);
}

async function loadState(file) {
  if (!file) return {};
  try {
    if ((await fs.stat(file)).size > MAX_STATE_BYTES) return {};
    const state = JSON.parse(await fs.readFile(file, 'utf8'));
    return plain(state) && state.protocol === 1 ? state : {};
  } catch { return {}; }
}

async function saveState(file, state) {
  if (!file) return;
  const data = JSON.stringify({ protocol: 1, pending: state.pending, receipts: state.receipts });
  if (Buffer.byteLength(data, 'utf8') > MAX_STATE_BYTES) throw new Error('Background action queue exceeds its storage limit.');
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, data, { encoding: 'utf8', mode: 0o600 });
  await fs.rename(temp, file);
}

async function prepareRelay({ file, addon, settings, previousReceipts, now = Math.floor(Date.now() / 1000) }) {
  const cacheFile = statePath(file, settings), stored = await loadState(cacheFile);
  const receipts = new Map(), pending = new Map();
  for (const candidate of [...list(stored.receipts), ...list(previousReceipts)]) {
    const receipt = relayReceipt(candidate, now);
    if (receipt) receipts.set(key(receipt), receipt);
  }
  let deferred = false;
  for (const candidate of [...list(stored.pending), ...list(addon.relayOutbox)]) {
    const event = relayEvent(candidate, now);
    if (!event || receipts.has(key(event))) continue;
    if (event.createdAt < now - RETENTION_SECONDS) {
      receipts.set(key(event), { id: event.id, origin: event.origin, fingerprint: event.fingerprint, status: 'rejected', message: 'This action expired before it could synchronise.', createdAt: now });
      continue;
    }
    if (pending.has(key(event))) continue; // Keep one copy of each exact envelope.
    if (pending.size >= MAX_PENDING) { deferred = true; continue; }
    pending.set(key(event), event);
  }
  const state = { pending: [...pending.values()], receipts: [...receipts.values()].slice(-MAX_RECEIPTS) };
  const batch = [];
  for (const event of state.pending) {
    if (batch.length >= MAX_BATCH || Buffer.byteLength(JSON.stringify({ relayedEvents: [...batch, event] }), 'utf8') > MAX_BATCH_BYTES) break;
    batch.push(event);
  }
  await saveState(cacheFile, state); // Persist before the request can commit.
  return { cacheFile, state, batch, deferred, now };
}

async function finishRelay(queue, returnedReceipts) {
  const submitted = new Map(queue.batch.map(event => [key(event), event.fingerprint]));
  const receipts = new Map(queue.state.receipts.map(receipt => [key(receipt), receipt]));
  const completed = new Set();
  for (const candidate of list(returnedReceipts)) {
    const receipt = relayReceipt(candidate, queue.now);
    if (!receipt || submitted.get(key(receipt)) !== receipt.fingerprint) continue;
    completed.add(key(receipt)); receipts.set(key(receipt), receipt);
  }
  queue.state.pending = queue.state.pending.filter(event => !completed.has(key(event)));
  queue.state.receipts = [...receipts.values()].slice(-MAX_RECEIPTS);
  await saveState(queue.cacheFile, queue.state);
  return { relayReceipts: queue.state.receipts, retryRequired: queue.deferred || queue.state.pending.length > 0 };
}

module.exports = { prepareRelay, finishRelay, relayEvent, relayReceipt, relayCapability, relayFingerprint,
  MAX_PENDING, MAX_RECEIPTS, MAX_EVENT_BYTES, MAX_BATCH_BYTES, MAX_BATCH, RETENTION_SECONDS };
