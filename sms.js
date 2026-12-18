// sms.js — отправка СМС родителям через SMS Gate (Android SMS Gateway, облачный режим).
// Нужны переменные окружения на Render: SMSGATE_USER и SMSGATE_PASS
// (логин и пароль из раздела Cloud Server в приложении на телефоне).
// Требуется Node.js 18+ (встроенный fetch).

try { require('dotenv').config(); } catch (_) { /* dotenv не обязателен, если переменные заданы на хостинге */ }

const API_URL = process.env.SMSGATE_URL || 'https://api.sms-gate.app/3rdparty/v1/message';
// Пауза между СМС, чтобы оператор не заподозрил спам и не заблокировал SIM
const DELAY_MS = Number(process.env.SMS_DELAY_MS) || 3000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// "90 123 45 67", "+998901234567", "998901234567" -> "+998901234567"
function normalizePhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.length === 9) d = '998' + d;
  if (d.length === 12 && d.startsWith('998')) return '+' + d;
  return null;
}

// Эмодзи убираем: с ними СМС считается «длинным» и режется на более короткие части
function toSmsText(text) {
  return String(text)
    .replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\uFE0F\u200D]/gu, '')
    .replace(/[\u02BB\u02BC\u2018\u2019\u0060\u00B4]/g, "'") // oʻ, gʻ, ’ -> обычный апостроф
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

// Все отправки идут по одной, друг за другом
let queue = Promise.resolve();

function sendSms(phone, text) {
  const to = normalizePhone(phone);
  if (!to) {
    console.warn(`[sms] неверный номер: "${phone}"`);
    return Promise.resolve(false);
  }
  const user = process.env.SMSGATE_USER;
  const pass = process.env.SMSGATE_PASS;
  if (!user || !pass) {
    console.warn('[sms] SMSGATE_USER / SMSGATE_PASS не заданы, СМС не отправлено');
    return Promise.resolve(false);
  }

  const job = queue.then(async () => {
    try {
      const res = await fetch(API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64'),
        },
        body: JSON.stringify({
          textMessage: { text: toSmsText(text) },
          phoneNumbers: [to],
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        console.error(`[sms] ${to}: HTTP ${res.status}`, (await res.text()).slice(0, 200));
        return false;
      }
      return true;
    } catch (e) {
      console.error(`[sms] ${to}:`, e.message);
      return false;
    } finally {
      await sleep(DELAY_MS);
    }
  });
  queue = job; // job никогда не падает с ошибкой, очередь не ломается
  return job;
}

module.exports = { sendSms, normalizePhone, toSmsText };
