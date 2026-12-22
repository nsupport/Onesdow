'use strict';

const ews = require('ews-javascript-api');
const { XhrApi } = require('@ewsjs/xhr');
const https = require('https');
const http = require('http');
const { DOMParser } = require('@xmldom/xmldom');
const { variants: searchVariants } = require('../translit');

const WELL_KNOWN = {
  inbox: ews.WellKnownFolderName.Inbox,
  sent: ews.WellKnownFolderName.SentItems,
  draft: ews.WellKnownFolderName.Drafts,
  trash: ews.WellKnownFolderName.DeletedItems,
  archive: ews.WellKnownFolderName.ArchiveMsgFolderRoot
};

function normalizeUrl(value) {
  let url = String(value || '').trim();
  if (!url) return '';
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  if (!/\/EWS\/Exchange\.asmx$/i.test(url)) url = url.replace(/\/+$/, '') + '/EWS/Exchange.asmx';
  return url;
}

function normalizeUser(exchange) {
  const user = String(exchange.username || '').trim();
  if (!user) return '';
  if (user.includes('\\') || user.includes('@')) return user;
  const domain = String(exchange.domain || '').trim();
  return domain ? domain + '\\' + user : user;
}

function buildService(exchange, password) {
  const url = normalizeUrl(exchange.ewsUrl);
  if (!url) throw new Error('Не указан URL EWS.');
  const user = normalizeUser(exchange);
  if (!user) throw new Error('Не указан логин Exchange.');

  const service = new ews.ExchangeService(ews.ExchangeVersion.Exchange2013_SP1);
  service.Url = new ews.Uri(url);
  service.Credentials = new ews.WebCredentials(user, password || '');
  service.EnableScpLookup = false;
  service.PreAuthenticate = true;

  const auth = String(exchange.auth || 'basic').toLowerCase();
  const allowUntrusted = !!exchange.allowUntrustedCert;

  if (auth === 'ntlm' || allowUntrusted) {
    const { XhrApi } = require('@ewsjs/xhr');
    let xhr;
    if (auth === 'ntlm') {
      xhr = new XhrApi(allowUntrusted).useNtlmAuthentication(user, password || '');
    } else {
      xhr = new XhrApi(allowUntrusted);
    }
    ews.ConfigurationApi.ConfigureXHR(xhr);
  }

  return service;
}

function isoOf(value) {
  if (!value) return null;
  try {
    if (typeof value.ToISOString === 'function') return value.ToISOString();
    if (typeof value.toISOString === 'function') return value.toISOString();
    if (typeof value.valueOf === 'function') {
      const time = value.valueOf();
      const date = new Date(typeof time === 'number' ? time : String(time));
      if (!isNaN(date.getTime())) return date.toISOString();
    }
    const date = new Date(String(value));
    if (!isNaN(date.getTime())) return date.toISOString();
  } catch {
    /* ниже вернём null */
  }
  return null;
}

function addressOf(address) {
  if (!address) return { name: '', email: '' };
  return {
    name: address.Name || address.name || '',
    email: address.Address || address.address || ''
  };
}

function listOf(recipients) {
  try {
    if (!recipients) return [];
    const items = typeof recipients.GetEnumerator === 'function'
      ? recipients.GetEnumerator()
      : (Array.isArray(recipients) ? recipients : []);
    return items.map ? items.map(addressOf) : [];
  } catch {
    return [];
  }
}

function contentIdOf(value) {
  return String(value || '')
    .trim()
    .replace(/^cid:/i, '')
    .replace(/^<|>$/g, '')
    .trim();
}

function attachmentsOf(item) {
  try {
    const attachments = item.Attachments;
    const count = attachments ? (attachments.Count || attachments.count || 0) : 0;
    if (!count) return [];
    return attachments.GetEnumerator().map((attachment) => {
      const type = String(safeGet(attachment, 'ContentType', '') || '');
      const contentId = contentIdOf(safeGet(attachment, 'ContentId', ''));
      const inline = safeGet(attachment, 'IsInline', false) === true
        || (!!contentId && /^image\//i.test(type));
      return {
        id: attachment.Id ? String(attachment.Id.UniqueId || attachment.Id.uniqueId || attachment.Id) : '',
        n: attachment.Name || attachment.FileName || 'Вложение',
        s: attachment.Size ? formatSize(attachment.Size) : '',
        size: Number(safeGet(attachment, 'Size', 0)) || 0,
        type,
        contentId,
        inline
      };
    });
  } catch {
    return [];
  }
}

function formatSize(bytes) {
  const n = Number(bytes);
  if (!n || isNaN(n)) return '';
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1).replace('.', ',') + ' МБ';
  if (n >= 1024) return Math.round(n / 1024) + ' КБ';
  return n + ' Б';
}

