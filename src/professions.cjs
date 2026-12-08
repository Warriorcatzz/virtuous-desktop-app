'use strict';
const { createHash } = require('node:crypto');

const GUILD_ID = '991209303082012702';
const ENDPOINT = `https://data.virtuous.dk/api/v1/guilds/${GUILD_ID}/companion-professions?env=live`;
const MAX_BYTES = 512 * 1024;
const MAX_DIRECTORY = 20_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const acknowledged = new Map();
const plain = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const list = value => Array.isArray(value) ? value : plain(value) && Object.keys(value).length === 0 ? [] : null;
const text = (value, max, empty = false) => typeof value === 'string' && (empty || value.trim()) && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value) ? value.trim() : null;
const integer = (value, max = 2147483647, min = 1) => Number.isSafeInteger(value) && value >= min && value <= max;
const alias = value => typeof value === 'string' ? value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en-US') : '';
const CATEGORIES = new Set(['armor', 'weapon', 'consumable', 'enchant', 'materials', 'bags', 'other']);

function ownedCharacters(characters) {
  const aliases = new Map();
  for (const character of Array.isArray(characters) ? characters : []) {
    if (!plain(character) || !UUID.test(character.id)) continue;
    for (const value of [character.name, character.wowName, character.firstName, character.first_name]) {
      const name = alias(value); if (!name) continue;
      if (!aliases.has(name)) aliases.set(name, new Set());
      aliases.get(name).add(character.id);
    }
  }
  return aliases;
}

function professionSnapshots(scans, characters) {
  const aliases = ownedCharacters(characters), snapshots = [], seen = new Set();
  let skipped = 0;
  const visit = (value, depth = 0) => {
    if (!plain(value) || depth > 3) return;
    if (!('profession' in value)) {
      for (const child of Object.values(value).slice(0, 500)) visit(child, depth + 1);
      return;
    }
    const character = value.character, profession = value.profession, recipes = list(value.recipes);
    const owners = aliases.get(alias(character?.name));
    const scannedAt = typeof value.scannedAt === 'number' && Number.isFinite(value.scannedAt) ? new Date(value.scannedAt * 1000) : null;
    const coverageValid = value.complete === true ? !('catalogueVersion' in value)
      : value.complete === false && text(value.catalogueVersion, 100) && /^[A-Za-z0-9._:-]{1,100}$/.test(value.catalogueVersion);
    if (!coverageValid || !plain(character) || !text(character.guid, 80) || !/^[A-Za-z0-9]+(?:[-:][A-Za-z0-9]+)*[-:]?$/.test(character.guid) || !text(character.name, 160) || !text(character.realm, 100)
      || owners?.size !== 1 || !plain(profession) || !integer(profession.id) || !text(profession.name, 100)
      || !integer(profession.rank, 10000, 0) || !integer(profession.maxRank, 10000, 0) || profession.rank > profession.maxRank
      || value.complete === false && profession.rank === 0
      || !recipes || recipes.length > 2000 || profession.rank === 0 && recipes.length || !scannedAt || !Number.isFinite(scannedAt.getTime()) || scannedAt.getTime() < 946684800000 || scannedAt.getTime() > Date.now() + 300_000
      || typeof value.scanId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(value.scanId)) { skipped++; return; }
    const normalized = [], recipeIds = new Set();
    for (const recipe of recipes) {
      if (!plain(recipe) || !integer(recipe.id) || recipeIds.has(recipe.id) || !text(recipe.name, 160)
        || recipe.itemId != null && !integer(recipe.itemId) || recipe.itemName != null && !text(recipe.itemName, 160)
        || recipe.itemLink != null && (!text(recipe.itemLink, 1000) || !/(?:^item:|\|Hitem:)/.test(recipe.itemLink))) { skipped++; return; }
      recipeIds.add(recipe.id);
      normalized.push({ id: recipe.id, name: recipe.name.trim(), ...(recipe.itemId == null ? {} : { itemId: recipe.itemId }),
        ...(recipe.itemName == null ? {} : { itemName: recipe.itemName.trim() }), ...(recipe.itemLink == null ? {} : { itemLink: recipe.itemLink.trim() }) });
    }
    const characterId = [...owners][0], key = `${characterId}:${profession.id}`;
    if (seen.has(key)) { skipped++; return; }
    seen.add(key);
    snapshots.push({ characterId, character: { guid: character.guid.trim(), name: character.name.trim(), realm: character.realm.trim() },
      profession: { id: profession.id, name: profession.name.trim(), rank: profession.rank, maxRank: profession.maxRank },
      recipes: normalized, scannedAt: scannedAt.toISOString(), scanId: value.scanId, complete: value.complete,
      ...(value.complete === false ? { catalogueVersion: value.catalogueVersion } : {}) });
  };
  if (Array.isArray(scans)) scans.slice(0, 500).forEach(scan => visit(scan)); else visit(scans);
  return { snapshots, skipped };
}

