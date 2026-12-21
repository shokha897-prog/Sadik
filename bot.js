const TelegramBot = require('node-telegram-bot-api');
const { getRows, appendRow, updateRow } = require('./sheets');
const { sendSms } = require('./sms');
const { renderFor } = require('./templates');
const staff = require('./staff');

let bot = null;
let schedulerStarted = false;
const userStates = new Map();
// Какие уведомления о посещаемости уже ушли (чтобы повторное нажатие «Отправить» не дублировало).
// Сбрасывается при перезапуске сервера.
const notifiedAttendance = new Set();

function getTodayStr() {
  const now = new Date();
  const offset = 5 * 60; // Asia/Tashkent UTC+5
  const local = new Date(now.getTime() + offset * 60000);
  return local.toISOString().split('T')[0];
}

function getCurrentMonthStr() {
  return getTodayStr().slice(0, 7); // YYYY-MM
}

const nameOf = (u) => [u.first_name, u.last_name].filter(Boolean).join(' ');

async function getStaff() {
  const users = await getRows('Users');
  return users.filter(u => u.Role === 'admin' || u.Role === 'teacher');
}

async function getAdmins() {
  const users = await getRows('Users');
  return users.filter(u => u.Role === 'admin');
}

async function isAdmin(chatId) {
  const admins = await getAdmins();
  return admins.some(u => u.ChatID === String(chatId));
}

// Сообщение всем администраторам в Telegram (кроме того, кто сам совершил действие)
async function notifyAdmins(text, exceptChatId = null) {
  if (!bot) return;
  const admins = await getAdmins();
  for (const a of admins) {
    if (exceptChatId && a.ChatID === String(exceptChatId)) continue;
    await bot.sendMessage(a.ChatID, text).catch(e => console.error(`[admin-notify] ${a.ChatID}:`, e.message));
  }
}

async function isStaff(chatId) {
  const staff = await getStaff();
  return staff.some(u => u.ChatID === String(chatId));
}

/* ───────────────────────── Отправка родителям (СМС) ───────────────────────── */

// Отправка родителю по СМС: не роняет основной поток, пишет причину в лог
async function safeSendToParent(child, text) {
  if (!child.ParentPhone) {
    console.warn(`[notify] ${child.FullName}: нет номера родителя (ParentPhone)`);
    return false;
  }
  return sendSms(child.ParentPhone, text);
}

// Сообщение сотруднику: строго в Telegram (без СМС)
async function sendToStaff(person, text) {
  if (bot && person.ChatID) {
    try {
      await bot.sendMessage(person.ChatID, text);
      return true;
    } catch (e) {
      console.error(`[staff-notify] ${person.FullName}:`, e.message);
    }
  }
  return false;
}
staff.setSender(sendToStaff);

// Какие группы доступны пользователю: администратору все (null), воспитателю только свои
async function allowedGroupsFor(chatId) {
  const u = (await getRows('Users')).find(x => x.ChatID === String(chatId));
  if (!u) return [];
  if (u.Role === 'admin') return null;
  if (u.Role !== 'teacher') return [];
  const linked = await staff.staffByChat(chatId).catch(() => null);
  return staff.splitGroups(u.Group || (linked && linked.Group));
}

async function canAccessGroup(chatId, group) {
  const allowed = await allowedGroupsFor(chatId);
  return allowed === null || allowed.includes(group);
}

async function getGroupList() {
  return [...new Set((await getRows('Children')).map(c => c.Group).filter(Boolean))];
}

// Подтверждение родителю, когда оплата отмечена
async function notifyParentPayment(child, month = getCurrentMonthStr()) {
  return safeSendToParent(child, await renderFor(child, 'payment_received', { month }));
}

/**
 * Отправляет СМС родителям детей, которых сегодня нет («не пришёл»).
 * Пришедшие и дети без отметки пропускаются. group не указан — рассылка по всем группам.
 */
async function sendAttendanceNotifications({ childId = null, group = null, date = getTodayStr(), by = null, exceptChatId = null } = {}) {
  const children = (await getRows('Children')).filter(c => (!group || c.Group === group) && (!childId || c.ID === childId));
  const attendance = (await getRows('Attendance')).filter(a => a.Date === date);
  const payments = await getRows('Payments');
  const month = date.slice(0, 7);

  const result = { total: children.length, sent: 0, already: 0, notLinked: 0, failed: 0, unmarked: 0, present: 0 };

  for (const child of children) {
    const rec = attendance.find(a => a.ChildID === child.ID);
    if (!rec || (rec.Status !== 'present' && rec.Status !== 'absent')) {
      result.unmarked++;
      continue;
    }
    // Родителям детей, которые пришли, СМС не отправляем: уведомляем только об отсутствии
    if (rec.Status === 'present') {
      result.present++;
      continue;
    }
    if (!child.ParentPhone) {
      result.notLinked++; // нет номера телефона
      continue;
    }
    const key = `${date}|${child.ID}|${rec.Status}`;
    if (notifiedAttendance.has(key)) {
      result.already++;
      continue;
    }

    let text;
    if (rec.Status === 'present') {
      text = await renderFor(child, 'attendance_present', { date });
      const paid = payments.some(p => p.Month === month && p.ChildID === child.ID && p.Status === 'paid');
      if (!paid) text += '\n' + await renderFor(child, 'payment_due_note', { month });
    } else {
      text = await renderFor(child, 'attendance_absent', { date });
    }

    if (await safeSendToParent(child, text)) {
      notifiedAttendance.add(key);
      // Если статус потом сменят, уведомление можно будет отправить заново
      notifiedAttendance.delete(`${date}|${child.ID}|${rec.Status === 'present' ? 'absent' : 'present'}`);
      result.sent++;
    } else {
      result.failed++;
    }
  }

  if (by && result.sent > 0) {
    await notifyAdmins(
      `📨 ${by} отправил СМС родителям отсутствующих${group ? ` (группа ${group}, ${date})` : ` (${date})`}.\n` +
      `Отправлено родителям: ${result.sent}` +
      (result.notLinked ? `, без номера: ${result.notLinked}` : '') +
      (result.failed ? `, ошибок: ${result.failed}` : ''),
      exceptChatId
    ).catch(() => {});
  }
  return result;
}

