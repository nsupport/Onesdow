'use strict';

const { getSettings, getSecret } = require('./settings');

let myId = 0;
let myName = '';
let profileUnavailable = false;

function normalizeBase(value) {
  let base = String(value || '').trim();
  if (!base) return '';
  if (!/^https?:\/\//i.test(base)) base = 'https://' + base;
  base = base.replace(/\/+$/, '');
  return base;
}

async function webhookBase() {
  const secret = await getSecret('bitrix-webhook');
  if (secret) {
    const base = normalizeBase(secret);
    return /\/rest\//i.test(base) ? base : base + '/rest/';
  }
  const settings = getSettings();
  const portal = normalizeBase(settings.bitrix && settings.bitrix.portal);
  if (portal) return portal + '/rest/';
  return '';
}

function friendlyError(error) {
  if (!error) return 'неизвестная ошибка';
  if (error.name === 'TimeoutError') return 'истекло время ожидания';
  if (error.code === 'ENOTFOUND') return 'сервер не найден (DNS)';
  if (error.code === 'ECONNREFUSED') return 'соединение отклонено';
  return String(error.message || error).replace(/\s+/g, ' ').slice(0, 220);
}

function apiError(data) {
  const code = String(data && data.error || '').toLowerCase();
  const description = String(data && data.error_description || '');
  if (code === 'insufficient_scope' || /higher privileges/i.test(description)) {
    return 'Bitrix24: у webhook недостаточно прав. Включите право «Чат и уведомления» (im) и сохраните webhook заново.';
  }
  if (code === 'invalid_credentials' || code === 'invalid_token' || code === 'unauthorized'
    || /invalid request credentials/i.test(description)) {
    return 'Bitrix24: webhook недействителен или устарел. Создайте новый входящий webhook и вставьте его URL.';
  }
  return 'Bitrix24: ' + (description || (data && data.error) || 'неизвестная ошибка');
}

async function call(method, params) {
  const base = await webhookBase();
  if (!base) throw new Error('Не настроен webhook Bitrix24.');
  const url = base.replace(/\/+$/, '') + '/' + method + '.json';
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params || {}),
      signal: AbortSignal.timeout(20000)
    });
  } catch (error) {
    throw new Error('Bitrix24 недоступен: ' + friendlyError(error));
  }
  let data = {};
  try {
    data = await response.json();
  } catch {
    if (response.status === 401 || response.status === 403) {
      throw new Error('Bitrix24 отклонил webhook (HTTP ' + response.status + '). Проверьте права webhook: для чатов нужно право «Чат и уведомления» (im).');
    }
    throw new Error('Bitrix24 вернул ответ не в формате JSON (HTTP ' + response.status + ').');
  }
  if (data && data.error) throw new Error(apiError(data));
  if (response.status === 401 || response.status === 403) {
    throw new Error('Bitrix24 отклонил webhook (HTTP ' + response.status + '). Проверьте права webhook: для чатов нужно право «Чат и уведомления» (im).');
  }
  if (!response.ok) {
    throw new Error('Bitrix24 ответил HTTP ' + response.status + '.');
  }
  return data.result;
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function shortTime(iso) {
  const date = iso ? new Date(iso) : null;
  if (!date || isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  if (sameDay) return pad(date.getHours()) + ':' + pad(date.getMinutes());
  return pad(date.getDate()) + '.' + pad(date.getMonth() + 1) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}

async function profile() {
  const result = await call('profile');
  if (result) {
    myId = Number(result.ID || result.id) || myId;
    myName = result.NAME || result.name || myName;
  }
  return result || {};
}

// Имя и ID нужны только для оформления сообщений. У webhook с правом im
// метод profile недоступен, поэтому это не должно ломать чаты.
async function identity() {
  if (myId) return { id: myId, name: myName };
  if (profileUnavailable) return { id: myId, name: myName };
  try {
    await profile();
  } catch (error) {
    const message = String(error && error.message);
    if (/Method not found|недостаточно прав|webhook недействителен|insufficient_scope/i.test(message)) {
      profileUnavailable = true;
    }
  }
  return { id: myId, name: myName };
}

function methodHint(message) {
  if (/Method not found/i.test(message)) {
    return message + ' Проверьте права входящего webhook: для чатов нужно право im';
  }
  return message;
}

async function test() {
  try {
    const recent = await call('im.recent.get', { SKIP_OPENLINES: 'N' });
    const items = Array.isArray(recent)
      ? recent
      : (recent && Array.isArray(recent.items) ? recent.items : []);
    const who = await identity();
    return {
      ok: true,
      message: 'Bitrix24 доступен' + (who.name ? ': ' + who.name : '') + '. Чаты и сообщения доступны.'
        + (items.length ? ' Диалогов: ' + items.length + '.' : ' Диалогов не найдено.')
    };
  } catch (error) {
    const message = methodHint(friendlyError(error));
    return { ok: false, message: /[.!?]$/.test(message) ? message : message + '.' };
  }
}

function messageText(message) {
  const source = message || {};
  let text = String(source.text || '');
  // BBCode из Bitrix24: оставляем текст ссылок и упоминаний, теги убираем.
  text = text.replace(/\[BR\]/gi, '\n');
  text = text.replace(/\[\/(?:B|I|U|S)\]/gi, '').replace(/\[(?:B|I|U|S)\]/gi, '');
  text = text.replace(/\[URL[^\]]*\]([\s\S]*?)\[\/URL\]/gi, '$1');
  text = text.replace(/\[USER=\d+\]([\s\S]*?)\[\/USER\]/gi, '$1');
  text = text.replace(/\[[^\]]*\]/g, '').trim();
  if (text) return text;
  const file = source.file;
  if (file && typeof file === 'object') {
    const name = String(file.name || '').trim();
    if (name) return 'Файл: ' + name;
    if (file.type === 'image') return 'Изображение';
    return 'Файл';
  }
  return '';
}

