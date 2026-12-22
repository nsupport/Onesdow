'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('unified', {
  appInfo: () => ipcRenderer.invoke('app:info'),
  openUserData: () => ipcRenderer.invoke('app:open-user-data'),
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    getSync: () => ipcRenderer.sendSync('settings:get-sync'),
    set: (patch) => ipcRenderer.invoke('settings:set', patch),
    setSync: (patch) => ipcRenderer.sendSync('settings:save-sync', patch || {})
  },
  connections: {
    test: (kind) => ipcRenderer.invoke('connections:test', kind)
  },
  mail: {
    status: () => ipcRenderer.invoke('mail:status'),
    folders: (options) => ipcRenderer.invoke('mail:folders', {
      cacheFirst: !!(options && options.cacheFirst)
    }),
    messages: (folder, limit, options) => ipcRenderer.invoke('mail:messages', {
      folder,
      limit,
      cacheFirst: !!(options && options.cacheFirst)
    }),
    message: (id) => ipcRenderer.invoke('mail:message', id),
    reply: (id, html, replyAll, attachments) => ipcRenderer.invoke('mail:reply', { id, html, replyAll, attachments }),
    send: (payload) => ipcRenderer.invoke('mail:send', payload),
    attachment: (id, attachmentId) => ipcRenderer.invoke('mail:attachment', { id, attachmentId }),
    inlineImages: (id) => ipcRenderer.invoke('mail:inline-images', id),
    photo: (email) => ipcRenderer.invoke('mail:photo', email),
    pickFiles: (options) => ipcRenderer.invoke('dialog:files', options),
    recipients: (query, limit) => ipcRenderer.invoke('mail:recipients', { query, limit }),
    mark: (id, read) => ipcRenderer.invoke('mail:mark', { id, read }),
    move: (id, folder) => ipcRenderer.invoke('mail:move', { id, folder }),
    createFolder: (name, parent) => ipcRenderer.invoke('mail:folder-create', { name, parent }),
    renameFolder: (id, name) => ipcRenderer.invoke('mail:folder-rename', { id, name }),
    events: (start, end) => ipcRenderer.invoke('mail:events', { start, end }),
    tasks: () => ipcRenderer.invoke('mail:tasks'),
    createTask: (payload) => ipcRenderer.invoke('mail:task-create', payload),
    updateTask: (id, patch) => ipcRenderer.invoke('mail:task-update', { id, patch }),
    graphStart: () => ipcRenderer.invoke('mail:graph-start'),
    graphPoll: () => ipcRenderer.invoke('mail:graph-poll')
  },
  bitrix: {
    status: () => ipcRenderer.invoke('bitrix:status'),
    chats: (limit) => ipcRenderer.invoke('bitrix:chats', limit),
    chat: (dialogId) => ipcRenderer.invoke('bitrix:chat', dialogId),
    dialogInfo: (dialogId) => ipcRenderer.invoke('bitrix:dialog-info', dialogId),
    send: (dialogId, text) => ipcRenderer.invoke('bitrix:send', { dialogId, text }),
    upload: (dialogId, name, contentBase64, message) => ipcRenderer.invoke('bitrix:upload', { dialogId, name, contentBase64, message }),
    like: (messageId, action) => ipcRenderer.invoke('bitrix:like', { messageId, action }),
    read: (dialogId) => ipcRenderer.invoke('bitrix:read', dialogId)
  },
  notifications: {
    mail: (payload) => ipcRenderer.invoke('notify:mail', payload),
    unread: (count) => ipcRenderer.invoke('notify:unread', count)
  },
  log: {
    list: (limit) => ipcRenderer.invoke('log:list', limit),
    clear: () => ipcRenderer.invoke('log:clear'),
    open: () => ipcRenderer.invoke('log:open'),
    write: (payload) => ipcRenderer.invoke('log:write', payload)
  },
  assist: {
    status: () => ipcRenderer.invoke('assist:status'),
    test: () => ipcRenderer.invoke('assist:test'),
    models: () => ipcRenderer.invoke('assist:models'),
    unload: (reason) => ipcRenderer.invoke('assist:unload', reason),
    draft: (payload) => ipcRenderer.invoke('assist:draft', payload),
    triage: (payload) => ipcRenderer.invoke('assist:triage', payload),
    plan: (payload) => ipcRenderer.invoke('assist:plan', payload)
  },
  window: {
    minimize: () => ipcRenderer.invoke('window:minimize'),
    toggleMaximize: () => ipcRenderer.invoke('window:toggle-maximize'),
    close: () => ipcRenderer.invoke('window:close'),
    openMail: (message) => ipcRenderer.invoke('window:open-mail', message)
  },
  reader: {
    data: (token) => ipcRenderer.invoke('reader:data', token)
  }
});
