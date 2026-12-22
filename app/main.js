'use strict';

const PERF_T0 = Date.now();
const perfMain = (n) => console.log('PERF main ' + n + ' +' + (Date.now() - PERF_T0) + 'ms');
perfMain('module-loaded');
console.log('PERF uptime at module-loaded ' + Math.round(process.uptime() * 1000) + 'ms');
const { app, BrowserWindow, Menu, Tray, Notification, ipcMain, nativeImage, nativeTheme, dialog, screen, shell } = require('electron');
const path = require('path');
const fs = require('fs');

const isSmoke = process.argv.includes('--smoke');
let mainWindow = null;
let tray = null;
let quitting = false;
let llmQuitDone = false;
/* Отдельные окна писем: данные передаются из рендерера, чтобы работали и демо-письма. */
const readerWindows = new Map();
const readerData = new Map();
let readerSeq = 0;

if (isSmoke) {
  app.setPath('userData', path.join(app.getPath('temp'), 'unified-inbox-smoke'));
}

/* Модули почты подтягивают ews-javascript-api (~0,7 с). Загружаем их лениво,
   чтобы окно появлялось сразу; EWS подключится при первом запросе данных. */
function lazyModule(id) {
  let loaded = null;
  return new Proxy(Object.create(null), {
    get(_target, key) {
      if (!loaded) loaded = require(id);
      return loaded[key];
    }
  });
}

perfMain('requires-begin');
const { getSettings, getSettingsSync, updateSettings } = require('./main/settings');
perfMain('settings');
const connections = lazyModule('./main/connections');
const mail = lazyModule('./main/mail');
const bitrix = lazyModule('./main/bitrix');
const store = require('./main/store');
const photoCache = require('./main/photo-cache');
const llm = require('./main/assist/llm');
const log = require('./main/log');
log.installGlobalHandlers();
const assist = lazyModule('./main/assist');
perfMain('requires-done');

/* Кэш фото пишется с задержкой; при выходе сбрасываем его на диск. */
app.on('will-quit', () => {
  photoCache.flush();
  llm.clearIdle();
});

/* ---------- окно ---------- */

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 1024,
    minHeight: 680,
    resizable: true,
    maximizable: true,
    show: !isSmoke,
    backgroundColor: '#eef1f6',
    title: 'Единое окно',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false
    }
  });

  Menu.setApplicationMenu(null);
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.webContents.on('did-finish-load', () => console.log('PERF main did-finish-load +' + (Date.now() - PERF_T0) + 'ms'));

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) {
      event.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    }
  });

  mainWindow.webContents.on('console-message', (event) => {
    const level = event.level;
    if (event.message.includes('PERF') || level === 'warning' || level === 'error') {
      console.log(`[renderer:${level}] ${event.message} (${event.sourceId}:${event.lineNumber})`);
    }
  });

  if (!isSmoke) {
    mainWindow.on('close', () => {
      // User requested full shutdown (no tray/minimize). This triggers before-quit -> LLM unload.
      if (quitting) return;
      quitting = true;
      try { if (tray) { tray.destroy(); tray = null; } } catch (_) {}
      // Let Electron continue normal close; if window survives, force quit.
      setTimeout(() => { try { app.quit(); } catch (_) {} }, 50);
    });
  }

  if (isSmoke) runSmoke();
}

/* Отдельное окно письма: почти весь экран, но с обычным изменением размера
   за угол окна (resizable/maximizable). */
function createReaderWindow(token, payload) {
  const area = screen.getPrimaryDisplay().workArea;
  const width = Math.max(900, Math.min(area.width - 120, 1500));
  const height = Math.max(620, Math.min(area.height - 100, 980));
  const win = new BrowserWindow({
    width,
    height,
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
    minWidth: 640,
    minHeight: 480,
    resizable: true,
    maximizable: true,
    show: !isSmoke,
    backgroundColor: '#eef1f6',
    title: String((payload && payload.subject) || 'Письмо'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  Menu.setApplicationMenu(null);
  win.loadFile(path.join(__dirname, 'renderer', 'reader.html'), { query: { token } });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) {
      event.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    }
  });
  return win;
}

/* ---------- трей и уведомления ---------- */