// Автоотправка через минуту после последней отметки (чтобы успеть исправить ошибку)
const pending = new Map();
function scheduleNotify(childId, date) {
  if (date !== getTodayStr()) return;
  clearTimeout(pending.get(childId));
  pending.set(childId, setTimeout(() => {
    pending.delete(childId);
    sendAttendanceNotifications({ childId, date }).catch(e => console.error('[auto-notify]', e.message));
  }, 60000));
}

// Выполнить задачу только один раз (ключ хранится в таблице и переживает перезапуск)
async function once(key, job) {
  if ((await getRows('Log')).some(r => r.Key === key)) return;
  await appendRow('Log', [key, new Date().toISOString()]);
  await job();
}

async function runSchedule() {
  const now = new Date(Date.now() + 5 * 3600000);
  const day = now.getUTCDate(), hour = now.getUTCHours();
  const date = getTodayStr(), month = getCurrentMonthStr();
  // 5-го и 10-го в 10:00–20:00: СМС-напоминание должникам (текст из шаблона payment_reminder)
  // Авторассылка должникам отключена — отправка только по кнопке
  // if ((day === 5 || day === 10) && hour >= 10 && hour < 20) {
  //   await once(`remind_${date}`, () => broadcastToDebtors({ month }));
  // }
  // Вечерний отчёт администратору в Telegram (18:00, кроме воскресенья)
  if (hour >= 18 && now.getUTCDay() !== 0) {
    await once(`report_${date}`, async () => {
      const present = (await getRows('Attendance')).filter(a => a.Date === date && a.Status === 'present').length;
      const total = (await getRows('Children')).length;
      const paid = (await getRows('Payments')).filter(p => p.Month === month && p.Status === 'paid');
      const sum = paid.reduce((s, p) => s + (Number(String(p.Amount).replace(/\s/g, '')) || 0), 0);
      const debtors = (await getUnpaidChildren(month)).length;
      await notifyAdmins(`📊 Отчёт за ${date}\nПришли: ${present} из ${total}\nДолжников за ${month}: ${debtors}\nСобрано: ${sum}`);
    });
  }
}

function attendanceSummaryText(group, r) {
  const lines = [`📨 СМС родителям отсутствующих детей${group ? ` (группа ${group})` : ''}`];
  lines.push(`Отправлено родителям: ${r.sent}`);
  if (r.already) lines.push(`Уже отправлялись раньше: ${r.already}`);
  if (r.notLinked) lines.push(`Нет номера телефона родителя: ${r.notLinked}`);
  if (r.failed) lines.push(`Не удалось отправить: ${r.failed}`);
  if (r.unmarked) lines.push(`Без отметки (пропущены): ${r.unmarked}`);
  return lines.join('\n');
}

/* ───────────────────────── Оплата и чеки ───────────────────────── */

// Поставить/снять отметку оплаты. amount не указан — берётся ранее сохранённая сумма или месячный взнос.
async function setPayment(child, month, status, amount, markedBy) {
  const payments = await getRows('Payments');
  const existing = payments.find(p => p.Month === month && p.ChildID === child.ID);
  const hasAmount = amount !== undefined && amount !== null && amount !== '';
  const amt = hasAmount ? amount : ((existing && existing.Amount) || child.MonthlyFee || '');
  const row = [month, child.ID, child.FullName, child.Group, status, amt, markedBy, status === 'paid' ? new Date().toISOString() : ''];
  if (existing) {
    await updateRow('Payments', existing._rowIndex, row);
  } else {
    await appendRow('Payments', row);
  }
  return { changed: !existing || existing.Status !== status };
}

// Подтверждение или отклонение чека (с сайта); родитель получает СМС
async function reviewReceipt(id, approve, reviewer) {
  const receipts = await getRows('Receipts');
  const r = receipts.find(x => x.ID === id);
  if (!r) return { error: 'Чек не найден.' };
  if (r.Status !== 'pending') {
    return { error: `Чек уже обработан (${r.Status === 'approved' ? 'подтверждён' : 'отклонён'}).` };
  }
  const children = await getRows('Children');
  const child = children.find(c => c.ID === r.ChildID);
  if (!child) return { error: 'Ребёнок не найден в списке.' };

  const status = approve ? 'approved' : 'rejected';
  await updateRow('Receipts', r._rowIndex, [
    r.ID, r.Date, r.Month, r.ChildID, r.FullName, r.Group, r.ParentChatId, r.FileId, r.FileType,
    status, reviewer, new Date().toISOString()
  ]);

  if (approve) {
    await setPayment(child, r.Month, 'paid', null, reviewer);
    // Отключено: await safeSendToParent(child, await renderFor(child, 'payment_received', { month: r.Month }));
  } else {
    await safeSendToParent(child, await renderFor(child, 'receipt_rejected', { month: r.Month }));
  }
  return { receipt: r, status };
}

