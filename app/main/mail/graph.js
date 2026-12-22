'use strict';

const { getSecret, updateSettings } = require('../settings');

const GRAPH = 'https://graph.microsoft.com/v1.0';
const SCOPE = 'offline_access User.Read Mail.ReadWrite Mail.Send Calendars.ReadWrite Tasks.ReadWrite';

let cached = { accessToken: '', expiresAt: 0, account: '' };
let deviceSession = null;

function tenantOf(exchange) {
  return String(exchange.tenantId || 'common').trim() || 'common';
}

function loginBase(exchange) {
  return 'https://login.microsoftonline.com/' + encodeURIComponent(tenantOf(exchange)) + '/oauth2/v2.0';
}

function formBody(fields) {
  return new URLSearchParams(fields).toString();
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

function friendlyError(error) {
  if (!error) return 'неизвестная ошибка.';
  if (error.name === 'TimeoutError') return 'истекло время ожидания.';
  if (error.code === 'ENOTFOUND') return 'сервер не найден (DNS).';
  return String(error.message || error).replace(/\s+/g, ' ').slice(0, 220);
}

async function startDeviceLogin(exchange) {
  if (!exchange.clientId) {
    return {
      ok: false,
      message: 'Укажите Client ID приложения Azure AD. Это идентификатор приложения, которое регистрируется в Entra ID; пошаговая инструкция — в параметрах ниже.'
    };
  }
  try {
    const response = await fetch(loginBase(exchange) + '/devicecode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody({ client_id: exchange.clientId, scope: SCOPE }),
      signal: AbortSignal.timeout(15000)
    });
    const data = await readJson(response);
    if (!response.ok) {
      return { ok: false, message: 'Microsoft 365: ' + (data.error_description || data.error || ('HTTP ' + response.status)) };
    }
    deviceSession = {
      deviceCode: data.device_code,
      clientId: exchange.clientId,
      tenant: tenantOf(exchange),
      interval: Number(data.interval) || 5,
      expiresAt: Date.now() + (Number(data.expires_in) || 900) * 1000
    };
    return {
      ok: true,
      message: data.message || 'Введите код на странице входа Microsoft.',
      userCode: data.user_code,
      verificationUri: data.verification_uri,
      expiresIn: Number(data.expires_in) || 900,
      interval: Number(data.interval) || 5
    };
  } catch (error) {
    return { ok: false, message: 'Microsoft 365 недоступен: ' + friendlyError(error) };
  }
}

async function pollDeviceLogin() {
  if (!deviceSession) return { ok: false, status: 'expired', message: 'Сначала запустите вход.' };
  if (Date.now() > deviceSession.expiresAt) {
    deviceSession = null;
    return { ok: false, status: 'expired', message: 'Код входа истёк. Запустите вход заново.' };
  }
  try {
    const response = await fetch('https://login.microsoftonline.com/' + encodeURIComponent(deviceSession.tenant) + '/oauth2/v2.0/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        client_id: deviceSession.clientId,
        device_code: deviceSession.deviceCode
      }),
      signal: AbortSignal.timeout(15000)
    });
    const data = await readJson(response);
    if (response.ok && data.access_token) {
      cached = {
        accessToken: data.access_token,
        expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000 - 60000,
        account: ''
      };
      if (data.refresh_token) {
        await updateSettings({ exchange: { graphRefresh: data.refresh_token } });
      }
      deviceSession = null;
      const account = await fetchAccount(cached.accessToken);
      if (account && account.mail) {
        cached.account = account.mail;
        await updateSettings({ exchange: { graphAccount: account.mail } });
      }
      return { ok: true, status: 'done', account: cached.account, message: 'Вход выполнен' + (cached.account ? ': ' + cached.account : '') + '.' };
    }
    const code = data.error || '';
    if (code === 'authorization_pending') return { ok: false, status: 'pending', message: 'Ждём подтверждения входа в браузере…' };
    if (code === 'slow_down') return { ok: false, status: 'pending', message: 'Ждём подтверждения входа в браузере…' };
    if (code === 'expired_token') {
      deviceSession = null;
      return { ok: false, status: 'expired', message: 'Код входа истёк. Запустите вход заново.' };
    }
    if (code === 'authorization_declined') {
      deviceSession = null;
      return { ok: false, status: 'declined', message: 'Вход отклонён в браузере.' };
    }
    return { ok: false, status: 'error', message: 'Microsoft 365: ' + (data.error_description || code || ('HTTP ' + response.status)) };
  } catch (error) {
    return { ok: false, status: 'error', message: 'Microsoft 365 недоступен: ' + friendlyError(error) };
  }
}