function bodyOf(item, plain) {
  try {
    const body = safeGet(item, 'Body', null);
    if (!body) return '';
    const text = body.Text || body.text || '';
    if (!text) return '';
    const bodyType = safeGet(body, 'BodyType', null);
    const isHtml = bodyType === ews.BodyType.HTML;
    if (!plain) return isHtml ? text : escapeHtml(text).replace(/\r?\n/g, '<br>');
    return isHtml ? text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : text;
  } catch {
    return '';
  }
}

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

function mapMessage(item) {
  const from = addressOf(item.From || item.Sender);
  const to = listOf(item.ToRecipients);
  const received = isoOf(item.DateTimeReceived || item.DateTimeSent);
  const importance = item.Importance;
  const priority = (importance === ews.Importance.High || importance === 2) ? 'high' : 'normal';
  const attachments = attachmentsOf(item);
  return {
    id: String(item.Id && (item.Id.UniqueId || item.Id.uniqueId || item.Id)),
    uid: String(item.Id && (item.Id.UniqueId || item.Id.uniqueId || item.Id)),
    src: 'mail',
    folder: 'inbox',
    unread: item.IsRead !== true,
    priority,
    from: from.name || from.email || 'Без отправителя',
    email: from.email,
    toName: to[0] ? (to[0].name || to[0].email) : '',
    toEmail: to[0] ? to[0].email : '',
    company: '',
    subject: item.Subject || '(без темы)',
    preview: item.Preview || '',
    received: received || undefined,
    sortAt: received || undefined,
    conversationId: item.ConversationId ? (item.ConversationId.UniqueId || item.ConversationId.uniqueId || '') : '',
    internetMessageId: item.InternetMessageId || '',
    hasAttachments: item.HasAttachments === true,
    attach: attachments
  };
}

function safeGet(obj, prop, fallback) {
  try {
    const value = obj ? obj[prop] : undefined;
    return value == null ? fallback : value;
  } catch {
    return fallback;
  }
}

function mapFolder(folder, overrides) {
  const idObj = safeGet(folder, 'Id', null);
  const parentId = safeGet(folder, 'ParentFolderId', null);
  const id = idObj ? String(idObj.UniqueId || idObj.uniqueId || idObj) : '';
  return {
    id,
    name: safeGet(folder, 'DisplayName', '') || '(без названия)',
    parent: parentId ? String(parentId.UniqueId || parentId.uniqueId || '') : null,
    unread: safeGet(folder, 'UnreadCount', 0) || 0,
    total: safeGet(folder, 'TotalCount', 0) || 0,
    ewsFolderClass: safeGet(folder, 'FolderClass', '') || '',
    ...(overrides || {})
  };
}

function folderIdFor(folder) {
  if (folder == null || folder === '' || folder === 'inbox') {
    return new ews.FolderId(ews.WellKnownFolderName.Inbox);
  }
  if (Object.prototype.hasOwnProperty.call(WELL_KNOWN, folder)) {
    return new ews.FolderId(WELL_KNOWN[folder]);
  }
  return new ews.FolderId(String(folder));
}

function messagePropertySet(includeBody, summaryOnly) {
  const properties = [
    ews.ItemSchema.Subject,
    ews.ItemSchema.DateTimeReceived,
    ews.ItemSchema.DateTimeSent,
    ews.EmailMessageSchema.IsRead,
    ews.ItemSchema.Preview,
    ews.ItemSchema.Importance,
    ews.ItemSchema.HasAttachments,
    ews.ItemSchema.ConversationId,
    ews.EmailMessageSchema.InternetMessageId,
    ews.EmailMessageSchema.From,
    ews.EmailMessageSchema.Sender
  ];
  if (summaryOnly) return new ews.PropertySet(ews.BasePropertySet.FirstClassProperties, properties);
  properties.push(
    ews.EmailMessageSchema.ToRecipients,
    ews.EmailMessageSchema.CcRecipients,
    ews.EmailMessageSchema.BccRecipients
  );
  if (includeBody) properties.push(ews.ItemSchema.Body, ews.ItemSchema.Attachments);
  return new ews.PropertySet(ews.BasePropertySet.FirstClassProperties, properties);
}

async function test(exchange, password) {
  const service = buildService(exchange, password);
  try {
    const view = new ews.FolderView(1);
    await service.FindFolders(new ews.FolderId(ews.WellKnownFolderName.MsgFolderRoot), view);
    return { ok: true, message: 'Подключение к EWS установлено, учётные данные приняты.' };
  } catch (error) {
    return { ok: false, message: 'EWS: ' + friendlyError(error) };
  }
}