async function getFileLink(fileId) {
  if (!bot) throw new Error('Telegram бот не запущен');
  return bot.getFileLink(fileId);
}

/* ───────────────────────── Меню сотрудников ───────────────────────── */

async function sendStaffMenu(chatId, user) {
  await bot.sendMessage(chatId,
    `👋 Добро пожаловать, ${user.Name}!\n${user.Role === 'admin' ? 'Панель администратора:' : 'Панель воспитателя:'}`,
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: '📋 Перекличка детей на сегодня', callback_data: 'menu_attendance' }],
          [{ text: '💳 Отметить оплату за месяц', callback_data: 'menu_payments' }],
          [{ text: '📢 Напомнить не оплатившим (СМС)', callback_data: 'menu_remind_debtors' }],
          ...(user.Role === 'admin' ? [
            [{ text: '👥 Перекличка сотрудников', callback_data: 'menu_staff' }],
            [{ text: '📣 Объявление сотрудникам', callback_data: 'menu_staff_announce' }],
            [{ text: '👩‍🏫 Воспитатели и группы', callback_data: 'menu_teachers' }]
          ] : [])
        ]
      }
    }
  );
}

async function sendRoleChoice(chatId, fullName) {
  await bot.sendMessage(chatId,
    `👋 Здравствуйте, ${fullName}!\nЭтот бот предназначен для сотрудников детского сада.\n\nВыберите, как вы хотите войти:`,
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: '🔗 Я сотрудник — найти себя в списке', callback_data: 'staff_self_list' }],
          [{ text: '👩‍🏫 Я воспитатель (запрос админу)', callback_data: 'role_teacher_req' }],
          [{ text: '🛡 Я администратор', callback_data: 'role_admin_req' }]
        ]
      }
    }
  );
}

/* ───────────────────────── Бот ───────────────────────── */