async function fetchAccount(accessToken) {
  try {
    const response = await fetch(GRAPH + '/me?$select=displayName,mail,userPrincipalName', {
      headers: { Authorization: 'Bearer ' + accessToken },
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) return null;
    const data = await response.json();
    return { name: data.displayName || '', mail: data.mail || data.userPrincipalName || '' };
  } catch {
    return null;
  }
}

async function accessToken() {
  if (cached.accessToken && Date.now() < cached.expiresAt) return cached.accessToken;
  const refresh = await getSecret('graph-refresh');
  if (!refresh) {
    const error = new Error('Требуется вход в Microsoft 365: нажмите «Войти» в параметрах.');
    error.code = 'NEED_LOGIN';
    throw error;
  }
  const settings = require('../settings').getSettings();
  const exchange = settings.exchange || {};
  if (!exchange.clientId) throw new Error('Не указан Client ID приложения Azure AD.');
  const response = await fetch(loginBase(exchange) + '/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: formBody({
      grant_type: 'refresh_token',
      client_id: exchange.clientId,
      refresh_token: refresh,
      scope: SCOPE
    }),
    signal: AbortSignal.timeout(15000)
  });
  const data = await readJson(response);
  if (!response.ok || !data.access_token) {
    const error = new Error(data.error === 'invalid_grant'
      ? 'Сессия Microsoft 365 истекла — войдите заново.'
      : ('Microsoft 365: ' + (data.error_description || data.error || ('HTTP ' + response.status))));
    if (data.error === 'invalid_grant') error.code = 'NEED_LOGIN';
    throw error;
  }
  cached = {
    accessToken: data.access_token,
    expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000 - 60000,
    account: cached.account
  };
  if (data.refresh_token) await updateSettings({ exchange: { graphRefresh: data.refresh_token } });
  return cached.accessToken;
}

async function getUserPhoto(email) {
  const clean = String(email || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) return '';
  const token = await accessToken();
  const own = !!cached.account && cached.account.toLowerCase() === clean.toLowerCase();
  const path = own
    ? GRAPH + '/me/photo/$value'
    : GRAPH + '/users/' + encodeURIComponent(clean) + '/photo/$value';
  const response = await fetch(path, {
    headers: { Authorization: 'Bearer ' + token },
    signal: AbortSignal.timeout(15000)
  });
  // 404 — у пользователя нет фотографии. Остальные ошибки (401, 429, 5xx,
  // сеть) временные и не должны кэшироваться как «фото нет».
  if (response.status === 404) return '';
  if (!response.ok) {
    const error = new Error('Microsoft Graph ответил HTTP ' + response.status + ' на запрос фото.');
    error.status = response.status;
    throw error;
  }
  const type = String(response.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
  if (!/^image\//i.test(type)) return '';
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length || buffer.length > 3 * 1024 * 1024) return '';
  return 'data:' + type + ';base64,' + buffer.toString('base64');
}

async function graphFetch(path, options) {
  const token = await accessToken();
  const response = await fetch(path.startsWith('http') ? path : GRAPH + path, {
    ...options,
    headers: {
      Authorization: 'Bearer ' + token,
      ...(options && options.headers ? options.headers : {})
    },
    signal: AbortSignal.timeout(20000)
  });
  if (response.status === 204) return {};
  const data = await readJson(response);
  if (!response.ok) {
    const error = new Error(data.error && data.error.message
      ? data.error.message
      : ('Microsoft Graph ответил HTTP ' + response.status));
    error.status = response.status;
    throw error;
  }
  return data;
}

function mapAddress(recipient) {
  const email = recipient && recipient.emailAddress ? recipient.emailAddress : {};
  return { name: email.name || '', email: email.address || '' };
}

function formatSize(bytes) {
  const n = Number(bytes);
  if (!n || isNaN(n)) return '';
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1).replace('.', ',') + ' МБ';
  if (n >= 1024) return Math.round(n / 1024) + ' КБ';
  return n + ' Б';
}

