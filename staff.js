// staff.js — сотрудники: перекличка, удержания из зарплаты, уведомления и объявления.
//
// Листы Google Таблицы (создаются сами при запуске):
//   Staff           — ID, FullName, Position, Group, Phone, ChatID, MonthlySalary, Lang
//   StaffAttendance — Date, StaffID, FullName, Status (present / late / absent), MarkedBy, Timestamp
//   Salary          — Month, StaffID, FullName, BaseSalary, AbsentDays, LateCount, Deduction, NetSalary, UpdatedAt
//
// Правила удержаний (меняются переменными окружения на Render):
//   WORKING_DAYS          рабочих дней в месяце, по умолчанию 26. Дневная ставка = оклад / WORKING_DAYS
//   LATE_PENALTY_PERCENT  сколько % дневной ставки удерживать за одно опоздание, по умолчанию 0 (только предупреждение)
// Каждый день «не пришёл» не оплачивается: из зарплаты вычитается одна дневная ставка.
//
// Уведомления идут в Telegram (если сотрудник привязан к боту), иначе СМС на его номер.
// Подключается из manage.js:  require('./staff').register(app)  и из bot.js.

const { getRows, appendRow, updateRow, deleteRow } = require('./sheets');
const { sendSms } = require('./sms');
const { renderFor } = require('./templates');

const WORKING_DAYS = Number(process.env.WORKING_DAYS) || 26;
const LATE_PENALTY_PERCENT = Math.min(100, Math.max(0, Number(process.env.LATE_PENALTY_PERCENT) || 0));
const NOTIFY_DELAY_MS = 60000; // уведомление уходит через минуту: можно исправить ошибочную отметку

const num = (v) => Number(String(v == null ? '' : v).replace(/[^\d.]/g, '')) || 0;
const money = (n) => String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
const todayStr = () => new Date(Date.now() + 5 * 3600000).toISOString().slice(0, 10);
const monthOf = (v) => String(v || '').trim().slice(0, 7);
// У воспитателя может быть несколько групп: «Старшая; Средняя»
const splitGroups = (v) => String(v || '').split(/[;,|]/).map((s) => s.trim()).filter(Boolean);

/* ───────────── Отправка сотруднику ───────────── */

let sender = null; // bot.js подключает отправку в Telegram
const setSender = (fn) => { sender = fn; };

async function deliver(person, text) {
  if (sender) return sender(person, text);
  return person.Phone ? sendSms(person.Phone, text) : false;
}

/* ───────────── Очередь записи в таблицу ───────────── */

let lock = Promise.resolve();
function serial(fn) {
  const run = lock.then(fn);
  lock = run.catch(() => {});
  return run;
}

/* ───────────── Зарплата ───────────── */

function calc(staff, month, attendance) {
  const base = num(staff.MonthlySalary);
  const mine = attendance.filter((a) => a.StaffID === staff.ID && monthOf(a.Date) === month);
  const absent = mine.filter((a) => a.Status === 'absent').length;
  const late = mine.filter((a) => a.Status === 'late').length;
  const dayRate = Math.round(base / WORKING_DAYS);
  const lateCut = Math.round((dayRate * LATE_PENALTY_PERCENT) / 100) * late;
  const deduction = Math.min(base, dayRate * absent + lateCut);
  return { base, absent, late, dayRate, deduction, net: base - deduction };
}

// Обновляет лист Salary (внутри очереди)
async function syncSalary(month, staffIds = null) {
  const [staffRows, att, salary] = await Promise.all([getRows('Staff'), getRows('StaffAttendance'), getRows('Salary')]);
  for (const s of staffRows.filter((r) => !staffIds || staffIds.includes(r.ID))) {
    const c = calc(s, month, att);
    const row = [month, s.ID, s.FullName, c.base, c.absent, c.late, c.deduction, c.net, new Date().toISOString()];
    const ex = salary.find((r) => r.StaffID === s.ID && monthOf(r.Month) === month);
    if (ex) await updateRow('Salary', ex._rowIndex, row);
    else await appendRow('Salary', row);
  }
}

