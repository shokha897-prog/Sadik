// manage.js — логика расчёта и отображения оплаты за садик и транспорт

const fmt = (n) => Number(n || 0).toLocaleString('ru-RU');

function updateTotalPreview() {
  const tuition = Number(document.getElementById('monthlyFee')?.value || 0);
  const transport = Number(document.getElementById('transportFee')?.value || 0);
  const preview = document.getElementById('totalFeePreview');
  if (preview) {
    preview.value = fmt(tuition + transport);
  }
}

document.getElementById('monthlyFee')?.addEventListener('input', updateTotalPreview);
document.getElementById('transportFee')?.addEventListener('input', updateTotalPreview);

function renderChildRow(child) {
  const tuition = Number(child.monthlyFee || 0);
  const transport = Number(child.transportFee || 0);
  const total = tuition + transport;

  return `
    <tr>
      <td>${child.id}</td>
      <td>${child.fullName}</td>
      <td>${child.group}</td>
      <td>${fmt(tuition)}</td>
      <td>${transport > 0 ? fmt(transport) : '—'}</td>
      <td><strong>${fmt(total)}</strong></td>
      <td>${child.linkStatus || 'unlinked'}</td>
      <td>
        <button type="button" onclick='fillForm(${JSON.stringify(child)})'>Изменить</button>
      </td>
    </tr>
  `;
}

function fillForm(child) {
  document.getElementById('childId').value = child.id || '';
  document.getElementById('fullName').value = child.fullName || '';
  document.getElementById('group').value = child.group || 'O'rta guruh';
  document.getElementById('monthlyFee').value = child.monthlyFee || 0;
  document.getElementById('transportFee').value = child.transportFee || 0;
  updateTotalPreview();
}

function getChildFormData() {
  return {
    id: document.getElementById('childId').value.trim(),
    fullName: document.getElementById('fullName').value.trim(),
    group: document.getElementById('group').value,
    monthlyFee: Number(document.getElementById('monthlyFee').value || 0),
    transportFee: Number(document.getElementById('transportFee').value || 0),
  };
}

document.getElementById('childForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const payload = getChildFormData();
  const res = await fetch('/api/children', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (res.ok) {
    alert('Сохранено!');
  } else {
    alert('Ошибка при сохранении');
  }
});

updateTotalPreview();
