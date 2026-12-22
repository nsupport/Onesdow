'use strict';

const { getSettings, getSecret } = require('../settings');
const store = require('../store');
const photoCache = require('../photo-cache');
const bitrix = require('../bitrix');
const log = require('../log');

/* ews-javascript-api (~0,7 с) и graph грузим только при обращении к
   конкретному провайдеру: статус и чтение кэша отвечают мгновенно. */
function lazyModule(loader) {
  let loaded = null;
  return new Proxy(Object.create(null), {
    get(_target, key) {
      if (!loaded) loaded = loader();
      return loaded[key];
    }
  });
}
const ews = lazyModule(() => require('./ews'));
const graph = lazyModule(() => require('./graph'));

function providerFor(exchange) {
  const provider = String(exchange.provider || 'auto').toLowerCase();
  if (provider === 'graph') return 'graph';
  if (provider === 'ews') return 'ews';
  return exchange.ewsUrl ? 'ews' : 'graph';
}

function accountKey(exchange, provider) {
  if (provider === 'graph') {
    return 'graph:' + (exchange.tenantId || 'common') + ':' + (exchange.clientId || '') + ':' + (exchange.graphAccount || '');
  }
  return 'ews:' + (exchange.username || '') + ':' + (exchange.ewsUrl || '');
}

async function context(withSecret = true) {
  const settings = getSettings();
  const exchange = settings.exchange || {};
  const provider = providerFor(exchange);
  const password = withSecret && provider === 'ews' ? await getSecret('exchange-password') : '';
  return {
    settings,
    exchange,
    provider,
    password,
    account: accountKey(exchange, provider)
  };
}

async function test() {
  const ctx = await context();
  if (ctx.provider === 'graph') return graph.test();
  if (!ctx.password) {
    return { ok: false, message: 'Укажите пароль Exchange — без него EWS не проверить.' };
  }
  return ews.test(ctx.exchange, ctx.password);
}

async function listFolders(options = {}) {
  let ctx = await context(!options.cacheFirst);
  if (options.cacheFirst) {
    /* Мгновенный ответ для первого кадра; свежие данные придут следующим
       вызовом без cacheFirst. */
    const cached = store.loadFolders(ctx.account);
    if (cached.length) return { ok: true, folders: cached, cached: true, stale: true };
    ctx = await context(true);
  }
  try {
    const folders = ctx.provider === 'graph'
      ? await graph.listFolders()
      : await ews.listFolders(ctx.exchange, ctx.password);
    store.saveFolders(ctx.account, folders);
    return { ok: true, folders, cached: false };
  } catch (error) {
    const folders = store.loadFolders(ctx.account);
    return {
      ok: false,
      folders,
      cached: folders.length > 0,
      message: errorText(error)
    };
  }
}

function markReplies(account, messages) {
  if (!messages || !messages.length) return messages || [];
  const replied = new Set(store.loadReplies(account));
  if (!replied.size) return messages;
  return messages.map((message) => (
    replied.has(String(message.id)) ? { ...message, replied: true } : message
  ));
}

async function listMessages(folder, limit, options = {}) {
  const name = folder || 'inbox';
  let ctx = await context(!options.cacheFirst);
  if (options.cacheFirst) {
    const cached = markReplies(ctx.account, store.loadMessages(ctx.account, name, limit || 200));
    if (cached.length) return { ok: true, messages: cached, cached: true, stale: true };
    ctx = await context(true);
  }
  try {
    const raw = ctx.provider === 'graph'
      ? await graph.listMessages(folder, limit)
      : await ews.listMessages(ctx.exchange, ctx.password, folder, limit);
    const messages = markReplies(ctx.account, raw);
    store.saveMessages(ctx.account, folder || 'inbox', messages);
    store.setSyncState(ctx.account, folder || 'inbox', new Date().toISOString());
    return { ok: true, messages, cached: false };
  } catch (error) {
    const messages = markReplies(ctx.account, store.loadMessages(ctx.account, folder || 'inbox'));
    return {
      ok: false,
      messages,
      cached: messages.length > 0,
      message: errorText(error)
    };
  }
}

async function getMessage(id) {
  const ctx = await context();
  try {
    const message = ctx.provider === 'graph'
      ? await graph.getMessage(id)
      : await ews.getMessage(ctx.exchange, ctx.password, id);
    const decorated = markReplies(ctx.account, [message])[0];
    return { ok: true, message: decorated };
  } catch (error) {
    return { ok: false, message: null, error: errorText(error) };
  }
}

async function sendReply(id, html, replyAll, attachments) {
  const ctx = await context();
  const prepared = inlineDataImages(html, attachments);
  try {
    if (ctx.provider === 'graph') await graph.sendReply(id, prepared.html, replyAll, prepared.attachments);
    else await ews.sendReply(ctx.exchange, ctx.password, id, prepared.html, replyAll, prepared.attachments);
    store.markReplied(ctx.account, id);
    return { ok: true };
  } catch (error) {
    return { ok: false, message: errorText(error) };
  }
}