function professionDirectory(value, { fromLua = false } = {}) {
  if (!Array.isArray(value) || value.length > MAX_DIRECTORY) throw new Error('Invalid profession directory.');
  return value.map(recipe => {
    const crafters = fromLua ? list(recipe?.crafters) : recipe?.crafters;
    if (!plain(recipe) || !integer(recipe.id) || !text(recipe.name, 200) || !plain(recipe.profession) || !integer(recipe.profession.id)
      || !text(recipe.profession.name, 100) || !Array.isArray(crafters) || crafters.length > 5000
      || recipe.itemId != null && !integer(recipe.itemId) || recipe.itemName != null && !text(recipe.itemName, 200)) throw new Error('Invalid profession directory.');
    const metadata = {};
    if (recipe.category != null) {
      if (!CATEGORIES.has(recipe.category)) throw new Error('Invalid profession category.');
      metadata.category = recipe.category;
    }
    for (const field of ['armorType', 'slot', 'description']) {
      if (recipe[field] == null) continue;
      const value = text(recipe[field], field === 'description' ? 4000 : 80, field === 'description');
      if (value === null) throw new Error('Invalid profession metadata.');
      metadata[field] = value;
    }
    for (const [field, max] of [['itemClassId', 255], ['itemSubclassId', 255], ['inventoryType', 255], ['quality', 7], ['requiredSkill', 10000]]) {
      if (recipe[field] == null) continue;
      if (!integer(recipe[field], max, 0)) throw new Error('Invalid profession metadata.');
      metadata[field] = recipe[field];
    }
    return { id: recipe.id, name: recipe.name, ...(recipe.itemId == null ? {} : { itemId: recipe.itemId }), ...(recipe.itemName == null ? {} : { itemName: recipe.itemName }),
      ...metadata,
      profession: { id: recipe.profession.id, name: recipe.profession.name }, crafters: crafters.map(crafter => {
        if (!plain(crafter) || !text(crafter.characterName, 100) || !text(crafter.discordName, 100) || !text(crafter.realm, 100)
          || !integer(crafter.rank, 10000, 0) || !integer(crafter.maxRank, 10000, crafter.rank) || typeof crafter.scannedAt !== 'string' || !Number.isFinite(Date.parse(crafter.scannedAt))) throw new Error('Invalid profession directory.');
        return { characterName: crafter.characterName,
          discordName: crafter.discordName, realm: crafter.realm, rank: crafter.rank, maxRank: crafter.maxRank, scannedAt: crafter.scannedAt };
      }) };
  });
}

function professionCatalogue(value) {
  if (value == null) return undefined;
  if (!plain(value) || !text(value.version, 100) || !(text(value.build, 100) || integer(value.build, 10_000_000))
    || !text(value.sourceUrl, 2000) || !integer(value.recipeCount, MAX_DIRECTORY, 0) || value.coverage !== 'client-records'
    || typeof value.updatedAt !== 'string' || value.updatedAt.length > 100 || !Number.isFinite(Date.parse(value.updatedAt))) throw new Error('Invalid profession catalogue.');
  const source = new URL(value.sourceUrl);
  if (source.protocol !== 'https:' || source.username || source.password) throw new Error('Invalid profession catalogue source.');
  return { version: value.version, build: value.build, sourceUrl: source.href, recipeCount: value.recipeCount, coverage: value.coverage, updatedAt: value.updatedAt };
}

function envelope(value) {
  if (!plain(value) || value.protocol !== 1 || value.guild_id !== GUILD_ID || value.env !== 'live') throw new Error('Invalid profession sync response.');
  return value;
}