function showMainWindow() {
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function trayIcon() {
  // Надёжная 16x16 RGBA-иконка в памяти (без файлов/SVG/чтения exe) — быстро и стабильно.
  try {
    const size = 16;
    const buf = Buffer.alloc(size * size * 4, 0);
    const set = (x, y, r, g, b, a = 255) => {
      if (x < 0 || y < 0 || x >= size || y >= size) return;
      const i = (y * size + x) * 4;
      buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = a;
    };
    const fill = (x0, y0, w, h, r, g, b, a = 255) => {
      for (let y = y0; y < y0 + h; y += 1) for (let x = x0; x < x0 + w; x += 1) set(x, y, r, g, b, a);
    };
    // Синий фон (скруглённый квадрат).
    fill(2, 0, 12, 16, 15, 108, 189);
    fill(0, 2, 16, 12, 15, 108, 189);
    fill(1, 1, 14, 14, 15, 108, 189);
    // Белый "конверт/сообщение".
    fill(3, 5, 10, 7, 255, 255, 255);
    fill(4, 6, 8, 5, 15, 108, 189);
    [[4,6],[5,7],[6,8],[7,8],[8,8],[9,8],[10,7],[11,6],[4,10],[11,10],[6,12],[7,12],[6,13]].forEach(([x, y]) => set(x, y, 255, 255, 255));
    const img = nativeImage.createFromBuffer(buf, { width: size, height: size });
    if (img && !img.isEmpty()) return img;
  } catch { /* игнорируем */ }
  // Фолбэк: иконка exe.
  try {
    const icon = nativeImage.createFromPath(process.execPath);
    if (icon && !icon.isEmpty()) return icon.resize({ width: 16, height: 16 });
  } catch { /* иконка недоступна */ }
  return nativeImage.createEmpty();
}

function createTray() {
  if (tray) return tray;
  try {
    const icon = trayIcon();
    if (!icon || icon.isEmpty()) {
      console.error('[tray] Иконка пуста, значок в трее не создан.');
      return null;
    }
    tray = new Tray(icon);
    tray.setToolTip('Единое окно');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Открыть', click: showMainWindow },
      { type: 'separator' },
      {
        label: 'Выход',
        click: () => {
          quitting = true;
          app.quit();
        }
      }
    ]));
    tray.on('click', showMainWindow);
    tray.on('double-click', showMainWindow);
    console.log('[tray] Значок в трее создан');
  } catch (error) {
    console.error('[tray] Не удалось создать значок:', error.message);
    tray = null;
  }
  return tray;
}

function notifyMail(payload) {
  const data = payload || {};
  const from = String(data.from || 'Новое письмо').replace(/\s+/g, ' ').slice(0, 120);
  const subject = String(data.subject || '(без темы)').replace(/\s+/g, ' ').slice(0, 160);
  const preview = String(data.preview || '').replace(/\s+/g, ' ').slice(0, 220);
  const body = preview ? subject + '\n' + preview : subject;

  if (Notification.isSupported()) {
    try {
      const notification = new Notification({ title: from, body, silent: false });
      notification.on('click', showMainWindow);
      notification.show();
      console.log('[notify] Показано уведомление:', from);
      return { ok: true };
    } catch (error) {
      console.error('[notify] Ошибка уведомления:', error.message);
      // fallback ниже
    }
  } else {
    console.warn('[notify] Notification.isSupported() = false');
  }

  // Фолбэк для Windows: balloon у значка в трее.
  if (tray && typeof tray.displayBalloon === 'function') {
    try {
      tray.displayBalloon({ title: from, content: body, iconType: 'info' });
      console.log('[notify] Показан balloon:', from);
      return { ok: true, fallback: 'balloon' };
    } catch (error) {
      console.error('[notify] Ошибка balloon:', error.message);
    }
  }

  return { ok: false, message: 'Системные уведомления недоступны.' };
}

function setUnreadCount(count) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  if (tray) tray.setToolTip(n ? 'Единое окно · непрочитанных: ' + n : 'Единое окно');
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setTitle(n ? 'Единое окно · ' + n : 'Единое окно');
  }
  return { ok: true, count: n };
}

/* ---------- smoke-тест ---------- */