function mapMessage(message, folder) {
  const from = mapAddress(message.from);
  const to = (message.toRecipients || []).map(mapAddress);
  const received = message.receivedDateTime || message.sentDateTime || null;
  return {
    id: String(message.id),
    uid: String(message.id),
    src: 'mail',
    folder: folder || 'inbox',
    unread: message.isRead === false,
    priority: message.importance === 'high' ? 'high' : 'normal',
    from: from.name || from.email || 'Без отправителя',
    email: from.email,
    toName: to[0] ? (to[0].name || to[0].email) : '',
    toEmail: to[0] ? to[0].email : '',
    company: '',
    subject: message.subject || '(без темы)',
    preview: message.bodyPreview || '',
    received: received || undefined,
    sortAt: received || undefined,
    conversationId: message.conversationId || '',
    internetMessageId: message.internetMessageId || '',
    attach: message.hasAttachments ? [{ n: 'Вложение', s: '' }] : []
  };
}

function graphFolderId(folder) {
  if (!folder || folder === 'inbox') return 'inbox';
  if (folder === 'sent') return 'sentitems';
  if (folder === 'draft') return 'drafts';
  if (folder === 'trash') return 'deleteditems';
  if (folder === 'archive') return 'archive';
  return folder;
}

async function test() {
  try {
    const token = await accessToken();
    const account = await fetchAccount(token);
    return {
      ok: true,
      message: 'Microsoft 365 подключён' + (account && account.mail ? ': ' + account.mail : '') + '.'
    };
  } catch (error) {
    if (error.code === 'NEED_LOGIN') return { ok: false, message: error.message };
    return { ok: false, message: 'Microsoft 365: ' + friendlyError(error) };
  }
}

async function listFolders() {
  const data = await graphFetch('/me/mailFolders?$top=100&$select=id,displayName,parentFolderId,unreadItemCount,totalItemCount');
  return (data.value || []).map((folder) => ({
    id: folder.id,
    name: folder.displayName || '(без названия)',
    parent: folder.parentFolderId || null,
    unread: folder.unreadItemCount || 0,
    total: folder.totalItemCount || 0
  }));
}

async function listMessages(folder, limit) {
  const top = Math.max(1, Math.min(200, limit || 50));
  const select = 'id,subject,from,toRecipients,receivedDateTime,sentDateTime,isRead,importance,hasAttachments,bodyPreview,conversationId,internetMessageId';
  const data = await graphFetch('/me/mailFolders/' + encodeURIComponent(graphFolderId(folder)) +
    '/messages?$top=' + top + '&$select=' + select + '&$orderby=receivedDateTime desc');
  const mapped = (data.value || []).map((message) => mapMessage(message, folder));
  return mapped;
}