function initBot() {
  // Расписание (напоминания, отчёт) работает и без Telegram-бота: СМС от него не зависят
  if (!schedulerStarted) {
    schedulerStarted = true;
    setInterval(() => runSchedule().catch(e => console.error('[schedule]', e.message)), 10 * 60000);
  }

  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    console.warn('TELEGRAM_BOT_TOKEN not provided, skipping bot init.');
    return null;
  }

  bot = new TelegramBot(token, { polling: true });
  bot.on('polling_error', (e) => console.error('Telegram polling error:', e.message));

  bot.onText(/\/start/, async (msg) => {
    const chatId = String(msg.chat.id);
    userStates.delete(chatId);
    try {
      const fullName = nameOf(msg.from) || 'Пользователь';
      const username = msg.from.username || '';

      const users = await getRows('Users');
      let user = users.find(u => u.ChatID === chatId);

      if (!user) {
        // Первый вошедший автоматически становится Admin, остальные ждут выбора роли
        const role = users.length === 0 ? 'admin' : 'pending';
        await appendRow('Users', [chatId, fullName, role, '', username]);
        user = { ChatID: chatId, Name: fullName, Role: role, Group: '' };
      }

      if (user.Role === 'admin' || user.Role === 'teacher') return sendStaffMenu(chatId, user);
      if (user.Role === 'parent') {
        return bot.sendMessage(chatId, 'Уведомления для родителей приходят по СМС. Этот бот предназначен только для сотрудников.');
      }
      return sendRoleChoice(chatId, fullName);
    } catch (err) {
      console.error('/start error:', err);
      bot.sendMessage(chatId, `⚠️ Ошибка: ${err.message}`).catch(() => {});
    }
  });

  bot.on('callback_query', async (query) => {
    const chatId = String(query.message.chat.id);
    const data = query.data;
    await bot.answerCallbackQuery(query.id).catch(() => {});

    try {
      // 0. Самостоятельная привязка сотрудника: выбор себя и своей группы
      if (data === 'staff_self_list') {
        const free = await staff.unlinkedStaff();
        if (!free.length) {
          return bot.sendMessage(chatId, 'Все сотрудники из списка уже привязаны. Обратитесь к администратору.');
        }
        const buttons = free.map(s => [{
          text: `👤 ${s.FullName}${s.Position ? ` (${s.Position})` : ''}`,
          callback_data: `self_link_${s.ID}`
        }]);
        return bot.sendMessage(chatId, 'Выберите себя из списка сотрудников:', {
          reply_markup: { inline_keyboard: buttons }
        });
      }

      if (data.startsWith('self_link_')) {
        const staffId = data.slice('self_link_'.length);
        const s = await staff.linkChat(staffId, chatId);
        if (!s) return bot.sendMessage(chatId, 'Не удалось найти запись. Попробуйте снова.');

        // Спрашиваем группу даже если она уже указана в таблице Staff
        const groups = await getGroupList();
        const buttons = groups.map((g, i) => [{ text: `📋 ${g}`, callback_data: `self_grp_${i}` }]);
        buttons.push([{ text: '👤 Я не воспитатель (другая должность)', callback_data: 'self_grp_none' }]);

        const currentNote = s.Group ? `\n(В таблице сейчас указана группа: ${s.Group})` : '';
        await bot.sendMessage(chatId,
          `✅ Вы выбрали: ${s.FullName}${s.Position ? ` (${s.Position})` : ''}${currentNote}\n\n` +
          `Теперь выберите вашу группу:`,
          { reply_markup: { inline_keyboard: buttons } }
        );
        return;
      }

      if (data.startsWith('self_grp_')) {
        const raw = data.slice('self_grp_'.length);
        const linked = await staff.staffByChat(chatId).catch(() => null);
        const staffName = linked ? linked.FullName : (nameOf(query.from) || 'Сотрудник');

        if (raw === 'none') {
          await notifyAdmins(
            `🔗 Сотрудник привязал Telegram: ${staffName}` +
            (linked && linked.Position ? ` (${linked.Position})` : '') +
            ' — без группы'
          ).catch(() => {});
          return bot.sendMessage(chatId,
            `✅ Готово, ${staffName}!\nТеперь уведомления о посещаемости, опозданиях и зарплате будут приходить сюда.`
          );
        }

        const group = (await getGroupList())[Number(raw)];
        if (!group) return bot.sendMessage(chatId, 'Группа не найдена. Попробуйте снова.');

        const users = await getRows('Users');
        const user = users.find(u => u.ChatID === chatId);
        if (user) {
          await updateRow('Users', user._rowIndex, [user.ChatID, user.Name, 'teacher', group, user.Username || '']);
        }
        await staff.assignGroup(chatId, group);

        await notifyAdmins(
          `🔗 Сотрудник привязал Telegram: ${staffName}` +
          (linked && linked.Position ? ` (${linked.Position})` : '') +
          `, группа: «${group}»`
        ).catch(() => {});

        await bot.sendMessage(chatId,
          `✅ Готово, ${staffName}!\nВаша группа: «${group}».\nТеперь уведомления о вашей посещаемости, опозданиях и зарплате будут приходить сюда.`
        );
        return sendStaffMenu(chatId, { ChatID: chatId, Name: staffName, Role: 'teacher', Group: group });
      }

      // 1. Запрос роли воспитателя
      if (data === 'role_teacher_req') {
        const users = await getRows('Users');
        const admins = users.filter(u => u.Role === 'admin');
        const requesterName = nameOf(query.from);
        for (const adm of admins) {
          await bot.sendMessage(adm.ChatID,
            `👩‍🏫 Пользователь ${requesterName} запрашивает доступ воспитателя.`,
            {
              reply_markup: {
                inline_keyboard: [[
                  { text: '✅ Назначить воспитателем', callback_data: `approve_teacher_${chatId}` }
                ]]
              }
            }
          ).catch(() => {});
        }
        return bot.sendMessage(chatId, '⏳ Запрос отправлен администратору. Как только он подтвердит, вам откроется меню воспитателя.');
      }

      if (data === 'role_admin_req') {
        const admins = await getAdmins();
        const requesterName = nameOf(query.from);
        for (const adm of admins) {
          await bot.sendMessage(adm.ChatID,
            `🛡 Пользователь ${requesterName} запрашивает доступ администратора (отчёты и управление).`,
            { reply_markup: { inline_keyboard: [[{ text: '✅ Назначить администратором', callback_data: `approve_admin_${chatId}` }]] } }
          ).catch(() => {});
        }
        return bot.sendMessage(chatId, '⏳ Запрос отправлен действующему администратору. Как только он подтвердит, вам откроется меню администратора.');
      }

      if (data.startsWith('approve_admin_')) {
        const users = await getRows('Users');
        const me = users.find(u => u.ChatID === chatId);
        if (!me || me.Role !== 'admin') return; // назначать администраторов может только администратор
        const targetChatId = data.replace('approve_admin_', '');
        const targetUser = users.find(u => u.ChatID === targetChatId);
        if (targetUser) {
          await updateRow('Users', targetUser._rowIndex, [targetUser.ChatID, targetUser.Name, 'admin', targetUser.Group, targetUser.Username]);
          await bot.sendMessage(targetChatId, '✅ Вам выдан доступ администратора! Нажмите /start для открытия меню.');
          await bot.sendMessage(chatId, `✅ ${targetUser.Name} назначен(а) администратором.`);
        }
        return;
      }

      if (data.startsWith('approve_teacher_')) {
        const users = await getRows('Users');
        const me = users.find(u => u.ChatID === chatId);
        if (!me || me.Role !== 'admin') return; // подтверждать может только администратор
        const targetChatId = data.replace('approve_teacher_', '');
        const targetUser = users.find(u => u.ChatID === targetChatId);
        if (targetUser) {
          await updateRow('Users', targetUser._rowIndex, [targetUser.ChatID, targetUser.Name, 'teacher', targetUser.Group, targetUser.Username]);
          await bot.sendMessage(targetChatId, '✅ Вам выдан доступ воспитателя! Нажмите /start для открытия меню.');
          await bot.sendMessage(chatId, `✅ ${targetUser.Name} назначен(а) воспитателем.`);
          await sendTeacherAssign(chatId, targetChatId);
        }
        return;
      }

      // 2. Меню переклички (только сотрудники)
      if (data === 'menu_attendance') {
        if (!(await isStaff(chatId))) return;
        const children = await getRows('Children');
        const allowed = await allowedGroupsFor(chatId);
        const groups = [...new Set(children.map(c => c.Group).filter(Boolean))].filter(g => allowed === null || allowed.includes(g));
        if (groups.length === 0) {
          return bot.sendMessage(chatId, allowed !== null && allowed.length === 0
            ? 'Вам ещё не назначена группа. Попросите администратора назначить вашу группу.'
            : 'Сначала добавьте детей на сайте или в таблице.');
        }
        const buttons = groups.map(g => [{ text: `📋 ${g}`, callback_data: `att_grp_${g}` }]);
        return bot.sendMessage(chatId, 'Выберите группу для переклички:', {
          reply_markup: { inline_keyboard: buttons }
        });
      }

      if (data.startsWith('att_grp_')) {
        if (!(await isStaff(chatId))) return;
        const group = data.replace('att_grp_', '');
        if (!(await canAccessGroup(chatId, group))) return bot.sendMessage(chatId, '⛔ Эта группа вам не назначена.');
        return sendAttendanceList(chatId, group);
      }

      if (data.startsWith('toggle_att_')) {
        if (!(await isStaff(chatId))) return;
        const [, , childId, ...groupParts] = data.split('_');
        const group = groupParts.join('_');
        const today = getTodayStr();
        const children = await getRows('Children');
        const child = children.find(c => c.ID === childId);
        if (!child) return;
        if (!(await canAccessGroup(chatId, child.Group))) return bot.sendMessage(chatId, '⛔ Эта группа вам не назначена.');

        const attendance = await getRows('Attendance');
        const existing = attendance.find(a => a.Date === today && a.ChildID === childId);
        const marker = nameOf(query.from);

        // Записываем отметку; родителям СМС уйдёт ТОЛЬКО по кнопке «Отправить родителям».
        if (!existing) {
          await appendRow('Attendance', [today, child.ID, child.FullName, child.Group, 'present', marker, new Date().toISOString()]);
        } else {
          const nextStatus = existing.Status === 'present' ? 'absent' : 'present';
          await updateRow('Attendance', existing._rowIndex, [today, child.ID, child.FullName, child.Group, nextStatus, marker, new Date().toISOString()]);
        }
        // Автоотправка отключена: scheduleNotify(child.ID, today);
        return sendAttendanceList(chatId, group, query.message.message_id);
      }

      if (data.startsWith('att_send_')) {
        if (!(await isStaff(chatId))) return;
        const group = data.slice('att_send_'.length);
        if (!(await canAccessGroup(chatId, group))) return bot.sendMessage(chatId, '⛔ Эта группа вам не назначена.');
        await bot.sendMessage(chatId, '⏳ Отправляю СМС родителям, это может занять несколько минут…');
        const r = await sendAttendanceNotifications({ group, date: getTodayStr(), by: nameOf(query.from), exceptChatId: chatId });
        if (r.unmarked === r.total) {
          return bot.sendMessage(chatId, 'Сначала отметьте детей: нажимайте на имя, пока не появится ✅ или ❌.');
        }
        return bot.sendMessage(chatId, attendanceSummaryText(group, r));
      }

      // 3. Меню оплаты (поставить отметку об оплате)
      if (data === 'menu_payments') {
        if (!(await isStaff(chatId))) return;
        const children = await getRows('Children');
        const allowed = await allowedGroupsFor(chatId);
        const groups = [...new Set(children.map(c => c.Group).filter(Boolean))].filter(g => allowed === null || allowed.includes(g));
        if (groups.length === 0) {
          return bot.sendMessage(chatId, allowed !== null && allowed.length === 0
            ? 'Вам ещё не назначена группа. Попросите администратора назначить вашу группу.'
            : 'Список детей пуст.');
        }
        const buttons = groups.map(g => [{ text: `💳 ${g}`, callback_data: `pay_grp_${g}` }]);
        return bot.sendMessage(chatId, `Выберите группу для отметки оплаты за ${getCurrentMonthStr()}:`, {
          reply_markup: { inline_keyboard: buttons }
        });
      }

      if (data.startsWith('pay_grp_')) {
        if (!(await isStaff(chatId))) return;
        const group = data.replace('pay_grp_', '');
        if (!(await canAccessGroup(chatId, group))) return bot.sendMessage(chatId, '⛔ Эта группа вам не назначена.');
        return sendPaymentList(chatId, group);
      }

      if (data.startsWith('toggle_pay_')) {
        if (!(await isStaff(chatId))) return;
        const [, , childId, ...groupParts] = data.split('_');
        const group = groupParts.join('_');
        const month = getCurrentMonthStr();
        const children = await getRows('Children');
        const child = children.find(c => c.ID === childId);
        if (!child) return;
        if (!(await canAccessGroup(chatId, child.Group))) return bot.sendMessage(chatId, '⛔ Эта группа вам не назначена.');

        const payments = await getRows('Payments');
        const existing = payments.find(p => p.Month === month && p.ChildID === childId);
        const nextStatus = existing && existing.Status === 'paid' ? 'unpaid' : 'paid';
        await setPayment(child, month, nextStatus, null, nameOf(query.from));
        if (nextStatus === 'paid') {
          // Отключено: await notifyParentPayment(child, month);
          await notifyAdmins(`💳 ${nameOf(query.from)} отметил оплату: ${child.FullName} (${child.Group}), ${month}.`, chatId).catch(() => {});
        }
        return sendPaymentList(chatId, group, query.message.message_id);
      }

      // 4. СМС-напоминание должникам в один клик
      if (data === 'menu_remind_debtors') {
        if (!(await isStaff(chatId))) return;
        const month = getCurrentMonthStr();
        const debtors = await getUnpaidChildren(month);
        const withPhone = debtors.filter(d => d.ParentPhone);
        userStates.set(chatId, { step: 'awaiting_reminder_content' });
        return bot.sendMessage(chatId,
          `📢 СМС-напоминание об оплате (${month})\n\n` +
          `Всего не оплатили: ${debtors.length} чел.\n` +
          `С номером телефона (получат СМС): ${withPhone.length} чел.\n\n` +
          `Нажмите кнопку: уйдёт стандартный текст на языке каждого родителя (его можно изменить на сайте, страница /sms).\n` +
          `Или пришлите свой текст одним сообщением: он уйдёт всем в таком виде, как написан. Вместо имени ребёнка можно вписать {name}.`,
          {
            reply_markup: {
              inline_keyboard: [
                [{ text: '⚡ Отправить стандартный текст', callback_data: 'send_default_reminder' }],
                [{ text: '❌ Отмена', callback_data: 'cancel_state' }]
              ]
            }
          }
        );
      }

      if (data === 'send_default_reminder') {
        if (!(await isStaff(chatId))) return;
        userStates.delete(chatId);
        await bot.sendMessage(chatId, '⏳ Отправляю СМС, это может занять несколько минут…');
        const result = await broadcastToDebtors({ month: getCurrentMonthStr() });
        return bot.sendMessage(chatId,
          `✅ Рассылка завершена!\nОтправлено: ${result.sent}\nНе отправлено (нет номера или ошибка): ${result.skipped}`
        );
      }

      // 5. Перекличка сотрудников (только администратор)
      if (data === 'menu_staff') {
        if (!(await isAdmin(chatId))) return;
        return sendStaffList(chatId);
      }

      if (data.startsWith('st_tg_')) {
        if (!(await isAdmin(chatId))) return;
        const staffId = data.slice('st_tg_'.length);
        const date = getTodayStr();
        const cur = (await staff.listStaffToday(date)).find(s => s.ID === staffId);
        if (!cur) return;
        // ⬜ нет отметки → ✅ пришёл → ⏰ опоздал → ❌ не пришёл → ✅
        const next = { none: 'present', present: 'late', late: 'absent', absent: 'present' }[cur.status];
        await staff.setAttendance({ staffId, date, status: next, by: nameOf(query.from) });
        return sendStaffList(chatId, query.message.message_id);
      }

      if (data === 'st_notify') {
        if (!(await isAdmin(chatId))) return;
        await bot.sendMessage(chatId, '⏳ Отправляю уведомления…');
        const r = await staff.notifyAll(getTodayStr());
        return bot.sendMessage(chatId,
          `📨 Уведомления сотрудникам (опоздали или не пришли): ${r.total}\n` +
          `Отправлено: ${r.sent}` +
          (r.already ? `\nУже отправлялись: ${r.already}` : '') +
          (r.noContact ? `\nНет Telegram: ${r.noContact}` : '') +
          (r.failed ? `\nНе доставлено: ${r.failed}` : ''));
      }

      if (data === 'st_salary') {
        if (!(await isAdmin(chatId))) return;
        return bot.sendMessage(chatId, await staff.salaryReport(getCurrentMonthStr()));
      }

      if (data === 'menu_staff_announce') {
        if (!(await isAdmin(chatId))) return;
        userStates.set(chatId, { step: 'awaiting_staff_announce' });
        return bot.sendMessage(chatId,
          '📣 Пришлите текст объявления одним сообщением. Оно уйдёт всем сотрудникам в Telegram.',
          { reply_markup: { inline_keyboard: [[{ text: '❌ Отмена', callback_data: 'cancel_state' }]] } });
      }

      // 6. Воспитатели и их группы (только администратор)
      if (data === 'menu_teachers') {
        if (!(await isAdmin(chatId))) return;
        const teachers = (await getRows('Users')).filter(u => u.Role === 'teacher');
        if (!teachers.length) return bot.sendMessage(chatId, 'Воспитателей пока нет. Они появятся после запроса доступа через /start.');
        const buttons = [];
        for (const t of teachers) {
          const allowed = await allowedGroupsFor(t.ChatID);
          buttons.push([{ text: `${t.Name}: ${allowed && allowed.length ? allowed.join(', ') : 'группа не назначена'}`, callback_data: `tc_${t.ChatID}` }]);
        }
        return bot.sendMessage(chatId, '👩‍🏫 Выберите воспитателя, чтобы назначить группу:', { reply_markup: { inline_keyboard: buttons } });
      }

      if (data.startsWith('tc_')) {
        if (!(await isAdmin(chatId))) return;
        return sendTeacherAssign(chatId, data.slice(3));
      }

      if (data.startsWith('tg_')) {
        if (!(await isAdmin(chatId))) return;
        const [, target, idx] = data.split('_');
        const group = (await getGroupList())[Number(idx)];
        if (!group) return bot.sendMessage(chatId, 'Группа не найдена. Откройте список заново.');
        await staff.assignGroup(target, group);
        await bot.sendMessage(target, `👩‍🏫 Вам назначена группа: ${group}. Нажмите /start, чтобы открыть меню.`).catch(() => {});
        return bot.sendMessage(chatId, `✅ Группа «${group}» назначена.`);
      }

      if (data.startsWith('sl_')) {
        if (!(await isAdmin(chatId))) return;
        const [, target, staffId] = data.split('_');
        const s = await staff.linkChat(staffId, target);
        if (s && s.Group) await staff.assignGroup(target, s.Group);
        await bot.sendMessage(target, `✅ Ваш аккаунт привязан к карточке сотрудника${s && s.Group ? `. Ваша группа: ${s.Group}` : ''}. Нажмите /start.`).catch(() => {});
        return bot.sendMessage(chatId, s ? `✅ Привязано: ${s.FullName}${s.Group ? `, группа «${s.Group}»` : ''}.` : 'Не удалось привязать.');
      }

      if (data === 'cancel_state') {
        userStates.delete(chatId);
        return bot.sendMessage(chatId, 'Действие отменено.');
      }
    } catch (err) {
      console.error('Bot callback error:', err);
      bot.sendMessage(chatId, `⚠️ Ошибка: ${err.message}`).catch(() => {});
    }
  });

  // Сообщения в рабочих состояниях: текст рассылки от сотрудника
  bot.on('message', async (msg) => {
    if (msg.text && msg.text.startsWith('/')) return;
    const chatId = String(msg.chat.id);
    const state = userStates.get(chatId);
    if (!state) return;

    try {
      if (state.step === 'awaiting_reminder_content') return await handleReminderMessage(msg);
      if (state.step === 'awaiting_staff_announce') return await handleStaffAnnouncement(msg);
    } catch (err) {
      console.error('Bot message error:', err);
      bot.sendMessage(chatId, `⚠️ Ошибка: ${err.message}`).catch(() => {});
    }
  });

  return bot;
}

