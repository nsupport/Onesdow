'use strict';

/*
 * Локальная модель через OpenAI-совместимый сервер (Ollama, LM Studio,
 * llama.cpp) — транспорт, очередь запросов и выгрузка из видеопамяти.
 *
 * Приложение не запускает сервер модели само: оно общается с уже
 * запущенным процессом по HTTP. Это позволяет держать модель отдельно
 * от Electron и освобождать VRAM по простою, при закрытии окна и выходе.
 */

const { spawn } = require('child_process');
const { getSettings } = require('../settings');

const PROVIDERS = new Set(['ollama', 'lmstudio', 'llamacpp', 'custom']);

const DEFAULTS = {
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
};

const PROVIDER_LABEL = {
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
  llamacpp: 'llama.cpp',
  custom: 'OpenAI-совместимый сервер'
};

const ENDPOINT_HINT = {
  ollama: 'http://127.0.0.1:11434',
  lmstudio: 'http://127.0.0.1:1234',
  llamacpp: 'http://127.0.0.1:8080',
  custom: 'http://127.0.0.1:8000'
};

function numeric(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normalize(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const provider = PROVIDERS.has(String(source.provider || '')) ? String(source.provider) : DEFAULTS.provider;
  let endpoint = String(source.endpoint || DEFAULTS.endpoint).trim();
  if (endpoint && !/^https?:\/\//i.test(endpoint)) endpoint = 'http://' + endpoint;
  endpoint = endpoint.replace(/\/+$/, '');
  // Users sometimes paste full API path; normalize to server base.
  endpoint = endpoint.replace(/\/(v1\/models|v1\/chat\/completions|api\/tags|api\/chat|v1)\/?$/i, '');
  endpoint = endpoint.replace(/\/+$/, '');
  if (provider === 'custom' && !source.endpoint) endpoint = ENDPOINT_HINT.custom;
  return {
    enabled: source.enabled === true,
    provider,
    endpoint: endpoint || ENDPOINT_HINT[provider],
    model: String(source.model || '').trim().slice(0, 160),
    contextTokens: Math.round(numeric(source.contextTokens, DEFAULTS.contextTokens, 2048, 131072)),
    temperature: Math.round(numeric(source.temperature, DEFAULTS.temperature, 0, 1.5) * 100) / 100,
    maxTokens: Math.round(numeric(source.maxTokens, DEFAULTS.maxTokens, 64, 4096)),
    parallel: Math.round(numeric(source.parallel, DEFAULTS.parallel, 1, 4)),
    idleUnloadMin: Math.round(numeric(source.idleUnloadMin, DEFAULTS.idleUnloadMin, 0, 240) * 100) / 100,
    unloadOnHide: source.unloadOnHide !== false,
    unloadOnQuit: source.unloadOnQuit !== false,
    timeoutSec: Math.round(numeric(source.timeoutSec, DEFAULTS.timeoutSec, 10, 600)),
    unloadCommand: String(source.unloadCommand || '').trim().slice(0, 400)
  };
}

function config() {
  let settings = {};
  try {
    settings = getSettings() || {};
  } catch {
    settings = {};
  }
  return normalize(settings.assistants && settings.assistants.llm);
}

function publicConfig() {
  const c = config();
  return {
    enabled: c.enabled,
    provider: c.provider,
    providerLabel: PROVIDER_LABEL[c.provider] || c.provider,
    endpoint: c.endpoint,
    model: c.model,
    contextTokens: c.contextTokens,
    temperature: c.temperature,
    maxTokens: c.maxTokens,
    parallel: c.parallel,
    idleUnloadMin: c.idleUnloadMin,
    unloadOnHide: c.unloadOnHide,
    unloadOnQuit: c.unloadOnQuit,
    timeoutSec: c.timeoutSec,
    hasUnloadCommand: !!c.unloadCommand
  };
}

/* ---------- состояние и очередь ---------- */

const state = {
  active: 0,
  queue: [],
  idleTimer: null,
  lastActivity: 0,
  lastUnloadAt: 0,
  lastUnloadReason: '',
  lastError: '',
  loadedAt: 0,
  stats: { requests: 0, failures: 0, totalMs: 0 }
};

function acquire() {
  const limit = config().parallel;
  if (state.active < limit) {
    state.active += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => state.queue.push(resolve));
}

function release() {
  const next = state.queue.shift();
  if (next) {
    /* Слот передаётся ожидающему без промежуточного уменьшения счётчика. */
    next();
    return;
  }
  state.active = Math.max(0, state.active - 1);
}

function clearIdle() {
  if (state.idleTimer) {
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
  }
}

function armIdle() {
  clearIdle();
  const c = config();
  if (!c.enabled || !c.idleUnloadMin) return;
  const delay = Math.max(1000, Math.round(c.idleUnloadMin * 60000));
  state.idleTimer = setTimeout(() => {
    state.idleTimer = null;
    unload('idle').catch(() => {});
  }, delay);
  if (state.idleTimer && typeof state.idleTimer.unref === 'function') state.idleTimer.unref();
}

function touch() {
  state.lastActivity = Date.now();
  armIdle();
}

/* ---------- HTTP ---------- */

function textError(data, fallback) {
  if (!data) return fallback;
  if (typeof data === 'string') return data.slice(0, 400);
  if (typeof data.error === 'string') return data.error;
  if (data.error && typeof data.error.message === 'string') return data.error.message;
  if (typeof data.message === 'string') return data.message;
  if (typeof data.error_description === 'string') return data.error_description;
  return fallback;
}

async function httpJson(url, options) {
  const timeoutMs = options && options.timeoutMs ? options.timeoutMs : 15000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  try {
    const response = await fetch(url, {
      method: (options && options.method) || 'GET',
      headers: Object.assign(
        { 'Content-Type': 'application/json' },
        (options && options.headers) || {}
      ),
      body: options && options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal
    });
    const raw = await response.text();
    let data = null;
    if (raw) {
      try {
        data = JSON.parse(raw);
      } catch {
        data = { raw: raw.slice(0, 600) };
      }
    }
    return { status: response.status, ok: response.ok, data };
  } catch (error) {
    if (controller.signal.aborted) {
      const timeout = Math.round(timeoutMs / 1000);
      throw new Error('Модель не ответила за ' + timeout + ' с. Проверьте, запущен ли сервер модели.');
    }
    throw new Error('Нет связи с сервером модели по адресу ' + url + '. Проверьте адрес и запущенный сервер.');
  } finally {
    clearTimeout(timer);
  }
}

function providerError(status, data) {
  const detail = textError(data, 'HTTP ' + status);
  if (status === 404) {
    return new Error('Модель или метод не найдены (' + detail + '). Проверьте имя модели и адрес сервера.');
  }
  if (status === 400 && /context/i.test(detail)) {
    return new Error('Письмо не помещается в контекст модели: ' + detail);
  }
  if (status === 401 || status === 403) {
    return new Error('Сервер модели отклонил запрос: ' + detail);
  }
  return new Error('Сервер модели вернул ошибку: ' + detail);
}

/* ---------- запросы к модели ---------- */

function isOllama(c) {
  return c.provider === 'ollama';
}

async function chat(options) {
  const c = config();
  if (!c.enabled) throw new Error('Локальная модель выключена в параметрах.');
  if (!c.model) throw new Error('Не выбрана модель. Укажите её имя в параметрах.');
  const messages = Array.isArray(options && options.messages) ? options.messages : [];
  if (!messages.length) throw new Error('Пустой запрос к модели.');

  const temperature = options && options.temperature !== undefined ? options.temperature : c.temperature;
  const maxTokens = options && options.maxTokens !== undefined ? options.maxTokens : c.maxTokens;
  const jsonSchema = options && options.jsonSchema ? options.jsonSchema : null;

  await acquire();
  const started = Date.now();
  try {
    let text = '';
    let usage = null;

    if (isOllama(c)) {
      const keepAlive = c.idleUnloadMin > 0
        ? Math.max(1, Math.round(c.idleUnloadMin) + 5) + 'm'
        : -1;
      const body = {
        model: c.model,
        messages,
        stream: false,
        keep_alive: keepAlive,
        options: {
          temperature,
          num_ctx: c.contextTokens,
          num_predict: maxTokens
        }
      };
      if (jsonSchema) body.format = jsonSchema;
      const answer = await httpJson(c.endpoint + '/api/chat', {
        method: 'POST',
        body,
        timeoutMs: c.timeoutSec * 1000
      });
      if (!answer.ok) throw providerError(answer.status, answer.data);
      text = String((answer.data && answer.data.message && answer.data.message.content) || '');
      if (answer.data && Number(answer.data.eval_count)) {
        usage = { prompt: answer.data.prompt_eval_count || 0, completion: answer.data.eval_count || 0 };
      }
    } else {
      const body = {
        model: c.model,
        messages,
        stream: false,
        temperature,
        max_tokens: maxTokens
      };
      if (jsonSchema) {
        body.response_format = {
          type: 'json_schema',
          json_schema: { name: 'result', strict: true, schema: jsonSchema }
        };
      }
      const answer = await httpJson(c.endpoint + '/v1/chat/completions', {
        method: 'POST',
        body,
        timeoutMs: c.timeoutSec * 1000
      });
      if (!answer.ok) throw providerError(answer.status, answer.data);
      const choice = (answer.data && Array.isArray(answer.data.choices) && answer.data.choices[0]) || {};
      text = String((choice.message && choice.message.content) || '');
      usage = (answer.data && answer.data.usage) || null;
    }

    if (!text.trim()) throw new Error('Модель вернула пустой ответ. Попробуйте сформулировать запрос иначе.');

    const ms = Date.now() - started;
    state.stats.requests += 1;
    state.stats.totalMs += ms;
    state.lastError = '';
    state.loadedAt = state.loadedAt || Date.now();
    touch();

    return {
      ok: true,
      text: text.trim(),
      model: c.model,
      provider: c.provider,
      usage,
      ms
    };
  } catch (error) {
    state.stats.failures += 1;
    state.lastError = String(error && error.message || error);
    throw error;
  } finally {
    release();
  }
}

/* ---------- список моделей и состояние ---------- */

async function fetchModels(c) {
  if (isOllama(c)) {
    try {
      const answer = await httpJson(c.endpoint + '/api/tags', { timeoutMs: 6000 });
      if (answer.ok) {
        const list = (answer.data && answer.data.models) || [];
        return list.map((m) => ({
          id: String(m.name || m.model || ''),
          sizeBytes: Number(m.size) || 0,
          loaded: null
        })).filter((m) => m.id);
      }
    } catch {
      /* Ниже попробуем универсальный /v1/models. */
    }
  }
  const answer = await httpJson(c.endpoint + '/v1/models', { timeoutMs: 6000 });
  if (!answer.ok) throw providerError(answer.status, answer.data);
  const payload = answer.data || {};
  const list = Array.isArray(payload.data) ? payload.data : (Array.isArray(payload) ? payload : []);
  return list.map((m) => ({
    id: String(m.id || m.name || ''),
    sizeBytes: Number(m.size || 0),
    loaded: m.state === 'loaded' ? true : (m.state === 'not-loaded' ? false : null),
    context: Number(m.max_context_length || 0) || 0
  })).filter((m) => m.id);
}

function modelMatches(a, b) {
  const left = String(a || '').toLowerCase();
  const right = String(b || '').toLowerCase();
  if (!left || !right) return false;
  if (left === right) return true;
  return left.split(':')[0] === right.split(':')[0];
}

let inspectCache = { at: 0, value: null };

async function inspect() {
  const c = config();
  if (!c.enabled) {
    return { reachable: false, loaded: false, models: [], vramBytes: 0, note: 'Локальная модель выключена' };
  }
  if (inspectCache.value && Date.now() - inspectCache.at < 4000) return inspectCache.value;

  const result = {
    reachable: false,
    loaded: false,
    model: c.model,
    models: [],
    vramBytes: 0,
    context: 0,
    note: ''
  };

  try {
    if (isOllama(c)) {
      const ps = await httpJson(c.endpoint + '/api/ps', { timeoutMs: 2500 });
      if (ps.ok) {
        result.reachable = true;
        const list = (ps.data && ps.data.models) || [];
        result.models = list.map((m) => String(m.name || m.model || '')).filter(Boolean);
        const loaded = list.find((m) => modelMatches(m.name || m.model, c.model));
        if (loaded) {
          result.loaded = true;
          result.vramBytes = Number(loaded.size_vram) || 0;
          result.model = String(loaded.name || loaded.model || c.model);
        }
      }
    } else if (c.provider === 'lmstudio') {
      let answer = await httpJson(c.endpoint + '/api/v0/models', { timeoutMs: 2500 }).catch(() => null);
      if (!answer || !answer.ok) {
        /* Старые сборки LM Studio не имеют /api/v0/models — пробуем общий список. */
        answer = await httpJson(c.endpoint + '/v1/models', { timeoutMs: 2500 }).catch(() => null);
        if (answer && answer.ok) {
          result.reachable = true;
          const list = Array.isArray(answer.data && answer.data.data) ? answer.data.data : [];
          result.models = list.map((m) => String(m.id || '')).filter(Boolean);
        }
      } else {
        result.reachable = true;
        const list = (answer.data && answer.data.data) || [];
        const loaded = list.find((m) => modelMatches(m.id, c.model) && m.state === 'loaded');
        const anyLoaded = list.find((m) => m.state === 'loaded');
        result.models = list.map((m) => String(m.id || '')).filter(Boolean);
        if (loaded || anyLoaded) {
          result.loaded = true;
          result.model = String((loaded || anyLoaded).id || c.model);
          result.context = Number((loaded || anyLoaded).max_context_length) || 0;
        }
      }
    } else {
      const health = await httpJson(c.endpoint + '/health', { timeoutMs: 2000 }).catch(() => null);
      if (health && health.ok) {
        result.reachable = true;
        result.loaded = true;
      } else {
        const answer = await httpJson(c.endpoint + '/v1/models', { timeoutMs: 2500 });
        if (answer.ok) {
          result.reachable = true;
          result.loaded = true;
          const list = Array.isArray(answer.data && answer.data.data) ? answer.data.data : [];
          result.models = list.map((m) => String(m.id || '')).filter(Boolean);
        }
      }
    }
  } catch (error) {
    result.note = String(error && error.message || error);
  }

  inspectCache = { at: Date.now(), value: result };
  return result;
}

async function test() {
  const c = config();
  if (!c.enabled) {
    return { ok: false, enabled: false, message: 'Локальная модель выключена в настройках.' };
  }
  try {
    const info = await inspect(c);
    if (!info.reachable) {
      return { ok: false, enabled: true, provider: c.provider, message: 'Сервер не отвечает: ' + (info.note || 'проверьте адрес и что Local Server запущен.'), models: info.models };
    }
    if (!c.model) {
      const models = info.models || [];
      const hint = models.length ? (' Доступные: ' + models.slice(0, 6).map(m => m.id).join(', ') + (models.length > 6 ? '…' : '')) : ' Список моделей пуст — загрузите модель в LM Studio и включите Local Server.';
      return { ok: false, enabled: true, provider: c.provider, message: 'Модель не выбрана.' + hint, models };
    }
    if (!info.models.some((m) => m.id === c.model)) {
      const models = info.models || [];
      const hint = models.length ? (' Доступные: ' + models.slice(0, 6).map(m => m.id).join(', ') + (models.length > 6 ? '…' : '')) : ' Список моделей пуст — загрузите модель в LM Studio и включите Local Server.';
      return { ok: false, enabled: true, provider: c.provider, message: 'Сервер доступен, но модель «' + c.model + '» не найдена.' + hint, models };
    }
    const started = Date.now();
    const sample = await chat({
      messages: [
        { role: 'system', content: 'Отвечай кратко и по-русски.' },
        { role: 'user', content: 'Ответь одним коротким предложением: ты на связи?' }
      ],
      maxTokens: 80,
      temperature: 0.1
    });
    const ms = Date.now() - started;
    return {
      ok: true,
      enabled: true,
      provider: c.provider,
      model: sample.model,
      ms,
      reply: (sample.text || '').slice(0, 200),
      message: 'Модель «' + sample.model + '» ответила за ' + ms + ' мс: «' + (sample.text || '').slice(0, 120) + '»',
      models: info.models
    };
  } catch (error) {
    return { ok: false, enabled: true, provider: c.provider, message: error.message || String(error) };
  }
}

async function models() {
  const c = config();
  try {
    const info = await inspect(c);
    if (!info.reachable) {
      return { ok: false, provider: c.provider, endpoint: c.endpoint, models: [], message: 'Сервер не отвечает: ' + (info.note || 'проверьте адрес и что Local Server запущен.') };
    }
    // Автоподсказка: если модель не выбрана — предложим gemma/qwen/первая.
    let suggested = c.model;
    if (!suggested && info.models.length) {
      const pick = info.models.find(m => /gemma/i.test(m.id)) || info.models.find(m => /qwen|llama|mistral|phi/i.test(m.id)) || info.models[0];
      suggested = pick ? pick.id : '';
    }
    return { ok: true, provider: c.provider, endpoint: c.endpoint, models: info.models, suggested, message: info.models.length ? '' : 'Сервер доступен, но моделей нет. В LM Studio загрузите модель и включите Local Server.' };
  } catch (error) {
    return { ok: false, provider: c.provider, endpoint: c.endpoint, models: [], message: error.message || String(error) };
  }
}

async function unload(reason) {
  clearIdle();
  const c = config();
  const why = reason || 'manual';
  state.lastUnloadReason = why;

  const done = (ok, message, via) => {
    if (ok) {
      state.lastUnloadAt = Date.now();
      state.loadedAt = 0;
      clearIdle();
      inspectCache = { at: 0, value: null };
    }
    return { ok, message: message || '', via: via || '', reason: why, at: Date.now() };
  };

  if (!c.enabled && why !== 'quit') {
    return done(false, 'Локальная модель выключена.', 'none');
  }
  if (!c.model) return done(false, 'Модель не выбрана.', 'none');

  if (isOllama(c)) {
    try {
      const answer = await httpJson(c.endpoint + '/api/generate', {
        method: 'POST',
        body: { model: c.model, keep_alive: 0 },
        timeoutMs: 4000
      });
      if (answer.ok) return done(true, 'Модель выгружена из памяти.', 'ollama');
      state.lastError = textError(answer.data, 'HTTP ' + answer.status);
    } catch (error) {
      state.lastError = String(error && error.message || error);
    }
  }

  if (c.provider === 'lmstudio') {
    const urls = [
      c.endpoint + '/api/v0/models/unload',
      c.endpoint + '/api/v0/models/' + encodeURIComponent(c.model) + '/unload'
    ];
    for (const url of urls) {
      try {
        const answer = await httpJson(url, {
          method: 'POST',
          body: { model: c.model, model_key: c.model, instance_id: c.model },
          timeoutMs: 3000
        });
        if (answer.ok) return done(true, 'Модель выгружена из памяти.', 'lmstudio');
      } catch {
        /* Пробуем следующий вариант или команду. */
      }
    }
  }

  if (c.unloadCommand) {
    const result = await runCommand(c.unloadCommand);
    if (result.ok) return done(true, 'Модель выгружена командой.', 'command');
    return done(false, result.message, 'command');
  }

  if (c.provider === 'llamacpp' || c.provider === 'custom') {
    return done(false,
      'Этот сервер не умеет выгружать модель по API. Укажите в параметрах команду остановки сервера, ' +
      'например «taskkill /IM llama-server.exe /F».', 'none');
  }

  return done(false, state.lastError || 'Не удалось выгрузить модель.', 'none');
}

async function shutdown() {
  clearIdle();
  try {
    return await unload('quit');
  } catch (error) {
    return { ok: false, message: String(error && error.message || error), reason: 'quit' };
  }
}

function shouldUnloadOnHide() {
  const c = config();
  return c.enabled && c.unloadOnHide;
}

function shouldUnloadOnQuit() {
  const c = config();
  return c.enabled && c.unloadOnQuit;
}

async function status() {
  const info = await inspect().catch(() => null);
  return {
    config: publicConfig(),
    providerLabel: PROVIDER_LABEL[config().provider] || config().provider,
    inspect: info,
    queue: { active: state.active, waiting: state.queue.length },
    stats: {
      requests: state.stats.requests,
      failures: state.stats.failures,
      avgMs: state.stats.requests ? Math.round(state.stats.totalMs / state.stats.requests) : 0
    },
    lastActivity: state.lastActivity,
    lastUnloadAt: state.lastUnloadAt,
    lastUnloadReason: state.lastUnloadReason,
    lastError: state.lastError
  };
}

module.exports = {
  DEFAULTS,
  PROVIDERS,
  PROVIDER_LABEL,
  ENDPOINT_HINT,
  config,
  publicConfig,
  chat,
  models,
  test,
  inspect,
  unload,
  shutdown,
  shouldUnloadOnHide,
  shouldUnloadOnQuit,
  status,
  clearIdle
};
