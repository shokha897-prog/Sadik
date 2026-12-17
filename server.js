// server.js — обновлённые обработчики API с поддержкой оплаты за транспорт
// Встройте эти обработчики в ваш текущий Express-сервер

// Создание / обновление ребёнка
app.post('/api/children', async (req, res) => {
  try {
    const {
      id,
      fullName,
      group,
      parentName = '',
      parentPhone = '',
      monthlyFee = 1700000,
      transportFee = 0,
    } = req.body;

    const childData = {
      id,
      fullName: (fullName || '').trim(),
      group,
      parentName,
      parentPhone,
      parentChatId: '',
      linkStatus: 'unlinked',
      monthlyFee: Number(monthlyFee) || 0,
      transportFee: Number(transportFee) || 0,
    };

    // await addOrUpdateChildInSheet(childData); // использует Children!A:J
    res.json({ ok: true, child: childData });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Обновление оплаты (садик + транспорт)
app.post('/api/payments/update', async (req, res) => {
  try {
    const {
      childId,
      month,
      fullName,
      group,
      status = 'unpaid',
      amount = 0,
      transportAmount = 0,
      markedBy = 'Web Admin',
    } = req.body;

    const paymentData = {
      month,
      childId,
      fullName,
      group,
      status,
      amount: Number(amount) || 0,
      transportAmount: Number(transportAmount) || 0,
      totalAmount: (Number(amount) || 0) + (Number(transportAmount) || 0),
      markedBy,
      paidAt: status === 'paid' ? new Date().toISOString() : '',
    };

    // await updatePaymentInSheet(paymentData); // использует Payments!A:J
    res.json({ ok: true, payment: paymentData });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});
