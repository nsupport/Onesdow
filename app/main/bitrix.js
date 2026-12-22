'use strict';

const { getSettings, getSecret } = require('./settings');

let myId = 0;
let myName = '';
let profileUnavailable = false;

/* Фото сотрудников из профилей Bitrix24. Exchange отдаёт фото только тем,
   у кого оно загружено в AD, а в Bitrix24 сотрудники часто ставят аватарку
   сами. Справочник живёт в памяти 6 часов: почта запрашивает фото пачкой. */
const photoDirectory = {
  at: 0,
  ttl: 6 * 60 * 60 * 1000,
  byEmail: new Map(),
  unavailable: false
};

/* Bitrix24 ограничивает частоту REST-запросов, а интерфейс грузит
   несколько аватарок одновременно. Очередь и дедупликация не дают
   превратить массовую загрузку в пачку параллельных user.get. */
let photoQueue = Promise.resolve();
const photoPending = new Map();

function enqueuePhoto(task) {
  const run = photoQueue.then(task, task);
  photoQueue = run.then(() => undefined, () => undefined);
  return run;
}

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

function avatarUrl(value) {
  const url = String(value || '').trim();
  if (!url) return '';
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith('/')) {
    const settings = getSettings();
    const portal = normalizeBase(settings.bitrix && settings.bitrix.portal);
    if (portal) return portal + url;
  }
  return '';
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

function cleanMessageText(message) {
  let text = String((message && message.text) || '');
  // BBCode из Bitrix24: оставляем текст ссылок и упоминаний, теги убираем.
  text = text.replace(/\[BR\]/gi, '\n');
  text = text.replace(/\[\/(?:B|I|U|S)\]/gi, '').replace(/\[(?:B|I|U|S)\]/gi, '');
  text = text.replace(/\[URL[^\]]*\]([\s\S]*?)\[\/URL\]/gi, '$1');
  text = text.replace(/\[USER=\d+\]([\s\S]*?)\[\/USER\]/gi, '$1');
  text = text.replace(/\[[^\]]*\]/g, '').trim();
  return text;
}

function messageFiles(message) {
  const source = message || {};
  const list = Array.isArray(source.files)
    ? source.files
    : (source.file && typeof source.file === 'object' ? [source.file] : []);
  return list.filter((file) => file && typeof file === 'object').map((file) => {
    const preview = file.mediaUrl && file.mediaUrl.preview
      ? String(file.mediaUrl.preview['250'] || file.mediaUrl.preview[250] || '')
      : '';
    return {
      id: file.id ? String(file.id) : '',
      name: String(file.name || '').trim() || (file.type === 'image' ? 'Изображение' : 'Файл'),
      size: Number(file.size) || 0,
      type: String(file.type || ''),
      image: !!file.image,
      urlPreview: String(file.urlPreview || preview || ''),
      urlDownload: String(file.urlDownload || file.urlShow || '')
    };
  });
}