async function listFolders(exchange, password) {
  const service = buildService(exchange, password);
  const view = new ews.FolderView(200);
  view.Traversal = ews.FolderTraversal.Deep;
  view.PropertySet = new ews.PropertySet(ews.BasePropertySet.FirstClassProperties, [
    ews.FolderSchema.DisplayName,
    ews.FolderSchema.ParentFolderId,
    ews.FolderSchema.UnreadCount,
    ews.FolderSchema.TotalCount,
    ews.FolderSchema.FolderClass
  ]);
  const result = await service.FindFolders(new ews.FolderId(ews.WellKnownFolderName.MsgFolderRoot), view);
  return (result.Folders || []).map(mapFolder);
}

async function listMessages(exchange, password, folder, limit) {
  const service = buildService(exchange, password);
  const view = new ews.ItemView(Math.max(1, Math.min(200, limit || 50)));
  view.PropertySet = messagePropertySet(false, true);
  view.OrderBy.Add(ews.ItemSchema.DateTimeReceived, ews.SortDirection.Descending);
  const result = await service.FindItems(folderIdFor(folder), view);
  return (result.Items || []).map((item) => {
    const mapped = mapMessage(item);
    mapped.folder = folder || 'inbox';
    return mapped;
  });
}

async function getMessage(exchange, password, id) {
  const service = buildService(exchange, password);
  const message = await ews.EmailMessage.Bind(
    service,
    new ews.ItemId(String(id)),
    messagePropertySet(true)
  );
  const mapped = mapMessage(message);
  // Детальная загрузка не должна менять папку письма в списке.
  delete mapped.folder;
  mapped.body = bodyOf(message, false);
  mapped.textBody = bodyOf(message, true);
  mapped.to = listOf(message.ToRecipients);
  mapped.cc = listOf(message.CcRecipients);
  mapped.bcc = listOf(message.BccRecipients);
  return mapped;
}

function addAttachments(message, attachments) {
  for (const file of (attachments || [])) {
    if (!file || !file.name || !file.contentBase64) continue;
    const attachment = message.Attachments.AddFileAttachment(file.name, file.contentBase64);
    if (!attachment) continue;
    try { attachment.Name = file.name; } catch { /* имя уже задано */ }
    if (file.contentType) {
      try { attachment.ContentType = file.contentType; } catch { /* тип не критичен */ }
    }
    if (file.inline || file.contentId) {
      try { attachment.IsInline = file.inline !== false; } catch { /* сервер может не поддерживать */ }
      if (file.contentId) {
        try { attachment.ContentId = String(file.contentId); } catch { /* ContentId необязателен */ }
      }
    }
  }
}

async function getAttachment(exchange, password, messageId, attachmentId) {
  const service = buildService(exchange, password);
  const message = await ews.EmailMessage.Bind(
    service,
    new ews.ItemId(String(messageId)),
    new ews.PropertySet(ews.BasePropertySet.FirstClassProperties, [ews.ItemSchema.Attachments])
  );
  const list = attachmentsOf(message);
  const attachment = message.Attachments.GetEnumerator()
    .find((item) => String(item.Id && (item.Id.UniqueId || item.Id.uniqueId || item.Id)) === String(attachmentId));
  if (!attachment) throw new Error('Вложение не найдено.');
  const result = await service.GetAttachment(attachment, ews.BodyType.HTML);
  const responses = (result && result.Responses) || (Array.isArray(result) ? result : [result]);
  const response = responses && responses[0];
  const loaded = (response && (response.Attachment || response)) || attachment;
  const meta = list.find((item) => item.id === String(attachmentId)) || {};
  const contentBase64 = loaded.Base64Content || attachment.Base64Content || '';
  if (!contentBase64) throw new Error('Сервер не вернул содержимое вложения.');
  return {
    name: meta.n || loaded.Name || loaded.FileName || 'attachment',
    contentType: meta.type || loaded.ContentType || 'application/octet-stream',
    size: loaded.Size || attachment.Size || 0,
    contentId: meta.contentId || contentIdOf(attachment.ContentId),
    inline: meta.inline === true,
    contentBase64
  };
}