async function getMessage(id) {
  const select = 'id,subject,from,toRecipients,ccRecipients,bccRecipients,receivedDateTime,sentDateTime,isRead,importance,hasAttachments,bodyPreview,conversationId,internetMessageId,body,flag';
  const message = await graphFetch('/me/messages/' + encodeURIComponent(id) + '?$select=' + select);
  const mapped = mapMessage(message, 'inbox');
  // Детальная загрузка не должна менять папку письма в списке.
  delete mapped.folder;
  const body = message.body || {};
  if (body.contentType === 'text') {
    mapped.body = String(body.content || '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch])).replace(/\r?\n/g, '<br>');
    mapped.textBody = body.content || '';
  } else {
    mapped.body = body.content || '';
    mapped.textBody = String(mapped.body).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  mapped.to = (message.toRecipients || []).map(mapAddress);
  mapped.cc = (message.ccRecipients || []).map(mapAddress);
  mapped.bcc = (message.bccRecipients || []).map(mapAddress);
  if (message.hasAttachments) {
    try {
      const data = await graphFetch('/me/messages/' + encodeURIComponent(id) +
        '/attachments?$select=id,name,contentType,size,contentId,isInline');
      const files = (data.value || [])
        .filter((file) => !file['@odata.type'] || !/itemAttachment/i.test(file['@odata.type']))
        .map((file) => ({
          id: String(file.id),
          n: file.name || 'Вложение',
          s: formatSize(file.size),
          size: Number(file.size) || 0,
          type: file.contentType || '',
          contentId: String(file.contentId || '').replace(/^cid:/i, '').replace(/^<|>$/g, '').trim().toLowerCase(),
          inline: file.isInline === true
        }));
      if (files.length) mapped.attach = files;
    } catch { /* вложения не критичны для чтения письма */ }
  }
  return mapped;
}

async function getAttachment(id, attachmentId) {
  const data = await graphFetch('/me/messages/' + encodeURIComponent(id) +
    '/attachments/' + encodeURIComponent(attachmentId));
  const content = data.contentBytes || '';
  if (!content) throw new Error('Сервер не вернул содержимое вложения.');
  return {
    name: data.name || 'attachment',
    contentType: data.contentType || 'application/octet-stream',
    size: data.size || 0,
    contentId: String(data.contentId || '').replace(/^cid:/i, '').replace(/^<|>$/g, '').trim().toLowerCase(),
    inline: data.isInline === true,
    contentBase64: content
  };
}

async function getInlineImages(id) {
  const data = await graphFetch('/me/messages/' + encodeURIComponent(id) +
    '/attachments?$select=id,name,contentType,size,contentId,isInline');
  const items = (data.value || []).filter((file) => {
    const contentId = String(file.contentId || '').trim();
    if (!contentId) return false;
    const type = String(file.contentType || '');
    return !type || /^image\//i.test(type);
  });
  const images = [];
  let totalBytes = 0;
  for (const file of items) {
    const size = Number(file.size) || 0;
    if (size > 12 * 1024 * 1024) continue;
    if (totalBytes && totalBytes + size > 30 * 1024 * 1024) break;
    try {
      const full = await graphFetch('/me/messages/' + encodeURIComponent(id) +
        '/attachments/' + encodeURIComponent(file.id));
      const contentBase64 = full.contentBytes || '';
      if (!contentBase64) continue;
      totalBytes += size || Math.round(contentBase64.length * 0.75);
      const contentType = String(file.contentType || full.contentType || 'image/png');
      images.push({
        contentId: String(file.contentId || '').replace(/^cid:/i, '').replace(/^<|>$/g, '').trim().toLowerCase(),
        contentType,
        dataUrl: 'data:' + contentType + ';base64,' + contentBase64
      });
    } catch {
      /* пропускаем повреждённую картинку */
    }
  }
  return images;
}

/* ---------- календарь и задачи ---------- */

function graphDateTime(value) {
  if (!value) return null;
  const raw = value && value.dateTime ? value.dateTime : value;
  if (!raw) return null;
  let text = String(raw);
  if (!/[zZ]$|[+-]\d\d:\d\d$/.test(text)) text += 'Z';
  const date = new Date(text);
  return isNaN(date.getTime()) ? null : date.toISOString();
}

function eventKind(showAs) {
  if (showAs === 'busy' || showAs === 'oof' || showAs === 'workingElsewhere') return 'amber';
  if (showAs === 'tentative') return 'gray';
  return '';
}

function mapEvent(event) {
  const organizer = event.organizer && event.organizer.emailAddress ? event.organizer.emailAddress : {};
  return {
    id: String(event.id),
    subject: event.subject || '(без темы)',
    start: graphDateTime(event.start),
    end: graphDateTime(event.end),
    allDay: event.isAllDay === true,
    location: event.location && event.location.displayName ? event.location.displayName : '',
    kind: eventKind(event.showAs),
    isMeeting: !!(event.attendees && event.attendees.length),
    organizer: organizer.name || organizer.address || ''
  };
}

function mapTask(task) {
  const bodyObj = task.body && typeof task.body === 'object' ? task.body : null;
  const bodyContent = bodyObj ? String(bodyObj.content || '') : String(task.body || '');
  const bodyText = bodyContent.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return {
    id: String(task.id),
    title: task.subject || '(без названия)',
    body: bodyText,
    dueAt: graphDateTime(task.dueDateTime),
    done: task.status === 'completed' || !!task.completedDateTime,
    important: task.importance === 'high',
    status: task.status || '',
    source: 'Microsoft 365 Tasks'
  };
}

async function listEvents(start, end) {
  const from = start ? new Date(start).toISOString() : new Date().toISOString();
  const to = end ? new Date(end).toISOString() : new Date(Date.now() + 7 * 864e5).toISOString();
  const select = 'id,subject,start,end,isAllDay,location,showAs,organizer,attendees';
  const data = await graphFetch('/me/calendarView?startDateTime=' + encodeURIComponent(from) +
    '&endDateTime=' + encodeURIComponent(to) + '&$select=' + select +
    '&$orderby=start/dateTime&$top=150');
  return (data.value || []).map(mapEvent);
}

async function listTasks() {
  const select = 'id,subject,body,dueDateTime,status,importance,completedDateTime,createdDateTime';
  const data = await graphFetch('/me/outlook/tasks?$top=200&$select=' + select);
  return (data.value || []).map(mapTask);
}

async function createTask(payload) {
  const body = {
    subject: payload.title || '(без названия)',
    importance: payload.important ? 'high' : 'normal'
  };
  if (payload.body) {
    body.body = { contentType: 'text', content: String(payload.body) };
  }
  if (payload.due) {
    body.dueDateTime = {
      dateTime: String(payload.due).length === 10 ? payload.due + 'T00:00:00' : String(payload.due),
      timeZone: 'UTC'
    };
  }
  const task = await graphFetch('/me/outlook/tasks', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return mapTask(task);
}

async function updateTask(id, patch) {
  const body = {};
  if (patch && patch.done === true) body.status = 'completed';
  if (patch && patch.done === false) body.status = 'notStarted';
  if (patch && patch.important != null) body.importance = patch.important ? 'high' : 'normal';
  const task = await graphFetch('/me/outlook/tasks/' + encodeURIComponent(id), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return mapTask(task);
}

function graphAttachment(file) {
  const attachment = {
    '@odata.type': '#microsoft.graph.fileAttachment',
    name: file.name,
    contentType: file.contentType || 'application/octet-stream',
    contentBytes: file.contentBase64
  };
  if (file.inline || file.contentId) {
    attachment.isInline = file.inline !== false;
    if (file.contentId) attachment.contentId = String(file.contentId);
  }
  return attachment;
}

async function sendReply(id, html, replyAll, attachments) {
  const files = (attachments || []).filter((file) => file && file.name && file.contentBase64);
  if (!files.length) {
    const path = '/me/messages/' + encodeURIComponent(id) + (replyAll ? '/replyAll' : '/reply');
    await graphFetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ comment: String(html || '') })
    });
    return { ok: true };
  }
  const draft = await graphFetch('/me/messages/' + encodeURIComponent(id) + (replyAll ? '/createReplyAll' : '/createReply'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}'
  });
  if (!draft || !draft.id) throw new Error('Не удалось создать черновик ответа.');
  await graphFetch('/me/messages/' + encodeURIComponent(draft.id), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: { contentType: 'HTML', content: String(html || '') } })
  });
  for (const file of files) {
    await graphFetch('/me/messages/' + encodeURIComponent(draft.id) + '/attachments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(graphAttachment(file))
    });
  }
  await graphFetch('/me/messages/' + encodeURIComponent(draft.id) + '/send', { method: 'POST' });
  return { ok: true };
}

