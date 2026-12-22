'use strict';

/*
 * Небольшой дисковый кэш фотографий контактов.
 * Фото из Exchange/Graph меняются редко, поэтому повторно запрашивать их
 * при каждом запуске и каждом обновлении списка не нужно.
 */

const { app } = require('electron');
const fs = require('fs');
const path = require('path');

const MAX_ENTRIES = 400;
const HIT_TTL = 30 * 24 * 60 * 60 * 1000;
const MISS_TTL = 24 * 60 * 60 * 1000;
/* Версия формата промахов: старые записи «фото нет» сделаны до появления
   запасного источника (Bitrix24) и должны быть перепроверены один раз. */
const CACHE_VERSION = 2;

let loaded = false;
let store = {};
let saveTimer = null;

function filePath() {
  return path.join(app.getPath('userData'), 'photos.json');
}

function load() {
  if (loaded) return;
  loaded = true;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath(), 'utf8'));
    store = parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    store = {};
  }
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flush();
  }, 1200);
  if (saveTimer.unref) saveTimer.unref();
}

function flush() {
  try {
    const entries = Object.entries(store)
      .sort((a, b) => Number(b[1] && b[1].at) - Number(a[1] && a[1].at))
      .slice(0, MAX_ENTRIES);
    store = Object.fromEntries(entries);
    fs.mkdirSync(path.dirname(filePath()), { recursive: true });
    fs.writeFileSync(filePath(), JSON.stringify(store), 'utf8');
  } catch {
    /* кэш не должен ломать работу почты */
  }
}

function key(account, email) {
  return String(account || '') + '|' + String(email || '').trim().toLowerCase();
}

function get(account, email) {
  load();
  const item = store[key(account, email)];
  if (!item || typeof item !== 'object') return undefined;
  const age = Date.now() - Number(item.at || 0);
  const ttl = item.url ? HIT_TTL : MISS_TTL;
  if (!Number.isFinite(age) || age < 0 || age > ttl) return undefined;
  /* Старые записи-промахи не различали «фото нет» и сбой сети. Их нужно
     перепроверить, иначе аватарка останется инициалами до 24 часов. */
  if (!item.url && item.reason !== 'none') return undefined;
  if (!item.url && Number(item.version || 0) < CACHE_VERSION) return undefined;
  return String(item.url || '');
}

function set(account, email, url, reason) {
  load();
  const clean = String(url || '');
  store[key(account, email)] = {
    url: clean,
    at: Date.now(),
    reason: clean ? 'photo' : (reason || 'none'),
    version: CACHE_VERSION
  };
  scheduleSave();
}

module.exports = {
  get,
  set,
  flush
};