async function listChats(limit) {
  await identity();
  const result = await call('im.recent.get', { SKIP_OPENLINES: 'N' });
  // im.recent.get возвращает массив, хотя в старых версиях встречается { items: [...] }.
  const items = Array.isArray(result)
    ? result
    : (result && Array.isArray(result.items) ? result.items : []);
  const max = Math.max(1, Math.min(100, limit || 60));
  return items.slice(0, max).map((item) => {
    const message = item.message || {};
    const dialogId = String(item.id || item.dialog_id || '');
    const title = item.title || (message.author_id ? 'Диалог' : dialogId);
    const text = messageText(message);
    const date = message.date || null;
    const unread = Number(item.counter) > 0 || Number(message.counter) > 0;
    return {
      id: 'bx-' + dialogId,
      dialogId,
      uid: 'bx-' + dialogId,
      src: 'chat',
      folder: 'inbox',
      unread,
      priority: 'normal',
      from: title,
      email: 'Bitrix24',
      company: '',
      subject: text || '(нет сообщений)',
      preview: text,
      received: date || undefined,
      sortAt: date || undefined,
      time: shortTime(date),
      thread: 'bx:' + dialogId,
      threadTitle: title,
      live: true,
      messages: message.text ? [{
        me: Number(message.author_id) === myId,
        who: Number(message.author_id) === myId ? (myName || 'Вы') : (item.title || 'Собеседник'),
        text,
        t: shortTime(date)
      }] : []
    };
  });
}

async function getChat(dialogId) {
  await identity();
  const result = await call('im.dialog.messages.get', { DIALOG_ID: dialogId, LIMIT: 50 });
  const users = {};
  const rawUsers = result.users;
  if (Array.isArray(rawUsers)) {
    rawUsers.forEach((user) => {
      users[String(user.id)] = user.name || user.first_name || '';
    });
  } else if (rawUsers && typeof rawUsers === 'object') {
    Object.keys(rawUsers).forEach((id) => {
      const user = rawUsers[id] || {};
      users[String(id)] = user.name || user.first_name || '';
    });
  }
  const chat = result.chat || {};
  const messages = (result.messages || []).slice().reverse().map((message) => {
    const authorId = Number(message.author_id);
    const me = authorId === myId;
    return {
      me,
      who: me ? (myName || 'Вы') : (users[String(authorId)] || chat.title || 'Собеседник'),
      text: messageText(message),
      t: shortTime(message.date)
    };
  }).filter((message) => message.text);
  return {
    dialogId,
    title: chat.title || '',
    messages
  };
}

async function send(dialogId, text) {
  const value = String(text || '').trim();
  if (!dialogId) throw new Error('Не указан диалог Bitrix24.');
  if (!value) throw new Error('Пустое сообщение.');
  const result = await call('im.message.add', { DIALOG_ID: dialogId, MESSAGE: value });
  return { ok: true, id: result };
}

async function markRead(dialogId) {
  if (!dialogId) return { ok: false };
  try {
    await call('im.dialog.read', { DIALOG_ID: dialogId });
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

async function isConfigured() {
  const settings = getSettings();
  const portal = normalizeBase(settings.bitrix && settings.bitrix.portal);
  if (portal) return true;
  return !!(await getSecret('bitrix-webhook'));
}

module.exports = {
  _call: call,
  _webhookBase: webhookBase,
  test,
  listChats,
  getChat,
  send,
  markRead,
  isConfigured
};
