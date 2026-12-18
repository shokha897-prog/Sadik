// sms-routes.js — все маршруты сайта для СМС одним файлом.
// Подключение в server.js одной строкой, ПОСЛЕ проверки пароля (чтобы маршруты были защищены):
//   app.use(require('./sms-routes'));

const path = require('path');
const express = require('express');
const { sendSms } = require('./sms');
const { listTemplates, saveTemplate, resetTemplate } = require('./templates');
const { sendAnnouncement, announceStatus, listGroups } = require('./announce');

const router = express.Router();
router.use(express.json());

const wrap = (fn) => async (req, res) => {
  try {
    res.json({ ok: true, ...(await fn(req)) });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
};

// Страница редактирования текстов и отправки объявлений
router.get('/sms', (req, res) => res.sendFile(path.join(__dirname, 'sms.html')));

router.get('/api/templates', wrap(async () => ({ templates: await listTemplates() })));
router.post('/api/templates', wrap(async (req) => {
  await saveTemplate(req.body.key, req.body.ru, req.body.uz);
  return {};
}));
router.delete('/api/templates/:key', wrap(async (req) => {
  await resetTemplate(req.params.key);
  return {};
}));

router.get('/api/sms/groups', wrap(async () => ({ groups: await listGroups() })));
router.post('/api/announce', wrap(async (req) => sendAnnouncement(req.body || {})));
router.get('/api/announce/status', wrap(async () => announceStatus()));

router.post('/api/sms/test', wrap(async (req) => {
  const ok = await sendSms(req.body.phone, 'Test SMS from kindergarten site.');
  if (!ok) {
    throw new Error('Не удалось отправить. Проверьте номер, логин и пароль SMS Gate и что телефон онлайн.');
  }
  return {};
}));

module.exports = router;
