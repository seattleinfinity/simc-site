import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { test } from 'node:test';
import worker from './index.js';
import { syncMailingListToSheets } from './sheets-sync.js';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SPREADSHEET_ID = 'test-sheet-id';

async function credentials(email) {
  const pair = await webcrypto.subtle.generateKey({
    name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
  }, true, ['sign', 'verify']);
  const der = Buffer.from(await webcrypto.subtle.exportKey('pkcs8', pair.privateKey));
  const privateKey = `-----BEGIN PRIVATE KEY-----\n${der.toString('base64')}\n-----END PRIVATE KEY-----`;
  return { email, privateKey, publicKey: pair.publicKey };
}

function testEnv(account, rows, tab = 'D1 Subscribers') {
  return {
    GOOGLE_CLIENT_EMAIL: account.email,
    GOOGLE_PRIVATE_KEY: account.privateKey,
    GOOGLE_SHEET_ID: SPREADSHEET_ID,
    GOOGLE_SHEET_TAB_NAME: tab,
    MAILING_LIST_DB: {
      prepare: (sql) => ({ all: async () => {
        assert.match(sql, /ORDER BY subscribed_at ASC, email COLLATE NOCASE ASC/);
        return { results: rows };
      } }),
    },
  };
}

test('full snapshots replace old rows, cache OAuth, and write untrusted values as strings', async () => {
  const account = await credentials('snapshot-test@example.iam.gserviceaccount.com');
  const rows = [
    { email: '=1+1@example.org', subscribed_at: '2026-01-01T00:00:00Z' },
    { email: 'student@example.org', subscribed_at: '2026-01-02T00:00:00Z' },
  ];
  const env = testEnv(account, rows);
  const originalFetch = globalThis.fetch;
  const writes = [];
  let tokenCalls = 0;
  let metadataCalls = 0;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    if (url.href === TOKEN_URL) {
      tokenCalls++;
      const assertion = new URLSearchParams(init.body).get('assertion');
      const [header, payload, signature] = assertion.split('.');
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
      assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url').toString()), { alg: 'RS256', typ: 'JWT' });
      assert.equal(claims.iss, account.email);
      assert.equal(claims.aud, TOKEN_URL);
      assert.equal(claims.scope, 'https://www.googleapis.com/auth/spreadsheets');
      assert.equal(await webcrypto.subtle.verify(
        'RSASSA-PKCS1-v1_5', account.publicKey,
        Buffer.from(signature, 'base64url'),
        new TextEncoder().encode(`${header}.${payload}`),
      ), true);
      return Response.json({ access_token: 'test-access-token', expires_in: 3600 });
    }
    assert.equal(init.headers.Authorization, 'Bearer test-access-token');
    if (url.pathname === `/v4/spreadsheets/${SPREADSHEET_ID}`) {
      metadataCalls++;
      return Response.json({ sheets: [{ properties: { sheetId: 7, title: 'D1 Subscribers', gridProperties: { rowCount: 5 } } }] });
    }
    if (url.pathname.endsWith(':batchUpdate')) {
      writes.push(JSON.parse(init.body));
      return Response.json({});
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  try {
    await syncMailingListToSheets(env);
    rows.splice(0, rows.length, { email: 'updated@example.org', subscribed_at: '2026-01-03T00:00:00Z' });
    await syncMailingListToSheets(env);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(tokenCalls, 1, 'the access token is cached');
  assert.equal(metadataCalls, 2);
  assert.equal(writes.length, 2);
  const first = writes[0].requests[0].updateCells;
  assert.equal(first.range.endRowIndex, 5);
  assert.equal(first.fields, 'userEnteredValue');
  assert.deepEqual(first.rows[1].values[0].userEnteredValue, { stringValue: '=1+1@example.org' });
  assert.equal('formulaValue' in first.rows[1].values[0].userEnteredValue, false);
  const second = writes[1].requests[0].updateCells;
  assert.deepEqual(second.rows.map(({ values: cells }) => cells.map(({ userEnteredValue }) => userEnteredValue.stringValue)), [
    ['Email', 'Subscribed At (UTC)'], ['updated@example.org', '2026-01-03T00:00:00Z'],
  ]);
  assert.equal(second.range.endRowIndex, 5, 'shorter snapshots clear rows left by prior data');
});

test('empty lists create a dedicated tab without changing other tabs', async () => {
  const account = await credentials('empty-test@example.iam.gserviceaccount.com');
  const env = testEnv(account, []);
  const originalFetch = globalThis.fetch;
  let payload;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    if (url.href === TOKEN_URL) return Response.json({ access_token: 'empty-token', expires_in: 3600 });
    if (url.pathname === `/v4/spreadsheets/${SPREADSHEET_ID}`) {
      return Response.json({ sheets: [{ properties: { sheetId: 0, title: 'Existing', gridProperties: { rowCount: 1 } } }] });
    }
    if (url.pathname.endsWith(':batchUpdate')) {
      payload = JSON.parse(init.body);
      return Response.json({});
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  try {
    await syncMailingListToSheets(env);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(payload.requests[0].addSheet.properties.title, 'D1 Subscribers');
  assert.equal(payload.requests[0].addSheet.properties.sheetId, 1);
  assert.deepEqual(payload.requests[0].addSheet.properties.gridProperties, { rowCount: 1000, columnCount: 2 });
  const update = payload.requests[1].updateCells;
  assert.deepEqual(update.rows.map(({ values }) => values.map(({ userEnteredValue }) => userEnteredValue.stringValue)), [['Email', 'Subscribed At (UTC)']]);
  assert.equal(update.range.endRowIndex, 1000);
});

test('queue batches a full sync, acknowledges only after success, and cron queues reconciliation', async () => {
  const account = await credentials('queue-test@example.iam.gserviceaccount.com');
  const env = testEnv(account, []);
  const originalFetch = globalThis.fetch;
  let writes = 0;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    if (url.href === TOKEN_URL) return Response.json({ access_token: 'queue-token', expires_in: 3600 });
    if (url.pathname === `/v4/spreadsheets/${SPREADSHEET_ID}`) return Response.json({ sheets: [] });
    if (url.pathname.endsWith(':batchUpdate')) { writes++; return Response.json({}); }
    throw new Error(`Unexpected request: ${url}`);
  };
  try {
    let acknowledged = 0;
    await worker.queue({ messages: [{ body: { type: 'sync' } }, { body: { type: 'sync' } }], ackAll: () => acknowledged++ }, env);
    assert.equal(writes, 1, 'multiple events share one full synchronization');
    assert.equal(acknowledged, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }

  const queued = [];
  const background = [];
  await worker.scheduled({}, { MAILING_LIST_SYNC: { send: async (message) => queued.push(message) } }, {
    waitUntil: (promise) => background.push(promise),
  });
  await Promise.all(background);
  assert.deepEqual(queued, [{ type: 'sync' }]);
});

test('failed Google API requests retry exponentially without acknowledging messages', async () => {
  const account = await credentials('retry-test@example.iam.gserviceaccount.com');
  const env = testEnv(account, []);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    if (url.href === TOKEN_URL) return Response.json({ access_token: 'retry-token', expires_in: 3600 });
    return Response.json({ error: 'rate limited' }, { status: 429 });
  };
  let acknowledged = false;
  let retryDelay;
  try {
    await worker.queue({
      messages: [{ body: { type: 'sync' }, attempts: 3, retry: ({ delaySeconds }) => { retryDelay = delaySeconds; } }],
      ackAll: () => { acknowledged = true; },
    }, env);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(acknowledged, false);
  assert.equal(retryDelay, 120);
});

test('authentication errors fail safely without including credentials', async () => {
  const account = await credentials('auth-failure@example.iam.gserviceaccount.com');
  const env = testEnv(account, []);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ error: 'invalid_grant' }, { status: 401 });
  try {
    await assert.rejects(syncMailingListToSheets(env), (error) => {
      assert.match(error.message, /401/);
      assert.doesNotMatch(error.message, /private key|auth-failure/);
      return true;
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
