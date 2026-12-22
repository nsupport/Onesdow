'use strict';

const { app } = require('electron');
const fs = require('fs');
const path = require('path');

const MAX_ITEMS = 500;
const items = [];
let file = '';
let ready = false;

function ensure() {
  if (ready) return;
  try {
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    file = path.join(dir, 'app.log');
  } catch {
    file = '';
  }
  ready = true;
}

function filePath() {
  ensure();
  return file;
}

function clip(value, max) {
  const text = String(value == null ? '' : value);
  return text.length > max ? text.slice(0, max) + '…' : text;
}

function normalizeError(err) {
  if (!err) return { message: '', stack: '' };
  if (err instanceof Error) return { message: err.message || String(err), stack: err.stack || '' };
  if (typeof err === 'object') {
    const message = err.message || err.error || err.statusText || JSON.stringify(err);
    const stack = err.stack || '';
    return { message: String(message), stack: String(stack || '') };
  }
  return { message: String(err), stack: '' };
}

function push(level, source, message, detail) {
  ensure();
  const entry = {
    ts: new Date().toISOString(),
    level: String(level || 'error'),
    source: clip(source || 'app', 80),
    message: clip(message || '', 1000),
    detail: clip(detail || '', 4000)
  };
  items.push(entry);
  if (items.length > MAX_ITEMS) items.splice(0, items.length - MAX_ITEMS);
  if (file) {
    try { fs.appendFileSync(file, JSON.stringify(entry) + '\n', 'utf8'); } catch { /* ignore */ }
  }
  const prefix = '[log][' + entry.level + '][' + entry.source + ']';
  if (entry.level === 'warn') console.warn(prefix, entry.message);
  else if (entry.level === 'info') console.info(prefix, entry.message);
  else console.error(prefix, entry.message, entry.detail ? '\n' + entry.detail : '');
  return entry;
}

function error(source, err, extra) {
  const n = normalizeError(err);
  const detail = [n.stack, extra ? String(extra) : ''].filter(Boolean).join('\n');
  return push('error', source, n.message || 'Ошибка', detail);
}

function warn(source, message, detail) {
  return push('warn', source, message, detail);
}

function info(source, message, detail) {
  return push('info', source, message, detail);
}

function list(limit) {
  const n = Math.max(1, Math.min(Number(limit) || 200, MAX_ITEMS));
  return items.slice(-n).reverse();
}

function clear() {
  items.length = 0;
  ensure();
  if (file) {
    try { fs.writeFileSync(file, '', 'utf8'); } catch { /* ignore */ }
  }
  return { ok: true };
}

function installGlobalHandlers() {
  process.on('uncaughtException', (err) => {
    error('main.uncaughtException', err);
  });
  process.on('unhandledRejection', (reason) => {
    error('main.unhandledRejection', reason);
  });
}

module.exports = {
  filePath,
  push,
  error,
  warn,
  info,
  list,
  clear,
  installGlobalHandlers
};
