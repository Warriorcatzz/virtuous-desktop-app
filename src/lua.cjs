'use strict';

// A deliberately small SavedVariables parser. It accepts data literals only;
// it never evaluates Lua and therefore cannot execute code from a modified file.
class LuaReader {
  constructor(text) { this.text = text; this.at = 0; }
  error(message) { throw new Error(`${message} at character ${this.at}`); }
  ws() { while (/\s/.test(this.text[this.at] || '')) this.at += 1; }
  peek(value) { this.ws(); return this.text.startsWith(value, this.at); }
  take(value) { this.ws(); if (!this.text.startsWith(value, this.at)) this.error(`Expected ${value}`); this.at += value.length; }
  identifier() {
    this.ws(); const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(this.text.slice(this.at));
    if (!match) this.error('Expected identifier'); this.at += match[0].length; return match[0];
  }
  string() {
    this.ws(); const quote = this.text[this.at++]; let value = '';
    while (this.at < this.text.length) {
      const char = this.text[this.at++];
      if (char === quote) return value;
      if (char !== '\\') { value += char; continue; }
      const escaped = this.text[this.at++];
      const simple = { n: '\n', r: '\r', t: '\t', '\\': '\\', '"': '"', "'": "'" };
      if (escaped in simple) value += simple[escaped];
      else if (/\d/.test(escaped || '')) {
        const digits = escaped + (this.text.slice(this.at).match(/^\d{0,2}/)?.[0] || '');
        this.at += digits.length - 1; value += String.fromCharCode(Number(digits));
      } else value += escaped;
    }
    this.error('Unterminated string');
  }
  value() {
    this.ws(); const char = this.text[this.at];
    if (char === '"' || char === "'") return this.string();
    if (char === '{') return this.table();
    const number = /^-?\d+(?:\.\d+)?/.exec(this.text.slice(this.at));
    if (number) { this.at += number[0].length; return Number(number[0]); }
    const word = this.identifier();
    if (word === 'true') return true; if (word === 'false') return false; if (word === 'nil') return null;
    this.error(`Unsupported Lua value ${word}`);
  }
  table() {
    this.take('{'); const result = {}; let arrayIndex = 1;
    while (!this.peek('}')) {
      this.ws(); let key; let value;
      if (this.peek('[')) { this.take('['); key = this.value(); this.take(']'); this.take('='); value = this.value(); }
      else {
        const start = this.at;
        try { const name = this.identifier(); if (this.peek('=')) { this.take('='); key = name; value = this.value(); } else { this.at = start; key = arrayIndex++; value = this.value(); } }
        catch { this.at = start; key = arrayIndex++; value = this.value(); }
      }
      if (value !== null) result[String(key)] = value;
      this.ws(); if (this.peek(',') || this.peek(';')) this.at += 1; else if (!this.peek('}')) this.error('Expected table separator');
    }
    this.take('}');
    const keys = Object.keys(result);
    if (keys.length && keys.every((key, index) => Number(key) === index + 1)) return keys.map(key => result[key]);
    return result;
  }
}

function parseSavedVariables(text, allowed = ['VirtuousAddonDB', 'VirtuousDesktopInbox']) {
  const reader = new LuaReader(text); const variables = {};
  while (reader.at < text.length) {
    reader.ws(); if (reader.at >= text.length) break;
    const name = reader.identifier(); reader.take('='); const value = reader.value();
    if (allowed.includes(name)) variables[name] = value;
  }
  return variables;
}

function quote(value) {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')}"`;
}
function serializeLua(value, depth = 0) {
  if (value === null || value === undefined) return 'nil';
  if (typeof value === 'string') return quote(value);
  if (typeof value === 'number') { if (!Number.isFinite(value)) throw new Error('Cannot serialize a non-finite number'); return String(value); }
  if (typeof value === 'boolean') return String(value);
  if (typeof value !== 'object') throw new Error(`Cannot serialize ${typeof value}`);
  const indent = '  '.repeat(depth); const child = '  '.repeat(depth + 1);
  const entries = Array.isArray(value)
    ? value.map((item, index) => `[${index + 1}] = ${serializeLua(item, depth + 1)}`)
    : Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => `[${quote(key)}] = ${serializeLua(item, depth + 1)}`);
  return entries.length ? `{\n${child}${entries.join(`,\n${child}`)}\n${indent}}` : '{}';
}
function writeSavedVariables(variables) {
  return Object.entries(variables).map(([name, value]) => `${name} = ${serializeLua(value)}\n`).join('');
}

module.exports = { parseSavedVariables, serializeLua, writeSavedVariables };