/* ───────────── Перекличка сотрудников ───────────── */

const pending = new Map();
const notified = new Set();

function cancelNotify(staffId) {
  clearTimeout(pending.get(staffId));
  pending.delete(staffId);
}

function scheduleNotify(staffId, date) {
  cancelNotify(staffId);
  pending.set(staffId, setTimeout(() => {
    pending.delete(staffId);
    notifyStatus(staffId, date).catch((e) => console.error('[staff-notify]', e.message));
  }, NOTIFY_DELAY_MS));
}

// status: present, late, absent или none (снять отметку)
function setAttendance({ staffId, date, status, by }) {
  return serial(async () => {
    date = date || todayStr();
    if (!['present', 'late', 'absent', 'none'].includes(status)) throw new Error('Статус: present, late, absent или none');
    const staff = (await getRows('Staff')).find((r) => r.ID === staffId);
    if (!staff) throw new Error('Сотрудник не найден');

    const att = await getRows('StaffAttendance');
    const ex = att.find((a) => a.Date === date && a.StaffID === staffId);
    if (ex && ex.Status === status) return { changed: false };
    if (!ex && status === 'none') return { changed: false };

    if (status === 'none') {
      await deleteRow('StaffAttendance', ex._rowIndex);
    } else {
      const row = [date, staff.ID, staff.FullName, status, by || '', new Date().toISOString()];
      if (ex) await updateRow('StaffAttendance', ex._rowIndex, row);
      else await appendRow('StaffAttendance', row);
    }
    await syncSalary(monthOf(date), [staff.ID]);

    // Отметка изменилась: прежние уведомления по этому дню недействительны
    for (const st of ['late', 'absent']) notified.delete(`${date}|${staff.ID}|${st}`);
    if (date === todayStr() && (status === 'late' || status === 'absent')) scheduleNotify(staff.ID, date);
    else cancelNotify(staff.ID);
    return { changed: true };
  });
}

// Сообщение «опоздали» или «не пришли» с предупреждением об удержании
async function notifyStatus(staffId, date = todayStr()) {
  const staff = (await getRows('Staff')).find((r) => r.ID === staffId);
  if (!staff) return 'missing';
  const att = await getRows('StaffAttendance');
  const rec = att.find((a) => a.Date === date && a.StaffID === staffId);
  if (!rec || (rec.Status !== 'late' && rec.Status !== 'absent')) return 'skip';
  if (!staff.ChatID && !staff.Phone) return 'noContact';

  const key = `${date}|${staffId}|${rec.Status}`;
  if (notified.has(key)) return 'already';

  const month = monthOf(date);
  const c = calc(staff, month, att);
  const text = await renderFor(staff, rec.Status === 'late' ? 'staff_late' : 'staff_absent', {
    date,
    month,
    amount: money(c.dayRate),
    deduction: money(c.deduction),
    net: money(c.net),
    lateCount: c.late,
    absentDays: c.absent,
  });
  if (await deliver(staff, text)) {
    notified.add(key);
    return 'sent';
  }
  return 'failed';
}

// Уведомить всех опоздавших и отсутствующих за день (кнопка на сайте и в боте)
async function notifyAll(date = todayStr()) {
  const att = (await getRows('StaffAttendance')).filter((a) => a.Date === date && (a.Status === 'late' || a.Status === 'absent'));
  const r = { total: att.length, sent: 0, already: 0, noContact: 0, failed: 0 };
  for (const a of att) {
    cancelNotify(a.StaffID);
    const res = await notifyStatus(a.StaffID, date);
    if (res === 'sent') r.sent++;
    else if (res === 'already') r.already++;
    else if (res === 'noContact') r.noContact++;
    else r.failed++;
  }
  return r;
}

/* ───────────── Списки и отчёты ───────────── */