async function getInlineImages(exchange, password, id) {
  const service = buildService(exchange, password);
  const message = await ews.EmailMessage.Bind(
    service,
    new ews.ItemId(String(id)),
    new ews.PropertySet(ews.BasePropertySet.FirstClassProperties, [ews.ItemSchema.Attachments])
  );
  const items = message.Attachments ? message.Attachments.GetEnumerator() : [];
  const images = [];
  let totalBytes = 0;
  for (const attachment of items) {
    const contentId = contentIdOf(attachment.ContentId);
    if (!contentId) continue;
    const type = String(attachment.ContentType || '');
    if (type && !/^image\//i.test(type)) continue;
    const size = Number(attachment.Size) || 0;
    if (size > 12 * 1024 * 1024) continue;
    if (totalBytes && totalBytes + size > 30 * 1024 * 1024) break;
    try {
      const result = await service.GetAttachment(attachment, ews.BodyType.HTML);
      const responses = (result && result.Responses) || (Array.isArray(result) ? result : [result]);
      const response = responses && responses[0];
      const loaded = (response && (response.Attachment || response)) || attachment;
      const contentBase64 = loaded.Base64Content || attachment.Base64Content || '';
      if (!contentBase64) continue;
      totalBytes += size || Math.round(contentBase64.length * 0.75);
      const contentType = type || loaded.ContentType || 'image/png';
      images.push({
        contentId: contentId.toLowerCase(),
        contentType,
        dataUrl: 'data:' + contentType + ';base64,' + contentBase64
      });
    } catch {
      /* одна картинка не должна ломать загрузку письма */
    }
  }
  return images;
}

async function sendReply(exchange, password, id, html, replyAll, attachments) {
  const service = buildService(exchange, password);
  const message = await ews.EmailMessage.Bind(service, new ews.ItemId(String(id)));
  const reply = message.CreateReply(!!replyAll);
  reply.BodyPrefix = new ews.MessageBody(ews.BodyType.HTML, String(html || ''));
  addAttachments(reply, attachments);
  await reply.SendAndSaveCopy();
  return { ok: true };
}

async function sendMessage(exchange, password, payload) {
  const service = buildService(exchange, password);
  const message = new ews.EmailMessage(service);
  message.Subject = payload.subject || '(без темы)';
  message.Body = new ews.MessageBody(ews.BodyType.HTML, String(payload.html || ''));
  for (const recipient of (payload.to || [])) {
    if (recipient && recipient.email) {
      message.ToRecipients.Add(new ews.EmailAddress(recipient.name || recipient.email, recipient.email));
    }
  }
  addAttachments(message, payload.attachments);
  await message.SendAndSaveCopy();
  return { ok: true };
}

async function markRead(exchange, password, id, read) {
  const service = buildService(exchange, password);
  const message = await ews.EmailMessage.Bind(service, new ews.ItemId(String(id)));
  message.IsRead = read !== false;
  await message.Update(ews.ConflictResolutionMode.AlwaysOverwrite);
  return { ok: true };
}

/* ---------- папки и перемещение ---------- */

function folderNameOf(folder) {
  return String((folder && (folder.DisplayName || folder.name)) || '').trim();
}

async function findFolderByName(service, parentId, name) {
  const view = new ews.FolderView(200);
  view.PropertySet = new ews.PropertySet(ews.BasePropertySet.FirstClassProperties, [
    ews.FolderSchema.DisplayName,
    ews.FolderSchema.ParentFolderId,
    ews.FolderSchema.UnreadCount,
    ews.FolderSchema.TotalCount,
    ews.FolderSchema.FolderClass
  ]);
  const result = await service.FindFolders(parentId, view);
  const wanted = String(name || '').trim().toLowerCase();
  return (result.Folders || []).find(f => folderNameOf(f).toLowerCase() === wanted) || null;
}

function xmlEscape(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function findPeopleEnvelope(query, limit) {
  const max = Math.max(1, Math.min(Number(limit) || 8, 25));
  return '<?xml version="1.0" encoding="utf-8"?>'
    + '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"'
    + ' xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"'
    + ' xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages">'
    + '<soap:Header><t:RequestServerVersion Version="Exchange2013_SP1"/></soap:Header>'
    + '<soap:Body><m:FindPeople>'
    + '<m:PersonaShape><t:BaseShape>Default</t:BaseShape>'
    + '<t:AdditionalProperties>'
    + '<t:FieldURI FieldURI="persona:DisplayName"/>'
    + '<t:FieldURI FieldURI="persona:EmailAddress"/>'
    + '<t:FieldURI FieldURI="persona:CompanyName"/>'
    + '</t:AdditionalProperties></m:PersonaShape>'
    + '<m:IndexedPageItemView MaxEntriesReturned="' + max + '" Offset="0" BasePoint="Beginning"/>'
    + '<m:ParentFolderId><t:DistinguishedFolderId Id="directory"/></m:ParentFolderId>'
    + '<m:QueryString>' + xmlEscape(query) + '</m:QueryString>'
    + '</m:FindPeople></soap:Body></soap:Envelope>';
}

function elementChildren(node) {
  const list = [];
  const children = (node && node.childNodes) || [];
  for (let i = 0; i < children.length; i += 1) {
    if (children[i].nodeType === 1) list.push(children[i]);
  }
  return list;
}

function textOf(node) {
  return node && typeof node.textContent === 'string' ? node.textContent.trim() : '';
}

// Ответы Exchange приходят то с префиксом t:, то с namespace по умолчанию,
// поэтому сравниваем локальные имена без префикса.
function localName(node) {
  if (!node) return '';
  const name = node.localName || node.nodeName || '';
  const index = name.indexOf(':');
  return index === -1 ? name : name.slice(index + 1);
}

function directChild(node, names) {
  const wanted = (Array.isArray(names) ? names : [names]).map(n => n.replace(/^.*:/, ''));
  for (const child of elementChildren(node)) {
    if (wanted.indexOf(localName(child)) !== -1) return child;
  }
  return null;
}

function personaEmail(persona) {
  for (const child of elementChildren(persona)) {
    if (localName(child) !== 'EmailAddress') continue;
    const nested = directChild(child, ['EmailAddress']);
    const candidate = nested ? textOf(nested) : textOf(child);
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidate)) return candidate;
    // Иногда EmailAddress — контейнер, а адрес лежит в дочернем EmailAddress.
    for (const inner of elementChildren(child)) {
      if (localName(inner) !== 'EmailAddress') continue;
      const value = textOf(inner);
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return value;
    }
  }
  return '';
}

