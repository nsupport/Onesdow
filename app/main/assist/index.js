'use strict';

/*
 * Прикладной слой ассистентов поверх локальной модели: готовит промпты,
 * режет лишний текст и проверяет структурированный ответ.
 *
 * Правила те же, что и у эвристик v1: ассистент готовит черновик или
 * предложение, решение и отправку выполняет человек.
 */

const llm = require('./llm');

const BASE_SYSTEM = [
  'Ты — деловой ассистент в почтовом клиенте российской компании.',
  'Пиши по-русски, грамотно, кратко и по делу, в уважительном деловом тоне.',
  'Не выдумывай факты, суммы, даты и обязательства, которых нет в письме.',
  'Не используй Markdown, списки со звёздочками и заголовки.',
  'Не добавляй тему письма, приветствие от чужого имени и подпись — её добавит клиент.'
].join(' ');

const TRIAGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['priority', 'action', 'reason'],
  properties: {
    priority: { type: 'string', enum: ['high', 'normal', 'low'] },
    action: { type: 'string', enum: ['reply', 'later', 'archive', 'delegate'] },
    reason: { type: 'string', maxLength: 240 },
    confidence: { type: 'number', minimum: 0, maximum: 1 }
  }
};

function decodeEntities(text) {
  return String(text || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function plainText(value) {
  const source = String(value || '');
  if (!source) return '';
  if (!/<[a-z][\s\S]*>/i.test(source)) return decodeEntities(source).replace(/\s+/g, ' ').trim();
  return decodeEntities(
    source
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  ).replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

function clip(text, maxChars) {
  const clean = String(text || '').trim();
  if (clean.length <= maxChars) return clean;
  /* Обрезаем по границе предложения, чтобы модель не видела обрывок. */
  const cut = clean.slice(0, maxChars);
  const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('.\n'), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return (stop > maxChars * 0.6 ? cut.slice(0, stop + 1) : cut).trim() + ' […]';
}

function bodyBudget() {
  const c = llm.config();
  /* Русский текст — примерно 1,8–3 символа на токен. Берём осторожный
     коэффициент, чтобы письмо вместе с промптом не вышло за окно модели. */
  return Math.min(40000, Math.max(4000, Math.floor(c.contextTokens * 1.8)));
}

function cleanDraft(text) {
  let out = String(text || '').trim();
  out = out.replace(/^```[a-z]*\s*/i, '').replace(/```$/i, '').trim();
  out = out.replace(/^(тема|subject)\s*:.*\n+/i, '');
  const lines = out.split('\n');
  if (lines.length > 2 && /^(здравствуйте|добрый день|добрый вечер|привет)/i.test(lines[0].trim())) {
    /* Приветствие уже есть в шаблоне клиента — оставляем, модель пишет целиком. */
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

function mergeRules(rules) {
  const list = Array.isArray(rules) ? rules : [];
  return list
    .map((r) => (typeof r === 'string' ? r : r && r.text))
    .filter((t) => typeof t === 'string' && t.trim())
    .slice(0, 12)
    .map((t) => '- ' + String(t).trim().slice(0, 240));
}

function sourceBlock(payload) {
  const p = payload || {};
  const budget = bodyBudget();
  const from = String(p.from || '').trim() || 'Неизвестный отправитель';
  const subject = String(p.subject || '').trim() || '(без темы)';
  const body = clip(plainText(p.bodyText || p.bodyHtml || p.body), budget);
  const parts = [
    'Отправитель: ' + from + (p.email ? ' <' + p.email + '>' : ''),
    'Тема: ' + subject
  ];
  if (p.date) parts.push('Дата: ' + String(p.date));
  parts.push('', 'Текст сообщения:', body || '(пустое сообщение)');
  return parts.join('\n');
}

function wrapError(error) {
  return {
    ok: false,
    message: String(error && error.message || error || 'Локальная модель недоступна.'),
    code: 'llm'
  };
}

async function draftReply(payload) {
  const p = payload || {};
  if (!llm.config().enabled) {
    return { ok: false, code: 'disabled', message: 'Локальная модель выключена в параметрах.' };
  }
  const rules = mergeRules(p.rules);
  const instruction = String(p.instruction || '').trim();
  const isChat = p.kind === 'chat';
  const system = BASE_SYSTEM + (isChat
    ? ' Это ответ в корпоративном мессенджере: 1–3 коротких абзаца, без официальных формул и подписи.'
    : ' Это ответ на электронное письмо: 2–4 коротких абзаца, без канцелярита.');
  const user = [
    sourceBlock(p),
    '',
    instruction ? 'Пожелание автора ответа: ' + instruction : 'Пожелание: ответить по существу и предложить следующий шаг.',
    rules.length ? '\nПравила и предпочтения автора (обязательны):\n' + rules.join('\n') : '',
    '',
    isChat
      ? 'Напиши готовый текст ответа в чат. Только текст, без кавычек и пояснений.'
      : 'Напиши готовый текст ответа. Начни с обращения по имени, если оно известно. Только текст письма, без темы и подписи.'
  ].filter(Boolean).join('\n');

  try {
    const result = await llm.chat({
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user }
      ],
      maxTokens: Math.min(1200, Math.max(200, Number(p.maxTokens) || llm.config().maxTokens))
    });
    const text = cleanDraft(result.text);
    if (!text) return { ok: false, code: 'llm', message: 'Модель вернула пустой текст.' };
    return {
      ok: true,
      text,
      model: result.model,
      provider: result.provider,
      ms: result.ms,
      usage: result.usage
    };
  } catch (error) {
    return wrapError(error);
  }
}

function extractJson(text) {
  const source = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
  try {
    return JSON.parse(source);
  } catch {
    const start = source.indexOf('{');
    const end = source.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(source.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

const PRIORITY_RU = { high: 'высокий', normal: 'обычный', low: 'низкий' };
const ACTION_RU = {
  reply: 'ответить',
  later: 'отложить',
  archive: 'в архив',
  delegate: 'передать коллеге'
};

async function triage(payload) {
  if (!llm.config().enabled) {
    return { ok: false, code: 'disabled', message: 'Локальная модель выключена в настройках.' };
  }
  const p = payload || {};
  const user = [
    sourceBlock(p),
    '',
    'Оцени письмо: что с ним делать в первую очередь. Ответь строго JSON по схеме.',
    'priority: high — срочно, вопрос, запрос или нужен ответ в ближайшее время;',
    'normal — обычная рабочая переписка без острой срочности; low — рассылка, уведомление, шум.',
    'action: reply — нужен ответ; later — можно вернуться позже; archive — не требует реакции; delegate — передать коллегам.',
    'Формат ответа (только JSON, без пояснений): {"priority":"high|normal|low","action":"reply|later|archive|delegate","reason":"короткая причина","confidence":0.0}'
  ].join('\n');

  const ask = (jsonSchema) => llm.chat({
    messages: [
      { role: 'system', content: BASE_SYSTEM + ' Ты оцениваешь рабочие письма и отвечаешь только валидным JSON.' },
      { role: 'user', content: user }
    ],
    jsonSchema,
    maxTokens: 300,
    temperature: 0.1
  });

  try {
    let result;
    try {
      result = await ask(TRIAGE_SCHEMA);
    } catch (err) {
      // Некоторые серверы/модели (в т.ч. через LM Studio) не поддерживают json_schema response_format.
      const msg = String(err && err.message || err || '').toLowerCase();
      if (/response_format|json_schema|schema|unsupported|invalid|400/.test(msg) || llm.config().provider !== 'ollama') {
        result = await ask(null);
      } else {
        throw err;
      }
    }
    const parsed = extractJson(result.text);
    if (!parsed) return { ok: false, code: 'format', message: 'Модель вернула ответ не по схеме. Попробуйте другую модель или повторите.' };
    const priority = PRIORITY_RU[parsed.priority] ? parsed.priority : 'normal';
    const action = ACTION_RU[parsed.action] ? parsed.action : 'later';
    return {
      ok: true,
      priority,
      action,
      reason: String(parsed.reason || '').slice(0, 240),
      confidence: Math.min(1, Math.max(0, Number(parsed.confidence) || 0)),
      text: (priority === 'high' ? 'Важное письмо' : priority === 'low' ? 'Не срочно' : 'Обычное письмо') +
        ': ' + ACTION_RU[action] + (parsed.reason ? ' — ' + String(parsed.reason).slice(0, 160) : ''),
      model: result.model,
      provider: result.provider,
      ms: result.ms
    };
  } catch (error) {
    return wrapError(error);
  }
}


async function planDay(payload) {
  if (!llm.config().enabled) {
    return { ok: false, code: 'disabled', message: 'Локальная модель выключена в настройках.' };
  }
  const p = payload || {};
  const events = Array.isArray(p.events) ? p.events.slice(0, 30) : [];
  const mails = Array.isArray(p.mails) ? p.mails.slice(0, 20) : [];
  const tasks = Array.isArray(p.tasks) ? p.tasks.slice(0, 20) : [];
  const now = String(p.now || '').slice(0, 80);
  const lines = [];
  lines.push('Текущее время: ' + (now || 'не указано'));
  lines.push('');
  lines.push('Календарь сегодня/ближайшее:');
  if (events.length) events.forEach(e => lines.push('- ' + String(e.time || '') + ' ' + String(e.title || '').slice(0, 120) + (e.place ? ' (' + String(e.place).slice(0, 60) + ')' : '')));
  else lines.push('- нет событий');
  lines.push('');
  lines.push('Письма/чаты, требующие внимания:');
  if (mails.length) mails.forEach(m => lines.push('- [' + String(m.priority || 'normal') + '] ' + String(m.from || '').slice(0, 60) + ' — ' + String(m.subject || '').slice(0, 140) + (m.sla ? ' (SLA: ' + String(m.sla) + ')' : '') + (m.ageMin ? ' (' + m.ageMin + ' мин назад)' : '')));
  else lines.push('- нет');
  lines.push('');
  lines.push('Задачи:');
  if (tasks.length) tasks.forEach(task => lines.push('- ' + (task.done ? '[x] ' : '[ ] ') + String(task.title || '').slice(0, 140) + (task.due ? ' (срок: ' + String(task.due) + ')' : '')));
  else lines.push('- нет');

  const ask = (jsonSchema) => llm.chat({
    messages: [
      { role: 'system', content: BASE_SYSTEM + ' Ты помощник по тайм-менеджменту. Дай реалистичные, конкретные рекомендации на ближайшее время. Не придумывай встречи и задачи, которых нет во входных данных.' },
      { role: 'user', content: lines.join('\n') + '\n\nВерни JSON: {"suggestions":[{"text":"что сделать","why":"почему","kind":"focus|reply|meeting|task"}]}. 3-5 пунктов, коротко, по-русски.' }
    ],
    jsonSchema,
    maxTokens: 500,
    temperature: 0.2
  });

  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['suggestions'],
    properties: {
      suggestions: {
        type: 'array',
        maxItems: 6,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['text', 'why', 'kind'],
          properties: {
            text: { type: 'string' },
            why: { type: 'string' },
            kind: { type: 'string', enum: ['focus', 'reply', 'meeting', 'task'] }
          }
        }
      }
    }
  };

  try {
    let result;
    try { result = await ask(schema); }
    catch (err) {
      const msg = String(err && err.message || err || '').toLowerCase();
      if (/response_format|json_schema|schema|unsupported|invalid|400/.test(msg) || llm.config().provider !== 'ollama') result = await ask(null);
      else throw err;
    }
    const parsed = extractJson(result.text);
    const suggestions = Array.isArray(parsed && parsed.suggestions) ? parsed.suggestions : [];
    const clean = suggestions
      .filter(s => s && s.text)
      .slice(0, 6)
      .map(s => ({
        text: String(s.text).slice(0, 180),
        why: String(s.why || '').slice(0, 220),
        kind: ['focus','reply','meeting','task'].includes(s.kind) ? s.kind : 'focus'
      }));
    if (!clean.length) return { ok: false, code: 'format', message: 'Модель вернула пустой план. Попробуйте ещё раз.' };
    return { ok: true, suggestions: clean, model: result.model, provider: result.provider, ms: result.ms };
  } catch (error) {
    return wrapError(error);
  }
}

module.exports = { draftReply, triage, planDay, plainText, TRIAGE_SCHEMA };
