import { cleanText, latinize } from './bio.js';

/**
 * Имя под наш чат: спамеры ставят в имя «DeChat — крипта, биткоин…» или «DeCenter»,
 * чтобы сообщение выглядело как официальное. Админы и белый список сюда не доходят (isImmune).
 *
 * Проверяем имя, фамилию и username. Перед сравнением:
 *  - убираем комбинируемые и невидимые символы, приводим к нижнему регистру (cleanText);
 *  - заменяем цифры-двойники (0→o, 3→e) и «@»→a;
 *  - выкидываем всё, кроме букв и цифр («D e-C.h a t» -> «dechat»);
 *  - кириллические двойники латиницы -> латиница («DеChаt» кириллицей -> «dechat»).
 */
// «decentralized» / «децентрализация» — обычные слова, их не трогаем.
const LATIN_RE = /dechat|decenter|decentr(?!al)/;
const CYRILLIC_RE = /дечат|децентр(?!ализ)/;

const DIGIT_LOOKALIKES = { 0: 'o', 3: 'e', '@': 'a' };

function squash(s) {
  return cleanText(s)
    .replace(/[03@]/g, (ch) => DIGIT_LOOKALIKES[ch])
    .replace(/[^\p{L}\p{N}]/gu, '');
}

/** true, если строка содержит название чата (DeChat / DeCenter), в том числе замаскированное. */
export function containsBrand(s) {
  if (!s) return false;
  const flat = squash(s);
  return CYRILLIC_RE.test(flat) || LATIN_RE.test(latinize(flat));
}

/** Имя, фамилия или username пользователя выдают себя за наш чат. */
export function impersonatesBrand(user) {
  if (!user) return false;
  const fullName = `${user.first_name ?? ''}${user.last_name ?? ''}`;
  return containsBrand(fullName) || containsBrand(user.username ?? '');
}
