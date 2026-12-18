// payments.js — оплата за сад и за транспорт (лист Payments).
// В листе уже есть колонки: Amount (сад), TransportAmount (транспорт), TotalAmount (итого).
// Статус «оплачено / не оплачено» один на месяц и относится ко всей сумме (сад + транспорт).
// Подключается из manage.js строкой: require('./payments')(app);
//
// Маршруты (после входа по паролю):
//   GET  /api/pay/dashboard?date=YYYY-MM-DD&month=YYYY-MM  — дети с суммами за сад и транспорт
//   POST /api/pay/set  { childId, month, status, garden, transport } — отметить / снять оплату

const { getRows, appendRow, updateRow } = require('./sheets');
const { notifyParentPayment } = require('./bot');

const DEFAULT_COLS = ['Month', 'ChildID', 'FullName', 'Group', 'Status', 'Amount', 'MarkedBy', 'PaidAt', 'TransportAmount', 'TotalAmount'];

const num = (v) => Number(String(v == null ? '' : v).replace(/[^\d.]/g, '')) || 0;
const provided = (v) => v !== undefined && v !== null && v !== '';
// Старые строки могут хранить месяц как «2026-12-01»: сравниваем только год и месяц
const monthOf = (v) => String(v || '').trim().slice(0, 7);
const todayStr = () => new Date(Date.now() + 5 * 3600000).toISOString().slice(0, 10);

// Порядок колонок берём из листа, чтобы не затереть ничего лишнего
function columns(rows) {
  return rows[0] ? Object.keys(rows[0]).filter((k) => k !== '_rowIndex') : DEFAULT_COLS.slice();
}

function keysOf(cols) {
  return {
    transport: cols.find((k) => /transport|транспорт/i.test(k)) || 'TransportAmount',
    total: cols.find((k) => /total|итого/i.test(k)) || 'TotalAmount',
  };
}

// Строки оплаты ребёнка за месяц (бывают дубли: старые строки и строки, созданные сайтом)
function lookup(rows, childId, month) {
  const list = rows.filter((p) => p.ChildID === childId && monthOf(p.Month) === month);
  if (!list.length) return null;
  const primary =
    list.find((p) => p.Status === 'paid') ||
    list.find((p) => p.Month === month) ||
    list[list.length - 1];
  return { list, primary };
}

function amountsOf(found, transportKey) {
  if (!found) return { garden: 0, transport: 0 };
  const first = (key) => num(found.primary[key]) || found.list.map((p) => num(p[key])).find(Boolean) || 0;
  return { garden: first('Amount'), transport: first(transportKey) };
}

const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    console.error('[payments]', e);
    res.status(500).json({ error: e.message });
  }
};

module.exports = (app) => {
  app.get('/api/pay/dashboard', wrap(async (req, res) => {
    const date = req.query.date || todayStr();
    const month = req.query.month || date.slice(0, 7);
    const [children, attendance, payments] = await Promise.all([
      getRows('Children'),
      getRows('Attendance'),
      getRows('Payments'),
    ]);
    const tk = keysOf(columns(payments)).transport;
    // Если в листе Children есть колонка с суммой транспорта (например, TransportFee), используем её
    const childTk = Object.keys(children[0] || {}).find((k) => /transport|транспорт/i.test(k));
    const day = attendance.filter((a) => a.Date === date);

    const out = children.map((child) => {
      const att = day.find((a) => a.ChildID === child.ID);
      const found = lookup(payments, child.ID, month);
      const a = amountsOf(found, tk);
      const gardenAmount = a.garden || num(child.MonthlyFee);
      const transportAmount = a.transport || (childTk ? num(child[childTk]) : 0);

      // Последняя известная сумма транспорта: подсказка в окне оплаты
      let transportSuggest = 0;
      for (let i = payments.length - 1; i >= 0; i--) {
        if (payments[i].ChildID === child.ID && num(payments[i][tk]) > 0) {
          transportSuggest = num(payments[i][tk]);
          break;
        }
      }

      return {
        ...child,
        attendanceStatus: att ? att.Status : 'none',
        paymentStatus: found && found.primary.Status === 'paid' ? 'paid' : 'unpaid',
        gardenAmount,
        transportAmount,
        totalAmount: gardenAmount + transportAmount,
        transportSuggest,
        paidAt: found ? found.primary.PaidAt : '',
        paymentMarkedBy: found ? found.primary.MarkedBy : '',
      };
    });

    res.json({ date, month, children: out });
  }));

  app.post('/api/pay/set', wrap(async (req, res) => {
    const body = req.body || {};
    const status = body.status;
    const month = body.month || todayStr().slice(0, 7);
    if (status !== 'paid' && status !== 'unpaid') {
      return res.status(400).json({ error: 'Статус должен быть paid или unpaid' });
    }
    const child = (await getRows('Children')).find((c) => c.ID === body.childId);
    if (!child) return res.status(404).json({ error: 'Ребёнок не найден' });

    const rows = await getRows('Payments');
    const cols = columns(rows);
    const k = keysOf(cols);
    for (const name of [k.transport, k.total]) if (!cols.includes(name)) cols.push(name);

    const found = lookup(rows, child.ID, month);
    const cur = amountsOf(found, k.transport);
    const garden = provided(body.garden) ? num(body.garden) : (cur.garden || num(child.MonthlyFee));
    const transport = provided(body.transport) ? num(body.transport) : cur.transport;
    const wasPaid = !!found && found.primary.Status === 'paid';

    const row = {};
    for (const c of cols) row[c] = found && found.primary[c] != null ? found.primary[c] : '';
    const paidAt = status === 'paid' ? (wasPaid && row.PaidAt ? row.PaidAt : new Date().toISOString()) : '';
    Object.assign(row, {
      Month: month, // заодно приводим месяц к виду YYYY-MM
      ChildID: child.ID,
      FullName: child.FullName,
      Group: child.Group,
      Status: status,
      Amount: garden,
      MarkedBy: body.markedBy || 'Сайт',
      PaidAt: paidAt,
    });
    row[k.transport] = transport;
    row[k.total] = garden + transport;

    const values = cols.map((c) => (row[c] == null ? '' : row[c]));
    if (found) await updateRow('Payments', found.primary._rowIndex, values);
    else await appendRow('Payments', values);

    if (status === 'paid' && !wasPaid) {
      notifyParentPayment(child, month).catch((e) => console.error('[payments] SMS:', e.message));
    }
    res.json({ success: true, garden, transport, total: garden + transport });
  }));
};
