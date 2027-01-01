import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const verifier = fileURLToPath(new URL('../deploy/cloud/verify-source-setup-patch.mjs', import.meta.url));
// Fixture intentionally names every reviewed change, independently of the guard.
const existing = ['cafe24-manual-preparation', 'cafe24-oauth.service', 'cafe24-test-connection.service',
  'daily-sync.controller', 'daily-sync.dto', 'google-connection-verifier.service', 'meta-credential-binding.service',
  'source-connections.service', 'sync-contract', 'meta-credential-resolver', 'meta-protected-credential-resolver',
  'cafe24-reviewed-parity', 'cafe24-activation-evidence', 'cafe24-scheduled-review', 'cafe24-scheduled-activation',
  'daily-sync.module', 'scheduled-sync.service', 'scheduled-checkpoint', 'cafe24-sync-runner.service',
  'schedule-definition', 'scheduled-occurrence', 'sync-foundation.service', 'provider-run-scope'].map(n => `daily-sync/${n}.js`)
  .concat(['storefront/storefront-read.service.js', 'exchange-rates/exchange-rate-provider.js', 'auth/machine-sync.guard.js']);
const reporting = ['daily-sync/meta-connection-verifier.service.js','daily-sync/scheduled-recovery.js','daily-sync/scheduled-recovery.service.js','storefront/collection-failures.js','storefront/storefront-control.service.js','common/source-read-policy.js','common/api-exception.filter.js','common/prisma.service.js','daily-sync/provider-credential-store.js', 'daily-sync/provider-oauth.service.js', 'daily-sync/stored-provider-auth.js',
  'daily-sync/connection-auth.service.js', 'daily-sync/canonical-api-writer.service.js', 'daily-sync/meta-mcp-ads.client.js',
  'daily-sync/cafe24-manual-worker.service.js', 'file-security/upload-preflight.js',
  'auth/http-security.guard.js', 'auth/authenticated-mutation-rate.guard.js',
  'daily-sync/cafe24-orders.client.js',
  'daily-sync/cafe24-scheduled-chunk.js', 'daily-sync/meta-day-preload.js', 'daily-sync/meta-day-batch.js',
  'daily-sync/meta-sync-runner.service.js', 'daily-sync/meta-failure-diagnostic.js', 'daily-sync/meta-failure-evidence.js', 'domain/meta-spend-reconciliation.js', 'domain/meta-purchase-reconciliation.js', 'daily-sync/meta-mcp-residual-proof.js',
  'daily-sync/meta-review.js', 'daily-sync/meta-count-review.js', 'daily-sync/meta-mcp-capture.js', 'daily-sync/meta-mcp-purchase.js', 'daily-sync/meta-mcp-wire-reader.js',
  'domain/meta-current-metadata.js', 'domain/meta-reporting-measurements.js', 'domain/meta-video-metrics.js',
  'metrics/meta-ad-metrics-read.service.js', 'metrics/meta-creative-lifetimes.js'];
const google = ['daily-sync/google-ads.client.js', 'daily-sync/google-canonical-writer.service.js', 'domain/google-creative-metrics.js', 'app.module.js', 'google/google-access.js', 'google/google-mappings.service.js',
  'google/google-campaign-matcher.js', 'google/google-campaign-matcher.test.js',
  'google/google-performance.js', 'google/google-read.service.js', 'google/google-sale-configuration.js', 'google/google-sale-matcher.js', 'google/google-sale-matcher.test.js',
  'google/google.controller.js', 'google/google.dto.js', 'google/google.module.js',
  'google/google-performance.test.js', 'google/google.service.test.js'];
