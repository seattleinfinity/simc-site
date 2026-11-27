const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';
const SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const encoder = new TextEncoder();
let cachedToken;
let cachedTokenExpiry = 0;
let cachedClientEmail;

function base64url(value) {
  const bytes = encoder.encode(JSON.stringify(value));
  return btoa(String.fromCharCode(...bytes)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function privateKeyBytes(value) {
  const pem = value.replace(/\\n/g, '\n').replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '');
  return Uint8Array.from(atob(pem), (character) => character.charCodeAt(0));
}

async function accessToken(env) {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedClientEmail === env.GOOGLE_CLIENT_EMAIL && cachedTokenExpiry > now + 60) return cachedToken;
  if (!env.GOOGLE_CLIENT_EMAIL || !env.GOOGLE_PRIVATE_KEY) throw new Error('Google service-account credentials are not configured');

  const key = await crypto.subtle.importKey(
    'pkcs8', privateKeyBytes(env.GOOGLE_PRIVATE_KEY),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'],
  );
  const issuedAt = now;
  const assertion = `${base64url({ alg: 'RS256', typ: 'JWT' })}.${base64url({
    iss: env.GOOGLE_CLIENT_EMAIL,
    scope: SCOPE,
    aud: TOKEN_URL,
    iat: issuedAt,
    exp: issuedAt + 3600,
  })}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(assertion));
  const jwt = `${assertion}.${btoa(String.fromCharCode(...new Uint8Array(signature))).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')}`;
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
  });
  if (!response.ok) throw new Error(`Google OAuth token request failed (${response.status})`);
  const result = await response.json();
  if (typeof result.access_token !== 'string' || !result.access_token) throw new Error('Google OAuth returned no access token');
  cachedToken = result.access_token;
  cachedClientEmail = env.GOOGLE_CLIENT_EMAIL;
  cachedTokenExpiry = now + (Number(result.expires_in) || 3600);
  return cachedToken;
}

async function googleFetch(url, token, init) {
  const response = await fetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...init?.headers },
  });
  if (!response.ok) throw new Error(`Google Sheets API request failed (${response.status})`);
  return response.json();
}

export async function syncMailingListToSheets(env) {
  if (!env.GOOGLE_SHEET_ID || !env.GOOGLE_SHEET_TAB_NAME) throw new Error('Google Sheet target is not configured');
  const { results } = await env.MAILING_LIST_DB.prepare(
    'SELECT email, subscribed_at FROM mailing_list_subscribers ORDER BY subscribed_at ASC, email COLLATE NOCASE ASC',
  ).all();
  const rows = [
    ['Email', 'Subscribed At (UTC)'],
    ...results.map(({ email, subscribed_at }) => [String(email), String(subscribed_at)]),
  ];
  const token = await accessToken(env);
  const spreadsheetUrl = `${SHEETS_API}/${encodeURIComponent(env.GOOGLE_SHEET_ID)}`;
  const fields = 'sheets(properties(sheetId,title,gridProperties(rowCount)))';
  const { sheets = [] } = await googleFetch(`${spreadsheetUrl}?fields=${encodeURIComponent(fields)}`, token);
  const target = sheets.find(({ properties }) => properties.title === env.GOOGLE_SHEET_TAB_NAME);
  const sheetId = target?.properties.sheetId ?? (() => {
    const ids = new Set(sheets.map(({ properties }) => properties.sheetId));
    let id = 0;
    while (ids.has(id)) id++;
    return id;
  })();
  const existingRows = target?.properties.gridProperties?.rowCount ?? 1000;
  const totalRows = Math.max(existingRows, rows.length);
  const requests = [];
  if (!target) requests.push({ addSheet: { properties: { sheetId, title: env.GOOGLE_SHEET_TAB_NAME, gridProperties: { rowCount: totalRows, columnCount: 2 } } } });
  else if (rows.length > existingRows) requests.push({ appendDimension: { sheetId, dimension: 'ROWS', length: rows.length - existingRows } });
  requests.push({ updateCells: {
    range: { sheetId, startRowIndex: 0, endRowIndex: totalRows, startColumnIndex: 0, endColumnIndex: 2 },
    rows: rows.map((row) => ({ values: row.map((value) => ({ userEnteredValue: { stringValue: value } })) })),
    fields: 'userEnteredValue',
  } });
  await googleFetch(`${spreadsheetUrl}:batchUpdate`, token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requests }),
  });
}