async function sendMessage(payload) {
  const message = {
    subject: payload.subject || '(без темы)',
    body: { contentType: 'HTML', content: String(payload.html || '') },
    toRecipients: (payload.to || []).filter((r) => r && r.email).map((r) => ({
      emailAddress: { address: r.email, name: r.name || r.email }
    }))
  };
  const files = (payload.attachments || []).filter((file) => file && file.name && file.contentBase64);
  if (files.length) message.attachments = files.map(graphAttachment);
  await graphFetch('/me/sendMail', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, saveToSentItems: true })
  });
  return { ok: true };
}

async function markRead(id, read) {
  await graphFetch('/me/messages/' + encodeURIComponent(id), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ isRead: read !== false })
  });
  return { ok: true };
}

/* ---------- папки и перемещение ---------- */

async function folderIdOf(folder) {
  if (!folder) return null;
  const wellKnown = ['inbox', 'sent', 'draft', 'trash', 'archive'];
  if (wellKnown.indexOf(folder) !== -1) {
    const data = await graphFetch('/me/mailFolders/' + encodeURIComponent(graphFolderId(folder)) + '?$select=id');
    return data.id || graphFolderId(folder);
  }
  return folder;
}

function mapFolder(folder, fallbackName) {
  return {
    id: String(folder.id || ''),
    name: folder.displayName || fallbackName || '(без названия)',
    parent: folder.parentFolderId || null,
    unread: folder.unreadItemCount || 0,
    total: folder.totalItemCount || 0
  };
}