const cafe24 = ['daily-sync/cafe24-option-projection.js', 'daily-sync/cafe24-canonical-fingerprint.js', 'daily-sync/cafe24-canonical-writer.service.js',
  'daily-sync/cafe24-option-backfill.js', 'daily-sync/cafe24-order-adapter.js', 'daily-sync/cafe24-rule-loader.js',
  'domain/cafe24-csv.js', 'domain/cafe24-matcher.js', 'sales/cafe24-uploads.service.js', 'sales/dto/sales-transport.dto.js',
  'products/dto/product-transport.dto.js', 'products/products.controller.js', 'products/promotion-costs.js', 'domain/matching.js',
  'daily-sync/cafe24-order-preflight.client.js'];
const influencer = ['auth/role-permissions.js', 'domain/meta-conditional-metrics.js', 'metrics/meta-ad-metric-aggregates.js', 'products/products.service.js',
  'influencers/influencer-matching.js', 'influencers/influencer-projector.js', 'influencers/influencer-worker.service.js',
  'influencers/influencer-records.service.js', 'influencers/influencer.controller.js', 'influencers/influencer.dto.js',
  'influencers/influencer.module.js'];
const smartstore = [
  'access.js', 'connection.js', 'domain/ad-mapping-engine.js',
  'domain/ad-upload-budget.js', 'domain/ads.service.js', 'domain/audit-log.service.js',
  'domain/campaign-mapping.service.js', 'domain/crypto.service.js', 'domain/database.service.js',
  'domain/helpers.js', 'domain/index.js', 'domain/naver-commerce.service.js',
  'domain/naver-request.js', 'domain/operation.service.js', 'domain/order-group-matcher.js',
  'domain/order-mapping.service.js', 'domain/order-sync-batch.service.js', 'domain/order-sync.service.js',
  'domain/profit-summary.service.js', 'domain/profit.service.js', 'domain/query-builders.js',
  'domain/sales-unit-auto-mapper.js', 'domain/shared/ad-upload.js', 'domain/shared/index.js',
  'domain/shared/normalization.js', 'domain/shared/profit.js', 'domain/shared/types.js',
  'domain/signature-enrichment.js', 'domain/snapshot-scope.js', 'domain/store.service.js',
  'mappings.controller.js', 'query.js', 'read-profits.js',
  'runtime.js', 'smartstore.controller.js', 'smartstore.module.js',
  'tablet-check.controller.js', 'tablet-device.js',
  'tablet-compare.js', 'tablet-orders.js', 'tablet-preview.js', 'tablet-vault.js',
  'tablet-save.js',
  'sync.service.js', 'uploads.controller.js', 'write-control.js'
].map(name => `smartstore/${name}`);
const unified = [
  'adapter-contract', 'adapter-contract.test', 'adapters/ad-reader', 'adapters/ad-reader.test', 'adapters/ad-source',
  'adapters/native-google-ad.test',
  'adapters/cafe24-coupon', 'adapters/cafe24.adapter', 'adapters/cafe24.adapter.test',
  'adapters/coupang-ads', 'adapters/coupang-ads.test', 'adapters/coupang-configuration', 'adapters/coupang-configuration.test',
  'adapters/coupang-sales', 'adapters/coupang-sales.test', 'adapters/coupang.adapter', 'adapters/coupang.adapter.test',
  'adapters/google.adapter', 'adapters/google.adapter.test', 'adapters/meta.adapter', 'adapters/meta.adapter.test',
  'adapters/naver-ads-common', 'adapters/naver-ads-common.test', 'adapters/naver-configuration', 'adapters/naver-reader',
  'adapters/naver-native-results', 'adapters/naver-native-results.test',
  'adapters/naver-sales', 'adapters/naver-sales.test', 'adapters/naver.adapter', 'adapters/naver.adapter.test',
  'adapters/storefront-adapters.service', 'adapters/storefront-adapters.service.test',
  'aggregation.repository', 'aggregation.worker', 'aggregation.worker.test',
  'reconciliation', 'reconciliation.repository', 'reconciliation-entrypoint', 'reconciliation.test',
  'native-storefront-results', 'native-storefront-results.test',
  'native-result-contract', 'native-result-contract.test',
  'native-original-storefront-results', 'native-original-storefront-results.test',
  'domain/stored-result-projection', 'domain/stored-result-projection.test',
  'domain/storefront-report-overlay', 'domain/storefront-report-overlay.test', 'domain/native-storefront-report.test',
  'domain/decimal', 'domain/legacy-name-migration', 'domain/legacy-name-migration.test',
  'domain/platform-selection', 'domain/platform-selection.test', 'domain/product-name-resolver', 'domain/product-name-resolver.test',
  'domain/relationship-calculation', 'domain/relationship-calculation.test', 'domain/report-allocation',
  'domain/report-calculation', 'domain/report-calculation.test', 'domain/sale-unit-validation', 'domain/sale-unit-validation.test',
  'management-impact', 'management-impact.test', 'management.controller', 'management.dto', 'management.repository',
  'management.service', 'management.service.test', 'relationship-input', 'relationship-input.test', 'relationship-query',
  'report-contract', 'report-query', 'report.controller', 'report.dto', 'report.repository', 'report.service', 'report.service.test',
  'daily-products', 'daily-products.test', 'daily-products-naver.test',
  'runtime-prisma', 'runtime-prisma.test',
  'domain/native-product-mapping', 'domain/native-product-mapping.test',
  'source-product-inventory', 'source-product-inventory.test',
  'types', 'unified-performance.module'
].map(name => `unified-performance/${name}.js`);
const reviewedCoupang = ['coupang/coupang.service.js', 'coupang/coupang-native-results.js', 'coupang/coupang-native-results.test.js',
  'coupang/coupang.controller.js', 'coupang/dto/coupang-transport.dto.js', 'coupang/coupang-mapping-review.test.js',
  'domain/coupang-product-matcher.js', 'domain/coupang-product-matcher.test.js',
  'domain/coupang-mapping-review.js', 'domain/coupang-mapping-review.test.js',
  'domain/coupang-profit-pipeline.js', 'domain/coupang-profit-pipeline.test.js', 'sales/sales-metrics.service.js',
  'sales/sales-metrics.controller.js', 'sales/sales.module.js', 'sales/daily-sales.service.js',
    'sales/daily-sales-inputs.js', 'sales/daily-sales-presentation.js',
  'domain/cafe24-coupon-line-allocation.js', 'domain/cafe24-coupon-line-allocation.test.js'];