async function responseJson(response, maxBytes) {
  // Bound streamed responses before parsing, including servers without a
  // Content-Length header. Tests and older fetch adapters may expose json only.
  if (!response.body?.getReader) {
    const value = await response.json();
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') > maxBytes) throw new Error('Profession response exceeds the sync limit.');
    return value;
  }
  const reader = response.body.getReader(), chunks = []; let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) { await reader.cancel(); throw new Error('Profession response exceeds the sync limit.'); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function syncProfessions({ file, addon, inbound, settings, previousDirectory, previousCatalogue }) {
  let directory = [], catalogue, retryRequired = false;
  const cached = previousDirectory ?? addon.professionDirectory ?? [];
  let usedPrevious = false;
  try { directory = professionDirectory(list(cached) ?? cached, { fromLua: true }); usedPrevious = previousDirectory != null; }
  catch { try { directory = professionDirectory(list(addon.professionDirectory) ?? [], { fromLua: true }); } catch { /* Invalid old data is never forwarded. */ } }
  try { catalogue = professionCatalogue(usedPrevious ? previousCatalogue : addon.professionCatalogue); } catch { /* Invalid cached metadata is excluded. */ }
  const notices = [];
  const result = () => ({ professionDirectory: directory, professionCatalogue: catalogue, notices, retryRequired });
  if (new URL(settings.apiUrl).origin !== 'https://virtuous.dk' || !/^[A-Za-z0-9_-]{43}$/.test(settings.token) || !UUID.test(settings.installationId)) return result();
  const headers = { authorization: `Bearer ${settings.token}`, 'x-virtuous-installation-id': settings.installationId };
  const cacheKey = createHash('sha256').update(`${file}\0${settings.installationId}\0${settings.token}`).digest('hex');
  if (!acknowledged.has(cacheKey)) {
    if (acknowledged.size >= 100) acknowledged.delete(acknowledged.keys().next().value);
    acknowledged.set(cacheKey, new Map());
  }
  const accepted = acknowledged.get(cacheKey);
  const fingerprint = snapshot => createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  try {
    const { snapshots, skipped } = professionSnapshots(addon.professionScans, inbound.characters);
    if (skipped) {
      retryRequired = true;
      notices.push('Some profession scans are incomplete or do not match one of your registered characters. They remain saved for a later sync.');
    }
    const pending = snapshots.filter(snapshot => accepted.get(`${snapshot.characterId}:${snapshot.profession.id}`) !== fingerprint(snapshot));
    const batches = []; let batch = [];
    for (const snapshot of pending) {
      if (Buffer.byteLength(JSON.stringify({ protocol: 1, snapshots: [snapshot] }), 'utf8') > MAX_BYTES) {
        notices.push('A profession scan exceeds the upload limit and remains saved.'); continue;
      }
      if (batch.length === 8 || Buffer.byteLength(JSON.stringify({ protocol: 1, snapshots: [...batch, snapshot] }), 'utf8') > MAX_BYTES) { batches.push(batch); batch = []; }
      batch.push(snapshot);
    }
    if (batch.length) batches.push(batch);
    let unavailable = false;
    for (const snapshots of batches) {
      const response = await fetch(ENDPOINT, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ protocol: 1, snapshots }), signal: AbortSignal.timeout(30_000) });
      if (response.status === 404) { retryRequired = true; unavailable = true; break; }
      if (!response.ok) throw new Error(`Profession upload failed (${response.status}).`);
      const reply = envelope(await responseJson(response, 8 * 1024 * 1024));
      if (!Array.isArray(reply.acks)) throw new Error('Invalid profession upload acknowledgement.');
      for (const snapshot of snapshots) {
        if (reply.acks.some(ack => ack?.characterId === snapshot.characterId && ack.professionId === snapshot.profession.id && ack.scanId === snapshot.scanId && ['accepted', 'duplicate', 'stale'].includes(ack.status))) {
          accepted.set(`${snapshot.characterId}:${snapshot.profession.id}`, fingerprint(snapshot));
        } else throw new Error('Missing profession upload acknowledgement.');
      }
    }
    if (unavailable) return result();
    const collected = [], keys = new Set(); let offset = 0, bytes = 0, nextCatalogue;
    for (let page = 0; page <= MAX_DIRECTORY / 500; page++) {
      const response = await fetch(`${ENDPOINT}&limit=500&offset=${offset}`, { headers, signal: AbortSignal.timeout(15_000) });
      if (response.status === 404) { retryRequired = true; return result(); }
      if (!response.ok) throw new Error(`Profession directory sync failed (${response.status}).`);
      const reply = envelope(await responseJson(response, 8 * 1024 * 1024)), entries = professionDirectory(reply.professionDirectory);
      const pageCatalogue = professionCatalogue(reply.catalogue);
      if (offset === 0) nextCatalogue = pageCatalogue;
      else if (JSON.stringify(pageCatalogue) !== JSON.stringify(nextCatalogue)) throw new Error('Profession catalogue changed during sync.');
      bytes += Buffer.byteLength(JSON.stringify(entries), 'utf8');
      if (bytes > 32 * 1024 * 1024) throw new Error('Profession directory exceeds the sync limit.');
      if (collected.length + entries.length > MAX_DIRECTORY || typeof reply.hasMore !== 'boolean') throw new Error('Profession directory is incomplete.');
      for (const entry of entries) {
        const key = `${entry.profession.id}:${entry.id}`;
        if (keys.has(key)) throw new Error('Profession directory contains repeated pages.');
        keys.add(key);
      }
      collected.push(...entries);
      if (!reply.hasMore) { directory = collected; catalogue = nextCatalogue; return result(); }
      if (!entries.length || !Number.isSafeInteger(reply.nextOffset) || reply.nextOffset !== offset + entries.length) throw new Error('Profession directory is incomplete.');
      offset = reply.nextOffset;
    }
    throw new Error('Profession directory exceeds the sync limit.');
  } catch {
    retryRequired = true;
    notices.push('Professions could not sync. Your previous guild profession directory is kept; the next sync will retry.');
  }
  return result();
}

module.exports = { professionSnapshots, professionDirectory, professionCatalogue, syncProfessions };
