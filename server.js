require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const multer = require('multer');
const { initSpreadsheet, getRows, appendRow, updateRow, deleteRow } = require('./services/sheets');
const { initBot, broadcastToDebtors } = require('./services/bot');

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'client')));

function getTodayStr() {
  const now = new Date();
  const local = new Date(now.getTime() + 5 * 3600000);
  return local.toISOString().split('T')[0];
}

function getCurrentMonthStr() {
  return getTodayStr().slice(0, 7);
}

// Получить сводные данные (дети + посещаемость за дату + оплаты за месяц)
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
      return {
        ...child,
        attendanceStatus: att ? att.Status : 'none',
        paymentStatus: pay && pay.Status === 'paid' ? 'paid' : 'unpaid',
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

// Добавить ребёнка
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

// Удалить ребёнка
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

// Отметить посещаемость
app.post('/api/attendance', async (req, res) => {
  try {
    const { childId, date, status, markedBy } = req.body;
    const targetDate = date || getTodayStr();
    const children = await getRows('Children');
    const child = children.find(c => c.ID === childId);
    if (!child) return res.status(404).json({ error: 'Ребёнок не найден' });

    const attendance = await getRows('Attendance');
    const existing = attendance.find(a => a.Date === targetDate && a.ChildID === childId);

    if (!existing) {
      await appendRow('Attendance', [targetDate, child.ID, child.FullName, child.Group, status, markedBy || 'Web Admin', new Date().toISOString()]);
    } else {
      await updateRow('Attendance', existing._rowIndex, [targetDate, child.ID, child.FullName, child.Group, status, markedBy || 'Web Admin', new Date().toISOString()]);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Поставить / снять отметку об оплате
app.post('/api/payments', async (req, res) => {
  try {
    const { childId, month, status, markedBy } = req.body;
    const targetMonth = month || getCurrentMonthStr();
    const children = await getRows('Children');
    const child = children.find(c => c.ID === childId);
    if (!child) return res.status(404).json({ error: 'Ребёнок не найден' });

    const payments = await getRows('Payments');
    const existing = payments.find(p => p.Month === targetMonth && p.ChildID === childId);
    const paidAt = status === 'paid' ? new Date().toISOString() : '';

    if (!existing) {
      await appendRow('Payments', [targetMonth, child.ID, child.FullName, child.Group, status, child.MonthlyFee || '', markedBy || 'Web Admin', paidAt]);
    } else {
      await updateRow('Payments', existing._rowIndex, [targetMonth, child.ID, child.FullName, child.Group, status, child.MonthlyFee || '', markedBy || 'Web Admin', paidAt]);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Массовая рассылка должникам в 1 клик (текст + картинка)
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

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'client', 'index.html'));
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
