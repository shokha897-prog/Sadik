const TelegramBot = require('node-telegram-bot-api');
const { getRows, appendRow, updateRow } = require('./sheets');

let bot = null;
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

// Сообщение всем администраторам (кроме того, кто сам совершил действие)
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

/* ───────────────────────── Отправка родителям ───────────────────────── */

// Безопасная отправка родителю: не роняет основной поток, пишет причину в лог
async function safeSendToParent(child, text) {
  if (!bot) {
    console.warn('[notify] бот не запущен, уведомление не отправлено');
    return false;
  }
  if (!child.ParentChatId) {
    console.warn(`[notify] ${child.FullName}: родитель не привязан (нет ParentChatId)`);
    return false;
  }
  try {
    await bot.sendMessage(child.ParentChatId, text);
    return true;
  } catch (e) {
    console.error(`[notify] ${child.FullName}: ошибка отправки в ${child.ParentChatId}:`, e.message);
    return false;
  }
}

function paymentReminderText(child, month) {
  const fee = child.MonthlyFee ? ` Сумма: ${child.MonthlyFee}.` : '';
  return `\n\n💳 Напоминаем: оплата за ${month} ещё не внесена.${fee} Оплатите, пожалуйста, и отправьте чек через /start → «Отправить чек».`;
}

// Подтверждение родителю, когда оплата отмечена
async function notifyParentPayment(child, month = getCurrentMonthStr()) {
  const fee = child.MonthlyFee ? ` (${child.MonthlyFee})` : '';
  return safeSendToParent(child, `💳 Оплата за ${month}${fee} за ${child.FullName} получена. Спасибо! 🌸`);
}

/**
 * Отправляет родителям итоги переклички: «пришёл» или «не пришёл».
 * Дети без отметки пропускаются. group не указан — рассылка по всем группам.
 */
async function sendAttendanceNotifications({ childId = null, group = null, date = getTodayStr(), by = null, exceptChatId = null } = {}) {
  const children = (await getRows('Children')).filter(c => (!group || c.Group === group) && (!childId || c.ID === childId));
  const attendance = (await getRows('Attendance')).filter(a => a.Date === date);
  const payments = await getRows('Payments');
  const month = date.slice(0, 7);

  const result = { total: children.length, sent: 0, already: 0, notLinked: 0, failed: 0, unmarked: 0 };

  for (const child of children) {
    const rec = attendance.find(a => a.ChildID === child.ID);
    if (!rec || (rec.Status !== 'present' && rec.Status !== 'absent')) {
      result.unmarked++;
      continue;
    }
    if (!child.ParentChatId) {
      result.notLinked++;
      continue;
    }
    const key = `${date}|${child.ID}|${rec.Status}`;
    if (notifiedAttendance.has(key)) {
      result.already++;
      continue;
    }

    let text;
    if (rec.Status === 'present') {
      text = `✅ ${child.FullName} сегодня в детском саду (${date}).`;
      const paid = payments.some(p => p.Month === month && p.ChildID === child.ID && p.Status === 'paid');
      if (!paid) text += paymentReminderText(child, month);
    } else {
      text = `❌ ${child.FullName} сегодня (${date}) отсутствует в детском саду.\nЕсли вы не предупреждали воспитателя, пожалуйста, свяжитесь с нами.`;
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
      `📨 ${by} отправил итоги переклички${group ? ` (группа ${group}, ${date})` : ` (${date})`}.\n` +
      `Доставлено родителям: ${result.sent}` +
      (result.notLinked ? `, не привязаны: ${result.notLinked}` : '') +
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
  // 5-го и 10-го в 10:00–20:00 — напоминание должникам
  if ((day === 5 || day === 10) && hour >= 10 && hour < 20) {
    await once(`remind_${date}`, () => broadcastToDebtors({ month,
      text: `Напоминаем об оплате за {name} за ${month}. Чек отправьте через /start → «Отправить чек».` }));
  }
  // Вечерний отчёт администратору (18:00, кроме воскресенья)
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
  const lines = [`📨 Итоги переклички отправлены${group ? ` (группа ${group})` : ''}`];
  lines.push(`Доставлено родителям: ${r.sent}`);
  if (r.already) lines.push(`Уже отправлялись раньше: ${r.already}`);
  if (r.notLinked) lines.push(`Родитель не привязан к боту: ${r.notLinked}`);
  if (r.failed) lines.push(`Не удалось доставить: ${r.failed}`);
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

// Воспитатель подтверждает или отклоняет чек (из Telegram или с сайта)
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

  const target = { ...child, ParentChatId: r.ParentChatId || child.ParentChatId };
  if (approve) {
    await setPayment(child, r.Month, 'paid', null, reviewer);
    await safeSendToParent(target, `✅ Оплата за ${r.Month} за ${child.FullName} подтверждена. Спасибо! 🌸`);
  } else {
    await safeSendToParent(target,
      `❌ Чек за ${r.Month} (${child.FullName}) не принят. Проверьте оплату и отправьте чек ещё раз: /start → «Отправить чек».`);
  }
  return { receipt: r, status };
}

async function getFileLink(fileId) {
  if (!bot) throw new Error('Telegram бот не запущен');
  return bot.getFileLink(fileId);
}

/* ───────────────────────── Меню ───────────────────────── */

async function sendStaffMenu(chatId, user) {
  await bot.sendMessage(chatId,
    `👋 Добро пожаловать, ${user.Name}!\n${user.Role === 'admin' ? 'Панель администратора:' : 'Панель воспитателя:'}`,
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: '📋 Перекличка на сегодня', callback_data: 'menu_attendance' }],
          [{ text: '💳 Отметить оплату за месяц', callback_data: 'menu_payments' }],
          [{ text: '📢 Напомнить не оплатившим (1 клик)', callback_data: 'menu_remind_debtors' }]
        ]
      }
    }
  );
}

