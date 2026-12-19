const { google } = require('googleapis');

let sheetsClient = null;
const SPREADSHEET_ID = process.env.GOOGLE_SHEET_ID;

function getCredentials() {
  if (!process.env.GOOGLE_CREDENTIALS_JSON) {
    throw new Error('GOOGLE_CREDENTIALS_JSON is not set');
  }
  return JSON.parse(process.env.GOOGLE_CREDENTIALS_JSON);
}

async function getSheets() {
  if (sheetsClient) return sheetsClient;
  const auth = new google.auth.GoogleAuth({
    credentials: getCredentials(),
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  sheetsClient = google.sheets({ version: 'v4', auth });
  return sheetsClient;
}

const REQUIRED_SHEETS = {
  Children: ['ID', 'FullName', 'Group', 'ParentName', 'ParentPhone', 'ParentChatId', 'LinkStatus', 'MonthlyFee', 'Lang'],
  Attendance: ['Date', 'ChildID', 'FullName', 'Group', 'Status', 'MarkedBy', 'Timestamp'],
  Payments: ['Month', 'ChildID', 'FullName', 'Group', 'Status', 'Amount', 'MarkedBy', 'PaidAt'],
  Users: ['ChatID', 'Name', 'Role', 'Group', 'Username'],
  Templates: ['Key', 'RU', 'UZ', 'UpdatedAt'],
  Log: ['Key', 'Time'],
  Receipts: ['ID', 'Date', 'Month', 'ChildID', 'FullName', 'Group', 'ParentChatId', 'FileId', 'FileType', 'Status', 'ReviewedBy', 'ReviewedAt'],
  // Сотрудники: карточки, перекличка и расчёт зарплаты с удержаниями
  Staff: ['ID', 'FullName', 'Position', 'Group', 'Phone', 'ChatID', 'MonthlySalary', 'Lang'],
  StaffAttendance: ['Date', 'StaffID', 'FullName', 'Status', 'MarkedBy', 'Timestamp'],
  Salary: ['Month', 'StaffID', 'FullName', 'BaseSalary', 'AbsentDays', 'LateCount', 'Deduction', 'NetSalary', 'UpdatedAt']
};

// Колонки, которые нужно дописать в уже существующие листы (если таких заголовков ещё нет).
// Lang: язык СМС для родителя (ru, uz или both).
const EXTRA_COLUMNS = {
  Children: ['Lang']
};

function colLetter(n) { // 1 -> A, 27 -> AA
  let s = '';
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

async function initSpreadsheet() {
  const sheets = await getSheets();
  const meta = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
  const existingTitles = meta.data.sheets.map(s => s.properties.title);

  const requests = [];
  for (const title of Object.keys(REQUIRED_SHEETS)) {
    if (!existingTitles.includes(title)) {
      requests.push({ addSheet: { properties: { title } } });
    }
  }

  if (requests.length > 0) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: SPREADSHEET_ID,
      requestBody: { requests }
    });
  }

  for (const [title, headers] of Object.entries(REQUIRED_SHEETS)) {
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: `${title}!A1:Z1`
    });
    if (!res.data.values || res.data.values.length === 0) {
      await sheets.spreadsheets.values.update({
        spreadsheetId: SPREADSHEET_ID,
        range: `${title}!A1`,
        valueInputOption: 'USER_ENTERED',
        requestBody: { values: [headers] }
      });
    }
  }

  // Дописываем недостающие колонки в конец строки заголовков (например, Lang в Children)
  for (const [title, extra] of Object.entries(EXTRA_COLUMNS)) {
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: `${title}!A1:Z1`
    });
    const headers = (res.data.values && res.data.values[0]) || [];
    const missing = extra.filter(h => !headers.includes(h));
    if (missing.length > 0) {
      await sheets.spreadsheets.values.update({
        spreadsheetId: SPREADSHEET_ID,
        range: `${title}!${colLetter(headers.length + 1)}1`,
        valueInputOption: 'RAW',
        requestBody: { values: [missing] }
      });
    }
  }
}

async function getRows(sheetName) {
  const sheets = await getSheets();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: `${sheetName}!A:Z`
  });
  const rows = res.data.values || [];
  if (rows.length <= 1) return [];
  const headers = rows[0];
  return rows.slice(1).map((row, index) => {
    const obj = { _rowIndex: index + 2 };
    headers.forEach((h, i) => {
      obj[h] = row[i] || '';
    });
    return obj;
  });
}

async function appendRow(sheetName, valuesArray) {
  const sheets = await getSheets();
  await sheets.spreadsheets.values.append({
    spreadsheetId: SPREADSHEET_ID,
    range: `${sheetName}!A:Z`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [valuesArray] }
  });
}

async function updateRow(sheetName, rowIndex, valuesArray) {
  const sheets = await getSheets();
  await sheets.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID,
    range: `${sheetName}!A${rowIndex}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [valuesArray] }
  });
}

async function deleteRow(sheetName, rowIndex) {
  const sheets = await getSheets();
  const meta = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
  const sheet = meta.data.sheets.find(s => s.properties.title === sheetName);
  if (!sheet) return;
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: SPREADSHEET_ID,
    requestBody: {
      requests: [{
        deleteDimension: {
          range: {
            sheetId: sheet.properties.sheetId,
            dimension: 'ROWS',
            startIndex: rowIndex - 1,
            endIndex: rowIndex
          }
        }
      }]
    }
  });
}

module.exports = {
  initSpreadsheet,
  getRows,
  appendRow,
  updateRow,
  deleteRow
};