async function runSmoke() {
  try {
    await new Promise((resolve) => mainWindow.webContents.once('did-finish-load', resolve));
    const result = await mainWindow.webContents.executeJavaScript(`(async () => {
      const q = (s) => document.querySelector(s);
      const nav = [...document.querySelectorAll('#topNav .nav-btn')].map((b) => b.textContent.replace(/\s+/g, ' ').trim());
      const pultDefault = q('#dash') ? !q('#dash').hidden && q('#dash').offsetParent !== null : false;
      const shellVisible = !!q('#shell') && q('#shell').offsetParent !== null;
      // Brand opens dashboard/pult
      q('#brandHome').click();
      await new Promise((r) => setTimeout(r, 120));
      const pult = {
        visible: !!q('#dash') && q('#dash').offsetParent !== null,
        cards: document.querySelectorAll('#dashGrid .d-card').length,
        agendaCard: !!q('#dashNowList'),
        chips: [...document.querySelectorAll('#dashChips .dash-chip')].map((b) => ({
          filter: b.dataset.dashFilter,
          active: b.classList.contains('active'),
          text: b.textContent.replace(/\s+/g, ' ').trim()
        }))
      };
      // Лента nav opens "all chats" feed
      q('#topNav [data-nav="feed"]').click();
      await new Promise((r) => setTimeout(r, 120));
      const feedView = !!q('#shell') && q('#shell').offsetParent !== null && !q('#dash')?.offsetParent;
      const feedActive = !!q('#topNav [data-nav="feed"].active');
      q('#topNav [data-view="calendar"]').click();
      const calendarAgenda = q('#agenda').offsetParent !== null;
      q('#topNav [data-nav="tasks"]').click();
      const tasksAgenda = q('#agenda').offsetParent !== null;

      q('#topNav [data-nav="assistants"]').click();
      await new Promise((r) => setTimeout(r, 80));
      const logBtn = q('#content [data-action="assistLog"]');
      if (logBtn) logBtn.click();
      await new Promise((r) => setTimeout(r, 60));
      const logOpened = !!q('#drawer.open') && q('#drawer').innerHTML.indexOf('log-item') !== -1;
      const closeDrawerBtn = q('#drawer [data-close-drawer]');
      if (closeDrawerBtn) closeDrawerBtn.click();
      const teachBtn = q('#content [data-action="assistTeach"]');
      if (teachBtn) teachBtn.click();
      await new Promise((r) => setTimeout(r, 60));
      const teachOpened = !!q('#ruleModal.open');
      const cancelRule = q('#ruleModal [data-close-rule]');
      if (cancelRule) cancelRule.click();
      const teachClosed = !q('#ruleModal.open');

      q('#topNav [data-nav="mail"]').click();
      await new Promise((r) => setTimeout(r, 80));
      const firstMarks = q('#list .item .item-marks');
      const mailMarksOk = !!firstMarks && !!firstMarks.querySelector('.src-mail svg') &&
        !!firstMarks.querySelector('.sla-chip') && !q('#list .item .avatar-chips');
      q('#filterTabs [data-filter="chat"]').click();
      await new Promise((r) => setTimeout(r, 80));
      const markIcons = {
        sourceInMarks: mailMarksOk,
        chatIcon: !!q('#list .item-marks .src-chat svg'),
        bitrixIcon: !!q('#list .item-marks .src-chat svg text')
      };
      q('#filterTabs [data-filter="all"]').click();

      const info = await window.unified.appInfo();
      const saved = await window.unified.settings.set({
        exchange: { ewsUrl: 'https://example.invalid/EWS/Exchange.asmx', password: 'smoke-secret' }
      });
      const loaded = await window.unified.settings.get();
      await window.unified.settings.set({
        assistants: {
          seeded: true,
          enabled: { triage: false, reply: true, time: true },
          rules: [{ id: 'r-smoke', text: 'Тестовое правило', src: 'вы' }],
          log: [],
          suggestions: []
        }
      });
      const loadedAssist = await window.unified.settings.get();
      const mailStatus = await window.unified.mail.status();
      const bitrixStatus = await window.unified.bitrix.status();

      q('#settingsTop').click();
      await new Promise((r) => setTimeout(r, 60));
      // connections tab (default)
      const connFields = !!q('#setEwsUrl') && !!q('#setEwsPass') && !!q('#exStatus') && !!q('#bxStatus');
      const connEwsValue = q('#setEwsUrl') ? q('#setEwsUrl').value === 'https://example.invalid/EWS/Exchange.asmx' : false;
      const connSecretHidden = (q('#setEwsPass') ? q('#setEwsPass').value : '') === '' && document.body.innerHTML.indexOf('smoke-secret') === -1;
      const connGraphLogin = !!q('[data-action="graphLogin"]') && !!q('#graphStatus');
      const connBitrix = !!q('[data-secret="bitrix.webhook"]');
      const connMode = !!q('[data-setting="mode"]');
      // appearance tab
      const appearanceTab1 = q('[data-settings-tab="appearance"]');
      if (appearanceTab1) appearanceTab1.click();
      await new Promise((r) => setTimeout(r, 80));
      const settingsUi = {
        fields: connFields,
        ewsValue: connEwsValue,
        secretHidden: connSecretHidden,
        graphLogin: connGraphLogin,
        bitrixWebhook: connBitrix,
        modeSelect: connMode,
        themeIcon: !!q('#themeBtn svg') && !/\u0442\u0435\u043c\u0430/i.test((q('#themeBtn').textContent || '')),
        messageBgSelect: !!q('[data-setting="ui.messageBg"]') && q('[data-setting="ui.messageBg"]').options.length >= 7,
        themeGallery: document.querySelectorAll('.theme-card').length >= 7,
        densitySelect: !!q('#densitySetting') && q('#densitySetting').options.length === 3,
        readLayoutSelect: !!q('#readLayoutSetting') && q('#readLayoutSetting').options.length === 3,
        readLayoutQuick: !!q('#readLayoutQuick'),
        llmCard: false
      };
      // ai tab (re-query because settings re-render replaces DOM)
      const aiTab2 = q('[data-settings-tab="ai"]');
      if (aiTab2) aiTab2.click();
      await new Promise((r) => setTimeout(r, 120));
      settingsUi.llmCard = !!q('#llmProvider') && !!q('#llmModel') && !!q('#llmIdle') &&
        !!q('[data-action="llmTest"]') && !!q('[data-action="llmUnload"]');
      // back to appearance for roundtrip checks below
      const appearanceTab2 = q('[data-settings-tab="appearance"]');
      if (appearanceTab2) appearanceTab2.click();
      await new Promise((r) => setTimeout(r, 80));

      const bgSelect = q('[data-setting="ui.messageBg"]');
      if (bgSelect){ bgSelect.value = 'sky'; bgSelect.dispatchEvent(new Event('change', { bubbles: true })); }
      await new Promise((r) => setTimeout(r, 100));
      const bgLoaded = await window.unified.settings.get();
      const messageBgRoundtrip = document.body.getAttribute('data-message-bg') === 'sky' &&
        !!bgLoaded.ui && bgLoaded.ui.messageBg === 'sky';

      const greenCard = q('.theme-card[data-theme="green"]');
      if (greenCard) greenCard.click();
      await new Promise((r) => setTimeout(r, 100));
      const greenLoaded = await window.unified.settings.get();
      const themeRoundtrip = document.body.getAttribute('data-theme') === 'green' &&
        !document.body.classList.contains('dark') && !!greenLoaded.ui &&
        greenLoaded.ui.theme === 'green' && greenLoaded.ui.dark === false;
      const graphiteCard = q('.theme-card[data-theme="graphite"]');
      if (graphiteCard) graphiteCard.click();
      await new Promise((r) => setTimeout(r, 100));
      const graphiteDark = document.body.getAttribute('data-theme') === 'graphite' &&
        document.body.classList.contains('dark');
      const lightCard = q('.theme-card[data-theme="light"]');
      if (lightCard) lightCard.click();
      await new Promise((r) => setTimeout(r, 100));
      const densitySelect = q('#densitySetting');
      if (densitySelect){ densitySelect.value = 'compact'; densitySelect.dispatchEvent(new Event('change', { bubbles: true })); }
      await new Promise((r) => setTimeout(r, 100));
      const densityLoaded = await window.unified.settings.get();
      const densityRoundtrip = document.body.getAttribute('data-density') === 'compact' &&
        q('#densityQuick') && q('#densityQuick').value === 'compact' &&
        !!densityLoaded.ui && densityLoaded.ui.density === 'compact';

      const rlSelect = q('#readLayoutSetting');
      if (rlSelect){ rlSelect.value = 'flow'; rlSelect.dispatchEvent(new Event('change', { bubbles: true })); }
      await new Promise((r) => setTimeout(r, 100));
      const rlLoaded = await window.unified.settings.get();
      const readLayoutRoundtrip = document.body.getAttribute('data-read-layout') === 'flow' &&
        q('#readLayoutQuick') && q('#readLayoutQuick').value === 'flow' &&
        !!rlLoaded.ui && rlLoaded.ui.readLayout === 'flow';
      if (rlSelect){ rlSelect.value = 'vertical'; rlSelect.dispatchEvent(new Event('change', { bubbles: true })); }

      const checks = {
        title: document.title.length > 0,
        nav: nav.length === 5 && nav[0].indexOf('\u041b\u0435\u043d\u0442\u0430') !== -1,
        pultDefault: pultDefault && !shellVisible,
        pultVisible: pult.visible === true,
        feedView: feedView === true,
        feedActive: feedActive === true,
        pultCards: pult.cards === 6,
        pultAgenda: pult.agendaCard === true,
        pultChips: pult.chips.length >= 4 && pult.chips.some((c) => c.active),
        calendarAgenda,
        tasksAgenda,
        preloadBridge: !!window.unified && typeof window.unified.appInfo === 'function',
        mailBridge: ['status', 'folders', 'messages', 'message', 'reply', 'send', 'mark', 'events', 'tasks', 'createTask', 'updateTask', 'graphStart', 'graphPoll']
          .every((key) => window.unified.mail && typeof window.unified.mail[key] === 'function'),
        bitrixBridge: ['status', 'chats', 'chat', 'dialogInfo', 'send', 'upload', 'like', 'read']
          .every((key) => window.unified.bitrix && typeof window.unified.bitrix[key] === 'function'),
        assistBridge: ['status', 'test', 'models', 'unload', 'draft', 'triage']
          .every((key) => window.unified.assist && typeof window.unified.assist[key] === 'function'),
        notificationsBridge: ['mail', 'unread']
          .every((key) => window.unified.notifications && typeof window.unified.notifications[key] === 'function'),
        markIcons: markIcons.sourceInMarks && markIcons.chatIcon && markIcons.bitrixIcon,
        mailWindowBridge: !!(window.unified.window && typeof window.unified.window.openMail === 'function') &&
          !!(window.unified.reader && typeof window.unified.reader.data === 'function'),
        assistantModals: logOpened && teachOpened && teachClosed,
        appInfo: !!info && !!info.electron && !!info.node,
        mailStatus: !!mailStatus && (mailStatus.provider === 'ews' || mailStatus.provider === 'graph') && !!mailStatus.account,
        bitrixStatus: !!bitrixStatus && typeof bitrixStatus.configured === 'boolean',
        settingsRoundtrip: saved.exchange.ewsUrl === 'https://example.invalid/EWS/Exchange.asmx' &&
          loaded.exchange.ewsUrl === 'https://example.invalid/EWS/Exchange.asmx',
        assistantsRoundtrip: loadedAssist.assistants && loadedAssist.assistants.seeded === true &&
          loadedAssist.assistants.enabled.triage === false &&
          Array.isArray(loadedAssist.assistants.rules) && loadedAssist.assistants.rules[0] &&
          loadedAssist.assistants.rules[0].text === 'Тестовое правило' &&
          loadedAssist.assistants.llm && loadedAssist.assistants.llm.provider === 'ollama' &&
          loadedAssist.assistants.llm.idleUnloadMin === 10,
        secretHidden: loaded.exchange.password === undefined && loaded.exchange.hasPassword === true,
        messageBgRoundtrip,
        themeRoundtrip,
        graphiteDark,
        densityRoundtrip,
        readLayoutRoundtrip,
        settingsUi: settingsUi.fields && settingsUi.ewsValue && settingsUi.secretHidden &&
          settingsUi.graphLogin && settingsUi.bitrixWebhook && settingsUi.modeSelect &&
          settingsUi.themeIcon && settingsUi.messageBgSelect && settingsUi.themeGallery &&
          settingsUi.densitySelect && settingsUi.readLayoutSelect && settingsUi.readLayoutQuick && settingsUi.llmCard
      };
      return { ok: Object.values(checks).every(Boolean), checks, nav, pult: pult.chips, versions: info, markIcons, settingsUi };
    })()`);
    // End-to-end проверка отдельного окна письма.
    let readerWindowOk = false;
    try {
      const before = BrowserWindow.getAllWindows().length;
      await mainWindow.webContents.executeJavaScript(`window.unified.window.openMail({id:'smoke-reader',subject:'Smoke reader',body:'<p>Проверка окна</p>'}).then(() => true)`);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const windows = BrowserWindow.getAllWindows();
      const readerWin = windows.find((w) => w !== mainWindow && !w.isDestroyed());
      if (readerWin && windows.length > before) {
        let text = '';
        for (let i = 0; i < 20; i++) {
          text = String(await readerWin.webContents.executeJavaScript('document.body.innerText'));
          if (text.indexOf('Smoke reader') !== -1 || text.indexOf('Не удалось') !== -1) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        readerWindowOk = text.indexOf('Smoke reader') !== -1;
        readerWin.close();
      }
    } catch (error) {
      console.error('SMOKE_READER_ERROR', error);
    }
    result.checks.readerWindow = readerWindowOk;
    result.ok = !!result.ok && readerWindowOk;

    console.log('SMOKE_RESULT ' + JSON.stringify(result));
    app.exit(result && result.ok ? 0 : 1);
  } catch (error) {
    console.error('SMOKE_ERROR', error);
    app.exit(1);
  }
}

/* ---------- IPC ---------- */

ipcMain.handle('app:info', () => ({
  name: app.getName(),
  version: app.getVersion(),
  platform: process.platform,
  electron: process.versions.electron,
  chrome: process.versions.chrome,
  node: process.versions.node
}));

ipcMain.handle('settings:get', () => getSettings());

ipcMain.on('settings:get-sync', (event) => {
  try { event.returnValue = getSettingsSync(); }
  catch (e) { event.returnValue = null; }
});

ipcMain.handle('settings:set', (_event, patch) => updateSettings(patch));

// Last-chance synchronous save while the renderer unloads / app quits.
ipcMain.on('settings:save-sync', (event, patch) => {
  try { require('./main/settings').saveSettingsSync(patch); event.returnValue = { ok: true }; }
  catch (e) { event.returnValue = { ok: false, message: String(e && e.message || e) }; }
});

ipcMain.handle('connections:test', (_event, kind) => connections.testConnection(kind));

ipcMain.handle('mail:status', () => mail.status());
ipcMain.handle('mail:folders', (_event, options) => mail.listFolders(options || {}));
ipcMain.handle('mail:messages', (_event, options) => mail.listMessages(
  options && options.folder ? options.folder : 'inbox',
  options && options.limit ? options.limit : 50,
  options || {}
));
ipcMain.handle('mail:message', (_event, id) => mail.getMessage(id));
ipcMain.handle('mail:reply', (_event, payload) => mail.sendReply(
  payload && payload.id,
  payload && payload.html,
  !!(payload && payload.replyAll),
  (payload && payload.attachments) || []
));
ipcMain.handle('mail:send', (_event, payload) => mail.sendMessage(payload || {}));
ipcMain.handle('mail:inline-images', (_event, id) => mail.getInlineImages(id));
ipcMain.handle('mail:photo', (_event, email) => mail.getPhoto(email));
ipcMain.handle('mail:attachment', async (_event, payload) => {
  const id = payload && payload.id;
  const attachmentId = payload && payload.attachmentId;
  if (!id || !attachmentId) return { ok: false, message: 'Не указано вложение.' };
  const result = await mail.getAttachment(id, attachmentId);
  if (!result.ok) return result;
  const file = result.file || {};
  const safeName = String(file.name || 'attachment').replace(/[\\/:*?"<>|]/g, '_');
  const target = isSmoke
    ? path.join(app.getPath('temp'), safeName)
    : (await dialog.showSaveDialog(mainWindow || undefined, {
      title: 'Сохранить вложение',
      defaultPath: path.join(app.getPath('downloads'), safeName)
    })).filePath;
  if (!target) return { ok: false, cancelled: true };
  try {
    fs.writeFileSync(target, Buffer.from(file.contentBase64 || '', 'base64'));
  } catch (error) {
    return { ok: false, message: 'Не удалось сохранить файл: ' + error.message };
  }
  if (!isSmoke) shell.showItemInFolder(target);
  return { ok: true, path: target, name: file.name || safeName };
});

const MIME_BY_EXT = {
  pdf: 'application/pdf',
  txt: 'text/plain',
  csv: 'text/csv',
  json: 'application/json',
  xml: 'application/xml',
  html: 'text/html',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip'
};

ipcMain.handle('dialog:files', async (_event, options) => {
  if (isSmoke) return { ok: true, files: [] };
  const chatMode = !!(options && options.mode === 'chat');
  const picked = await dialog.showOpenDialog(mainWindow || undefined, {
    title: chatMode ? 'Прикрепить файлы в чат' : 'Прикрепить файлы',
    properties: ['openFile', 'multiSelections']
  });
  if (picked.canceled || !picked.filePaths.length) return { ok: false, cancelled: true };
  const settings = getSettings() || {};
  const ex = settings.exchange || {};
  const provider = String(ex.provider || 'auto');
  const graphMode = provider === 'graph' || (provider === 'auto' && !String(ex.ewsUrl || '').trim());
  const maxBytes = chatMode ? 100 * 1024 * 1024 : (graphMode ? 3 * 1024 * 1024 : 20 * 1024 * 1024);
  const files = [];
  for (const filePath of picked.filePaths.slice(0, 10)) {
    try {
      const stat = fs.statSync(filePath);
      if (stat.size > maxBytes) {
        return {
          ok: false,
          message: 'Файл больше ' + (chatMode ? '100 МБ для чата' : (graphMode ? '3 МБ для Microsoft 365' : '20 МБ')) +
            ': ' + path.basename(filePath)
        };
      }
      const ext = path.extname(filePath).slice(1).toLowerCase();
      files.push({
        name: path.basename(filePath),
        size: stat.size,
        contentType: MIME_BY_EXT[ext] || 'application/octet-stream',
        contentBase64: fs.readFileSync(filePath).toString('base64')
      });
    } catch (error) {
      return { ok: false, message: 'Не удалось прочитать файл: ' + error.message };
    }
  }
  return { ok: true, files };
});
ipcMain.handle('mail:mark', (_event, payload) => mail.markRead(
  payload && payload.id,
  !(payload && payload.read === false)
));
ipcMain.handle('mail:recipients', (_event, payload) => mail.resolveRecipients(
  payload && payload.query,
  payload && payload.limit
));
ipcMain.handle('mail:move', (_event, payload) => mail.moveMessage(
  payload && payload.id,
  payload && payload.folder
));
ipcMain.handle('mail:folder-create', (_event, payload) => mail.createFolder(
  payload && payload.name,
  payload && payload.parent
));
ipcMain.handle('mail:folder-rename', (_event, payload) => mail.renameFolder(
  payload && payload.id,
  payload && payload.name
));
ipcMain.handle('mail:events', (_event, range) => mail.listEvents(range || {}));
ipcMain.handle('mail:tasks', () => mail.listTasks());
ipcMain.handle('mail:task-create', (_event, payload) => mail.createTask(payload || {}));
ipcMain.handle('mail:task-update', (_event, payload) => mail.updateTask(
  payload && payload.id,
  payload && payload.patch ? payload.patch : {}
));
ipcMain.handle('mail:graph-start', () => mail.startGraphLogin());
ipcMain.handle('mail:graph-poll', () => mail.pollGraphLogin());

ipcMain.handle('bitrix:status', async () => ({
  configured: await bitrix.isConfigured(),
  mode: (getSettings() || {}).mode || 'demo'
}));
ipcMain.handle('bitrix:chats', (_event, limit) => bitrix.listChats(limit || 60));
ipcMain.handle('bitrix:chat', (_event, dialogId) => bitrix.getChat(dialogId));
ipcMain.handle('bitrix:dialog-info', (_event, dialogId) => bitrix.dialogInfo(dialogId));
ipcMain.handle('bitrix:send', (_event, payload) => bitrix.send(
  payload && payload.dialogId,
  payload && payload.text
));
ipcMain.handle('bitrix:upload', (_event, payload) => bitrix.upload(
  payload && payload.dialogId,
  payload && payload.name,
  payload && payload.contentBase64,
  payload && payload.message
));
ipcMain.handle('bitrix:like', (_event, payload) => bitrix.like(
  payload && payload.messageId,
  payload && payload.action
));
ipcMain.handle('bitrix:read', (_event, dialogId) => bitrix.markRead(dialogId));

/* ---------- локальная модель ассистентов ---------- */

ipcMain.handle('assist:status', () => llm.status());
ipcMain.handle('assist:test', () => llm.test());
ipcMain.handle('assist:models', () => llm.models());
ipcMain.handle('assist:unload', (_event, reason) => llm.unload(typeof reason === 'string' ? reason : 'manual'));
ipcMain.handle('assist:draft', (_event, payload) => assist.draftReply(payload || {}));
ipcMain.handle('assist:triage', (_event, payload) => assist.triage(payload || {}));
ipcMain.handle('assist:plan', (_event, payload) => assist.planDay(payload || {}));

ipcMain.handle('notify:mail', (_event, payload) => {
  const settings = getSettings() || {};
  if (settings.sync && settings.sync.notifications === false) {
    return { ok: false, message: 'Уведомления отключены в параметрах.' };
  }
  return notifyMail(payload);
});
ipcMain.handle('notify:unread', (_event, count) => setUnreadCount(count));

ipcMain.handle('app:open-user-data', () => shell.openPath(app.getPath('userData')));
ipcMain.handle('log:list', (_e, limit) => ({ ok: true, items: log.list(limit), file: log.filePath() }));
ipcMain.handle('log:clear', () => log.clear());
ipcMain.handle('log:open', () => {
  const file = log.filePath();
  if (file) return shell.openPath(file);
  return '';
});
ipcMain.handle('log:write', (_e, payload) => {
  const p = payload || {};
  log.push(p.level || 'error', p.source || 'renderer', p.message || 'Ошибка', p.detail || '');
  return { ok: true };
});

ipcMain.handle('window:minimize', () => mainWindow && mainWindow.minimize());
ipcMain.handle('window:toggle-maximize', () => {
  if (!mainWindow) return false;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
  return mainWindow.isMaximized();
});
ipcMain.handle('window:close', () => mainWindow && mainWindow.close());

/* Двойной щелчок по письму открывает отдельное resizable-окно. */
ipcMain.handle('window:open-mail', (_event, payload) => {
  const message = payload && typeof payload === 'object' ? payload : {};
  const id = String(message.id || '');
  if (id) {
    for (const [token, win] of readerWindows) {
      if (win.isDestroyed()) continue;
      const data = readerData.get(token);
      if (data && String(data.id || '') === id) {
        win.focus();
        return { ok: true, token, reused: true };
      }
    }
  }
  const token = 'reader-' + (++readerSeq);
  readerData.set(token, message);
  const win = createReaderWindow(token, message);
  readerWindows.set(token, win);
  win.on('closed', () => { readerWindows.delete(token); readerData.delete(token); });
  return { ok: true, token };
});

ipcMain.handle('reader:data', (_event, token) => readerData.get(String(token || '')) || null);

/* ---------- жизненный цикл ---------- */

const gotLock = isSmoke ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });

  app.whenReady().then(() => {
    perfMain('when-ready');
    app.setAppUserModelId('ru.unified.inbox');
    nativeTheme.themeSource = 'light';
    createWindow();
    perfMain('window-created');
    console.log('PERF uptime at window-created ' + Math.round(process.uptime() * 1000) + 'ms');
    if (!isSmoke) {
      // Иконка рисуется в памяти (без чтения exe/файлов), поэтому создаём сразу.
      createTray();
      perfMain('tray-created');
    }
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('before-quit', (event) => {
    quitting = true;
    if (llmQuitDone) return;
    const shouldUnload = !isSmoke && (() => { try { return !!llm.shouldUnloadOnQuit(); } catch { return false; } })();
    if (!shouldUnload) {
      llmQuitDone = true;
      return;
    }
    // Unload local LLM before full exit so VRAM is released.
    llmQuitDone = true;
    event.preventDefault();
    const timeout = new Promise((resolve) => setTimeout(resolve, 4000));
    Promise.race([llm.shutdown(), timeout])
      .catch(() => {})
      .finally(() => app.quit());
  });

  app.on('window-all-closed', () => {
    store.close();
    if (process.platform !== 'darwin') app.quit();
  });
}