async function handleReminderMessage(msg) {
  const chatId = String(msg.chat.id);
  // Рассылать должникам могут только сотрудники
  if (!(await isStaff(chatId))) {
    userStates.delete(chatId);
    return;
  }
  const text = (msg.text || msg.caption || '').trim();
  if (!text) {
    return bot.sendMessage(chatId, 'Пришлите текст сообщения (картинки в СМС не отправляются).');
  }
  userStates.delete(chatId);

  await bot.sendMessage(chatId, '⏳ Отправляю СМС родителям с неоплатой, это может занять несколько минут…');
  const result = await broadcastToDebtors({ month: getCurrentMonthStr(), text });

  await bot.sendMessage(chatId,
    `✅ Рассылка завершена!\n📨 Отправлено: ${result.sent}\n⚠️ Нет номера или ошибка: ${result.skipped}`
  );
}

async function handleStaffAnnouncement(msg) {
  const chatId = String(msg.chat.id);
  if (!(await isAdmin(chatId))) {
    userStates.delete(chatId);
    return;
  }
  const text = (msg.text || msg.caption || '').trim();
  if (!text) return bot.sendMessage(chatId, 'Пришлите текст объявления.');
  userStates.delete(chatId);
  await bot.sendMessage(chatId, '⏳ Отправляю объявление сотрудникам…');
  const r = await staff.announce({ text });
  return bot.sendMessage(chatId,
    `✅ Объявление отправлено.\nПолучили: ${r.sent} из ${r.total}` +
    (r.noContact ? `\nНет Telegram: ${r.noContact}` : '') +
    (r.failed ? `\nНе доставлено: ${r.failed}` : ''));
}

