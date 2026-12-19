// templates.js — тексты СМС родителям на русском и узбекском.
// Стандартные тексты лежат здесь, а правки с сайта хранятся в листе Templates (Google Sheets).
// Если для шаблона нет правки, используется стандартный текст.
//
// Переменные в текстах: {name} имя ребёнка, {date} дата, {month} месяц, {fee} сумма оплаты (готовая фраза).
// Узбекский пишем латиницей и обычным апострофом (o', g'): так СМС короче и дешевле.

const { getRows, appendRow, updateRow, deleteRow } = require('./sheets');

const DEFAULT_LANG = ['ru', 'uz', 'both'].includes((process.env.DEFAULT_LANG || '').toLowerCase())
  ? process.env.DEFAULT_LANG.toLowerCase()
  : 'ru';

const DEFAULTS = {
  attendance_present: {
    title: 'Ребёнок пришёл',
    hint: '{name}, {date}',
    ru: '{name} сегодня в детском саду ({date}).',
    uz: "{name} bugun bolalar bog'chasida ({date}).",
  },
  attendance_absent: {
    title: 'Ребёнок отсутствует',
    hint: '{name}, {date}',
    ru: 'Сегодня ({date}) ваш ребёнок {name} не пришёл в детский сад. Пожалуйста, свяжитесь с нами, чтобы уточнить причину.',
    uz: "Bugun ({date}) farzandingiz {name} bog'chaga kelmadi. Sababini aniqlashtirish uchun biz bilan bog'laning.",
  },
  payment_due_note: {
    title: 'Приписка к «пришёл», если не оплачено',
    hint: '{month}, {fee}',
    ru: 'Оплата за {month} не внесена. {fee}',
    uz: "{month} uchun to'lov qilinmagan. {fee}",
  },
  payment_reminder: {
    title: 'Напоминание об оплате',
    hint: '{name}, {month}, {fee}',
    ru: 'Напоминаем об оплате за {name} за {month}. {fee}',
    uz: "{name} uchun {month} to'lovini eslatib o'tamiz. {fee}",
  },
  staff_late: {
    title: 'Сотруднику: опоздание',
    hint: '{name}, {date}, {lateCount}, {month}',
    ru: '{name}, сегодня ({date}) вы опоздали на работу. Опозданий в {month}: {lateCount}. Пожалуйста, не опаздывайте: пропущенный день не оплачивается и вычитается из зарплаты.',
    uz: "{name}, bugun ({date}) ishga kechikdingiz. {month} oyida kechikishlar: {lateCount}. Iltimos, kechikmang: kelmagan kun to'lanmaydi va oylikdan ushlab qolinadi.",
  },
  staff_absent: {
    title: 'Сотруднику: не пришёл',
    hint: '{name}, {date}, {month}, {amount}, {deduction}, {net}',
    ru: '{name}, сегодня ({date}) вы не вышли на работу. Этот день не будет оплачен: из зарплаты за {month} удерживается {amount} сум. Всего удержано: {deduction} сум, к выплате: {net} сум. Если это ошибка, свяжитесь с администратором.',
    uz: "{name}, bugun ({date}) ishga chiqmadingiz. Bu kun to'lanmaydi: {month} oyligidan {amount} so'm ushlab qolinadi. Jami ushlanma: {deduction} so'm, to'lanadigan summa: {net} so'm. Xato bo'lsa, ma'muriyat bilan bog'laning.",
  },
  payment_received: {
    title: 'Оплата получена',
    hint: '{name}, {month}',
    ru: 'Оплата за {month} за {name} получена. Спасибо!',
    uz: "{name} uchun {month} to'lovi qabul qilindi. Rahmat!",
  },
  receipt_rejected: {
    title: 'Чек не принят',
    hint: '{name}, {month}',
    ru: 'Чек за {month} ({name}) не принят. Пожалуйста, свяжитесь с детским садом.',
    uz: "{name} uchun {month} cheki qabul qilinmadi. Iltimos, bog'cha bilan bog'laning.",
  },
};