function personasFromDocument(document) {
  const all = document ? document.getElementsByTagName('*') : [];
  const list = [];
  for (let i = 0; i < all.length; i += 1) {
    if (localName(all[i]) === 'Persona') list.push(all[i]);
  }
  return list;
}

function parsePeopleXml(xml) {
  if (!xml) return [];
  let document;
  try {
    document = new DOMParser().parseFromString(String(xml), 'text/xml');
  } catch {
    return [];
  }
  if (!document) return [];
  const personas = personasFromDocument(document);
  const contacts = [];
  for (let i = 0; i < personas.length; i += 1) {
    const persona = personas[i];
    const email = personaEmail(persona);
    if (!email) continue;
    const display = textOf(directChild(persona, ['DisplayName']));
    const company = textOf(directChild(persona, ['CompanyName']));
    contacts.push({ name: display || email, email, company });
  }
  return contacts;
}

const PHOTO_SIZES = {
  HR48X48: 'HR48x48',
  HR64X64: 'HR64x64',
  HR96X96: 'HR96x96',
  HR120X120: 'HR120x120',
  HR240X240: 'HR240x240',
  HR360X360: 'HR360x360',
  HR432X432: 'HR432x432',
  HR504X504: 'HR504x504',
  HR648X648: 'HR648x648',
  HR720X720: 'HR720x720'
};

function photoSize(value) {
  const key = String(value || 'HR120x120').toUpperCase();
  return PHOTO_SIZES[key] || 'HR120x120';
}

function photoEnvelope(email, size) {
  return '<?xml version="1.0" encoding="utf-8"?>'
    + '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"'
    + ' xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"'
    + ' xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages">'
    + '<soap:Header><t:RequestServerVersion Version="Exchange2013"/></soap:Header>'
    + '<soap:Body><m:GetUserPhoto>'
    + '<m:Email>' + xmlEscape(email) + '</m:Email>'
    + '<m:SizeRequested>' + photoSize(size) + '</m:SizeRequested>'
    + '</m:GetUserPhoto></soap:Body></soap:Envelope>';
}

function parsePhotoXml(xml) {
  if (!xml) return '';
  let document;
  try {
    document = new DOMParser().parseFromString(String(xml), 'text/xml');
  } catch {
    return '';
  }
  if (!document) return '';
  const all = document.getElementsByTagName('*');
  let data = '';
  let type = '';
  for (let i = 0; i < all.length; i += 1) {
    const name = localName(all[i]);
    if (name === 'PictureData') data = textOf(all[i]);
    else if (name === 'PictureType') type = textOf(all[i]).toUpperCase();
  }
  const clean = String(data || '').replace(/\s+/g, '');
  if (!clean || !/^[A-Za-z0-9+/=]+$/.test(clean)) return '';
  if (clean.length * 0.75 > 3 * 1024 * 1024) return '';
  const mime = type === 'PNG' ? 'image/png'
    : type === 'GIF' ? 'image/gif'
    : type === 'BMP' ? 'image/bmp'
    : type === 'TIFF' ? 'image/tiff'
    : 'image/jpeg';
  return 'data:' + mime + ';base64,' + clean;
}

function withTimeout(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message || 'Тайм-аут запроса')), ms);
    if (timer.unref) timer.unref();
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); }
    );
  });
}