// Выбор группы и карточки сотрудника для воспитателя
async function sendTeacherAssign(adminChatId, targetChatId) {
  const users = await getRows('Users');
  const u = users.find(x => x.ChatID === String(targetChatId));
  if (!u) return bot.sendMessage(adminChatId, 'Воспитатель не найден.');
  const allowed = await allowedGroupsFor(targetChatId);
  const groups = await getGroupList();
  const buttons = groups.map((g, i) => [{ text: `📋 ${g}`, callback_data: `tg_${u.ChatID}_${i}` }]);
  const free = await staff.unlinkedStaff();
  for (const s of free) {
    buttons.push([{ text: `🔗 Это ${s.FullName}${s.Position ? ` (${s.Position})` : ''}`, callback_data: `sl_${u.ChatID}_${s.ID}` }]);
  }
  return bot.sendMessage(adminChatId,
    `👩‍🏫 ${u.Name}\nТекущая группа: ${allowed && allowed.length ? allowed.join(', ') : 'не назначена'}\n\n` +
    `Выберите группу. Воспитатель сможет проводить перекличку только в ней. ` +
    `Кнопки «🔗» привязывают его к карточке сотрудника, чтобы он получал уведомления об опозданиях и зарплате.`,
    { reply_markup: { inline_keyboard: buttons.length ? buttons : [[{ text: 'Групп пока нет', callback_data: 'cancel_state' }]] } });
}