async function getAttachment(id, attachmentId) {
  const ctx = await context();
  try {
    const file = ctx.provider === 'graph'
      ? await graph.getAttachment(id, attachmentId)
      : await ews.getAttachment(ctx.exchange, ctx.password, id, attachmentId);
    return { ok: true, file };
  } catch (error) {
    return { ok: false, message: errorText(error) };
  }
}

async function getInlineImages(id) {
  const ctx = await context();
  try {
    const images = ctx.provider === 'graph'
      ? await graph.getInlineImages(id)
      : await ews.getInlineImages(ctx.exchange, ctx.password, id);
    return { ok: true, images };
  } catch (error) {
    return { ok: false, images: [], message: errorText(error) };
  }
}

async function getPhoto(email) {
  const clean = String(email || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
    return { ok: false, url: '', message: 'Некорректный адрес почты.' };
  }
  const ctx = await context();
  const remembered = photoCache.get(ctx.account, clean);
  if (remembered !== undefined) {
    return { ok: !!remembered, url: remembered, cached: true };
  }
  try {
    let url = ctx.provider === 'graph'
      ? await graph.getUserPhoto(clean)
      : await ews.getUserPhoto(ctx.exchange, ctx.password, clean);
    if (!url) {
      /* В AD фото может отсутствовать, а в профиле Bitrix24 — быть.
         Если Bitrix недоступен, не запоминаем промах: фото ещё появится. */
      try {
        url = await bitrix.photoByEmail(clean);
      } catch (error) {
        return {
          ok: false,
          url: '',
          transient: true,
          message: errorText(error)
        };
      }
    }
    /* Пустой ответ — подтверждённое «фото нет»; такое можно кэшировать. */
    photoCache.set(ctx.account, clean, url || '', 'none');
    return { ok: !!url, url: url || '', cached: false };
  } catch (error) {
    /* Ошибку связи не запоминаем: иначе аватарка не появится до суток. */
    return {
      ok: false,
      url: '',
      transient: true,
      message: errorText(error)
    };
  }
}

// Картинки из подписи хранятся как data URL. Exchange и Outlook надёжнее
// показывают их как встроенные вложения с ContentId, поэтому при отправке
// заменяем data URL на cid:, а сам файл добавляем во вложения.
function inlineDataImages(html, attachments) {
  const files = (attachments || []).slice();
  let index = 0;
  const source = String(html || '').replace(
    /<img\b([^>]*?)\bsrc\s*=\s*("|')(data:image\/([a-zA-Z0-9.+-]+);base64,([^"']+))\2([^>]*)>/gi,
    (match, before, quote, dataUrl, subtype, base64, after) => {
      if (!base64 || base64.length * 0.75 > 2 * 1024 * 1024) return match;
      index += 1;
      const contentId = 'unified-inline-' + index + '@local';
      const ext = subtype.toLowerCase() === 'jpeg' ? 'jpg'
        : subtype.toLowerCase().replace(/[^a-z0-9]/g, '') || 'png';
      files.push({
        name: 'signature-' + index + '.' + ext,
        contentType: 'image/' + subtype,
        contentBase64: base64,
        inline: true,
        contentId
      });
      return '<img' + before + 'src=' + quote + 'cid:' + contentId + quote + after + '>';
    }
  );
  return { html: source, attachments: files };
}

async function sendMessage(payload) {
  const ctx = await context();
  try {
    const prepared = inlineDataImages(payload && payload.html, payload && payload.attachments);
    const next = { ...(payload || {}), html: prepared.html, attachments: prepared.attachments };
    if (ctx.provider === 'graph') await graph.sendMessage(next);
    else await ews.sendMessage(ctx.exchange, ctx.password, next);
    return { ok: true };
  } catch (error) {
    return { ok: false, message: errorText(error) };
  }
}

async function markRead(id, read) {
  const ctx = await context();
  try {
    if (ctx.provider === 'graph') await graph.markRead(id, read);
    else await ews.markRead(ctx.exchange, ctx.password, id, read);
    return { ok: true };
  } catch (error) {
    return { ok: false, message: errorText(error) };
  }
}

async function moveMessage(id, folder) {
  const ctx = await context();
  try {
    if (ctx.provider === 'graph') await graph.moveMessage(id, folder);
    else await ews.moveMessage(ctx.exchange, ctx.password, id, folder);
    return { ok: true };
  } catch (error) {
    return { ok: false, message: errorText(error) };
  }
}

async function createFolder(name, parent) {
  const ctx = await context();
  try {
    const folder = ctx.provider === 'graph'
      ? await graph.createFolder(name, parent)
      : await ews.createFolder(ctx.exchange, ctx.password, name, parent);
    return { ok: true, folder };
  } catch (error) {
    return { ok: false, folder: null, message: errorText(error) };
  }
}

async function renameFolder(id, name) {
  const ctx = await context();
  try {
    const folder = ctx.provider === 'graph'
      ? await graph.renameFolder(id, name)
      : await ews.renameFolder(ctx.exchange, ctx.password, id, name);
    return { ok: true, folder };
  } catch (error) {
    return { ok: false, folder: null, message: errorText(error) };
  }
}

function eventRange(range) {
  const now = new Date();
  const start = range && range.start ? new Date(range.start) : new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7);
  const end = range && range.end ? new Date(range.end) : new Date(now.getFullYear(), now.getMonth(), now.getDate() + 30);
  return { start: start.toISOString(), end: end.toISOString() };
}

