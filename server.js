require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const multer = require('multer');
const { initSpreadsheet, getRows, appendRow, updateRow, deleteRow } = require('./sheets');
const {
  initBot,
  broadcastToDebtors,
  notifyParentPayment,
  sendAttendanceNotifications,
  setPayment,
  reviewReceipt,
  getFileLink,
  scheduleNotify,
  verifyTrustedDeviceToken
} = require('./bot');

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

app.set('trust proxy', 1); // Render стоит за прокси: нужно, чтобы cookie получали флаг Secure
app.use(cors());
app.use(express.json());

// Адрес для сервисов мониторинга (UptimeRobot и т.п.): без пароля, ничего не раскрывает.
// Регулярные запросы сюда не дают бесплатному серверу Render «заснуть».
app.get('/health', (req, res) => res.type('text').send('ok'));

/* ───────── Вход по паролю (страница login.html) ─────────
   Задайте PANEL_PASSWORD в переменных окружения на хостинге.
   После входа (или перехода по кнопке из бота) браузер получает
   подписанную cookie, чтобы устройство запомнилось и больше не просило пароль. */
const PANEL_PASSWORD = process.env.PANEL_PASSWORD;
const SESSION_COOKIE = 'panel_session';
const DEVICE_COOKIE = 'sadik_device';
const SESSION_DAYS = 30;
const DEVICE_DAYS = 365;

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const sign = (value) => crypto.createHmac('sha256', PANEL_PASSWORD).update(value).digest('hex');

function makeToken() {
  const exp = String(Date.now() + SESSION_DAYS * 86400000);
  return exp + '.' + sign(exp);
}

function validToken(token) {
  if (!PANEL_PASSWORD) return false;
  const [exp, sig] = String(token || '').split('.');
  if (!exp || !sig || !/^\d+$/.test(exp) || Number(exp) < Date.now()) return false;
  return safeEqual(sig, sign(exp));
}

function getCookie(req, name) {
  const part = String(req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(name + '='));
  return part ? decodeURIComponent(part.slice(name.length + 1)) : '';
}

function hasTrustedDevice(req) {
  const deviceToken = getCookie(req, DEVICE_COOKIE);
  return Boolean(deviceToken && verifyTrustedDeviceToken(deviceToken));
}

// Защита от подбора пароля: не больше 8 неудачных попыток за 15 минут с одного адреса
const failedLogins = new Map();
function tooManyAttempts(ip) {
  const now = Date.now();
  const recent = (failedLogins.get(ip) || []).filter(t => now - t < 15 * 60000);
  failedLogins.set(ip, recent);
  return recent.length >= 8;
}

const cookieOptions = (req) => ({ httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/' });

// Вход администратора по кнопке из Telegram-бота + запоминание устройства на 1 год
app.get('/auth/device', (req, res) => {
  const token = String(req.query.token || '');
  const data = verifyTrustedDeviceToken(token);
  if (!data) {
    return res.status(403).send('Ссылка недействительна или устарела. Откройте меню /start в боте заново.');
  }

  res.cookie(DEVICE_COOKIE, token, { ...cookieOptions(req), maxAge: DEVICE_DAYS * 86400000 });
  if (PANEL_PASSWORD) {
    res.cookie(SESSION_COOKIE, makeToken(), { ...cookieOptions(req), maxAge: SESSION_DAYS * 86400000 });
  }
  return res.redirect('/');
});

app.get('/login', (req, res) => {
  if (!PANEL_PASSWORD) return res.status(503).send('Сайт закрыт: задайте PANEL_PASSWORD на хостинге');
  if (validToken(getCookie(req, SESSION_COOKIE)) || hasTrustedDevice(req)) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'login.html'));
});

app.post('/login', (req, res) => {
  if (!PANEL_PASSWORD) return res.status(503).json({ error: 'Сайт закрыт: задайте PANEL_PASSWORD на хостинге' });
  if (tooManyAttempts(req.ip)) return res.status(429).json({ error: 'Слишком много попыток. Подождите 15 минут.' });
  const password = req.body && req.body.password;
  if (typeof password === 'string' && safeEqual(password, PANEL_PASSWORD)) {
    failedLogins.delete(req.ip);
    res.cookie(SESSION_COOKIE, makeToken(), { ...cookieOptions(req), maxAge: SESSION_DAYS * 86400000 });
    return res.json({ success: true });
  }
  failedLogins.get(req.ip).push(Date.now());
  res.status(401).json({ error: 'Неверный пароль' });
});