async function sendStaffList(chatId, messageId = null) {
  const date = getTodayStr();
  const list = await staff.listStaffToday(date);
  if (!list.length) {
    return bot.sendMessage(chatId, 'Список сотрудников пуст. Добавьте их на сайте, во вкладке «Сотрудники».');
  }
  const icon = { none: '⬜', present: '✅', late: '⏰', absent: '❌' };
  const buttons = list.map(s => [{ text: `${icon[s.status]} ${s.FullName}${s.Position ? ` (${s.Position})` : ''}`, callback_data: `st_tg_${s.ID}` }]);
  buttons.push([{ text: '📨 Уведомить опоздавших и не пришедших', callback_data: 'st_notify' }]);
  buttons.push([{ text: '💰 Зарплаты за месяц', callback_data: 'st_salary' }]);
  const count = (st) => list.filter(s => s.status === st).length;
  const text =
    `👥 Перекличка сотрудников (${date})\n` +
    `Нажатие меняет статус: ⬜ → ✅ пришёл → ⏰ опоздал → ❌ не пришёл.\n` +
    `За ❌ день не оплачивается. Сотрудник получит сообщение через минуту после отметки.\n\n` +
    `✅ ${count('present')}   ⏰ ${count('late')}   ❌ ${count('absent')}   ⬜ ${count('none')}`;
  if (messageId) {
    return bot.editMessageText(text, { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: buttons } }).catch(() => {});
  }
  return bot.sendMessage(chatId, text, { reply_markup: { inline_keyboard: buttons } });
}