function isNoPhotoResponse(status, body) {
  const text = String(body || '');
  // Exchange отвечает 404/200 с ResponseClass="Success" и пустым PictureData,
  // когда у ящика просто нет фотографии. Это не ошибка связи.
  return (status === 404 || status === 200)
    && /ResponseClass\s*=\s*"Success"/i.test(text)
    && /<(?:\w+:)?PictureData\b[^>]*\/>|<(?:\w+:)?PictureData\b[^>]*>\s*<\/(?:\w+:)?PictureData>/i.test(text);
}

// GetUserPhoto есть в Exchange 2013+, но в ews-javascript-api нет обёртки.
// Отправляем SOAP-запрос сами, сохраняя поддержку Basic и NTLM.
async function getUserPhoto(exchange, password, email, size) {
  const clean = String(email || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) return '';
  const url = normalizeUrl(exchange.ewsUrl);
  const user = normalizeUser(exchange);
  if (!url || !user) return '';
  const auth = String(exchange.auth || 'basic').toLowerCase();
  const api = new XhrApi(!!exchange.allowUntrustedCert);
  const headers = {
    'Content-Type': 'text/xml; charset=utf-8',
    Accept: 'text/xml',
    SOAPAction: '"http://schemas.microsoft.com/exchange/services/2006/messages/GetUserPhoto"'
  };
  if (auth === 'ntlm') {
    api.useNtlmAuthentication(user, password || '');
  } else {
    headers.Authorization = 'Basic ' + Buffer.from(user + ':' + (password || ''), 'utf8').toString('base64');
  }
  try {
    const response = await withTimeout(api.xhr({
      url,
      type: 'POST',
      data: photoEnvelope(clean, size),
      headers
    }), 12000, 'Exchange не ответил на запрос фото за 12 секунд.');
    const body = response && (response.responseText || response.response);
    return parsePhotoXml(body);
  } catch (error) {
    const status = Number(error && (error.status || error.statusCode));
    const body = error && (error.responseText || error.response);
    if (isNoPhotoResponse(status, body)) return '';
    // Нет фото — это штатный ответ. Всё остальное (сеть, авторизация,
    // тайм-аут) нельзя запоминать как «фото нет»: иначе аватарка не
    // появится до истечения суточного кэша промахов.
    throw error instanceof Error ? error : new Error('Не удалось получить фото из Exchange.');
  }
}

async function findPeople(exchange, password, query, limit) {
  const url = normalizeUrl(exchange.ewsUrl);
  const user = normalizeUser(exchange);
  if (!url) throw new Error('Не указан URL EWS.');
  if (!user) throw new Error('Не указан логин Exchange.');
  const auth = String(exchange.auth || 'basic').toLowerCase();
  const api = new XhrApi(!!exchange.allowUntrustedCert);
  const headers = {
    'Content-Type': 'text/xml; charset=utf-8',
    Accept: 'text/xml'
  };
  if (auth === 'ntlm') {
    api.useNtlmAuthentication(user, password || '');
  } else {
    headers.Authorization = 'Basic ' + Buffer.from(user + ':' + (password || ''), 'utf8').toString('base64');
  }
  const response = await api.xhr({
    url,
    type: 'POST',
    data: findPeopleEnvelope(query, limit),
    headers
  });
  const body = response && (response.responseText || response.response);
  return parsePeopleXml(body);
}

function mergeContacts(target, seen, list, max) {
  for (const contact of list || []) {
    const email = String((contact && contact.email) || '').trim();
    if (!email) continue;
    const key = email.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    target.push({
      name: String(contact.name || email),
      email,
      company: String(contact.company || '')
    });
    if (target.length >= max) return true;
  }
  return target.length >= max;
}

async function resolveNames(exchange, password, query, limit) {
  const clean = String(query || '').trim();
  if (!clean) return [];
  const max = Math.max(1, Math.min(Number(limit) || 8, 25));
  const variants = searchVariants(clean);
  const seen = new Set();
  const contacts = [];

  // Полный адрес ResolveNames разрешает точнее и дешевле, чем FindPeople.
  const exactEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean);
  if (!exactEmail) {
    for (const variant of variants) {
      if (contacts.length >= max) break;
      try {
        const before = contacts.length;
        const people = await findPeople(exchange, password, variant, max - contacts.length);
        mergeContacts(contacts, seen, people, max);
        // Дальнейшие варианты — транслитерации того же запроса и дадут дубли.
        if (contacts.length > before) break;
      } catch (error) {
        // FindPeople может быть отключён политикой сервера — ниже сработает ResolveNames.
      }
    }
  }
  if (contacts.length) return contacts;

  const service = buildService(exchange, password);
  for (const variant of variants) {
    if (contacts.length >= max) break;
    let result = null;
    try {
      result = await service.ResolveName(
        variant,
        ews.ResolveNameSearchLocation.DirectoryThenContacts,
        false
      );
    } catch {
      result = null;
    }
    const resolutions = result && typeof result.GetEnumerator === 'function'
      ? result.GetEnumerator()
      : [];
    const mapped = [];
    for (const resolution of resolutions) {
      const address = addressOf(resolution && resolution.Mailbox);
      if (address.email) mapped.push({ name: address.name, email: address.email, company: '' });
    }
    const before = contacts.length;
    mergeContacts(contacts, seen, mapped, max);
    if (contacts.length > before) break;
  }
  return contacts;
}

