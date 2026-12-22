'use strict';

const { app } = require('electron');
const path = require('path');
const fs = require('fs');

let db = null;
let unavailable = false;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE IF NOT EXISTS messages (
  account TEXT NOT NULL,
  folder TEXT NOT NULL,
  id TEXT NOT NULL,
  received TEXT,
  is_read INTEGER NOT NULL DEFAULT 0,
  payload TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account, id)
);
CREATE INDEX IF NOT EXISTS idx_messages_folder ON messages (account, folder, received);
CREATE TABLE IF NOT EXISTS folders (
  account TEXT NOT NULL,
  id TEXT NOT NULL,
  parent TEXT,
  name TEXT,
  unread INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  payload TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account, id)
);
CREATE TABLE IF NOT EXISTS sync_state (
  account TEXT NOT NULL,
  folder TEXT NOT NULL,
  last_sync TEXT,
  cursor TEXT,
  PRIMARY KEY (account, folder)
);
CREATE TABLE IF NOT EXISTS replies (
  account TEXT NOT NULL,
  message_id TEXT NOT NULL,
  replied_at TEXT,
  PRIMARY KEY (account, message_id)
);
CREATE TABLE IF NOT EXISTS task_links (
  account TEXT NOT NULL,
  task_id TEXT NOT NULL,
  item_id TEXT,
  source_label TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account, task_id)
);
`;

function filePath() {
  return path.join(app.getPath('userData'), 'cache.db');
}

function open() {
  if (db || unavailable) return db;
  try {
    fs.mkdirSync(path.dirname(filePath()), { recursive: true });
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(filePath());
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec(SCHEMA);
  } catch (error) {
    unavailable = true;
    console.error('[store] SQLite недоступен:', error.message);
    db = null;
  }
  return db;
}

function close() {
  if (!db) return;
  try { db.close(); } catch { /* уже закрыта */ }
  db = null;
}

function saveMessages(account, folder, messages) {
  const database = open();
  if (!database) return false;
  const now = Date.now();
  const del = database.prepare('DELETE FROM messages WHERE account = ? AND folder = ?');
  const ins = database.prepare(
    'INSERT OR REPLACE INTO messages (account, folder, id, received, is_read, payload, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  try {
    database.exec('BEGIN');
    del.run(account, folder);
    for (const message of messages) {
      ins.run(
        account,
        folder,
        String(message.id),
        message.received || null,
        message.unread ? 0 : 1,
        JSON.stringify(message),
        now
      );
    }
    database.exec('COMMIT');
    return true;
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch { /* ignore */ }
    console.error('[store] Не удалось сохранить письма:', error.message);
    return false;
  }
}

function loadMessages(account, folder, limit = 200) {
  const database = open();
  if (!database) return [];
  try {
    const rows = database.prepare(
      'SELECT payload FROM messages WHERE account = ? AND folder = ? ORDER BY received DESC LIMIT ?'
    ).all(account, folder, limit);
    return rows.map((row) => {
      try { return JSON.parse(row.payload); } catch { return null; }
    }).filter(Boolean);
  } catch (error) {
    console.error('[store] Не удалось прочитать письма:', error.message);
    return [];
  }
}

function searchCorrespondents(account, query, limit = 8) {
  const clean = String(query || '').trim().toLowerCase();
  if (!clean) return [];
  const database = open();
  if (!database) return [];
  const max = Math.max(1, Math.min(Number(limit) || 8, 25));
  try {
    const rows = database.prepare(
      'SELECT payload FROM messages WHERE account = ? ORDER BY received DESC LIMIT 400'
    ).all(account);
    const seen = new Set();
    const contacts = [];
    for (const row of rows) {
      let message;
      try { message = JSON.parse(row.payload); } catch { continue; }
      const candidates = [
        { name: message.from, email: message.email },
        { name: message.toName, email: message.toEmail }
      ];
      for (const candidate of candidates) {
        const email = String((candidate && candidate.email) || '').trim();
        if (!email) continue;
        const key = email.toLowerCase();
        if (seen.has(key)) continue;
        const haystack = (String(candidate.name || '') + ' ' + email).toLowerCase();
        if (haystack.indexOf(clean) === -1) continue;
        seen.add(key);
        contacts.push({ name: String(candidate.name || email), email, company: '' });
        if (contacts.length >= max) break;
      }
      if (contacts.length >= max) break;
    }
    return contacts;
  } catch (error) {
    console.error('[store] Не удалось найти получателей:', error.message);
    return [];
  }
}

function saveFolders(account, folders) {
  const database = open();
  if (!database) return false;
  const now = Date.now();
  const del = database.prepare('DELETE FROM folders WHERE account = ?');
  const ins = database.prepare(
    'INSERT OR REPLACE INTO folders (account, id, parent, name, unread, total, payload, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  try {
    database.exec('BEGIN');
    del.run(account);
    for (const folder of folders) {
      ins.run(
        account,
        String(folder.id),
        folder.parent || null,
        folder.name || '',
        folder.unread || 0,
        folder.total || 0,
        JSON.stringify(folder),
        now
      );
    }
    database.exec('COMMIT');
    return true;
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch { /* ignore */ }
    console.error('[store] Не удалось сохранить папки:', error.message);
    return false;
  }
}

function loadFolders(account) {
  const database = open();
  if (!database) return [];
  try {
    return database.prepare('SELECT payload FROM folders WHERE account = ? ORDER BY name').all(account)
      .map((row) => {
        try { return JSON.parse(row.payload); } catch { return null; }
      })
      .filter(Boolean);
  } catch (error) {
    console.error('[store] Не удалось прочитать папки:', error.message);
    return [];
  }
}

function setSyncState(account, folder, lastSync, cursor) {
  const database = open();
  if (!database) return false;
  try {
    database.prepare(
      'INSERT OR REPLACE INTO sync_state (account, folder, last_sync, cursor) VALUES (?, ?, ?, ?)'
    ).run(account, folder, lastSync || new Date().toISOString(), cursor || null);
    return true;
  } catch (error) {
    console.error('[store] Не удалось сохранить состояние синхронизации:', error.message);
    return false;
  }
}

function getSyncState(account, folder) {
  const database = open();
  if (!database) return null;
  try {
    return database.prepare('SELECT * FROM sync_state WHERE account = ? AND folder = ?').get(account, folder) || null;
  } catch {
    return null;
  }
}

function clearAccount(account) {
  const database = open();
  if (!database) return false;
  try {
    database.prepare('DELETE FROM messages WHERE account = ?').run(account);
    database.prepare('DELETE FROM folders WHERE account = ?').run(account);
    database.prepare('DELETE FROM sync_state WHERE account = ?').run(account);
    database.prepare('DELETE FROM replies WHERE account = ?').run(account);
    return true;
  } catch (error) {
    console.error('[store] Не удалось очистить кэш:', error.message);
    return false;
  }
}

function markReplied(account, messageId, at) {
  const database = open();
  if (!database || !messageId) return false;
  try {
    database.prepare(
      'INSERT OR REPLACE INTO replies (account, message_id, replied_at) VALUES (?, ?, ?)'
    ).run(account, String(messageId), at || new Date().toISOString());
    return true;
  } catch (error) {
    console.error('[store] Не удалось сохранить ответ:', error.message);
    return false;
  }
}

function loadReplies(account) {
  const database = open();
  if (!database) return [];
  try {
    return database.prepare('SELECT message_id FROM replies WHERE account = ?').all(account)
      .map((row) => row.message_id);
  } catch (error) {
    console.error('[store] Не удалось загрузить ответы:', error.message);
    return [];
  }
}

function saveTaskLink(account, taskId, link) {
  const database = open();
  if (!database || !taskId) return false;
  const itemId = link && link.itemId ? String(link.itemId) : null;
  const sourceLabel = link && link.sourceLabel ? String(link.sourceLabel).slice(0, 500) : null;
  if (!itemId && !sourceLabel) return false;
  try {
    database.prepare(
      'INSERT OR REPLACE INTO task_links (account, task_id, item_id, source_label, updated_at) VALUES (?, ?, ?, ?, ?)'
    ).run(account, String(taskId), itemId, sourceLabel, Date.now());
    return true;
  } catch (error) {
    console.error('[store] Не удалось сохранить связь задачи:', error.message);
    return false;
  }
}

function loadTaskLinks(account) {
  const database = open();
  if (!database) return {};
  try {
    const rows = database.prepare('SELECT task_id, item_id, source_label FROM task_links WHERE account = ?').all(account);
    const out = {};
    for (const row of rows) {
      out[String(row.task_id)] = {
        itemId: row.item_id ? String(row.item_id) : null,
        sourceLabel: row.source_label ? String(row.source_label) : ''
      };
    }
    return out;
  } catch (error) {
    console.error('[store] Не удалось загрузить связи задач:', error.message);
    return {};
  }
}

module.exports = {
  filePath,
  close,
  saveMessages,
  loadMessages,
  searchCorrespondents,
  saveFolders,
  loadFolders,
  setSyncState,
  getSyncState,
  markReplied,
  loadReplies,
  saveTaskLink,
  loadTaskLinks,
  clearAccount
};
