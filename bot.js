const TelegramBot = require('node-telegram-bot-api');
const { getRows, appendRow, updateRow } = require('./sheets');

let bot = null;
const userStates = new Map();

function getTodayStr() {
  const now = new Date();
  const offset = 5 * 60; // Asia/Tashkent UTC+5
  const local = new Date(now.getTime() + offset * 60000);
  return local.toISOString().split('T')[0];
}

function getCurrentMonthStr() {
  return getTodayStr().slice(0, 7); // YYYY-MM
}

function initBot() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    console.warn('TELEGRAM_BOT_TOKEN not provided, skipping bot init.');
    return null;
  }

  bot = new TelegramBot(token, { polling: true });

  bot.onText(/\/start/, async (msg) => {
    const chatId = String(msg.chat.id);
    const fullName = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ') || 'Пользователь';
    const username = msg.from.username || '';

    const users = await getRows('Users');
    let user = users.find(u => u.ChatID === chatId);

    if (!user) {
      // Первый вошедший автоматически становится Admin, остальные — Guest (пока не выберут роль)
      const role = users.length === 0 ? 'admin' : 'pending';
      await appendRow('Users', [chatId, fullName, role, '', username]);
      user = { ChatID: chatId, Name: fullName, Role: role, Group: '' };
    }

    if (user.Role === 'admin' || user.Role === 'teacher') {
      return sendStaffMenu(chatId, user);
    }

    // Меню выбора для нового пользователя / родителя
    await bot.sendMessage(chatId,
      `👋 Здравствуйте, *${fullName}*!\nДобро пожаловать в систему детского сада *«Мамино счастье»* / *Amina Kindergarten*.\n\nВыберите вашу роль:`,
      {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [{ text: '👨‍👩‍👧 Я родитель (привязать ребёнка)', callback_data: 'role_parent' }],
            [{ text: '👩‍🏫 Я воспитатель / сотрудник', callback_data: 'role_teacher_req' }]
          ]
        }
      }
    );
  });

  bot.on('callback_query', async (query) => {
    const chatId = String(query.message.chat.id);
    const data = query.data;
    await bot.answerCallbackQuery(query.id).catch(() => {});

    try {
      // 1. Привязка родителя (БЕЗ подтверждения админа — сразу по выбору группы и ребёнка)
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
        return bot.sendMessage(chatId, `Группа *${group}*. Нажмите на ФИО вашего ребёнка для привязки:`, {
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: buttons }
        });
      }

      if (data.startsWith('p_child_')) {
        const childId = data.replace('p_child_', '');
        const children = await getRows('Children');
        const child = children.find(c => c.ID === childId);
        if (!child) return bot.sendMessage(chatId, 'Ребёнок не найден.');

        const parentName = [query.from.first_name, query.from.last_name].filter(Boolean).join(' ');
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
        if (u) {
          await updateRow('Users', u._rowIndex, [chatId, u.Name, 'parent', child.Group, u.Username]);
        }

        return bot.sendMessage(chatId,
          `✅ Успешно! Ваш аккаунт привязан к ребёнку: *${child.FullName}* (Группа: ${child.Group}).\nТеперь вы будете получать уведомления о посещаемости и оплате.`,
          { parse_mode: 'Markdown' }
        );
      }

      // Запрос роли воспитателя
      if (data === 'role_teacher_req') {
        const users = await getRows('Users');
        const admins = users.filter(u => u.Role === 'admin');
        const requesterName = [query.from.first_name, query.from.last_name].filter(Boolean).join(' ');
        for (const adm of admins) {
          await bot.sendMessage(adm.ChatID,
            `👩‍🏫 Пользователь *${requesterName}* запрашивает доступ воспитателя.`,
            {
              parse_mode: 'Markdown',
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

      if (data.startsWith('approve_teacher_')) {
        const targetChatId = data.replace('approve_teacher_', '');
        const users = await getRows('Users');
        const targetUser = users.find(u => u.ChatID === targetChatId);
        if (targetUser) {
          await updateRow('Users', targetUser._rowIndex, [targetUser.ChatID, targetUser.Name, 'teacher', targetUser.Group, targetUser.Username]);
          await bot.sendMessage(targetChatId, '✅ Вам выдан доступ воспитателя! Нажмите /start для открытия меню.');
          await bot.sendMessage(chatId, `✅ ${targetUser.Name} назначен(а) воспитателем.`);
        }
        return;
      }

      // 2. Меню переклички
      if (data === 'menu_attendance') {
        const children = await getRows('Children');
        const groups = [...new Set(children.map(c => c.Group).filter(Boolean))];
        if (groups.length === 0) return bot.sendMessage(chatId, 'Сначала добавьте детей в веб-панели или таблице.');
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
        const [, , childId, group] = data.split('_');
        const today = getTodayStr();
        const children = await getRows('Children');
        const child = children.find(c => c.ID === childId);
        if (!child) return;

        const attendance = await getRows('Attendance');
        const existing = attendance.find(a => a.Date === today && a.ChildID === childId);
        const marker = [query.from.first_name, query.from.last_name].filter(Boolean).join(' ');

        if (!existing) {
          await appendRow('Attendance', [today, child.ID, child.FullName, child.Group, 'present', marker, new Date().toISOString()]);
        } else {
          const nextStatus = existing.Status === 'present' ? 'absent' : 'present';
          await updateRow('Attendance', existing._rowIndex, [today, child.ID, child.FullName, child.Group, nextStatus, marker, new Date().toISOString()]);
        }
        return sendAttendanceList(chatId, group, query.message.message_id);
      }

      // 3. Меню оплаты (поставить отметку об оплате)
      if (data === 'menu_payments') {
        const children = await getRows('Children');
        const groups = [...new Set(children.map(c => c.Group).filter(Boolean))];
        if (groups.length === 0) return bot.sendMessage(chatId, 'Список детей пуст.');
        const buttons = groups.map(g => [{ text: `💳 ${g}`, callback_data: `pay_grp_${g}` }]);
        return bot.sendMessage(chatId, `Выберите группу для отметки оплаты за *${getCurrentMonthStr()}*:`, {
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: buttons }
        });
      }

      if (data.startsWith('pay_grp_')) {
        const group = data.replace('pay_grp_', '');
        return sendPaymentList(chatId, group);
      }

      if (data.startsWith('toggle_pay_')) {
        const [, , childId, group] = data.split('_');
        const month = getCurrentMonthStr();
        const children = await getRows('Children');
        const child = children.find(c => c.ID === childId);
        if (!child) return;

        const payments = await getRows('Payments');
        const existing = payments.find(p => p.Month === month && p.ChildID === childId);
        const marker = [query.from.first_name, query.from.last_name].filter(Boolean).join(' ');

        if (!existing) {
          await appendRow('Payments', [month, child.ID, child.FullName, child.Group, 'paid', child.MonthlyFee || '', marker, new Date().toISOString()]);
        } else {
          const nextStatus = existing.Status === 'paid' ? 'unpaid' : 'paid';
          await updateRow('Payments', existing._rowIndex, [month, child.ID, child.FullName, child.Group, nextStatus, child.MonthlyFee || '', marker, nextStatus === 'paid' ? new Date().toISOString() : '']);
        }
        return sendPaymentList(chatId, group, query.message.message_id);
      }

      // 4. Рассылка должникам в один клик из бота
      if (data === 'menu_remind_debtors') {
        const debtors = await getUnpaidChildren(getCurrentMonthStr());
        const linkedDebtors = debtors.filter(d => d.ParentChatId);
        userStates.set(chatId, { step: 'awaiting_reminder_content' });
        return bot.sendMessage(chatId,
          `📢 *Рассылка напоминания об оплате (${getCurrentMonthStr()})*\n\n` +
          `Всего не оплатили: *${debtors.length}* чел.\n` +
          `Привязаны к Telegram (получат сообщение): *${linkedDebtors.length}* чел.\n\n` +
          `Отправьте сюда *текст сообщения* или *картинку с подписью*, и я сразу разошлю это всем не оплатившим родителям.`,
          {
            parse_mode: 'Markdown',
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
          `Если вы уже произвели оплату, пожалуйста, сообщите воспитателю. Спасибо!`;
        const result = await broadcastToDebtors({ month: getCurrentMonthStr(), text: defaultText });
        return bot.sendMessage(chatId,
          `✅ Рассылка завершена!\nОтправлено: *${result.sent}*\nОшибок/не привязано: *${result.skipped}*`,
          { parse_mode: 'Markdown' }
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

  // Обработка текста или фото с подписью для рассылки должникам
  bot.on('message', async (msg) => {
    if (msg.text && msg.text.startsWith('/')) return;
    const chatId = String(msg.chat.id);
    const state = userStates.get(chatId);
    if (!state || state.step !== 'awaiting_reminder_content') return;

    userStates.delete(chatId);
    const text = msg.caption || msg.text || 'Напоминание об оплате за детский сад.';
    const photoFileId = msg.photo && msg.photo.length > 0 ? msg.photo[msg.photo.length - 1].file_id : null;

    await bot.sendMessage(chatId, '⏳ Начинаю рассылку родителям с неоплатой...');
    const result = await broadcastToDebtors({
      month: getCurrentMonthStr(),
      text,
      photoFileId
    });

    await bot.sendMessage(chatId,
      `✅ Рассылка завершена!\n📨 Успешно доставлено: *${result.sent}*\n⚠️ Без привязки / ошибка: *${result.skipped}*`,
      { parse_mode: 'Markdown' }
    );
  });

  return bot;
}

async function sendStaffMenu(chatId, user) {
  await bot.sendMessage(chatId,
    `👋 Добро пожаловать, *${user.Name}*!\nПанель управления детским садом:`,
    {
      parse_mode: 'Markdown',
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

async function sendAttendanceList(chatId, group, messageId = null) {
  const today = getTodayStr();
  const children = (await getRows('Children')).filter(c => c.Group === group);
  const attendance = await getRows('Attendance');

  const buttons = children.map(c => {
    const rec = attendance.find(a => a.Date === today && a.ChildID === c.ID);
    const status = rec ? rec.Status : 'none';
    const icon = status === 'present' ? '✅' : status === 'absent' ? '❌' : '⬜';
    return [{ text: `${icon} ${c.FullName}`, callback_data: `toggle_att_${c.ID}_${group}` }];
  });

  const text = `📋 *Перекличка — ${group}* (${today})\nНажимайте на ребёнка для смены статуса (✅ Был / ❌ Нет):`;
  if (messageId) {
    return bot.editMessageText(text, {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: buttons }
    }).catch(() => {});
  }
  return bot.sendMessage(chatId, text, {
    parse_mode: 'Markdown',
    reply_markup: { inline_keyboard: buttons }
  });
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

  const text = `💳 *Оплата за ${month} — ${group}*\nНажмите на ребёнка, чтобы поставить или снять отметку об оплате:`;
  if (messageId) {
    return bot.editMessageText(text, {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: buttons }
    }).catch(() => {});
  }
  return bot.sendMessage(chatId, text, {
    parse_mode: 'Markdown',
    reply_markup: { inline_keyboard: buttons }
  });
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
  getUnpaidChildren
};