async function moveMessage(exchange, password, id, folder) {
  const service = buildService(exchange, password);
  const message = await ews.EmailMessage.Bind(service, new ews.ItemId(String(id)));
  await message.Move(folderIdFor(folder));
  return { ok: true };
}

async function createFolder(exchange, password, name, parent) {
  const service = buildService(exchange, password);
  const clean = String(name || '').trim();
  if (!clean) throw new Error('Укажите название папки.');
  const parentId = parent ? folderIdFor(parent) : new ews.FolderId(ews.WellKnownFolderName.MsgFolderRoot);
  const folder = new ews.Folder(service);
  folder.DisplayName = clean;
  await folder.Save(parentId);
  let created = null;
  if (safeGet(folder, 'Id', null)) created = folder;
  else created = await findFolderByName(service, parentId, clean);
  if (!created) throw new Error('Папка создана, но сервер не вернул её идентификатор.');
  const mapped = mapFolder(created);
  mapped.id = mapped.id || '';
  return mapped;
}

async function renameFolder(exchange, password, id, name) {
  const service = buildService(exchange, password);
  const clean = String(name || '').trim();
  if (!clean) throw new Error('Укажите название папки.');
  const folder = await ews.Folder.Bind(service, new ews.FolderId(String(id)));
  folder.DisplayName = clean;
  await folder.Update();
  return mapFolder(folder, { name: clean, id: String(id) });
}

/* ---------- календарь и задачи ---------- */

function busyKind(status) {
  if (status === ews.LegacyFreeBusyStatus.Busy || status === ews.LegacyFreeBusyStatus.OOF ||
      status === ews.LegacyFreeBusyStatus.WorkingElsewhere) return 'amber';
  if (status === ews.LegacyFreeBusyStatus.Tentative) return 'gray';
  return '';
}

function idOf(item) {
  const id = safeGet(item, 'Id', null);
  return String((id && (id.UniqueId || id.uniqueId || id)) || '');
}

function mapEvent(appointment) {
  const organizer = addressOf(appointment.Organizer);
  return {
    id: idOf(appointment),
    subject: appointment.Subject || '(без темы)',
    start: isoOf(appointment.Start),
    end: isoOf(appointment.End),
    allDay: appointment.IsAllDayEvent === true,
    location: appointment.Location || '',
    kind: busyKind(appointment.LegacyFreeBusyStatus),
    isMeeting: appointment.IsMeeting === true,
    organizer: organizer.name || organizer.email || ''
  };
}

function taskPropertySet() {
  return new ews.PropertySet(ews.BasePropertySet.FirstClassProperties, [
    ews.TaskSchema.Subject,
    ews.TaskSchema.DueDate,
    ews.TaskSchema.Status,
    ews.TaskSchema.Importance,
    ews.TaskSchema.CompleteDate,
    ews.TaskSchema.PercentComplete,
    ews.TaskSchema.Preview,
    ews.ItemSchema.Body
  ]);
}

function mapTask(task) {
  const status = safeGet(task, 'Status', null);
  const isComplete = safeGet(task, 'IsComplete', false);
  const importance = safeGet(task, 'Importance', null);
  const done = isComplete === true || status === ews.TaskStatus.Completed || status === 2;
  return {
    id: idOf(task),
    title: safeGet(task, 'Subject', '') || '(без названия)',
    body: bodyOf(task, true) || '',
    dueAt: isoOf(safeGet(task, 'DueDate', null)),
    done,
    important: importance === ews.Importance.High || importance === 2,
    status: typeof status === 'number' ? (ews.TaskStatus[status] || '') : (status || ''),
    source: 'Exchange Tasks'
  };
}