async function listStaff(date = todayStr(), month = monthOf(date)) {
  const [staffRows, att] = await Promise.all([getRows('Staff'), getRows('StaffAttendance')]);
  return staffRows.map((s) => {
    const rec = att.find((a) => a.Date === date && a.StaffID === s.ID);
    return { ...s, status: rec ? rec.Status : 'none', linked: !!s.ChatID, ...calc(s, month, att) };
  });
}

async function salaryReport(month) {
  const list = await listStaff(todayStr(), month);
  if (!list.length) return 'Список сотрудников пуст.';
  const lines = [`💰 Зарплата за ${month}`, `Пропущенный день не оплачивается: оклад / ${WORKING_DAYS}.`, ''];
  let base = 0;
  let cut = 0;
  for (const s of list) {
    base += s.base;
    cut += s.deduction;
    lines.push(`${s.FullName}: ${money(s.base)} − ${money(s.deduction)} = ${money(s.net)} (пропусков ${s.absent}, опозданий ${s.late})`);
  }
  lines.push('', `Итого: оклады ${money(base)}, удержано ${money(cut)}, к выплате ${money(base - cut)}`);
  return lines.join('\n');
}

// Объявление сотрудникам (всем или одной группе)
async function announce({ text, group = '' }) {
  text = String(text || '').trim();
  if (!text) throw new Error('Введите текст объявления');
  const rows = (await getRows('Staff')).filter((s) => !group || splitGroups(s.Group).includes(group));
  const r = { total: rows.length, sent: 0, noContact: 0, failed: 0 };
  for (const s of rows) {
    if (!s.ChatID && !s.Phone) { r.noContact++; continue; }
    if (await deliver(s, `📣 Объявление\n${text}`)) r.sent++;
    else r.failed++;
  }
  return r;
}

/* ───────────── Карточки сотрудников ───────────── */

const COLS = ['ID', 'FullName', 'Position', 'Group', 'Phone', 'ChatID', 'MonthlySalary', 'Lang'];

function addStaff(f) {
  return serial(async () => {
    const fullName = String(f.fullName || '').trim();
    if (!fullName) throw new Error('Укажите ФИО сотрудника');
    const rows = await getRows('Staff');
    const max = rows.reduce((m, r) => Math.max(m, Number(String(r.ID).replace(/\D/g, '')) || 1000), 1000);
    const id = `ST-${max + 1}`;
    await appendRow('Staff', [
      id, fullName, String(f.position || '').trim(), String(f.group || '').trim(),
      String(f.phone || '').trim(), '', num(f.salary), String(f.lang || '').trim().toLowerCase(),
    ]);
    await syncSalary(monthOf(todayStr()), [id]);
    return { id };
  });
}

function updateStaff(id, f) {
  return serial(async () => {
    const rows = await getRows('Staff');
    const s = rows.find((r) => r.ID === id);
    if (!s) throw new Error('Сотрудник не найден');
    const cols = Object.keys(s).filter((k) => k !== '_rowIndex');
    const next = { ...s };
    if (f.fullName != null && String(f.fullName).trim()) next.FullName = String(f.fullName).trim();
    if (f.position != null) next.Position = String(f.position).trim();
    if (f.group != null) next.Group = String(f.group).trim();
    if (f.phone != null) next.Phone = String(f.phone).trim();
    if (f.salary != null && f.salary !== '') next.MonthlySalary = num(f.salary);
    if (f.lang != null) next.Lang = String(f.lang).trim().toLowerCase();

    if (f.chatId != null) {
      const chat = String(f.chatId).trim();
      next.ChatID = chat;
      if (chat) {
        // Один Telegram-аккаунт привязан только к одному сотруднику
        for (const o of rows.filter((r) => r.ID !== id && r.ChatID === chat)) {
          await updateRow('Staff', o._rowIndex, cols.map((k) => (k === 'ChatID' ? '' : o[k] == null ? '' : o[k])));
        }
      }
    }
    await updateRow('Staff', s._rowIndex, cols.map((k) => (next[k] == null ? '' : next[k])));
    if (next.ChatID && next.Group) await setUserGroup(next.ChatID, next.Group);
    await syncSalary(monthOf(todayStr()), [id]);
    return {};
  });
}

