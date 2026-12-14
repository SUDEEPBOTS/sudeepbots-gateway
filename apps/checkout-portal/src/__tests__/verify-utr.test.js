import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startServer as startPaymentApi } from '../../../payment-api/src/index.js';
import {
  Database,
  MerchantRepository,
  ObservationRepository
} from '@youpi/db';
import { authHeadersFor } from '../../../../scripts/test-support.js';

function reqJson(baseUrl, method, pathname, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, baseUrl);
    const payload = body ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(url, { method, headers: reqHeaders }, res => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => {
        let parsed = data;
        try { parsed = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('POST /api/v1/checkout/:id/verify-utr', () => {
  let apiInstance;
  let apiBaseUrl;
  let testDb;
  let merchant;
  let recvAcc;
  let prevTestUtr;

  before(async () => {
    prevTestUtr = process.env.SANDBOX_TEST_UTR;
    process.env.SANDBOX_TEST_UTR = '426912345678';
    testDb = new Database({ inMemory: true });
    apiInstance = await startPaymentApi(6198, testDb);
    apiBaseUrl = `http://localhost:${apiInstance.port}`;
    merchant = new MerchantRepository(testDb).findAll()[0];
    testDb.execute(
      `INSERT INTO android_devices (id, merchant_id, device_name, device_model, signing_key_hash, is_active, last_heartbeat_at, created_at)
       VALUES ('dev_utr_test', ?, 'TestObserver', 'Pixel', 'hash_utr', 1, datetime('now'), datetime('now'))`,
      [merchant.id]
    );
    recvAcc = testDb.queryOne(
      'SELECT * FROM payment_receiving_accounts WHERE merchant_id = ? LIMIT 1',
      [merchant.id]
    );
  });

  after(async () => {
    if (prevTestUtr === undefined) delete process.env.SANDBOX_TEST_UTR;
    else process.env.SANDBOX_TEST_UTR = prevTestUtr;
    await apiInstance.close();
    testDb.close();
  });

  test('rejects invalid or missing UTR, matches real bank observation UTR, and supports SANDBOX_TEST_UTR', async () => {
    const createPayload = { orderId: `UTR-OBS-${Date.now()}`, amount: '29.00' };
    const s1 = await reqJson(
      apiBaseUrl,
      'POST',
      '/api/v1/payments',
      createPayload,
      authHeadersFor('/api/v1/payments')
    );
    assert.equal(s1.status, 201);
    const p1 = s1.body.paymentId;

    // 1. Short invalid UTR -> 400
    const badFmt = await reqJson(apiBaseUrl, 'POST', `/api/v1/checkout/${p1}/verify-utr`, { utr: '123' });
    assert.equal(badFmt.status, 400);

    // 2. Unmatched valid-format UTR -> 404
    const notFound = await reqJson(apiBaseUrl, 'POST', `/api/v1/checkout/${p1}/verify-utr`, { utr: '999988887777' });
    assert.equal(notFound.status, 404);

    // 3. Real bank observation UTR -> 200 OBSERVED_SUCCESS
    const obsRepo = new ObservationRepository(testDb);
    obsRepo.create({
      receivingAccountId: recvAcc.id,
      source: 'ANDROID_SMS',
      amountPaise: 2900,
      observedAt: new Date(),
      senderVpa: 'testuser@upi',
      bankReferenceNumber: '511223344556',
      rawPayload: { rawMessage: 'Received Rs 29.00 RRN 511223344556' },
      fingerprintHash: 'fp_utr_real_1'
    });
    const matched = await reqJson(apiBaseUrl, 'POST', `/api/v1/checkout/${p1}/verify-utr`, { utr: '511223344556' });
    assert.equal(matched.status, 200);
    assert.equal(matched.body.verified, true);
    assert.equal(matched.body.status, 'OBSERVED_SUCCESS');

    const get1 = await reqJson(apiBaseUrl, 'GET', `/api/v1/payments/${p1}`);
    assert.equal(get1.status, 200);
    assert.equal(get1.body.utr, '511223344556');
    assert.equal(get1.body.amountPaise, '2900');

    // 4. Test UTR settles second session cleanly
    const s2 = await reqJson(
      apiBaseUrl,
      'POST',
      '/api/v1/payments',
      { orderId: `UTR-TEST-${Date.now()}`, amount: '59.00' },
      authHeadersFor('/api/v1/payments')
    );
    assert.equal(s2.status, 201);
    const p2 = s2.body.paymentId;

    const testMatch = await reqJson(apiBaseUrl, 'POST', `/api/v1/checkout/${p2}/verify-utr`, { utr: '426912345678' });
    assert.equal(testMatch.status, 200);
    assert.equal(testMatch.body.verified, true);
    assert.equal(testMatch.body.testMode, true);
    assert.equal(testMatch.body.status, 'OBSERVED_SUCCESS');

    const get2 = await reqJson(apiBaseUrl, 'GET', `/api/v1/payments/${p2}`);
    assert.equal(get2.status, 200);
    assert.equal(get2.body.utr, '426912345678');
    assert.equal(get2.body.amountPaise, '5900');
  });
});
