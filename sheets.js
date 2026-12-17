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
  Children: ['ID', 'FullName', 'Group', 'ParentName', 'ParentPhone', 'ParentChatId', 'LinkStatus', 'MonthlyFee'],
  Attendance: ['Date', 'ChildID', 'FullName', 'Group', 'Status', 'MarkedBy', 'Timestamp'],
  Payments: ['Month', 'ChildID', 'FullName', 'Group', 'Status', 'Amount', 'MarkedBy', 'PaidAt'],
  Log: ['Key', 'Timestamp'],
  Users: ['ChatID', 'Name', 'Role', 'Group', 'Username'],
  Receipts: ['ID', 'Date', 'Month', 'ChildID', 'FullName', 'Group', 'ParentChatId', 'FileId', 'FileType', 'Status', 'ReviewedBy', 'ReviewedAt']
};

// Короткий кэш чтения: перекличка делает много нажатий подряд,
// а у Google Sheets лимит ~60 чтений в минуту. Кэш сбрасывается при любой записи в лист.
const CACHE_TTL_MS = 8000;
const cache = new Map();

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
        valueInputOption: 'RAW',
        requestBody: { values: [headers] }
      });
    }
  }
}

async function getRows(sheetName) {
  const hit = cache.get(sheetName);
  if (hit && Date.now() - hit.t < CACHE_TTL_MS) return hit.rows;

  const sheets = await getSheets();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: `${sheetName}!A:Z`
  });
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
  cache.set(sheetName, { t: Date.now(), rows: result });
  return result;
}

async function appendRow(sheetName, valuesArray) {
  const sheets = await getSheets();
  await sheets.spreadsheets.values.append({
    spreadsheetId: SPREADSHEET_ID,
    range: `${sheetName}!A:Z`,
    valueInputOption: 'RAW',
    requestBody: { values: [valuesArray] }
  });
  cache.delete(sheetName);
}

async function updateRow(sheetName, rowIndex, valuesArray) {
  const sheets = await getSheets();
  await sheets.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID,
    range: `${sheetName}!A${rowIndex}`,
    valueInputOption: 'RAW',
    requestBody: { values: [valuesArray] }
  });
  cache.delete(sheetName);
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
  cache.delete(sheetName);
}

module.exports = {
  initSpreadsheet,
  getRows,
  appendRow,
  updateRow,
  deleteRow
};
