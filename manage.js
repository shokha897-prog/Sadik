const { getRows, updateRow } = require('./sheets');
const { safeSendToParent } = require('./bot');

module.exports = (app) => {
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

  route('post', '/api/manage/child', async (req, res) => {
    const c = (await getRows('Children')).find(x => x.ID === req.body.id);
    if (!c) return res.status(404).json({ error: 'Не найдено' });
    const { fullName, group, fee, unlink } = req.body;
    await updateRow('Children', c._rowIndex, [c.ID, fullName || c.FullName, group || c.Group, c.ParentName, c.ParentPhone,
      unlink ? '' : c.ParentChatId, unlink ? 'unlinked' : c.LinkStatus, fee ?? c.MonthlyFee]);
    res.json({ success: true });
  });

  route('post', '/api/manage/remind', async (req, res) => {
    const [children, attendance, payments] = await all();
    const c = children.find(x => x.ID === req.body.id);
    const months = c ? debtMonths(c, attendance, payments) : [];
    const sent = months.length > 0 && await safeSendToParent(c, `Напоминаем об оплате за ${c.FullName}: ${months.join(', ')}.`);
    res.json({ sent });
  });

  route('post', '/api/manage/announce', async (req, res) => {
    const { text, group } = req.body;
    if (!text) return res.status(400).json({ error: 'Напишите текст' });
    const list = (await getRows('Children')).filter(c => c.ParentChatId && (!group || c.Group === group));
    const unique = [...new Map(list.map(c => [c.ParentChatId, c])).values()];
    let sent = 0;
    for (const c of unique) if (await safeSendToParent(c, `📢 ${text}`)) sent++;
    res.json({ sent });
  });

  route('get', '/api/manage/backup', async (req, res) => {
    const data = {};
    for (const s of ['Children', 'Attendance', 'Payments', 'Users', 'Receipts']) data[s] = await getRows(s);
    res.attachment(`backup-${new Date().toISOString().slice(0, 10)}.json`).send(JSON.stringify(data, null, 2));
  });
};