app.get('/logout', (req, res) => {
  res.clearCookie(SESSION_COOKIE, cookieOptions(req));
  res.clearCookie(DEVICE_COOKIE, cookieOptions(req));
  res.redirect('/login');
});

app.use((req, res, next) => {
  if (hasTrustedDevice(req)) return next();
  if (!PANEL_PASSWORD) return res.status(503).send('Сайт закрыт: задайте PANEL_PASSWORD на хостинге');
  if (validToken(getCookie(req, SESSION_COOKIE))) return next();
  // Старый способ (окно браузера с паролем) оставлен для совместимости
  const [scheme, encoded] = (req.headers.authorization || '').split(' ');
  if (scheme === 'Basic' && encoded) {
    const pass = Buffer.from(encoded, 'base64').toString().split(':').slice(1).join(':');
    if (safeEqual(pass, PANEL_PASSWORD)) return next();
  }
  if (req.path.startsWith('/api')) return res.status(401).json({ error: 'Нужно войти заново: обновите страницу' });
  res.redirect('/login');
});

function getTodayStr() {
  const now = new Date();
  const local = new Date(now.getTime() + 5 * 3600000);
  return local.toISOString().split('T')[0];
}

function getCurrentMonthStr() {
  return getTodayStr().slice(0, 7);
}

