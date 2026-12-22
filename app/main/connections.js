'use strict';

const mail = require('./mail');
const bitrix = require('./bitrix');

async function testConnection(kind) {
  if (kind === 'exchange') return mail.test();
  if (kind === 'bitrix') return bitrix.test();
  throw new Error('Неизвестный тип подключения: ' + kind);
}

module.exports = { testConnection };