async function sendParentMenu(chatId, user) {
  const children = (await getRows('Children')).filter(c => c.ParentChatId === String(chatId));
  const list = children.length
    ? children.map(c => `• ${c.FullName} (${c.Group})`).join('\n')
    : 'Пока нет привязанных детей.';
  await bot.sendMessage(chatId,
    `👋 Здравствуйте, ${user.Name}!\n\nВаши дети:\n${list}\n\nВы получаете уведомления о посещении и оплате.`,
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: '👶 Мой ребёнок', callback_data: 'my_child' }],
          [{ text: '🏠 Сегодня не придём', callback_data: 'skip_today' }],
          [{ text: '🧾 Отправить чек об оплате', callback_data: 'menu_receipt' }],
          [{ text: '➕ Привязать ещё одного ребёнка', callback_data: 'role_parent' }]
        ]
      }
    }
  );
}

async function sendRoleChoice(chatId, fullName) {
  await bot.sendMessage(chatId,
    `👋 Здравствуйте, ${fullName}!\nДобро пожаловать в систему детского сада.\n\nВыберите вашу роль:`,
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: '👨‍👩‍👧 Я родитель (привязать ребёнка)', callback_data: 'role_parent' }],
          [{ text: '👩‍🏫 Я воспитатель', callback_data: 'role_teacher_req' }],
          [{ text: '🛡 Я администратор (получаю чеки)', callback_data: 'role_admin_req' }]
        ]
      }
    }
  );
}

async function askForReceipt(chatId, child) {
  userStates.set(chatId, { step: 'awaiting_receipt', childId: child.ID });
  return bot.sendMessage(chatId,
    `🧾 Отправьте чек об оплате за ${getCurrentMonthStr()} для ${child.FullName}.\n\nПришлите фото или файл (PDF) одним сообщением.`,
    { reply_markup: { inline_keyboard: [[{ text: '❌ Отмена', callback_data: 'cancel_state' }]] } }
  );
}

/* ───────────────────────── Бот ───────────────────────── */

