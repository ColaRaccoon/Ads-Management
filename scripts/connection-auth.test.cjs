require('reflect-metadata');
const test = require('node:test');
const assert = require('node:assert/strict');
const { authenticationStatus, ConnectionAuthService } = require('../apps/api/dist/daily-sync/connection-auth.service');
const { GoogleAdsClient } = require('../apps/api/dist/daily-sync/google-ads.client');
const { Cafe24OauthService } = require('../apps/api/dist/daily-sync/cafe24-oauth.service');
const now = Date.parse('2026-12-11T01:00:00Z');
const row = { id: 'connection', provider: 'META', externalAccountId: '123', shopKey: 'ads',
  accessState: 'READY', credentialExpiresAt: new Date('2026-12-23T01:11:49Z'),
  updatedAt: new Date('2026-12-11T00:00:00Z'), enabled: true };
test('Meta allows collection through the final week until actual expiry, including the boundary', () => {
  const result = authenticationStatus(row, now);
  assert.equal(result.collectionCutoffAt, '2026-12-23T01:11:49.000Z');
  assert.equal(result.state, 'EXPIRING');
  assert.equal(authenticationStatus(row, Date.parse(result.collectionCutoffAt)-1).state, 'EXPIRING');
  assert.equal(result.canRefresh, false);
  assert.equal(authenticationStatus(row, Date.parse(result.collectionCutoffAt)).state, 'REAUTH_REQUIRED');
});
test('unknown Google expiry never claims a permanent token; blocked connections cannot renew', () => {
  const result = authenticationStatus({ ...row, provider: 'GOOGLE', credentialExpiresAt: null }, now);
  assert.equal(result.expiryKind, 'UNKNOWN');
  assert.equal(result.expiresAt, null);
  for (const provider of ['META', 'GOOGLE', 'CAFE24']) {
    const blocked = authenticationStatus({ ...row, provider, accessState: 'BLOCKED' }, now);
    assert.equal(blocked.canRefresh, false); assert.equal(blocked.canReconnect, false);
  }
});
test('expired Cafe24 refresh token requires reauthorization', () => {
  const result = authenticationStatus({ ...row, provider: 'CAFE24', credentialExpiresAt: new Date(now) }, now);
  assert.equal(result.canRefresh, false); assert.equal(result.canReconnect, true);
});
test('stale version, non-allowlisted account and active collection never invoke renewal', async () => {
  process.env.DAILY_SYNC_FEATURE_ENABLED = 'true';
  process.env.DAILY_SYNC_ALLOWED_ACCOUNTS = '["META/123/ads"]';
  let calls = 0;
  const service = new ConnectionAuthService({ sourceConnection: { findUnique: async () => row },
    syncLease: { findFirst: async () => ({ connectionId: row.id }) } },
    { refreshConnection: async () => calls++ }, { resolve: async () => { calls++; } });
  await assert.rejects(() => service.refresh(row.id, 'actor', 'stale'));
  await assert.rejects(() => service.refresh(row.id, 'actor', row.updatedAt.toISOString()));
  process.env.DAILY_SYNC_ALLOWED_ACCOUNTS = '[]';
  await assert.rejects(() => service.status(row.id));
  assert.equal(calls, 0);
});
test('Google renewal checks the exact account and never queries report data', async () => {
  let tokenRequests = 0; const requests = [];
  const client = new GoogleAdsClient({ getAccessToken: async () => { tokenRequests++; return 'test-token'; } },
    async (url, options) => { requests.push(JSON.parse(options.body)); return new Response(JSON.stringify({
      results: [{ customer: { id: '123', currencyCode: 'KRW', timeZone: 'Asia/Seoul' } }]
    }), { status: 200 }); });
  assert.deepEqual(await client.verifyAuthentication('123'), { currencyCode: 'KRW', timeZone: 'Asia/Seoul' });
  assert.equal(tokenRequests, 1); assert.equal(requests.length, 1);
  assert.match(requests[0].query, /FROM customer LIMIT 1$/);
  await assert.rejects(() => client.verifyAuthentication('456'));
});
test('Cafe24 manual renewal claims the existing refresh lease and refuses expired credentials', async () => {
  process.env.DAILY_SYNC_ALLOWED_ACCOUNTS = '["CAFE24/mall/shop1"]';
  const connection = { ...row, provider: 'CAFE24', externalAccountId: 'mall', shopKey: 'shop1',
    credentialExpiresAt: new Date(Date.now() + 86400000) };
  let claims = 0; let exchanges = 0;
  const oauth = new Cafe24OauthService({ sourceConnection: { findUnique: async () => connection } },
    { claimCafe24Refresh: async () => { claims++; return { token: 'secret', owner: 'owner', revision: 2 }; } });
  oauth.refreshClaim = async (...args) => { exchanges++; assert.equal(args[3].revision, 2); };
  await oauth.refreshConnection(row.id, 'actor', row.updatedAt.toISOString());
  assert.equal(claims, 1); assert.equal(exchanges, 1);
  connection.credentialExpiresAt = new Date(0);
  await assert.rejects(() => oauth.refreshConnection(row.id, 'actor', row.updatedAt.toISOString()));
  assert.equal(claims, 1);
});