const preserved = ['metrics/metrics.service.js', 'domain/cafe24-sales-calculator.js',
  'coupang/coupang-daily-report-filter.js', 'domain/margin-calculator.js'];
const metaMappings = ['mappings/mappings.service.js', 'mappings/mappings.controller.js', 'mappings/dto/mappings-transport.dto.js'];

async function fixture(run, profile = 'reporting') {
  const root = await mkdtemp(join(tmpdir(), 'google-c7-guard-'));
  const baseline = join(root, 'baseline'), compiled = join(root, 'compiled');
  const put = async (dir, name, value) => { const path = join(dir, name); await mkdir(dirname(path), { recursive: true }); await writeFile(path, value); };
  try {
    for (const name of [...existing, ...(profile === 'reporting' ? reporting : [])]) {
      await put(baseline, name, 'old\n'); await put(compiled, name, 'reviewed\n');
    }
    if (profile === 'reporting') for (const name of google) {
      if (name === 'app.module.js') await put(baseline, name, 'old root module\n');
      await put(compiled, name, 'reviewed Google module\n');
    }
    if (profile === 'reporting') for (const name of cafe24) {
      if (!['daily-sync/cafe24-option-backfill.js', 'daily-sync/cafe24-order-preflight.client.js'].includes(name))
        await put(baseline, name, 'old Cafe24 module\n');
      await put(compiled, name, 'reviewed Cafe24 option mapping module\n');
    }
    if (profile === 'reporting') for (const name of influencer) {
      if (!name.startsWith('influencers/')) await put(baseline, name, 'old shared module\n');
      await put(compiled, name, 'reviewed influencer module\n');
    }
    if (profile === 'reporting') for (const name of unified) await put(compiled, name, 'reviewed unified module\n');
    if (profile === 'reporting') {
      for (const name of smartstore) await put(compiled, name, 'reviewed smartstore module\n');
      await put(compiled, 'metrics/meta-provider-purchases.js', 'reviewed provider purchases\n');
      await put(baseline, 'decisions/decisions.service.js',
        'Product Settings에서 원가 rule과 CPA rule을 입력하세요.\r\nMappings 또는 Product Settings에서 기준을 보완하세요.');
      await put(compiled, 'decisions/decisions.service.js',
        'Meta 제품·매핑에서 원가와 CPA 기준을 입력하세요.\nMeta 제품·매핑에서 매핑 규칙과 원가·CPA 기준을 확인하세요.');
    }
    if (profile === 'reporting') for (const name of [...metaMappings, ...reviewedCoupang]) {
      await put(baseline, name, 'old mapping module\n'); await put(compiled, name, 'reviewed editable mapping module\n');
    }
    for (const name of preserved) { await put(baseline, name, 'legacy\r\n'); await put(compiled, name, 'legacy\n'); }
    const verify = (selected = profile) => spawnSync(process.execPath,
      [verifier, baseline, compiled, ...(selected ? [selected] : [])], { encoding: 'utf8', windowsHide: true });
    await run({ baseline, compiled, put, verify });
  } finally {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(basename(root).startsWith('google-c7-guard-'));
    await rm(root, { recursive: true, force: true });
  }
}