function initBot() {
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
      if (user.Role === 'parent') return sendParentMenu(chatId, user);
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
      // 1. Привязка родителя (без подтверждения админа — по выбору группы и ребёнка)
      if (data === 'role_parent') {
        const children = await getRows('Children');
        const groups = [...new Set(children.map(c => c.Group).filter(Boolean))];
        if (groups.length === 0) {
          return bot.sendMessage(chatId, '⚠️ Список групп пока пуст. Администратор скоро добавит детей.');
        }
        const buttons = groups.map(g => [{ text: `🧸 Группа: ${g}`, callback_data: `p_grp_${g}` }]);
        return bot.sendMessage(chatId, 'Выберите группу вашего ребёнка:', {
          reply_markup: { inline_keyboard: buttons }
        });
      }

      if (data.startsWith('p_grp_')) {
        const group = data.replace('p_grp_', '');
        const children = await getRows('Children');
        const groupChildren = children.filter(c => c.Group === group);
        const buttons = groupChildren.map(c => [{
          text: `${c.FullName} ${c.ParentChatId ? '🔗' : ''}`,
          callback_data: `p_child_${c.ID}`
        }]);
        return bot.sendMessage(chatId, `Группа ${group}. Нажмите на ФИО вашего ребёнка для привязки:`, {
          reply_markup: { inline_keyboard: buttons }
        });
      }

      if (data.startsWith('p_child_')) {
        const childId = data.replace('p_child_', '');
        const children = await getRows('Children');
        const child = children.find(c => c.ID === childId);
        if (!child) return bot.sendMessage(chatId, 'Ребёнок не найден.');

        if (child.ParentChatId && child.ParentChatId !== chatId) {
          return bot.sendMessage(chatId, '⚠️ Этот ребёнок уже привязан к другому аккаунту. Обратитесь к администратору.');
        }

        const parentName = nameOf(query.from);
        await updateRow('Children', child._rowIndex, [
          child.ID,
          child.FullName,
          child.Group,
          child.ParentName || parentName,
          child.ParentPhone || '',
          chatId,
          'linked',
          child.MonthlyFee || ''
        ]);

        const users = await getRows('Users');
        const u = users.find(x => x.ChatID === chatId);
        // Роль меняем только у новых пользователей: администратор/воспитатель не должен потерять доступ
        if (u && (u.Role === 'pending' || u.Role === 'parent')) {
          await updateRow('Users', u._rowIndex, [chatId, u.Name, 'parent', child.Group, u.Username]);
        }

        await bot.sendMessage(chatId,
          `✅ Готово! Ваш аккаунт привязан к ребёнку: ${child.FullName} (группа ${child.Group}).\nТеперь вы будете получать уведомления о посещении и оплате.`
        );
        return sendParentMenu(chatId, { Name: nameOf(query.from) || 'родитель' });
      }

      // Запрос роли воспитателя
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
            `🛡 Пользователь ${requesterName} запрашивает доступ администратора (получение чеков и отчётов).`,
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
          await bot.sendMessage(targetChatId, '✅ Вам выдан доступ администратора! Нажмите /start для открытия меню. Чеки об оплате будут приходить вам.');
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
        }
        return;
      }

      if (data === 'my_child' || data === 'skip_today') {
        const mine = (await getRows('Children')).filter(c => c.ParentChatId === chatId);
        if (!mine.length) return bot.sendMessage(chatId, 'Сначала привяжите ребёнка: /start');
        if (data === 'skip_today') {
          const buttons = mine.map(c => [{ text: `Не придёт: ${c.FullName}`, callback_data: `skip_${c.ID}` }]);
          return bot.sendMessage(chatId, 'Кто сегодня не придёт?', { reply_markup: { inline_keyboard: buttons } });
        }
        const month = getCurrentMonthStr();
        const attendance = await getRows('Attendance');
        const payments = await getRows('Payments');
        const lines = mine.map(c => {
          const rows = attendance.filter(a => a.ChildID === c.ID && a.Date.startsWith(month));
          const paid = payments.some(p => p.ChildID === c.ID && p.Month === month && p.Status === 'paid');
          return `${c.FullName} (${month})\nБыл: ${rows.filter(a => a.Status === 'present').length}, пропусков: ${rows.filter(a => a.Status === 'absent').length}\nОплата: ${paid ? '✅ внесена' : '⏳ не внесена'}`;
        });
        return bot.sendMessage(chatId, lines.join('\n\n'));
      }

      if (data.startsWith('skip_CH-')) {
        const id = data.slice('skip_'.length);
        const child = (await getRows('Children')).find(c => c.ID === id && c.ParentChatId === chatId);
        if (!child) return bot.sendMessage(chatId, 'Ребёнок не найден.');
        const date = getTodayStr();
        const existing = (await getRows('Attendance')).find(a => a.Date === date && a.ChildID === id);
        if (existing && existing.Status === 'present') return bot.sendMessage(chatId, 'Ребёнок уже отмечен как пришедший. Свяжитесь с воспитателем.');
        const row = [date, id, child.FullName, child.Group, 'absent', 'Родитель', new Date().toISOString()];
        if (existing) await updateRow('Attendance', existing._rowIndex, row);
        else await appendRow('Attendance', row);
        notifiedAttendance.add(`${date}|${id}|absent`);
        for (const s of await getStaff()) {
          await bot.sendMessage(s.ChatID, `🏠 ${child.FullName} (${child.Group}) сегодня не придёт (сообщил родитель).`).catch(() => {});
        }
        return bot.sendMessage(chatId, '✅ Передали воспитателю.');
      }

      // 2. Чек об оплате от родителя
      if (data === 'menu_receipt') {
        const mine = (await getRows('Children')).filter(c => c.ParentChatId === chatId);
        if (mine.length === 0) {
          return bot.sendMessage(chatId, 'Сначала привяжите ребёнка: нажмите /start и выберите «Я родитель».');
        }
        if (mine.length === 1) return askForReceipt(chatId, mine[0]);
        const buttons = mine.map(c => [{ text: c.FullName, callback_data: `rcpt_child_${c.ID}` }]);
        return bot.sendMessage(chatId, 'За какого ребёнка чек?', { reply_markup: { inline_keyboard: buttons } });
      }

      if (data.startsWith('rcpt_child_')) {
        const childId = data.replace('rcpt_child_', '');
        const child = (await getRows('Children')).find(c => c.ID === childId && c.ParentChatId === chatId);
        if (!child) return bot.sendMessage(chatId, 'Ребёнок не найден.');
        return askForReceipt(chatId, child);
      }

      if (data.startsWith('rcpt_ok_') || data.startsWith('rcpt_no_')) {
        if (!(await isAdmin(chatId))) return;
        const approve = data.startsWith('rcpt_ok_');
        const id = data.slice('rcpt_ok_'.length);
        const result = await reviewReceipt(id, approve, nameOf(query.from));
        if (result.error) return bot.sendMessage(chatId, `⚠️ ${result.error}`);
        await bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
          chat_id: chatId,
          message_id: query.message.message_id
        }).catch(() => {});
        return bot.sendMessage(chatId, approve
          ? `✅ Оплата подтверждена: ${result.receipt.FullName} (${result.receipt.Month}). Родитель уведомлён.`
          : `❌ Чек отклонён: ${result.receipt.FullName}. Родитель уведомлён.`);
      }

      // 3. Меню переклички
      if (data === 'menu_attendance') {
        const children = await getRows('Children');
        const groups = [...new Set(children.map(c => c.Group).filter(Boolean))];
        if (groups.length === 0) return bot.sendMessage(chatId, 'Сначала добавьте детей на сайте или в таблице.');
        const buttons = groups.map(g => [{ text: `📋 ${g}`, callback_data: `att_grp_${g}` }]);
        return bot.sendMessage(chatId, 'Выберите группу для переклички:', {
          reply_markup: { inline_keyboard: buttons }
        });
      }

      if (data.startsWith('att_grp_')) {
        const group = data.replace('att_grp_', '');
        return sendAttendanceList(chatId, group);
      }

      if (data.startsWith('toggle_att_')) {
        const [, , childId, ...groupParts] = data.split('_');
        const group = groupParts.join('_');
        const today = getTodayStr();
        const children = await getRows('Children');
        const child = children.find(c => c.ID === childId);
        if (!child) return;

        const attendance = await getRows('Attendance');
        const existing = attendance.find(a => a.Date === today && a.ChildID === childId);
        const marker = nameOf(query.from);

        // Только записываем отметку. Родителям уходит по кнопке «Отправить родителям».
        if (!existing) {
          await appendRow('Attendance', [today, child.ID, child.FullName, child.Group, 'present', marker, new Date().toISOString()]);
        } else {
          const nextStatus = existing.Status === 'present' ? 'absent' : 'present';
          await updateRow('Attendance', existing._rowIndex, [today, child.ID, child.FullName, child.Group, nextStatus, marker, new Date().toISOString()]);
        }
        scheduleNotify(child.ID, today);
        return sendAttendanceList(chatId, group, query.message.message_id);
      }

      if (data.startsWith('att_send_')) {
        const group = data.slice('att_send_'.length);
        const r = await sendAttendanceNotifications({ group, date: getTodayStr(), by: nameOf(query.from), exceptChatId: chatId });
        if (r.unmarked === r.total) {
          return bot.sendMessage(chatId, 'Сначала отметьте детей: нажимайте на имя, пока не появится ✅ или ❌.');
        }
        return bot.sendMessage(chatId, attendanceSummaryText(group, r));
      }

      // 4. Меню оплаты (поставить отметку об оплате)
      if (data === 'menu_payments') {
        const children = await getRows('Children');
        const groups = [...new Set(children.map(c => c.Group).filter(Boolean))];
        if (groups.length === 0) return bot.sendMessage(chatId, 'Список детей пуст.');
        const buttons = groups.map(g => [{ text: `💳 ${g}`, callback_data: `pay_grp_${g}` }]);
        return bot.sendMessage(chatId, `Выберите группу для отметки оплаты за ${getCurrentMonthStr()}:`, {
          reply_markup: { inline_keyboard: buttons }
        });
      }

      if (data.startsWith('pay_grp_')) {
        const group = data.replace('pay_grp_', '');
        return sendPaymentList(chatId, group);
      }

      if (data.startsWith('toggle_pay_')) {
        const [, , childId, ...groupParts] = data.split('_');
        const group = groupParts.join('_');
        const month = getCurrentMonthStr();
        const children = await getRows('Children');
        const child = children.find(c => c.ID === childId);
        if (!child) return;

        const payments = await getRows('Payments');
        const existing = payments.find(p => p.Month === month && p.ChildID === childId);
        const nextStatus = existing && existing.Status === 'paid' ? 'unpaid' : 'paid';
        await setPayment(child, month, nextStatus, null, nameOf(query.from));
        if (nextStatus === 'paid') {
          await notifyParentPayment(child, month);
          await notifyAdmins(`💳 ${nameOf(query.from)} отметил оплату: ${child.FullName} (${child.Group}), ${month}.`, chatId).catch(() => {});
        }
        return sendPaymentList(chatId, group, query.message.message_id);
      }

      // 5. Рассылка должникам в один клик из бота
      if (data === 'menu_remind_debtors') {
        const debtors = await getUnpaidChildren(getCurrentMonthStr());
        const linkedDebtors = debtors.filter(d => d.ParentChatId);
        userStates.set(chatId, { step: 'awaiting_reminder_content' });
        return bot.sendMessage(chatId,
          `📢 Рассылка напоминания об оплате (${getCurrentMonthStr()})\n\n` +
          `Всего не оплатили: ${debtors.length} чел.\n` +
          `Привязаны к Telegram (получат сообщение): ${linkedDebtors.length} чел.\n\n` +
          `Отправьте сюда текст сообщения или картинку с подписью, и я сразу разошлю это всем не оплатившим родителям.`,
          {
            reply_markup: {
              inline_keyboard: [
                [{ text: '⚡ Отправить стандартный текст в 1 клик', callback_data: 'send_default_reminder' }],
                [{ text: '❌ Отмена', callback_data: 'cancel_state' }]
              ]
            }
          }
        );
      }

      if (data === 'send_default_reminder') {
        userStates.delete(chatId);
        const defaultText =
          `Уважаемые родители! 🌸\n` +
          `Напоминаем об оплате за посещение детского сада за текущий месяц (${getCurrentMonthStr()}).\n` +
          `Если вы уже оплатили, отправьте чек через /start → «Отправить чек». Спасибо!`;
        const result = await broadcastToDebtors({ month: getCurrentMonthStr(), text: defaultText });
        return bot.sendMessage(chatId,
          `✅ Рассылка завершена!\nОтправлено: ${result.sent}\nОшибок/не привязано: ${result.skipped}`
        );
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

  // Сообщения в рабочих состояниях: чек от родителя или текст рассылки от воспитателя
  bot.on('message', async (msg) => {
    if (msg.text && msg.text.startsWith('/')) return;
    const chatId = String(msg.chat.id);
    const state = userStates.get(chatId);
    if (!state) return;

    try {
      if (state.step === 'awaiting_receipt') return await handleReceiptMessage(msg, state);
      if (state.step === 'awaiting_reminder_content') return await handleReminderMessage(msg);
    } catch (err) {
      console.error('Bot message error:', err);
      bot.sendMessage(chatId, `⚠️ Ошибка: ${err.message}`).catch(() => {});
    }
  });

  setInterval(() => runSchedule().catch(e => console.error('[schedule]', e.message)), 10 * 60000);

  return bot;
}

