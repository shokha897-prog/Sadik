require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const https = require('https');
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
  scheduleNotify
} = require('./bot');

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

app.use(cors());
app.use(express.json());

// Адрес для сервисов мониторинга (UptimeRobot и т.п.): без пароля, ничего не раскрывает.
// Регулярные запросы сюда не дают бесплатному серверу Render «заснуть».
app.get('/health', (req, res) => res.type('text').send('ok'));

// Защита паролем (необязательно): задайте PANEL_PASSWORD в переменных окружения,
// и браузер будет спрашивать пароль (логин — любой).
const PANEL_PASSWORD = process.env.PANEL_PASSWORD;
{
  app.use((req, res, next) => {
    if (!PANEL_PASSWORD) return res.status(503).send('Сайт закрыт: задайте PANEL_PASSWORD на хостинге');
    const [scheme, encoded] = (req.headers.authorization || '').split(' ');
    if (scheme === 'Basic' && encoded) {
      const pass = Buffer.from(encoded, 'base64').toString().split(':').slice(1).join(':');
      if (pass === PANEL_PASSWORD) return next();
    }
    res.set('WWW-Authenticate', 'Basic realm="Panel"');
    res.status(401).send('Нужен пароль');
  });
}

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
    scheduleNotify(child.ID, targetDate);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Кнопка «Отправить родителям»: итоги переклички группы (пришёл / не пришёл)
app.post('/api/attendance/send', async (req, res) => {
  try {
    const { group, date } = req.body;
    const result = await sendAttendanceNotifications({ group: group || null, date: date || getTodayStr(), by: 'Сайт' });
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

/* ───────── Чеки об оплате (присылают родители через бота) ───────── */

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

app.post('/api/broadcast-debtors', upload.single('image'), async (req, res) => {
  try {
    const month = req.body.month || getCurrentMonthStr();
    const text = req.body.text || 'Напоминаем об оплате за детский сад за текущий месяц.';
    const photoBuffer = req.file ? req.file.buffer : null;
    const photoFilename = req.file ? req.file.originalname : 'reminder.jpg';

    const result = await broadcastToDebtors({
      month,
      text,
      photoBuffer,
      photoFilename
    });

    res.json({ success: true, ...result });
  } catch (err) {
    console.error('Broadcast error:', err);
    res.status(500).json({ error: err.message });
  }
});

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

  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
}

start();