function removeStaff(id) {
  return serial(async () => {
    const s = (await getRows('Staff')).find((r) => r.ID === id);
    if (!s) throw new Error('Сотрудник не найден');
    cancelNotify(id);
    await deleteRow('Staff', s._rowIndex);
    return {};
  });
}

/* ───────────── Воспитатели и группы ───────────── */

async function setUserGroup(chatId, group) {
  const u = (await getRows('Users')).find((r) => r.ChatID === String(chatId));
  if (u) await updateRow('Users', u._rowIndex, [u.ChatID, u.Name, u.Role, group, u.Username]);
  return !!u;
}

// Назначить воспитателю группу (и в Users, и в его карточке сотрудника)
function assignGroup(chatId, group) {
  return serial(async () => {
    chatId = String(chatId);
    if (!(await setUserGroup(chatId, group))) throw new Error('Пользователь не найден');
    const rows = await getRows('Staff');
    const s = rows.find((r) => r.ChatID === chatId);
    if (s) {
      const cols = Object.keys(s).filter((k) => k !== '_rowIndex');
      await updateRow('Staff', s._rowIndex, cols.map((k) => (k === 'Group' ? group : s[k] == null ? '' : s[k])));
    }
    return {};
  });
}

// Привязать Telegram воспитателя к карточке сотрудника
async function linkChat(staffId, chatId) {
  await updateStaff(staffId, { chatId });
  return (await getRows('Staff')).find((r) => r.ID === staffId);
}

async function unlinkedStaff() {
  return (await getRows('Staff')).filter((s) => !s.ChatID);
}

// Карточка сотрудника по Telegram: нужна для ограничения групп
async function staffByChat(chatId) {
  return (await getRows('Staff')).find((r) => r.ChatID === String(chatId)) || null;
}

/* ───────────── Маршруты сайта ───────────── */

function register(app) {
  const wrap = (fn) => async (req, res) => {
    try {
      res.json({ success: true, ...(await fn(req)) });
    } catch (e) {
      console.error('[staff]', e);
      res.status(400).json({ error: e.message });
    }
  };

  app.get('/api/staff', wrap(async (req) => {
    const date = req.query.date || todayStr();
    const month = req.query.month || monthOf(date);
    const [staff, users, children] = await Promise.all([listStaff(date, month), getRows('Users'), getRows('Children')]);
    return {
      date,
      month,
      staff,
      teachers: users.filter((u) => u.Role === 'teacher').map((u) => ({ ChatID: u.ChatID, Name: u.Name, Group: u.Group })),
      groups: [...new Set(children.map((c) => c.Group).filter(Boolean))],
      settings: { workingDays: WORKING_DAYS, latePercent: LATE_PENALTY_PERCENT },
    };
  }));

  app.post('/api/staff', wrap(async (req) => addStaff(req.body || {})));
  app.post('/api/staff/update', wrap(async (req) => updateStaff((req.body || {}).id, req.body || {})));
  app.post('/api/staff/delete', wrap(async (req) => removeStaff((req.body || {}).id)));
  app.post('/api/staff/attendance', wrap(async (req) => {
    const b = req.body || {};
    return setAttendance({ staffId: b.staffId, date: b.date, status: b.status, by: b.by || 'Сайт' });
  }));
  app.post('/api/staff/notify', wrap(async (req) => notifyAll((req.body || {}).date || todayStr())));
  app.post('/api/staff/announce', wrap(async (req) => announce(req.body || {})));
}

module.exports = {
  register,
  setSender,
  setAttendance,
  notifyAll,
  notifyStatus,
  listStaff,
  listStaffToday: (date) => listStaff(date, monthOf(date)),
  salaryReport,
  announce,
  assignGroup,
  linkChat,
  unlinkedStaff,
  staffByChat,
  splitGroups,
  money,
  COLS,
};