async function handleReceiptMessage(msg, state) {
  const chatId = String(msg.chat.id);
  const photo = msg.photo && msg.photo.length > 0 ? msg.photo[msg.photo.length - 1] : null;
  const doc = msg.document || null;

  if (!photo && !doc) {
    return bot.sendMessage(chatId, 'Пришлите чек фотографией или файлом (PDF).', {
      reply_markup: { inline_keyboard: [[{ text: '❌ Отмена', callback_data: 'cancel_state' }]] }
    });
  }

  const child = (await getRows('Children')).find(c => c.ID === state.childId && c.ParentChatId === chatId);
  userStates.delete(chatId);
  if (!child) return bot.sendMessage(chatId, 'Ребёнок не найден. Нажмите /start и попробуйте снова.');

  const id = 'RC-' + Date.now().toString().slice(-8);
  const month = getCurrentMonthStr();
  const fileId = photo ? photo.file_id : doc.file_id;
  const fileType = photo ? 'photo' : 'document';

  await appendRow('Receipts', [id, getTodayStr(), month, child.ID, child.FullName, child.Group, chatId, fileId, fileType, 'pending', '', '']);

  const caption =
    `🧾 Чек об оплате\nРебёнок: ${child.FullName} (${child.Group})\nМесяц: ${month}\nОт: ${nameOf(msg.from)}` +
    (msg.caption ? `\nКомментарий: ${msg.caption}` : '');
  const keyboard = {
    inline_keyboard: [[
      { text: '✅ Подтвердить оплату', callback_data: `rcpt_ok_${id}` },
      { text: '❌ Отклонить', callback_data: `rcpt_no_${id}` }
    ]]
  };

  const admins = await getAdmins();
  let delivered = 0;
  for (const a of admins) {
    try {
      if (photo) {
        await bot.sendPhoto(a.ChatID, fileId, { caption, reply_markup: keyboard });
      } else {
        await bot.sendDocument(a.ChatID, fileId, { caption, reply_markup: keyboard });
      }
      delivered++;
    } catch (e) {
      console.error(`[receipt] не удалось отправить чек администратору ${a.ChatID}:`, e.message);
    }
  }
  if (delivered === 0) console.warn(`[receipt] ${id}: ни один администратор не получил чек в Telegram, он виден на сайте`);

  return bot.sendMessage(chatId, '✅ Чек получен. Администратор проверит его, и мы сообщим вам о результате.');
}

