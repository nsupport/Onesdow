'use strict';

const { app, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');

const DEFAULTS = {
  mode: 'demo',
  exchange: {
    provider: 'auto',
    auth: 'basic',
    ewsUrl: '',
    username: '',
    domain: '',
    tenantId: '',
    clientId: '',
    allowUntrustedCert: false,
    graphAccount: ''
  },
  bitrix: {
    portal: '',
    webhook: ''
  },
  sync: {
    intervalSec: 20,
    notifications: true,
    trayBadge: true
  },
  recipients: {
    useExchange: true,
    saveRecent: true,
    limit: 8
  },
  signatures: {
    default: 'main',
    mainText: 'С уважением,\nИван Иванов\nООО «Ромашка» · +7 999 123-45-67',
    logo: '',
    logoName: ''
  },
  tasks: {
    folder: 'Tasks',
    reminders: true,
    defaultDue: 'Сегодня, 18:00'
  },
  ui: {
    dark: false,
    /* Тема оформления и плотность списка писем — как в Gmail. */
    theme: 'light',
    density: 'default',
    /* Режим чтения: vertical | horizontal | flow. */
    readLayout: 'vertical',
    /* Фон писем и чатов. Пустое значение = оставить штатный вид. */
    messageBg: '',
    mailFoldersHidden: false,
    mailListWidth: 330,
    agendaHidden: false,
    fonts: {
      size: 'default',
      newMessage: 'default',
      replyForward: 'default',
      preview: 'default',
      plainText: 'default'
    },
    spellcheck: {
      spelling: true,
      grammar: true
    },
    /* Раскладка обзорного дашборда «Пульт»: свободные карточки и масштаб. */
    dashboard: {
      free: false,
      zoom: 1,
      cards: {}
    }
  },
  mail: {
    folderOrder: [],
    images: 'ask'
  },
  assistants: {
    seeded: false,
    origin: '',
    enabled: { triage: true, reply: true, time: true },
    rules: [],
    log: [],
    autoTriage: false,
    autoSuggest: true,
    suggestions: [],
    /* Локальная модель: OpenAI-совместимый сервер на этом же компьютере. */
    llm: {
      enabled: false,
      provider: 'lmstudio',
      endpoint: 'http://127.0.0.1:1234',
      model: '',
      contextTokens: 16384,
      temperature: 0.3,
      maxTokens: 800,
      parallel: 2,
      idleUnloadMin: 10,
      unloadOnHide: true,
      unloadOnQuit: true,
      timeoutSec: 120,
      unloadCommand: ''
    }
  }
};

function filePath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function deepMerge(base, patch) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  for (const [key, value] of Object.entries(patch || {})) {
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = deepMerge(out[key], value);
    else out[key] = value;
  }
  return out;
}

function readRaw() {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath(), 'utf8'));
    return deepMerge(DEFAULTS, isPlainObject(parsed) ? parsed : {});
  } catch {
    return deepMerge(DEFAULTS, {});
  }
}

function writeRaw(settings) {
  fs.mkdirSync(path.dirname(filePath()), { recursive: true });
  fs.writeFileSync(filePath(), JSON.stringify(settings, null, 2), 'utf8');
  return settings;
}

async function encryptSecret(value) {
  if (!value) return '';
  try {
    if (await safeStorage.isAsyncEncryptionAvailable()) {
      const encrypted = await safeStorage.encryptStringAsync(value);
      return 'safe:' + encrypted.toString('base64');
    }
  } catch {
    /* ниже вернём пустое значение */
  }
  /* На системах без хранилища секретов не сохраняем пароль открытым текстом. */
  return '';
}

async function decryptSecret(value) {
  if (!value || !value.startsWith('safe:')) return '';
  try {
    const result = await safeStorage.decryptStringAsync(Buffer.from(value.slice(5), 'base64'));
    return result && typeof result.result === 'string' ? result.result : '';
  } catch {
    return '';
  }
}

function publicSettings(raw) {
  const out = JSON.parse(JSON.stringify(raw));
  out.exchange.hasPassword = !!raw.exchange.passwordEnc;
  out.exchange.hasGraphSession = !!raw.exchange.graphRefreshEnc;
  out.bitrix.hasWebhook = !!raw.bitrix.webhookEnc;
  delete out.exchange.passwordEnc;
  delete out.exchange.graphRefreshEnc;
  delete out.bitrix.webhookEnc;
  return out;
}

function getSettings() {
  return publicSettings(readRaw());
}

/* Синхронное чтение для первого кадра: иконка темы и фон должны
   соответствовать сохранённым настройкам ещё до асинхронного IPC. */
function getSettingsSync() {
  return publicSettings(readRaw());
}

async function updateSettings(patch) {
  if (!isPlainObject(patch)) throw new Error('Ожидается объект настроек');
  const raw = readRaw();

  if (isPlainObject(patch.exchange) && typeof patch.exchange.password === 'string') {
    const password = patch.exchange.password;
    if (password) raw.exchange.passwordEnc = await encryptSecret(password);
    else delete raw.exchange.passwordEnc;
    delete patch.exchange.password;
  }

  if (isPlainObject(patch.exchange) && typeof patch.exchange.graphRefresh === 'string') {
    const refresh = patch.exchange.graphRefresh;
    if (refresh) raw.exchange.graphRefreshEnc = await encryptSecret(refresh);
    else delete raw.exchange.graphRefreshEnc;
    delete patch.exchange.graphRefresh;
  }

  if (isPlainObject(patch.bitrix) && typeof patch.bitrix.webhook === 'string') {
    const webhook = patch.bitrix.webhook.trim();
    if (webhook) raw.bitrix.webhookEnc = await encryptSecret(webhook);
    else delete raw.bitrix.webhookEnc;
    delete patch.bitrix.webhook;
  }

  const next = deepMerge(raw, patch);
  /* Сброс раскладки дашборда: пустой объект в патче не стирает вложенные
     карточки при глубоком слиянии, поэтому reset присылает cards: null. */
  if (next.ui && next.ui.dashboard && next.ui.dashboard.cards === null) {
    next.ui.dashboard.cards = {};
  }
  writeRaw(next);
  return publicSettings(next);
}

async function getSecret(kind) {
  const raw = readRaw();
  if (kind === 'exchange-password') return decryptSecret(raw.exchange.passwordEnc);
  if (kind === 'graph-refresh') return decryptSecret(raw.exchange.graphRefreshEnc);
  if (kind === 'bitrix-webhook') return decryptSecret(raw.bitrix.webhookEnc);
  return '';
}

/* Synchronous last-chance save used on renderer unload (before quit).
   Secrets are stripped here: they are stored encrypted via updateSettings. */
function saveSettingsSync(patch) {
  if (!isPlainObject(patch)) return false;
  const clean = JSON.parse(JSON.stringify(patch));
  if (isPlainObject(clean.exchange)) delete clean.exchange.password;
  if (isPlainObject(clean.bitrix)) delete clean.bitrix.webhook;
  writeRaw(deepMerge(readRaw(), clean));
  return true;
}

module.exports = {
  DEFAULTS,
  filePath,
  getSettings,
  getSettingsSync,
  updateSettings,
  getSecret,
  saveSettingsSync
};
