const TelegramBot = require('node-telegram-bot-api');
const { getRows, appendRow } = require('./sheets');

// Листы, которые попадают в резервную копию (служебный Log не нужен)
const SHEETS = ['Children', 'Attendance', 'Payments', 'Users', 'Receipts'];
// Когда детей столько и больше, к бэкапу добавляется напоминание про переход на настоящую базу
const BIG_BASE = 300;

let sender = null;
function getSender() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return null;
  // Без polling: этот экземпляр только отправляет файлы и не мешает основному боту
  if (!sender) sender = new TelegramBot(token);
  return sender;
}

const tashkentNow = () => new Date(Date.now() + 5 * 3600000);
const todayStr = () => tashkentNow().toISOString().slice(0, 10);

async function buildBackup() {
  const data = {};
  for (const name of SHEETS) {
    data[name] = (await getRows(name)).map(({ _rowIndex, ...row }) => row);
  }
  return data;
}

// Отправляет файл-копию всем администраторам в Telegram (там он хранится постоянно)
async function sendBackupToAdmins() {
  const tg = getSender();
  if (!tg) throw new Error('TELEGRAM_BOT_TOKEN не задан');

  const admins = (await getRows('Users')).filter(u => u.Role === 'admin');
  if (admins.length === 0) throw new Error('Нет администраторов: никто не подключён к боту');

  const data = await buildBackup();
  const date = todayStr();
  const kids = data.Children.length;
  const buffer = Buffer.from(JSON.stringify(data, null, 2), 'utf8');

  let caption =
    `💾 Резервная копия базы за ${date}\n` +
    `Детей: ${kids}, отметок посещения: ${data.Attendance.length}, оплат: ${data.Payments.length}.\n` +
    `Сохраните файл. Если лист в таблице случайно удалят, данные можно вернуть.`;
  if (kids >= BIG_BASE) {
    caption += `\n\n⚠️ Детей уже ${kids}. Google Таблицы начинают тормозить и упираться в лимиты, пора подумать о переходе на настоящую базу данных.`;
  }

  let sent = 0;
  for (const admin of admins) {
    try {
      await tg.sendDocument(admin.ChatID, buffer, { caption }, { filename: `backup-${date}.json`, contentType: 'application/json' });
      sent++;
    } catch (e) {
      console.error(`[backup] не удалось отправить администратору ${admin.ChatID}:`, e.message);
    }
  }
  return { sent, kids };
}

// Раз в неделю: по понедельникам после 09:00 по Ташкенту, один раз (отметка хранится в листе Log)
async function runWeekly() {
  const now = tashkentNow();
  if (now.getUTCDay() !== 1 || now.getUTCHours() < 9) return;
  const key = `backup_${todayStr()}`;
  if ((await getRows('Log')).some(r => r.Key === key)) return;
  const result = await sendBackupToAdmins();
  if (result.sent > 0) await appendRow('Log', [key, new Date().toISOString()]);
}

function start() {
  const tick = () => runWeekly().catch(e => console.error('[backup]', e.message));
  setInterval(tick, 10 * 60000);
  // Если сервер перезапустился в понедельник, догоняем пропущенное
  setTimeout(tick, 2 * 60000);
}

// Адрес для ручной проверки: откройте /backup-now в браузере после входа
function register(app) {
  app.get('/backup-now', async (req, res) => {
    try {
      const r = await sendBackupToAdmins();
      res.type('text').send(r.sent > 0
        ? `Готово: копия отправлена администраторам в Telegram (${r.sent}). Детей в базе: ${r.kids}.`
        : 'Не отправлено: Telegram не принял файл. Смотрите логи на Render.');
    } catch (e) {
      res.status(500).type('text').send('Ошибка: ' + e.message);
    }
  });
}

module.exports = { start, register, sendBackupToAdmins };