async function handleReminderMessage(msg) {
  const chatId = String(msg.chat.id);
  // Рассылать должникам могут только сотрудники
  if (!(await isStaff(chatId))) {
    userStates.delete(chatId);
    return;
  }
  userStates.delete(chatId);
  const text = msg.caption || msg.text || 'Напоминание об оплате за детский сад.';
  const photoFileId = msg.photo && msg.photo.length > 0 ? msg.photo[msg.photo.length - 1].file_id : null;

  await bot.sendMessage(chatId, '⏳ Начинаю рассылку родителям с неоплатой...');
  const result = await broadcastToDebtors({ month: getCurrentMonthStr(), text, photoFileId });

  await bot.sendMessage(chatId,
    `✅ Рассылка завершена!\n📨 Успешно доставлено: ${result.sent}\n⚠️ Без привязки / ошибка: ${result.skipped}`
  );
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
    `Родители получат сообщение через минуту после отметки.\n\n` +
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
    const linkBadge = c.ParentChatId ? '🔗' : '';
    return [{ text: `${icon} | ${c.FullName} ${linkBadge}`, callback_data: `toggle_pay_${c.ID}_${group}` }];
  });

  const text = `💳 Оплата за ${month} — ${group}\nНажмите на ребёнка, чтобы поставить или снять отметку об оплате:`;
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

async function broadcastToDebtors({ month, text, photoFileId = null, photoBuffer = null, photoFilename = 'reminder.jpg' }) {
  if (!bot) throw new Error('Telegram бот не запущен');
  const debtors = await getUnpaidChildren(month);
  let sent = 0;
  let skipped = 0;
  const details = [];

  for (const child of debtors) {
    if (!child.ParentChatId) {
      skipped++;
      details.push({ child: child.FullName, status: 'not_linked' });
      continue;
    }

    const personalizedText = text.replace(/\{name\}/gi, child.FullName);

    try {
      if (photoFileId) {
        await bot.sendPhoto(child.ParentChatId, photoFileId, { caption: personalizedText });
      } else if (photoBuffer) {
        await bot.sendPhoto(child.ParentChatId, photoBuffer, { caption: personalizedText }, { filename: photoFilename });
      } else {
        await bot.sendMessage(child.ParentChatId, personalizedText);
      }
      sent++;
      details.push({ child: child.FullName, status: 'sent' });
    } catch (e) {
      skipped++;
      details.push({ child: child.FullName, status: 'error', reason: e.message });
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
  safeSendToParent
};
