'use strict';

const PRIMARY = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'zh', з: 'z', и: 'i',
  й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't',
  у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '',
  э: 'e', ю: 'yu', я: 'ya'
};
const ALT = {
  ...PRIMARY,
  ё: 'e', й: 'i', х: 'h', ц: 'c', щ: 'sch', ы: 'i', ю: 'iu', я: 'ia'
};

function transliterate(text, alt) {
  const map = alt ? ALT : PRIMARY;
  return String(text || '').split('').map((char) => {
    const lower = char.toLowerCase();
    const mapped = map[lower];
    if (mapped === undefined) return char;
    if (char !== lower) {
      return mapped ? mapped.charAt(0).toUpperCase() + mapped.slice(1) : '';
    }
    return mapped;
  }).join('');
}

function cyrillic(text) {
  return /[а-яё]/i.test(String(text || ''));
}

// Варианты запроса для поиска по GAL, где имена могут храниться латиницей.
// Для «Гуляев» это «Гуляев», «Gulyaev»; для «Гуляев Евгений» ищем по словам,
// потому что GAL хранит имена как «Gulyaev, Evgeniy» и не матчит строку целиком.
function variants(query) {
  const clean = String(query || '').trim();
  const list = [];
  const add = (value) => {
    const item = String(value || '').trim();
    if (!item) return;
    if (list.some(x => x.toLowerCase() === item.toLowerCase())) return;
    list.push(item);
  };
  const words = clean.split(/[\s,;]+/).map(w => w.trim()).filter(w => w.length >= 2);
  if (words.length <= 1) {
    add(clean);
    if (cyrillic(clean)) {
      add(transliterate(clean, false));
      add(transliterate(clean, true));
    }
  } else {
    for (const word of words) {
      add(word);
      if (cyrillic(word)) {
        add(transliterate(word, false));
        add(transliterate(word, true));
      }
    }
    // Строка целиком — на случай, если в GAL имя записано без запятой.
    add(clean);
    if (cyrillic(clean)) add(transliterate(clean, false));
  }
  return list.slice(0, 8);
}

module.exports = { transliterate, variants, cyrillic };