async function sendAttendanceList(chatId, group, messageId = null) {
  const today = getTodayStr();
  const children = (await getRows('Children')).filter(c => c.Group === group);
  const attendance = await getRows('Attendance');

  let present = 0;
  let absent = 0;
  const buttons = children.map(c => {
    const rec = attendance.find(a => a.Date === today && a.ChildID === c.ID);
    const status = rec ? rec.Status : 'none';
    if (status === 'present') present++;
    if (status === 'absent') absent++;
    const icon = status === 'present' ? '✅' : status === 'absent' ? '❌' : '⬜';
    return [{ text: `${icon} ${c.FullName}`, callback_data: `toggle_att_${c.ID}_${group}` }];
  });
  buttons.push([{ text: '📨 Отправить родителям', callback_data: `att_send_${group}` }]);

  const text =
    `📋 Перекличка — ${group} (${today})\n` +
    `Нажимайте на ребёнка, чтобы сменить статус (✅ Был / ❌ Нет).\n` +
    `Родители детей, которых нет (❌), получат СМС после нажатия кнопки «Отправить родителям».\n\n` +
    `✅ ${present}   ❌ ${absent}   ⬜ ${children.length - present - absent}`;
  if (messageId) {
    return bot.editMessageText(text, {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: buttons }
    }).catch(() => {});
  }
  return bot.sendMessage(chatId, text, { reply_markup: { inline_keyboard: buttons } });
}

async function sendPaymentList(chatId, group, messageId = null) {
  const month = getCurrentMonthStr();
  const children = (await getRows('Children')).filter(c => c.Group === group);
  const payments = await getRows('Payments');

  const buttons = children.map(c => {
    const rec = payments.find(p => p.Month === month && p.ChildID === c.ID);
    const isPaid = rec && rec.Status === 'paid';
    const icon = isPaid ? '✅ Оплачено' : '⏳ Не оплачено';
    const phoneBadge = c.ParentPhone ? '📱' : '';
    return [{ text: `${icon} | ${c.FullName} ${phoneBadge}`, callback_data: `toggle_pay_${c.ID}_${group}` }];
  });

  const text = `💳 Оплата за ${month} — ${group}\nНажмите на ребёнка, чтобы поставить или снять отметку об оплате (📱 значит, что у родителя есть номер для СМС):`;
  if (messageId) {
    return bot.editMessageText(text, {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: buttons }
    }).catch(() => {});
  }
  return bot.sendMessage(chatId, text, { reply_markup: { inline_keyboard: buttons } });
}

async function getUnpaidChildren(month) {
  const children = await getRows('Children');
  const payments = await getRows('Payments');
  const paidIds = new Set(
    payments.filter(p => p.Month === month && p.Status === 'paid').map(p => p.ChildID)
  );
  return children.filter(c => !paidIds.has(c.ID));
}

/**
 * Напоминание об оплате должникам по СМС.
 * text не указан — берётся шаблон payment_reminder на языке каждого родителя.
 * text указан — уходит как есть ({name} заменяется на имя ребёнка).
 * Картинки (photoFileId, photoBuffer) в СМС не отправляются и игнорируются.
 */
async function broadcastToDebtors({ month, text = null } = {}) {
  const debtors = await getUnpaidChildren(month);
  let sent = 0;
  let skipped = 0;
  const details = [];

  for (const child of debtors) {
    if (!child.ParentPhone) {
      skipped++;
      details.push({ child: child.FullName, status: 'no_phone' });
      continue;
    }

    const message = text
      ? text.replace(/\{name\}/gi, child.FullName)
      : await renderFor(child, 'payment_reminder', { month });

    if (await safeSendToParent(child, message)) {
      sent++;
      details.push({ child: child.FullName, status: 'sent' });
    } else {
      skipped++;
      details.push({ child: child.FullName, status: 'error' });
    }
  }

  return { totalDebtors: debtors.length, sent, skipped, details };
}

module.exports = {
  initBot,
  broadcastToDebtors,
  getUnpaidChildren,
  notifyParentPayment,
  sendAttendanceNotifications,
  setPayment,
  reviewReceipt,
  getFileLink,
  scheduleNotify,
  notifyAdmins,
  safeSendToParent,
  sendToStaff
};