function messageText(message) {
  const text = cleanMessageText(message);
  if (text) return text;
  const files = messageFiles(message);
  if (files.length) {
    const names = files.map((file) => file.name).filter(Boolean);
    if (names.length === 1) return 'Файл: ' + names[0];
    if (names.length > 1) return 'Файлы: ' + names.join(', ');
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
    const itemAvatar = item.avatar && typeof item.avatar === 'object' ? item.avatar.url : item.avatar;
    const avatar = avatarUrl(itemAvatar)
      || avatarUrl(item.user && item.user.avatar)
      || avatarUrl(item.chat && item.chat.avatar);
    return {
      id: 'bx-' + dialogId,
      dialogId,
      uid: 'bx-' + dialogId,
      src: 'chat',
      folder: 'inbox',
      unread,
      priority: 'normal',
      from: title,
      avatar,
      email: 'Bitrix24',
      company: '',
      subject: title || text || '(без темы)',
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
  const addUser = (user, id) => {
    if (!user) return;
    const key = String(id || user.id || '');
    if (!key) return;
    users[key] = {
      name: user.name || [user.first_name, user.last_name].filter(Boolean).join(' ') || '',
      avatar: avatarUrl(user.avatar || user.avatar_hr)
    };
  };
  const rawUsers = result.users;
  if (Array.isArray(rawUsers)) {
    rawUsers.forEach((user) => addUser(user, user.id));
  } else if (rawUsers && typeof rawUsers === 'object') {
    Object.keys(rawUsers).forEach((id) => addUser(rawUsers[id], id));
  }
  const chat = result.chat || {};
  const filesById = {};
  const rawFiles = result.files;
  if (Array.isArray(rawFiles)) {
    rawFiles.forEach((file) => {
      if (file && file.id !== undefined) filesById[String(file.id)] = file;
    });
  } else if (rawFiles && typeof rawFiles === 'object') {
    Object.keys(rawFiles).forEach((id) => {
      const file = rawFiles[id];
      if (file) filesById[String(file.id || id)] = file;
    });
  }
  const messages = (result.messages || []).slice().reverse().map((message) => {
    const authorId = Number(message.author_id);
    const me = authorId === myId;
    const user = users[String(authorId)] || {};
    const params = message.params && typeof message.params === 'object' ? message.params : {};
    const fileIds = Array.isArray(params.FILE_ID) ? params.FILE_ID : (params.FILE_ID ? [params.FILE_ID] : []);
    const files = messageFiles({ files: fileIds.map((id) => filesById[String(id)]).filter(Boolean) });
    const likes = Array.isArray(params.LIKE) ? params.LIKE.map(Number) : [];
    return {
      id: message.id ? String(message.id) : '',
      me,
      who: me ? (myName || 'Вы') : (user.name || chat.title || 'Собеседник'),
      avatar: me ? '' : (user.avatar || ''),
      text: cleanMessageText(message),
      files,
      liked: likes.indexOf(myId) >= 0,
      likes: likes.length,
      t: shortTime(message.date)
    };
  }).filter((message) => message.text || (message.files && message.files.length));
  return {
    dialogId,
    title: chat.title || '',
    avatar: avatarUrl(chat.avatar),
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

async function upload(dialogId, name, contentBase64, message) {
  if (!dialogId) throw new Error('Не указан диалог Bitrix24.');
  const fileName = String(name || '').trim();
  const content = String(contentBase64 || '').replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
  if (!fileName || !content) throw new Error('Файл не выбран или пуст.');
  const approxBytes = Math.floor(content.length * 3 / 4);
  if (approxBytes > 100 * 1024 * 1024) {
    throw new Error('Файл больше 100 МБ — Bitrix24 не примет его.');
  }
  const result = await call('im.v2.File.upload', {
    dialogId,
    fields: {
      name: fileName,
      content,
      message: String(message || '')
    }
  });
  return {
    ok: true,
    id: result && result.messageId ? String(result.messageId) : '',
    file: messageFiles({ files: [result && result.file] })[0] || null
  };
}

async function like(messageId, action) {
  const id = Number(messageId);
  if (!id) throw new Error('Не указано сообщение Bitrix24.');
  const value = action === 'minus' || action === 'plus' ? action : 'auto';
  const result = await call('im.message.like', { MESSAGE_ID: id, ACTION: value });
  return { ok: true, result: !!result };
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

async function dialogInfo(dialogId) {
  if (!dialogId) throw new Error('Не указан диалог Bitrix24.');
  const result = await call('im.dialog.get', { DIALOG_ID: dialogId });
  const dialog = result && typeof result === 'object' ? result : {};
  const entityLink = dialog.entity_link && typeof dialog.entity_link === 'object' ? dialog.entity_link : {};
  const restrictions = dialog.restrictions && typeof dialog.restrictions === 'object' ? dialog.restrictions : {};
  const call = restrictions.call && typeof restrictions.call === 'object' ? restrictions.call : {};
  return {
    ok: true,
    dialogId: String(dialog.dialog_id || dialogId),
    type: dialog.type || '',
    title: dialog.title || dialog.name || '',
    path: dialog.path || entityLink.url || '',
    entityUrl: entityLink.url || '',
    userId: Number(dialog.id || (dialog.type === 'private' ? dialogId : 0)) || 0,
    callEnabled: call.active !== false,
    callReason: call.disabled_reason || '',
  };
}

/*
 * Аватар сотрудника по адресу почты.
 * Возвращает абсолютный URL или пустую строку, если сотрудника нет
 * или он не загрузил фото. Сетевые ошибки пробрасываются: вызывающая
 * сторона не должна запоминать их как «фото нет».
 */
async function photoByEmail(email) {
  const clean = String(email || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) return '';
  const key = clean.toLowerCase();
  const now = Date.now();
  if (now - photoDirectory.at < photoDirectory.ttl && photoDirectory.byEmail.has(key)) {
    return photoDirectory.byEmail.get(key) || '';
  }
  if (photoDirectory.unavailable) return '';
  if (!(await isConfigured())) return '';

  if (photoPending.has(key)) return photoPending.get(key);
  const request = enqueuePhoto(async () => {
    if (photoDirectory.unavailable) return '';
    let result;
    for (let attempt = 0; ; attempt += 1) {
      try {
        result = await call('user.get', {
          FILTER: { EMAIL: clean },
          SELECT: ['ID', 'NAME', 'LAST_NAME', 'EMAIL', 'PERSONAL_PHOTO', 'ACTIVE']
        });
        break;
      } catch (error) {
        const text = String(error && error.message || '');
        /* Webhook может быть создан только с правом «Чат и уведомления».
           Это не ошибка почты: просто больше не спрашиваем до перезапуска. */
        if (/недостаточно прав/i.test(text)) {
          photoDirectory.unavailable = true;
          return '';
        }
        /* Без webhook или с устаревшим webhook фото в почте не нужны:
           не превращаем это в бесконечные временные ошибки. */
        if (/не настроен webhook|webhook недействителен|отклонил webhook/i.test(text)) {
          photoDirectory.unavailable = true;
          return '';
        }
        /* Массовая загрузка аватарок может попасть под лимит Bitrix24.
           Один короткий повтор дешевле, чем инициалы на минуту. */
        if (attempt === 0 && /too many|query_limit|limit exceeded|превышен/i.test(text)) {
          await new Promise((resolve) => setTimeout(resolve, 1200));
          continue;
        }
        throw error;
      }
    }

    const stamp = Date.now();
    if (stamp - photoDirectory.at >= photoDirectory.ttl) {
      photoDirectory.byEmail.clear();
      photoDirectory.at = stamp;
    }
    const list = Array.isArray(result) ? result : [];
    const user = list.find((item) => String(item && item.EMAIL || '').trim().toLowerCase() === key);
    const url = user ? avatarUrl(user.PERSONAL_PHOTO) : '';
    photoDirectory.byEmail.set(key, url);
    return url;
  });
  photoPending.set(key, request);
  request.then(
    () => photoPending.delete(key),
    () => photoPending.delete(key)
  );
  return request;
}

async function isConfigured() {
  const settings = getSettings();
  const portal = normalizeBase(settings.bitrix && settings.bitrix.portal);
  if (portal) return true;
  return !!(await getSecret('bitrix-webhook'));
}

module.exports = {
  test,
  listChats,
  getChat,
  dialogInfo,
  send,
  upload,
  like,
  markRead,
  photoByEmail,
  isConfigured
};