test('reporting accepts the complete reviewed Google, Cafe24 and unified patch and proves legacy groups unchanged', () => fixture(async ({ verify }) => {
  const result = verify(); assert.equal(result.status, 0, result.stderr);
  const proof = JSON.parse(result.stdout);
  assert.equal(proof.changed, existing.length + reporting.length + google.length + cafe24.length + influencer.length +
    metaMappings.length + reviewedCoupang.length + unified.length + smartstore.length + 2);
  for (const name of ['meta', 'cafe24', 'coupang', 'margin']) {
    assert.equal(proof.protectedUnchanged[name].files, 1);
    assert.match(proof.protectedUnchanged[name].sha256, /^[a-f0-9]{64}$/);
  }
}));

test('reporting requires the reviewed tablet check and rejects unrelated authentication changes', async () => {
  await fixture(async ({ compiled, put, verify }) => {
    await put(compiled, 'auth/other-auth.js', 'unexpected');
    const result = verify();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Unreviewed C7 API change: auth\/other-auth.js/);
  });
  await fixture(async ({ compiled, verify }) => {
    await rm(join(compiled, 'smartstore/tablet-check.controller.js'));
    const result = verify();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Expected patch changes missing smartstore\/tablet-check.controller.js/);
  });
});

test('unified closure rejects unknown additions and missing reviewed modules', async () => {
  await fixture(async ({ compiled, put, verify }) => {
    await put(compiled, 'unified-performance/adapters/unreviewed.adapter.js', 'unexpected');
    const result = verify(); assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Unreviewed C7 API change: unified-performance\/adapters\/unreviewed.adapter.js/);
  });
  await fixture(async ({ compiled, verify }) => {
    await rm(join(compiled, 'unified-performance/report.controller.js'));
    const result = verify(); assert.notEqual(result.status, 0); assert.match(result.stderr, /Expected patch changes missing/);
  });
  await fixture(async ({ baseline, compiled, put, verify }) => {
    const name = 'unified-performance/report.repository.js';
    await put(baseline, name, 'same'); await put(compiled, name, 'same');
    const result = verify(); assert.notEqual(result.status, 0); assert.match(result.stderr, /Expected patch changes missing/);
  });
});