async function listEvents(exchange, password, start, end) {
  const service = buildService(exchange, password);
  const from = start ? new Date(start) : new Date();
  const to = end ? new Date(end) : new Date(Date.now() + 7 * 864e5);
  if (isNaN(from.getTime()) || isNaN(to.getTime()) || to <= from) {
    throw new Error('Некорректный диапазон дат для календаря.');
  }
  const view = new ews.CalendarView(new ews.DateTime(from), new ews.DateTime(to), 250);
  view.PropertySet = new ews.PropertySet(ews.BasePropertySet.FirstClassProperties, [
    ews.AppointmentSchema.Subject,
    ews.AppointmentSchema.Start,
    ews.AppointmentSchema.End,
    ews.AppointmentSchema.IsAllDayEvent,
    ews.AppointmentSchema.Location,
    ews.AppointmentSchema.LegacyFreeBusyStatus,
    ews.AppointmentSchema.IsMeeting,
    ews.AppointmentSchema.Organizer
  ]);
  const result = await service.FindAppointments(new ews.FolderId(ews.WellKnownFolderName.Calendar), view);
  return (result.Items || []).map(mapEvent);
}

async function listTasks(exchange, password) {
  const service = buildService(exchange, password);
  const view = new ews.ItemView(200);
  view.PropertySet = taskPropertySet();
  const result = await service.FindItems(new ews.FolderId(ews.WellKnownFolderName.Tasks), view);
  return (result.Items || []).map(mapTask);
}

function dueDate(value) {
  if (!value) return null;
  const text = String(value);
  const date = new Date(text.length === 10 ? text + 'T00:00:00' : text);
  return isNaN(date.getTime()) ? null : date;
}

async function createTask(exchange, password, payload) {
  const service = buildService(exchange, password);
  const task = new ews.Task(service);
  task.Subject = payload.title || '(без названия)';
  const due = dueDate(payload.due);
  if (due) task.DueDate = new ews.DateTime(due);
  task.Importance = payload.important ? ews.Importance.High : ews.Importance.Normal;
  if (payload.body) task.Body = new ews.MessageBody(ews.BodyType.Text, String(payload.body));
  await task.Save(new ews.FolderId(ews.WellKnownFolderName.Tasks));
  // После Save часть свойств может быть не загружена в объекте (EWS бросает
  // "You must load or assign this property..." при чтении). Перечитываем задачу.
  try {
    if (task.Id) {
      const loaded = await ews.Task.Bind(service, task.Id, taskPropertySet());
      return mapTask(loaded);
    }
  } catch (_) {
    // fallback ниже
  }
  return {
    id: idOf(task),
    title: payload.title || '(без названия)',
    body: String(payload.body || ''),
    dueAt: due ? due.toISOString() : null,
    done: false,
    important: !!payload.important,
    status: '',
    source: 'Exchange Tasks'
  };
}

async function updateTask(exchange, password, id, patch) {
  const service = buildService(exchange, password);
  const task = await ews.Task.Bind(service, new ews.ItemId(String(id)), taskPropertySet());
  if (patch && patch.done === true) {
    task.Status = ews.TaskStatus.Completed;
    task.PercentComplete = 100;
    task.CompleteDate = new ews.DateTime(new Date());
  } else if (patch && patch.done === false) {
    task.Status = ews.TaskStatus.NotStarted;
    task.PercentComplete = 0;
  }
  if (patch && patch.important != null) {
    task.Importance = patch.important ? ews.Importance.High : ews.Importance.Normal;
  }
  await task.Update(ews.ConflictResolutionMode.AlwaysOverwrite);
  return mapTask(task);
}

function friendlyError(error) {
  if (!error) return 'неизвестная ошибка.';
  const code = error.code || error.ErrorCode;
  if (code === 'ErrorInvalidCredentials' || code === 'ErrorAccessDenied') {
    return 'сервер отклонил логин или пароль.';
  }
  if (code === 'ErrorConnectionFailed') return 'не удалось соединиться с сервером.';
  if (code === 'ErrorTimeoutExpired') return 'истекло время ожидания.';
  if (error.name === 'TimeoutError') return 'истекло время ожидания.';
  if (error.code === 'ENOTFOUND') return 'сервер не найден (DNS).';
  if (error.code === 'ECONNREFUSED') return 'соединение отклонено.';
  if (error.code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || error.code === 'SELF_SIGNED_CERT_IN_CHAIN') {
    return 'самоподписанный сертификат сервера. Включите «Разрешать самоподписанный сертификат».';
  }
  const message = error.message || String(error);
  if (/401/.test(message)) return 'сервер отклонил логин или пароль (HTTP 401).';
  if (/certificate/i.test(message)) return 'ошибка сертификата сервера.';
  return message.replace(/\s+/g, ' ').slice(0, 220);
}

module.exports = {
  WELL_KNOWN,
  normalizeUrl,
  normalizeUser,
  test,
  listFolders,
  listMessages,
  getMessage,
  getAttachment,
  getInlineImages,
  sendReply,
  sendMessage,
  markRead,
  getUserPhoto,
  resolveNames,
  moveMessage,
  createFolder,
  renameFolder,
  listEvents,
  listTasks,
  createTask,
  updateTask
};