async function moveMessage(id, folder) {
  const destinationId = await folderIdOf(folder);
  if (!destinationId) throw new Error('Не указана папка назначения.');
  await graphFetch('/me/messages/' + encodeURIComponent(id) + '/move', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ destinationId })
  });
  return { ok: true };
}

async function createFolder(name, parent) {
  const clean = String(name || '').trim();
  if (!clean) throw new Error('Укажите название папки.');
  const body = { displayName: clean };
  if (parent) body.parentFolderId = await folderIdOf(parent);
  const folder = await graphFetch('/me/mailFolders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return mapFolder(folder, clean);
}

async function renameFolder(id, name) {
  const clean = String(name || '').trim();
  if (!clean) throw new Error('Укажите название папки.');
  const folder = await graphFetch('/me/mailFolders/' + encodeURIComponent(id), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ displayName: clean })
  });
  return mapFolder(folder, clean);
}

function mapPeopleContacts(data, limit) {
  const seen = new Set();
  const contacts = [];
  for (const person of (data && data.value) || []) {
    const addresses = []
      .concat(Array.isArray(person.scoredEmailAddresses) ? person.scoredEmailAddresses : [])
      .concat(Array.isArray(person.emailAddresses) ? person.emailAddresses : []);
    for (const address of addresses) {
      const email = String((address && (address.address || address.email)) || '').trim();
      if (!email) continue;
      const key = email.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      contacts.push({
        name: String((address && address.name) || person.displayName || email),
        email,
        company: String(person.companyName || '')
      });
      break;
    }
    if (contacts.length >= limit) break;
  }
  return contacts;
}

async function searchContacts(query, limit) {
  const clean = String(query || '').trim();
  if (!clean) return [];
  const max = Math.max(1, Math.min(Number(limit) || 8, 25));
  const search = encodeURIComponent('"' + clean.replace(/"/g, ' ') + '"');
  let peopleError = null;
  try {
    const data = await graphFetch('/me/people?$search=' + search + '&$top=' + max);
    const contacts = mapPeopleContacts(data, max);
    if (contacts.length) return contacts;
  } catch (error) {
    peopleError = error;
  }
  try {
    const data = await graphFetch('/me/contacts?$search=' + search + '&$top=' + max
      + '&$select=displayName,emailAddresses,companyName');
    return mapPeopleContacts(data, max);
  } catch (error) {
    if (peopleError && peopleError.status === 403) {
      throw new Error('Поиск контактов в Microsoft 365 недоступен: приложению нужно делегированное разрешение People.Read.');
    }
    throw error;
  }
}

async function hasSession() {
  if (cached.accessToken && Date.now() < cached.expiresAt) return true;
  return !!(await getSecret('graph-refresh'));
}

module.exports = {
  startDeviceLogin,
  pollDeviceLogin,
  test,
  listFolders,
  listMessages,
  getMessage,
  sendReply,
  sendMessage,
  getAttachment,
  getInlineImages,
  getUserPhoto,
  markRead,
  moveMessage,
  createFolder,
  renameFolder,
  searchContacts,
  listEvents,
  listTasks,
  createTask,
  updateTask,
  hasSession
};