test('unified additions do not authorize unknown mappings helpers', () => fixture(async ({ compiled, put, verify }) => {
  await put(compiled, 'mappings/unreviewed-helper.js', 'unreviewed mapping helper');
  const result = verify(); assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unreviewed C7 API change: mappings\/unreviewed-helper.js/);
}));

test('reviewed operating mappings modules cannot disappear in the combined release', () => fixture(async ({ compiled, verify }) => {
  await rm(join(compiled, 'mappings/mappings.controller.js'));
  const result = verify(); assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Removed C7 API module: mappings\/mappings.controller.js/);
}));

test('another Google module cannot bypass the exact allowlist', () => fixture(async ({ compiled, put, verify }) => {
  await put(compiled, 'google/unreviewed-helper.js', 'unexpected');
  const result = verify(); assert.notEqual(result.status, 0); assert.match(result.stderr, /Unreviewed C7 API change: google\/unreviewed-helper.js/);
}));

test('decision logic changes remain blocked after the navigation rename', () => fixture(async ({ compiled, put, verify }) => {
  await put(compiled, 'decisions/decisions.service.js',
    'Meta 제품·매핑에서 원가와 CPA 기준을 입력하세요.\nMeta 제품·매핑에서 매핑 규칙과 원가·CPA 기준을 확인하세요.\nseverity = 0;');
  const result = verify();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unreviewed C7 API change: decisions\/decisions.service.js/);
}));

test('Meta and Coupang calculation mutations remain blocked', async () => {
  for (const name of ['metrics/metrics.service.js', 'coupang/coupang-daily-report-filter.js', 'domain/margin-calculator.js', 'domain/cafe24-sales-calculator.js', 'domain/cafe24-coupon-matcher.js'])
    await fixture(async ({ compiled, put, verify }) => { await put(compiled, name, 'regression'); const result = verify();
      assert.notEqual(result.status, 0); assert.ok(result.stderr.includes(`Unreviewed C7 API change: ${name}`)); });
});

test('missing reviewed Cafe24 module and unreviewed helpers fail closed', async () => {
  await fixture(async ({ compiled, verify }) => { await rm(join(compiled, 'daily-sync/cafe24-option-backfill.js'));
    const result = verify(); assert.notEqual(result.status, 0); assert.match(result.stderr, /Expected patch changes missing/); });
  await fixture(async ({ compiled, put, verify }) => { await put(compiled, 'daily-sync/cafe24-unreviewed.js', 'unexpected');
    const result = verify(); assert.notEqual(result.status, 0); assert.match(result.stderr, /Unreviewed C7 API change/); });
});

test('missing reviewed Google patch and removed legacy module fail closed', async () => {
  await fixture(async ({ compiled, verify }) => { await rm(join(compiled, 'google/google-read.service.js'));
    const result = verify(); assert.notEqual(result.status, 0); assert.match(result.stderr, /Expected patch changes missing/); });
  await fixture(async ({ compiled, verify }) => { await rm(join(compiled, 'coupang/coupang.service.js'));
    const result = verify(); assert.notEqual(result.status, 0); assert.match(result.stderr, /Removed C7 API module: coupang\/coupang.service.js/); });
});

test('original source setup profile keeps its old scope and rejects Google additions', () => fixture(async ({ compiled, put, verify }) => {
  const original = verify(); assert.equal(original.status, 0, original.stderr);
  await put(compiled, 'google/google-read.service.js', 'Google');
  const expanded = verify(); assert.notEqual(expanded.status, 0); assert.match(expanded.stderr, /Unreviewed C7 API change/);
}, ''));

test('original source setup profile also rejects unified additions', () => fixture(async ({ compiled, put, verify }) => {
  await put(compiled, 'unified-performance/report.controller.js', 'unified');
  const result = verify(); assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unreviewed C7 API change: unified-performance\/report.controller.js/);
}, ''));