app.get('/api/dashboard', async (req, res) => {
  try {
    const date = req.query.date || getTodayStr();
    const month = req.query.month || date.slice(0, 7);

    const [children, attendance, payments, users] = await Promise.all([
      getRows('Children'),
      getRows('Attendance'),
      getRows('Payments'),
      getRows('Users')
    ]);

    const dayAttendance = attendance.filter(a => a.Date === date);
    const monthPayments = payments.filter(p => p.Month === month);

    const enrichedChildren = children.map(child => {
      const att = dayAttendance.find(a => a.ChildID === child.ID);
      const pay = monthPayments.find(p => p.ChildID === child.ID);
      const isPaid = !!pay && pay.Status === 'paid';
      return {
        ...child,
        attendanceStatus: att ? att.Status : 'none',
        paymentStatus: isPaid ? 'paid' : 'unpaid',
        paidAmount: isPaid ? pay.Amount : '',
        paidAt: pay ? pay.PaidAt : '',
        paymentMarkedBy: pay ? pay.MarkedBy : ''
      };
    });

    res.json({
      date,
      month,
      children: enrichedChildren,
      usersCount: users.length
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/children', async (req, res) => {
  try {
    const { fullName, group, parentName, parentPhone, monthlyFee } = req.body;
    if (!fullName || !group) return res.status(400).json({ error: 'Укажите ФИО и группу' });
    const id = 'CH-' + Date.now().toString().slice(-6);
    await appendRow('Children', [id, fullName, group, parentName || '', parentPhone || '', '', 'unlinked', monthlyFee || '']);
    res.json({ success: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/children/:id', async (req, res) => {
  try {
    const children = await getRows('Children');
    const target = children.find(c => c.ID === req.params.id);
    if (!target) return res.status(404).json({ error: 'Не найдено' });
    await deleteRow('Children', target._rowIndex);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Отметка посещаемости. Родителям НЕ отправляет — для этого есть /api/attendance/send
app.post('/api/attendance', async (req, res) => {
  try {
    const { childId, date, status, markedBy } = req.body;
    if (status !== 'present' && status !== 'absent') {
      return res.status(400).json({ error: 'Статус должен быть present или absent' });
    }
    const targetDate = date || getTodayStr();
    const children = await getRows('Children');
    const child = children.find(c => c.ID === childId);
    if (!child) return res.status(404).json({ error: 'Ребёнок не найден' });

    const attendance = await getRows('Attendance');
    const existing = attendance.find(a => a.Date === targetDate && a.ChildID === childId);
    const row = [targetDate, child.ID, child.FullName, child.Group, status, markedBy || 'Сайт', new Date().toISOString()];

    if (!existing) {
      await appendRow('Attendance', row);
    } else {
      await updateRow('Attendance', existing._rowIndex, row);
    }
    // Автоматическая отправка только если ребёнок не пришёл (absent)
    if (status === 'absent') {
      scheduleNotify(child.ID, targetDate);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Кнопка «Отправить отсутствующим»: СМС уходит ТОЛЬКО родителям детей со статусом 'absent'
app.post('/api/attendance/send', async (req, res) => {
  try {
    const { group, date } = req.body;
    const result = await sendAttendanceNotifications({
      group: group || null,
      date: date || getTodayStr(),
      by: 'Сайт',
      onlyAbsent: true
    });
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('Attendance send error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/payments', async (req, res) => {
  try {
    const { childId, month, status, markedBy, amount } = req.body;
    if (status !== 'paid' && status !== 'unpaid') {
      return res.status(400).json({ error: 'Статус должен быть paid или unpaid' });
    }
    const targetMonth = month || getCurrentMonthStr();
    const children = await getRows('Children');
    const child = children.find(c => c.ID === childId);
    if (!child) return res.status(404).json({ error: 'Ребёнок не найден' });

    const { changed } = await setPayment(child, targetMonth, status, amount, markedBy || 'Сайт');
    if (status === 'paid' && changed) {
      notifyParentPayment(child, targetMonth).catch(e => console.error('Notify payment error:', e.message));
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ───────── Чеки об оплате ───────── */

app.get('/api/receipts', async (req, res) => {
  try {
    const receipts = await getRows('Receipts');
    const list = receipts
      .slice()
      .reverse()
      .slice(0, 100)
      .map(r => ({
        id: r.ID,
        date: r.Date,
        month: r.Month,
        childId: r.ChildID,
        fullName: r.FullName,
        group: r.Group,
        fileType: r.FileType,
        status: r.Status,
        reviewedBy: r.ReviewedBy,
        fileUrl: `/api/receipts/${encodeURIComponent(r.ID)}/file`
      }));
    res.json({ receipts: list });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.pdf': 'application/pdf' };

// Файл чека берём из Telegram и отдаём через сервер, чтобы токен бота не попал в браузер
app.get('/api/receipts/:id/file', async (req, res) => {
  try {
    const receipt = (await getRows('Receipts')).find(r => r.ID === req.params.id);
    if (!receipt) return res.status(404).json({ error: 'Чек не найден' });

    const url = await getFileLink(receipt.FileId);
    https.get(url, upstream => {
      if (upstream.statusCode !== 200) {
        upstream.resume();
        return res.status(502).json({ error: 'Telegram не отдал файл' });
      }
      const ext = path.extname(new URL(url).pathname).toLowerCase();
      res.set('Content-Type', MIME[ext] || upstream.headers['content-type'] || 'application/octet-stream');
      res.set('Cache-Control', 'private, max-age=3600');
      upstream.pipe(res);
    }).on('error', err => {
      if (!res.headersSent) res.status(502).json({ error: err.message });
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/receipts/:id/review', async (req, res) => {
  try {
    const { action, markedBy } = req.body;
    if (action !== 'approve' && action !== 'reject') {
      return res.status(400).json({ error: 'action должен быть approve или reject' });
    }
    const result = await reviewReceipt(req.params.id, action === 'approve', markedBy || 'Сайт');
    if (result.error) return res.status(400).json({ error: result.error });
    res.json({ success: true, status: result.status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Напоминание должникам по СМС. Текст не указан: берётся шаблон на языке каждого родителя.
// Картинки в СМС не отправляются.
app.post('/api/broadcast-debtors', upload.single('image'), async (req, res) => {
  try {
    const month = req.body.month || getCurrentMonthStr();
    const text = (req.body.text || '').trim() || null;

    const result = await broadcastToDebtors({ month, text });

    res.json({ success: true, ...result });
  } catch (err) {
    console.error('Broadcast error:', err);
    res.status(500).json({ error: err.message });
  }
});

// СМС: страница /sms, тексты СМС, объявления, тестовое СМС (после проверки пароля выше)
app.use(require('./sms-routes'));

const backup = require('./backup');
backup.register(app);
require('./manage')(app);

app.use('/api', (req, res) => res.status(404).json({ error: 'Не найдено' }));

// Отдаём только страницу сайта, а не все файлы проекта (раньше через static были видны исходники)
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

const PORT = process.env.PORT || 8000;

async function start() {
  try {
    await initSpreadsheet();
    console.log('Google Spreadsheet initialized successfully.');
  } catch (e) {
    console.error('Failed to init spreadsheet:', e.message);
  }

  initBot();
  backup.start();

  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
}

start();