// Язык родителя: колонка Lang в листе Children (ru, uz или both)
function pickLang(v) {
  const s = String(v || '').trim().toLowerCase();
  if (['uz', 'uzb', 'uzbek', "o'zbek", 'узб', 'узбекский'].includes(s)) return 'uz';
  if (['ru', 'rus', 'рус', 'русский'].includes(s)) return 'ru';
  if (['both', 'ru+uz', 'uz+ru', 'оба', 'ikkalasi'].includes(s)) return 'both';
  return DEFAULT_LANG;
}

function fill(tpl, vars) {
  return String(tpl).replace(/\{(\w+)\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k])));
}

// Обычные пробелы между разрядами: неразрывный пробел сделал бы СМС «длинным»
function feeText(fee, lang) {
  const n = Number(String(fee || '').replace(/\s/g, ''));
  if (!n) return '';
  const s = String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return lang === 'uz' ? `Summa: ${s} so'm.` : `Сумма: ${s} сум.`;
}

// ---- Правки с сайта (лист Templates: Key, RU, UZ, UpdatedAt) ----
let cache = null;
let cacheAt = 0;

async function overrides() {
  if (cache && Date.now() - cacheAt < 60 * 1000) return cache;
  try {
    const rows = await getRows('Templates');
    cache = new Map(rows.map((r) => [r.Key, r]));
  } catch (e) {
    console.warn('[templates] лист Templates недоступен, берём стандартные тексты:', e.message);
    cache = new Map();
  }
  cacheAt = Date.now();
  return cache;
}

async function getTemplate(key) {
  const def = DEFAULTS[key];
  if (!def) throw new Error(`Неизвестный шаблон: ${key}`);
  const o = (await overrides()).get(key);
  return { ru: (o && o.RU) || def.ru, uz: (o && o.UZ) || def.uz };
}

// Готовый текст для конкретного ребёнка на языке его родителя
async function renderFor(child, key, vars = {}) {
  const t = await getTemplate(key);
  const lang = pickLang(child && child.Lang);
  const one = (l) =>
    fill(t[l], {
      name: (child && child.FullName) || '',
      fee: feeText(child && child.MonthlyFee, l),
      ...vars,
    }).trim();
  return lang === 'both' ? `${one('ru')}\n${one('uz')}` : one(lang);
}

async function listTemplates() {
  const o = await overrides();
  return Object.entries(DEFAULTS).map(([key, d]) => {
    const row = o.get(key);
    return {
      key,
      title: d.title,
      hint: d.hint,
      ru: (row && row.RU) || d.ru,
      uz: (row && row.UZ) || d.uz,
      defaultRu: d.ru,
      defaultUz: d.uz,
      custom: !!row,
    };
  });
}

async function saveTemplate(key, ru, uz) {
  if (!DEFAULTS[key]) throw new Error('Неизвестный шаблон');
  ru = String(ru || '').trim();
  uz = String(uz || '').trim();
  if (!ru || !uz) throw new Error('Заполните оба текста: русский и узбекский');
  if (ru.length > 500 || uz.length > 500) throw new Error('Текст слишком длинный (максимум 500 символов)');

  const rows = await getRows('Templates');
  const existing = rows.find((r) => r.Key === key);
  const values = [key, ru, uz, new Date().toISOString()];
  if (existing) await updateRow('Templates', existing._rowIndex, values);
  else await appendRow('Templates', values);
  cache = null;
}

// Вернуть стандартный текст
async function resetTemplate(key) {
  if (!DEFAULTS[key]) throw new Error('Неизвестный шаблон');
  const rows = await getRows('Templates');
  const existing = rows.find((r) => r.Key === key);
  if (existing) await deleteRow('Templates', existing._rowIndex);
  cache = null;
}

module.exports = { renderFor, pickLang, fill, listTemplates, saveTemplate, resetTemplate, DEFAULTS };
