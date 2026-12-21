const { google } = require('googleapis');

let sheetsClient = null;
const SPREADSHEET_ID = process.env.GOOGLE_SHEET_ID;

// Настройки кэша
const CACHE_TTL_MS = 30 * 1000; // хранить данные листа в памяти 30 секунд
const cache = new Map(); // sheetName -> { data, time }
const inFlight = new Map(); // sheetName -> Promise (защита от дублей параллельных запросов)

function invalidateCache(sheetName) {
  if (sheetName) {
    cache.delete(sheetName);
  } else {
    cache.clear();
  }
}

// Повтор запроса при ошибке лимита (429 / Quota exceeded)
async function withRetry(fn, retries = 4) {
  for (let i = 0; i < retries; i++) {
    try {
      return await fn();
    } catch (err) {
      const msg = String(err.message || '');
      const status = err.code || (err.response && err.response.status);
      const isQuota = status === 429 || msg.includes('Quota exceeded') || msg.includes('RESOURCE_EXHAUSTED');
      if (isQuota && i < retries - 1) {
        const delay = 2000 * Math.pow(2, i); // 2с, 4с, 8с, 16с
        console.warn(`[sheets] Лимит запросов, жду ${delay / 1000}с перед повтором...`);
        await new Promise(r => setTimeout(r, delay));
        continue;
      }
      throw err;
    }
  }
}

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
  Staff: ['ID', 'FullName', 'Position', 'Group', 'Phone', 'ChatID', 'MonthlySalary', 'Lang'],
  StaffAttendance: ['Date', 'StaffID', 'FullName', 'Status', 'MarkedBy', 'Timestamp'],
  Salary: ['Month', 'StaffID', 'FullName', 'BaseSalary', 'AbsentDays', 'LateCount', 'Deduction', 'NetSalary', 'UpdatedAt']
};

const EXTRA_COLUMNS = {
  Children: ['Lang']
};

function colLetter(n) {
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
  const meta = await withRetry(() => sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID }));
  const existingTitles = meta.data.sheets.map(s => s.properties.title);

  const requests = [];
  for (const title of Object.keys(REQUIRED_SHEETS)) {
    if (!existingTitles.includes(title)) {
      requests.push({ addSheet: { properties: { title } } });
    }
  }

  if (requests.length > 0) {
    await withRetry(() => sheets.spreadsheets.batchUpdate({
      spreadsheetId: SPREADSHEET_ID,
      requestBody: { requests }
    }));
  }

  for (const [title, headers] of Object.entries(REQUIRED_SHEETS)) {
    const res = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: `${title}!A1:Z1`
    }));
    if (!res.data.values || res.data.values.length === 0) {
      await withRetry(() => sheets.spreadsheets.values.update({
        spreadsheetId: SPREADSHEET_ID,
        range: `${title}!A1`,
        valueInputOption: 'USER_ENTERED',
        requestBody: { values: [headers] }
      }));
    }
  }

  for (const [title, extra] of Object.entries(EXTRA_COLUMNS)) {
    const res = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: `${title}!A1:Z1`
    }));
    const headers = (res.data.values && res.data.values[0]) || [];
    const missing = extra.filter(h => !headers.includes(h));
    if (missing.length > 0) {
      await withRetry(() => sheets.spreadsheets.values.update({
        spreadsheetId: SPREADSHEET_ID,
        range: `${title}!${colLetter(headers.length + 1)}1`,
        valueInputOption: 'RAW',
        requestBody: { values: [missing] }
      }));
    }
  }
}

async function getRows(sheetName, { force = false } = {}) {
  const now = Date.now();
  const cached = cache.get(sheetName);
  if (!force && cached && (now - cached.time) < CACHE_TTL_MS) {
    return cached.data;
  }

  if (inFlight.has(sheetName)) {
    return inFlight.get(sheetName);
  }

  const promise = (async () => {
    try {
      const sheets = await getSheets();
      const res = await withRetry(() => sheets.spreadsheets.values.get({
        spreadsheetId: SPREADSHEET_ID,
        range: `${sheetName}!A:Z`
      }));
      const rows = res.data.values || [];
      let result = [];
      if (rows.length > 1) {
        const headers = rows[0];
        result = rows.slice(1).map((row, index) => {
          const obj = { _rowIndex: index + 2 };
          headers.forEach((h, i) => {
            obj[h] = row[i] || '';
          });
          return obj;
        });
      }
      cache.set(sheetName, { data: result, time: Date.now() });
      return result;
    } finally {
      inFlight.delete(sheetName);
    }
  })();

  inFlight.set(sheetName, promise);
  return promise;
}

async function appendRow(sheetName, valuesArray) {
  const sheets = await getSheets();
  await withRetry(() => sheets.spreadsheets.values.append({
    spreadsheetId: SPREADSHEET_ID,
    range: `${sheetName}!A:Z`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [valuesArray] }
  }));
  invalidateCache(sheetName);
}

async function updateRow(sheetName, rowIndex, valuesArray) {
  const sheets = await getSheets();
  await withRetry(() => sheets.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID,
    range: `${sheetName}!A${rowIndex}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [valuesArray] }
  }));
  invalidateCache(sheetName);
}

async function deleteRow(sheetName, rowIndex) {
  const sheets = await getSheets();
  const meta = await withRetry(() => sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID }));
  const sheet = meta.data.sheets.find(s => s.properties.title === sheetName);
  if (!sheet) return;
  await withRetry(() => sheets.spreadsheets.batchUpdate({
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
  }));
  invalidateCache(sheetName);
}

module.exports = {
  initSpreadsheet,
  getRows,
  appendRow,
  updateRow,
  deleteRow,
  invalidateCache
};
