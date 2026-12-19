const { getRows, updateRow } = require('./sheets');
const { safeSendToParent } = require('./bot');
const { renderFor } = require('./templates');
const { sendAnnouncement } = require('./announce');

module.exports = (app) => {
  // Оплата за сад и транспорт (маршруты /api/pay/*)
  require('./payments')(app);
  // Сотрудники: перекличка, удержания из зарплаты, объявления (маршруты /api/staff*)
  require('./staff').register(app);

  const route = (method, url, fn) => app[method](url, async (req, res) => {
    try { await fn(req, res); } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
  });
  const all = () => Promise.all(['Children', 'Attendance', 'Payments'].map(getRows));
  // Долг: месяцы, когда ребёнок посещал сад, а оплата не отмечена
  const debtMonths = (c, att, pay) => [...new Set(att.filter(a => a.ChildID === c.ID && a.Status === 'present').map(a => a.Date.slice(0, 7)))]
    .filter(m => !pay.some(p => p.ChildID === c.ID && p.Month === m && p.Status === 'paid')).sort();

  app.get('/manage', (req, res) => res.sendFile(__dirname + '/manage.html'));

  route('get', '/api/manage', async (req, res) => {
    const [children, attendance, payments] = await all();
    res.json({ children: children.map(c => ({ ...c, debt: debtMonths(c, attendance, payments) })), attendance, payments });
  });

  // Изменение ребёнка: ФИО, группа, взнос, телефон родителя и язык СМС (ru, uz, both)
  route('post', '/api/manage/child', async (req, res) => {
    const c = (await getRows('Children')).find(x => x.ID === req.body.id);
    if (!c) return res.status(404).json({ error: 'Не найдено' });
    const { fullName, group, fee, phone, lang, unlink } = req.body;

    const next = { ...c };
    if (fullName) next.FullName = fullName;
    if (group) next.Group = group;
    if (fee !== undefined && fee !== null) next.MonthlyFee = fee;
    if (phone !== undefined && phone !== null) next.ParentPhone = String(phone).trim();
    if (lang !== undefined && lang !== null) next.Lang = String(lang).trim().toLowerCase();
    if (unlink) { next.ParentChatId = ''; next.LinkStatus = 'unlinked'; }

    // Пишем строку целиком в порядке колонок листа: так не затираются дополнительные колонки
    const cols = Object.keys(c).filter(k => k !== '_rowIndex');
    await updateRow('Children', c._rowIndex, cols.map(k => (next[k] == null ? '' : next[k])));
    res.json({ success: true });
  });

  // Напоминание об оплате одному родителю по СМС (текст из шаблона payment_reminder)
  route('post', '/api/manage/remind', async (req, res) => {
    const [children, attendance, payments] = await all();
    const c = children.find(x => x.ID === req.body.id);
    const months = c ? debtMonths(c, attendance, payments) : [];
    const sent = months.length > 0 &&
      await safeSendToParent(c, await renderFor(c, 'payment_reminder', { month: months.join(', ') }));
    res.json({ sent });
  });

  // Объявление родителям по СМС. Идёт в фоне, прогресс виден на странице /sms
  route('post', '/api/manage/announce', async (req, res) => {
    const { text, ru, uz, group } = req.body;
    const r = await sendAnnouncement({ ru: ru != null ? ru : (text || ''), uz: uz || '', group: group || '' });
    res.json({ sent: r.recipients, noPhone: r.noPhone, minutes: r.minutes });
  });

  route('get', '/api/manage/backup', async (req, res) => {
    const data = {};
    for (const s of ['Children', 'Attendance', 'Payments', 'Users', 'Receipts']) data[s] = await getRows(s);
    res.attachment(`backup-${new Date().toISOString().slice(0, 10)}.json`).send(JSON.stringify(data, null, 2));
  });
};
