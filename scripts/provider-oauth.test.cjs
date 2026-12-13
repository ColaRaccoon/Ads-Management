require('reflect-metadata');
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { ProviderOauthService, providerOAuthSettings } = require('../apps/api/dist/daily-sync/provider-oauth.service');
const { ProviderCredentialStore } = require('../apps/api/dist/daily-sync/provider-credential-store');
const { StoredMetaCredentialResolver, StoredGoogleTokenProvider } = require('../apps/api/dist/daily-sync/stored-provider-auth');
const { openCredential } = require('../apps/api/dist/daily-sync/credential-vault');

function config() {
  Object.assign(process.env, { DAILY_SYNC_FEATURE_ENABLED: 'true', DAILY_SYNC_PROVIDER_OAUTH_ENABLED: 'true',
    DAILY_SYNC_OAUTH_ORIGIN: 'https://patimagroup-work.com', DAILY_SYNC_META_APP_SECRET: 'synthetic-app-secret',
    DAILY_SYNC_GOOGLE_OAUTH_CLIENT_ID: 'synthetic-client', DAILY_SYNC_GOOGLE_OAUTH_CLIENT_SECRET: 'synthetic-secret',
    DAILY_SYNC_ALLOWED_ACCOUNTS: '["META/123/ads","GOOGLE/123/ads"]', DAILY_SYNC_ACTIVE_KEY_VERSION: '1',
    DAILY_SYNC_CREDENTIAL_KEY_V1: randomBytes(32).toString('base64') });
}
const actor = { id: 'actor', sessionId: 'session' };
function fixture(provider = 'META') {
  config();
  const row = { id: 'connection', provider, externalAccountId: '123', shopKey: 'ads', credentialRef: 'bound',
    accessState: 'READY', updatedAt: new Date('2026-12-14T00:00:00Z') };
  let attempt, exchanges = 0, saves = 0;
  const prisma = { sourceConnection: { findUnique: async () => row }, cafe24OauthAttempt: {
    create: async ({ data }) => { attempt = { id: 'attempt', ...data, consumedAt: null }; },
    findUnique: async ({ where }) => attempt?.stateHash === where.stateHash ? attempt : null,
    updateMany: async () => { if (attempt.consumedAt) return { count: 0 }; attempt.consumedAt = new Date(); return { count: 1 }; }
  } };
  const service = new ProviderOauthService(prisma, { read: async () => null });
  service.metaExchange = async () => { exchanges++; return 'synthetic-token'; };
  service.saveMeta = async () => { saves++; };
  const start = async () => new URL((await service.begin(row.id, actor, row.updatedAt.toISOString())).authorizeUrl);
  return { row, service, start, attempt: () => attempt, exchanges: () => exchanges, saves: () => saves };
}

test('provider configuration requires the fixed production origin and explicit enablement', () => {
  config(); assert.ok(providerOAuthSettings('META'));
  process.env.DAILY_SYNC_OAUTH_ORIGIN = 'https://example.invalid'; assert.equal(providerOAuthSettings('META'), null);
  config(); process.env.DAILY_SYNC_PROVIDER_OAUTH_ENABLED = 'false'; assert.equal(providerOAuthSettings('GOOGLE'), null);
});
test('authorization state is hashed in storage; Google uses offline consent and PKCE', async () => {
  const f = fixture('GOOGLE'), url = await f.start();
  assert.equal(url.origin, 'https://accounts.google.com');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://patimagroup-work.com/storefront/oauth/google');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('code_challenge').length, 43);
  assert.match(f.attempt().stateHash, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(f.attempt()).includes(url.searchParams.get('state')), false);
  assert.equal(url.searchParams.has('client_secret'), false);
});
test('wrong session, provider, tampered or expired state never exchanges credentials', async () => {
  const f = fixture(), state = (await f.start()).searchParams.get('state');
  const input = { provider: 'META', state, code: 'one-use-code' };
  await assert.rejects(() => f.service.complete(input, { ...actor, sessionId: 'different' }));
  await assert.rejects(() => f.service.complete({ ...input, provider: 'GOOGLE' }, actor));
  await assert.rejects(() => f.service.complete({ ...input, state: state + 'x' }, actor));
  f.attempt().expiresAt = new Date(0);
  await assert.rejects(() => f.service.complete(input, actor));
  assert.equal(f.exchanges(), 0);
});
test('callback refuses changed or blocked connection and consumes a valid state only once', async () => {
  const f = fixture(), state = (await f.start()).searchParams.get('state');
  const input = { provider: 'META', state, code: 'one-use-code' }, original = f.row.updatedAt;
  f.row.updatedAt = new Date(); await assert.rejects(() => f.service.complete(input, actor));
  f.row.updatedAt = original; f.row.accessState = 'BLOCKED'; await assert.rejects(() => f.service.complete(input, actor));
  f.row.accessState = 'READY'; assert.equal((await f.service.complete(input, actor)).connected, true);
  await assert.rejects(() => f.service.complete(input, actor));
  assert.equal(f.exchanges(), 2); assert.equal(f.saves(), 1);
});
test('reconnection persists ciphertext bound to account and kind, with no plaintext audit', async () => {
  config(); let stored, audit;
  const tx = { sourceConnection: { updateMany: async () => ({ count: 1 }) }, syncLease: { findFirst: async () => null },
    sourceCredential: { create: async ({ data }) => { stored = data; } },
    securityAuditEvent: { create: async ({ data }) => { audit = data; } } };
  const prisma = { $transaction: async fn => fn(tx), sourceCredential: { findUnique: async () => stored } };
  const store = new ProviderCredentialStore(prisma);
  await store.save({ id: 'connection', provider: 'META', credentialRef: 'bound', updatedAt: new Date(), accessState: 'READY' },
    'META_TOKEN', 'synthetic-provider-token', new Date(Date.now() + 86400000), null, 'actor');
  assert.equal((await store.read('connection', 'META_TOKEN')).value, 'synthetic-provider-token');
  assert.equal(JSON.stringify({ stored, audit }).includes('synthetic-provider-token'), false);
  assert.throws(() => openCredential(stored, 'different', 'META_TOKEN'));
  assert.throws(() => openCredential(stored, 'connection', 'GOOGLE_OAUTH'));
});
test('stale connection or active collection prevents credential replacement', async () => {
  config(); let changes = 0, changed = 0;
  const tx = { sourceConnection: { updateMany: async () => ({ count: changed }) }, syncLease: { findFirst: async () => ({}) },
    sourceCredential: { create: async () => changes++ } };
  const store = new ProviderCredentialStore({ $transaction: async fn => fn(tx) });
  const save = () => store.save({ id: 'connection', provider: 'META', credentialRef: 'bound', updatedAt: new Date() },
    'META_TOKEN', 'synthetic-token', null, null, 'actor');
  await assert.rejects(save); changed = 1; await assert.rejects(save); assert.equal(changes, 0);
});
test('stored-credential failures never silently fall back to superseded credentials', async () => {
  config(); let fallback = 0;
  const store = { read: async () => { throw Error('damaged encrypted record'); } };
  const meta = new StoredMetaCredentialResolver(store, { resolve: async () => { fallback++; } });
  await assert.rejects(() => meta.resolve({ connectionId: 'connection' }, AbortSignal.timeout(1000)));
  const google = new StoredGoogleTokenProvider({ sourceConnection: { findMany: async () => [{ id: 'connection', shopKey: 'ads' }] } }, store);
  google.fallback = { getAccessToken: async () => { fallback++; } };
  await assert.rejects(() => google.getAccessToken('123'));
  assert.equal(fallback, 0);
});
