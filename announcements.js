// announcements.js — модуль раздела «Объявления» для проекта Sadik
// Подключение в server.js:
//   const announcementsRouter = require('./announcements');
//   app.use('/api/announcements', announcementsRouter);
//
// Для работы используются уже настроенные на Render переменные окружения:
//   SMSGATE_USER, SMSGATE_PASS, TELEGRAM_BOT_TOKEN, PANEL_PASSWORD

const express = require('express');
const router = express.Router();

// Нормализация номера телефона Узбекистана к формату +998XXXXXXXXX
function normalizeUzPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return null;
  if (digits.length === 12 && digits.startsWith('998')) {
    return '+' + digits;
  }
  if (digits.length === 9) {
    return '+998' + digits;
  }
  return null;
}

// Отправка одного SMS через облачный шлюз SMSGate
async function sendSmsGate(phone, message) {
  const user = process.env.SMSGATE_USER;
  const pass = process.env.SMSGATE_PASS;
  if (!user || !pass) {
    throw new Error('Не заданы SMSGATE_USER или SMSGATE_PASS в переменных окружения Render');
  }

  const normalized = normalizeUzPhone(phone);
  if (!normalized) {
    throw new Error(`Некорректный номер телефона: ${phone}`);
  }

  const auth = Buffer.from(`${user}:${pass}`).toString('base64');
  const response = await fetch('https://api.sms-gate.app/3rdparty/v1/message', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Basic ${auth}`
    },
    body: JSON.stringify({
      textMessage: { text: message },
      phoneNumbers: [normalized]
    })
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`SMSGate HTTP ${response.status}: ${errText}`);
  }

  return await response.json();
}

// Отправка одного сообщения через Telegram Bot API
async function sendTelegram(chatId, message) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    throw new Error('Не задан TELEGRAM_BOT_TOKEN в переменных окружения Render');
  }

  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: message
    })
  });

  const data = await response.json();
  if (!response.ok || !data.ok) {
    throw new Error(`Telegram API: ${data.description || response.status}`);
  }
  return data;
}

// POST /api/announcements/send
// Body:
// {
//   "title": "Заголовок объявления",
//   "message": "Текст объявления",
//   "channel": "sms" | "telegram" | "both",
//   "recipients": [
//     { "name": "Хайдарова Саида", "phone": "+998915316446", "chatId": "" }
//   ]
// }
router.post('/send', async (req, res) => {
  try {
    const { title = '', message = '', channel = 'sms', recipients = [] } = req.body || {};

    if (!message || !message.trim()) {
      return res.status(400).json({ error: 'Введите текст объявления' });
    }
    if (!Array.isArray(recipients) || recipients.length === 0) {
      return res.status(400).json({ error: 'Список получателей пуст' });
    }

    const fullText = title.trim() ? `${title.trim()}\n\n${message.trim()}` : message.trim();

    let sent = 0;
    let failed = 0;
    const details = [];

    for (const r of recipients) {
      const result = {
        name: r.name || 'Родитель',
        phone: r.phone || '',
        chatId: r.chatId || '',
        sms: null,
        telegram: null
      };

      let deliveredAny = false;

      if (channel === 'sms' || channel === 'both') {
        if (r.phone) {
          try {
            await sendSmsGate(r.phone, fullText);
            result.sms = 'sent';
            deliveredAny = true;
          } catch (err) {
            result.sms = `error: ${err.message}`;
          }
        } else {
          result.sms = 'skipped: no phone';
        }
      }

      if (channel === 'telegram' || channel === 'both') {
        if (r.chatId) {
          try {
            await sendTelegram(r.chatId, fullText);
            result.telegram = 'sent';
            deliveredAny = true;
          } catch (err) {
            result.telegram = `error: ${err.message}`;
          }
        } else {
          result.telegram = 'skipped: not linked';
        }
      }

      if (deliveredAny) {
        sent += 1;
      } else {
        failed += 1;
      }
      details.push(result);
    }

    return res.json({
      ok: true,
      sent,
      failed,
      total: recipients.length,
      details
    });
  } catch (err) {
    console.error('Ошибка отправки объявления:', err);
    return res.status(500).json({ error: err.message || 'Внутренняя ошибка сервера' });
  }
});

module.exports = router;