async function listEvents(range) {
  const ctx = await context();
  const bounds = eventRange(range);
  try {
    const events = ctx.provider === 'graph'
      ? await graph.listEvents(bounds.start, bounds.end)
      : await ews.listEvents(ctx.exchange, ctx.password, bounds.start, bounds.end);
    return { ok: true, events };
  } catch (error) {
    return { ok: false, events: [], message: errorText(error) };
  }
}

async function listTasks() {
  const ctx = await context();
  try {
    const tasks = ctx.provider === 'graph'
      ? await graph.listTasks()
      : await ews.listTasks(ctx.exchange, ctx.password);
    const links = store.loadTaskLinks(ctx.account) || {};
    const mapped = (tasks || []).map((task) => {
      const link = links[String(task.id)] || null;
      if (!link) return task;
      return {
        ...task,
        itemId: link.itemId || task.itemId || null,
        sourceLabel: link.sourceLabel || task.sourceLabel || ''
      };
    });
    return { ok: true, tasks: mapped };
  } catch (error) {
    return { ok: false, tasks: [], message: errorText(error) };
  }
}

async function createTask(payload) {
  const ctx = await context();
  const data = payload || {};
  try {
    const task = ctx.provider === 'graph'
      ? await graph.createTask(data)
      : await ews.createTask(ctx.exchange, ctx.password, data);
    if (task && task.id && (data.itemId || data.sourceLabel)) {
      store.saveTaskLink(ctx.account, task.id, {
        itemId: data.itemId || null,
        sourceLabel: data.sourceLabel || ''
      });
      task.itemId = data.itemId || null;
      task.sourceLabel = data.sourceLabel || '';
    }
    return { ok: true, task };
  } catch (error) {
    log.error('mail.createTask', error, JSON.stringify({ provider: ctx.provider, hasItemId: !!data.itemId, title: String(data.title || '').slice(0, 120) }));
    return { ok: false, task: null, message: errorText(error) };
  }
}

async function updateTask(id, patch) {
  const ctx = await context();
  try {
    const task = ctx.provider === 'graph'
      ? await graph.updateTask(id, patch || {})
      : await ews.updateTask(ctx.exchange, ctx.password, id, patch || {});
    return { ok: true, task };
  } catch (error) {
    return { ok: false, task: null, message: errorText(error) };
  }
}

function mergeContacts(primary, secondary, limit) {
  const seen = new Set();
  const contacts = [];
  for (const list of [primary, secondary]) {
    for (const contact of list || []) {
      const email = String((contact && contact.email) || '').trim();
      if (!email) continue;
      const key = email.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      contacts.push({
        name: String((contact && contact.name) || email),
        email,
        company: String((contact && contact.company) || '')
      });
      if (contacts.length >= limit) return contacts;
    }
  }
  return contacts;
}

async function resolveRecipients(query, limit) {
  const text = String(query || '').trim();
  const max = Math.max(1, Math.min(Number(limit) || 8, 25));
  if (text.length < 2) return { ok: true, contacts: [], message: '' };
  const ctx = await context();
  let remote = [];
  let message = '';
  try {
    remote = ctx.provider === 'graph'
      ? await graph.searchContacts(text, max)
      : await ews.resolveNames(ctx.exchange, ctx.password, text, max);
  } catch (error) {
    message = errorText(error);
  }
  const cached = store.searchCorrespondents(ctx.account, text, max);
  const contacts = mergeContacts(remote, cached, max);
  return { ok: !message, contacts, message };
}

async function status() {
  /* Пароль для статуса не нужен: достаточно факта его наличия в настройках. */
  const ctx = await context(false);
  return {
    provider: ctx.provider,
    account: ctx.account,
    mode: ctx.settings.mode,
    hasPassword: !!ctx.settings.exchange.hasPassword,
    graphAccount: ctx.exchange.graphAccount || '',
    hasGraphSession: ctx.provider === 'graph' ? await graph.hasSession() : false
  };
}

async function startGraphLogin() {
  const settings = getSettings();
  return graph.startDeviceLogin(settings.exchange || {});
}

async function pollGraphLogin() {
  return graph.pollDeviceLogin();
}

function errorText(error) {
  if (!error) return 'неизвестная ошибка';
  if (error.code === 'NEED_LOGIN') return error.message;
  return String(error.message || error).replace(/\s+/g, ' ').slice(0, 240);
}

module.exports = {
  providerFor,
  test,
  status,
  listFolders,
  listMessages,
  getMessage,
  sendReply,
  sendMessage,
  resolveRecipients,
  getAttachment,
  getInlineImages,
  getPhoto,
  markRead,
  moveMessage,
  createFolder,
  renameFolder,
  listEvents,
  listTasks,
  createTask,
  updateTask,
  startGraphLogin,
  pollGraphLogin
};
