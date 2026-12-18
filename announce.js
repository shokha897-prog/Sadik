// announce.js — объявления родителям по СМС (из сайта).
// Рассылка идёт в фоне: СМС уходят по одной с паузой, поэтому 100+ сообщений занимают минуты,
// и запрос с сайта не должен ждать до конца.

const { getRows } = require('./sheets');
const { sendSms, normalizePhone } = require('./sms');
const { pickLang } = require('./templates');

const status = {
  running: false,
  total: 0,
  sent: 0,
  failed: 0,
  startedAt: null,
  finishedAt: null,
};

function announceStatus() {
  return { ...status };
}

async function listGroups() {
  const children = await getRows('Children');
  return [...new Set(children.map((c) => c.Group).filter(Boolean))].sort();
}

// ru и uz: тексты объявления. group: название группы или пусто (все группы).
async function sendAnnouncement({ ru = '', uz = '', group = '' }) {
  if (status.running) throw new Error('Предыдущая рассылка ещё идёт. Дождитесь окончания.');
  ru = String(ru).trim();
  uz = String(uz).trim();
  if (!ru && !uz) throw new Error('Напишите текст объявления');

  const children = (await getRows('Children')).filter((c) => !group || c.Group === group);

  // Один номер получает одно СМС, даже если у родителя несколько детей
  const seen = new Set();
  const jobs = [];
  let noPhone = 0;
  for (const c of children) {
    const phone = normalizePhone(c.ParentPhone);
    if (!phone) {
      noPhone++;
      continue;
    }
    if (seen.has(phone)) continue;
    seen.add(phone);

    const lang = pickLang(c.Lang);
    let text;
    if (lang === 'both') text = [ru, uz].filter(Boolean).join('\n');
    else if (lang === 'uz') text = uz || ru; // нет текста на нужном языке: шлём тот, что есть
    else text = ru || uz;
    jobs.push({ phone, text });
  }

  if (jobs.length === 0) throw new Error('Нет ни одного родителя с номером телефона');

  Object.assign(status, {
    running: true,
    total: jobs.length,
    sent: 0,
    failed: 0,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  });

  // В фоне: не ждём окончания. sendSms никогда не бросает ошибку.
  (async () => {
    for (const j of jobs) {
      if (await sendSms(j.phone, j.text)) status.sent++;
      else status.failed++;
    }
    status.running = false;
    status.finishedAt = new Date().toISOString();
  })();

  const perSms = (Number(process.env.SMS_DELAY_MS) || 3000) / 1000;
  return {
    recipients: jobs.length,
    noPhone,
    minutes: Math.max(1, Math.ceil((jobs.length * perSms) / 60)),
  };
}

module.exports = { sendAnnouncement, announceStatus, listGroups };
