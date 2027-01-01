import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { createHash } from 'node:crypto';
const expected = new Set(['cafe24-manual-preparation', 'cafe24-oauth.service', 'cafe24-test-connection.service',
  'daily-sync.controller', 'daily-sync.dto', 'google-connection-verifier.service', 'meta-credential-binding.service',
  'source-connections.service', 'sync-contract', 'meta-credential-resolver',
  'meta-protected-credential-resolver', 'cafe24-reviewed-parity', 'cafe24-activation-evidence',
  'cafe24-scheduled-review', 'cafe24-scheduled-activation', 'daily-sync.module',
  'scheduled-sync.service', 'scheduled-checkpoint', 'cafe24-sync-runner.service',
  'schedule-definition', 'scheduled-occurrence', 'sync-foundation.service', 'provider-run-scope'].map(name => `daily-sync/${name}.js`));
expected.add('storefront/storefront-read.service.js');
expected.add('exchange-rates/exchange-rate-provider.js');
expected.add('auth/machine-sync.guard.js');
const [baseline, compiled, profile] = process.argv.slice(2);
if (profile !== undefined && profile !== 'reporting') throw Error('Unknown patch profile');
if (profile === 'reporting') {
  // Only the two recommendations that link to the renamed menu may change.
  expected.add('decisions/decisions.service.js');
  expected.add('auth/http-security.guard.js');
  expected.add('auth/authenticated-mutation-rate.guard.js');
  expected.add('daily-sync/connection-auth.service.js');
  expected.add('daily-sync/meta-connection-verifier.service.js');
  expected.add('daily-sync/scheduled-recovery.js');
  expected.add('daily-sync/scheduled-recovery.service.js');
  expected.add('storefront/collection-failures.js');
  expected.add('storefront/storefront-control.service.js');
  for (const name of ['provider-credential-store', 'provider-oauth.service', 'stored-provider-auth'])
    expected.add(`daily-sync/${name}.js`);
  expected.add('daily-sync/cafe24-scheduled-chunk.js');
  expected.add('daily-sync/cafe24-manual-worker.service.js');
  expected.add('daily-sync/cafe24-orders.client.js');
  expected.add('daily-sync/meta-day-preload.js');
  expected.add('daily-sync/meta-day-batch.js');
  // Bounded, admin-only option-shape diagnostics; no provider values or writes.
  expected.add('daily-sync/cafe24-order-preflight.client.js');
  // Separate product-name and concatenated option-value capacity; no formulas change.
  expected.add('daily-sync/cafe24-option-projection.js');
  // Reviewed additive worker entry reuses the native sales/coupon calculators; HTTP formulas remain unchanged.
  expected.add('sales/sales-metrics.service.js');
  for (const name of ['sales/sales-metrics.controller.js', 'sales/sales.module.js', 'sales/daily-sales.service.js',
    'sales/daily-sales-inputs.js', 'sales/daily-sales-presentation.js']) expected.add(name);
  expected.add('common/source-read-policy.js');
  expected.add('common/api-exception.filter.js');
  expected.add('common/prisma.service.js');
  expected.add('domain/cafe24-coupon-line-allocation.js');
  expected.add('domain/cafe24-coupon-line-allocation.test.js');
  // Reviewed Coupang upload batching and non-blocking manual-sales excess.
  for (const name of ['coupang/coupang.service.js', 'domain/coupang-profit-pipeline.js',
    'coupang/coupang-native-results.js', 'coupang/coupang-native-results.test.js',
    'domain/coupang-profit-pipeline.test.js']) expected.add(name);
  // Reviewed source-option matching, read-only previews, and fingerprint-bound
  // rematch transport. Keep the exact module list; financial calculators remain protected.
  for (const name of ['coupang/coupang.controller.js', 'coupang/dto/coupang-transport.dto.js',
    'coupang/coupang-mapping-review.test.js', 'domain/coupang-product-matcher.js',
    'domain/coupang-product-matcher.test.js', 'domain/coupang-mapping-review.js',
    'domain/coupang-mapping-review.test.js']) expected.add(name);
  // Rule editing, dated reapplication and transport authorization are reviewed
  // together. Other mapping modules and all financial calculators remain fixed.
  for (const name of ['mappings/mappings.service.js', 'mappings/mappings.controller.js',
    'mappings/dto/mappings-transport.dto.js']) expected.add(name);
  // Cafe24 now retains provider option_value separately and applies explicit
  // product/option predicates. Keep the reviewed scope exact; financial
  // calculators, coupons, other sources and deleted modules stay protected.
  for (const name of ['daily-sync/cafe24-canonical-fingerprint.js',
    'daily-sync/cafe24-canonical-writer.service.js', 'daily-sync/cafe24-option-backfill.js',
    'daily-sync/cafe24-order-adapter.js', 'daily-sync/cafe24-rule-loader.js',
    'domain/cafe24-csv.js', 'domain/cafe24-matcher.js',
    'products/dto/product-transport.dto.js', 'products/products.controller.js', 'products/promotion-costs.js', 'domain/matching.js',
    'sales/cafe24-uploads.service.js', 'sales/dto/sales-transport.dto.js']) expected.add(name);
  for (const name of ['daily-sync/canonical-api-writer.service.js', 'daily-sync/meta-mcp-ads.client.js',
    'daily-sync/meta-sync-runner.service.js', 'daily-sync/meta-failure-diagnostic.js',
    'daily-sync/meta-failure-evidence.js', 'domain/meta-spend-reconciliation.js',
    // User-approved daily purchase L1 limit of two; source counts and warnings retained.
    'domain/meta-purchase-reconciliation.js',
    'daily-sync/meta-mcp-residual-proof.js',
    'daily-sync/meta-review.js', 'daily-sync/meta-count-review.js', 'daily-sync/meta-mcp-capture.js', 'daily-sync/meta-mcp-purchase.js', 'daily-sync/meta-mcp-wire-reader.js',
    'domain/meta-current-metadata.js', 'domain/meta-reporting-measurements.js', 'domain/meta-video-metrics.js',
    'metrics/meta-ad-metrics-read.service.js', 'metrics/meta-creative-lifetimes.js']) expected.add(name);
  // Google is an additive, reviewed feature in the reporting image. Keep each
  // generated module explicit: a new google/*.js file still requires review.
  for (const name of ['daily-sync/google-ads.client.js', 'daily-sync/google-canonical-writer.service.js',
    'domain/google-creative-metrics.js']) expected.add(name);
  for (const name of ['app.module.js',
    'google/google-access.js', 'google/google-mappings.service.js', 'google/google-campaign-matcher.js',
    'google/google-performance.js', 'google/google-read.service.js',
    'google/google-sale-configuration.js', 'google/google-sale-matcher.js', 'google/google-sale-matcher.test.js', 'google/google.controller.js',
    'google/google.dto.js', 'google/google.module.js',
    // The existing build excludes *.spec.ts, but emits these *.test.ts files.
    'google/google-performance.test.js', 'google/google.service.test.js', 'google/google-campaign-matcher.test.js']) expected.add(name);
  // Influencer writes, saved projections, and the shared creative financial inputs.
  expected.add('products/products.service.js');
  for (const name of ['auth/role-permissions.js', 'domain/meta-conditional-metrics.js',
    'metrics/meta-provider-purchases.js', 'metrics/meta-ad-metric-aggregates.js', 'influencers/influencer-matching.js',
    'influencers/influencer-projector.js', 'influencers/influencer-worker.service.js',
    'influencers/influencer-records.service.js', 'influencers/influencer.controller.js',
    'influencers/influencer.dto.js', 'influencers/influencer.module.js']) expected.add(name);
  // Product performance is additive and opt-in. Keep the compiled closure exact:
  // a new adapter/controller/helper still requires review, including test modules
  // emitted by the existing tsconfig (as with Google above). Existing platform
  // calculators and mapping modules beyond the three reviewed above stay fixed.
  for (const name of [
    'adapter-contract.js', 'adapter-contract.test.js',
    'adapters/ad-reader.js', 'adapters/ad-reader.test.js', 'adapters/ad-source.js',
    'adapters/native-google-ad.test.js',
    'adapters/cafe24-coupon.js', 'adapters/cafe24.adapter.js', 'adapters/cafe24.adapter.test.js',
    'adapters/coupang-ads.js', 'adapters/coupang-ads.test.js',
    'adapters/coupang-configuration.js', 'adapters/coupang-configuration.test.js',
    'adapters/coupang-sales.js', 'adapters/coupang-sales.test.js',
    'adapters/coupang.adapter.js', 'adapters/coupang.adapter.test.js',
    'adapters/google.adapter.js', 'adapters/google.adapter.test.js',
    'adapters/meta.adapter.js', 'adapters/meta.adapter.test.js',
    'adapters/naver-ads-common.js', 'adapters/naver-ads-common.test.js',
    'adapters/naver-configuration.js', 'adapters/naver-reader.js',
      'adapters/naver-native-results.js', 'adapters/naver-native-results.test.js',
    'adapters/naver-sales.js', 'adapters/naver-sales.test.js',
    'adapters/naver.adapter.js', 'adapters/naver.adapter.test.js',
    'adapters/storefront-adapters.service.js', 'adapters/storefront-adapters.service.test.js',
    'aggregation.repository.js', 'aggregation.worker.js', 'aggregation.worker.test.js',
    'reconciliation.js', 'reconciliation.repository.js', 'reconciliation-entrypoint.js', 'reconciliation.test.js',
    'native-storefront-results.js', 'native-storefront-results.test.js',
    // Reviewed original-platform final-result serialization and pure read projection.
    'native-result-contract.js', 'native-result-contract.test.js',
    'native-original-storefront-results.js', 'native-original-storefront-results.test.js',
    'domain/stored-result-projection.js', 'domain/stored-result-projection.test.js',
    'domain/storefront-report-overlay.js', 'domain/storefront-report-overlay.test.js', 'domain/native-storefront-report.test.js',
    'domain/decimal.js', 'domain/legacy-name-migration.js', 'domain/legacy-name-migration.test.js',
    'domain/platform-selection.js', 'domain/platform-selection.test.js',
    'domain/product-name-resolver.js', 'domain/product-name-resolver.test.js',
    // Explicit final-result identity links and a published-only inventory. Financial source calculators stay fixed.
    'domain/native-product-mapping.js', 'domain/native-product-mapping.test.js',
    'source-product-inventory.js', 'source-product-inventory.test.js',
    'domain/relationship-calculation.js', 'domain/relationship-calculation.test.js',
    'domain/report-allocation.js', 'domain/report-calculation.js', 'domain/report-calculation.test.js',
    'domain/sale-unit-validation.js', 'domain/sale-unit-validation.test.js',
    'management-impact.js', 'management-impact.test.js', 'management.controller.js', 'management.dto.js',
    'management.repository.js', 'management.service.js', 'management.service.test.js',
    'relationship-input.js', 'relationship-input.test.js', 'relationship-query.js',
    'report-contract.js', 'report-query.js', 'report.controller.js', 'report.dto.js',
    'report.repository.js', 'report.service.js', 'report.service.test.js',
    // Reviewed daily all-product read projection and its canonical parity tests.
    'daily-products.js', 'daily-products.test.js', 'daily-products-naver.test.js',
    'runtime-prisma.js', 'runtime-prisma.test.js',
    'types.js', 'unified-performance.module.js'
  ]) expected.add(`unified-performance/${name}`);
  // Smart Store ad reports opt in to recognition of an unused XLSB content type.
  expected.add('file-security/upload-preflight.js');
  // Explicitly enumerate the optional Smart Store module.
  for (const name of [
    'access.js',
    'connection.js',
    'domain/ad-mapping-engine.js',
    'domain/ad-upload-budget.js',
    'domain/ads.service.js',
    'domain/audit-log.service.js',
    'domain/campaign-mapping.service.js',
    'domain/crypto.service.js',
    'domain/database.service.js',
    'domain/helpers.js',
    'domain/index.js',
    'domain/naver-commerce.service.js',
    'domain/naver-request.js',
    'domain/operation.service.js',
    'domain/order-group-matcher.js',
    'domain/order-mapping.service.js',
    'domain/order-sync-batch.service.js',
    'domain/order-sync.service.js',
    'domain/profit-summary.service.js',
    'domain/profit.service.js',
    'domain/query-builders.js',
    'domain/sales-unit-auto-mapper.js',
    'domain/shared/ad-upload.js',
    'domain/shared/index.js',
    'domain/shared/normalization.js',
    'domain/shared/profit.js',
    'domain/shared/types.js',
    'domain/signature-enrichment.js',
    'domain/snapshot-scope.js',
    'domain/store.service.js',
    'mappings.controller.js',
    'query.js',
    'read-profits.js',
    'runtime.js',
    'smartstore.controller.js',
    'smartstore.module.js',
    'tablet-check.controller.js',
    'tablet-device.js',
    'tablet-compare.js',
    'tablet-orders.js',
    'tablet-preview.js',
    'tablet-save.js',
    'tablet-vault.js',
    'sync.service.js',
    'uploads.controller.js',
    'write-control.js'
  ]) expected.add(`smartstore/${name}`);
}
if (!baseline || !compiled) throw Error('Two compiled directories required');
let checked = 0, changed = 0;
const compiledNames = new Set();
const protectedLegacy = { meta: [], cafe24: [], coupang: [], margin: [] };
const reviewedChanges = new Set(expected);
function protectedGroup(name) {
  if (reviewedChanges.has(name)) return null;
  if (/^(metrics|decisions|reports)\//.test(name)) return 'meta';
  if (name.startsWith('sales/') || ['domain/cafe24-sales-calculator.js', 'domain/cafe24-coupon-matcher.js'].includes(name)) return 'cafe24';
  if (name.startsWith('coupang/') || /^domain\/coupang[^/]*\.js$/.test(name)) return 'coupang';
  if (name === 'domain/margin-calculator.js') return 'margin';
  return null;
}
async function visit(directory) {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, item.name);
    if (item.isDirectory()) { await visit(path); continue; }
    if (!item.isFile() || !item.name.endsWith('.js')) continue;
    const name = relative(compiled, path).replaceAll('\\', '/');
    compiledNames.add(name);
    const next = await readFile(path, 'utf8');
    let before;
    try { before = await readFile(join(baseline, name), 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    checked++;
    if (profile === 'reporting' && name === 'decisions/decisions.service.js') {
      const approved = before?.replaceAll('\r\n', '\n')
        .replace('Product Settings에서 원가 rule과 CPA rule을 입력하세요.', 'Meta 제품·매핑에서 원가와 CPA 기준을 입력하세요.')
        .replace('Mappings 또는 Product Settings에서 기준을 보완하세요.', 'Meta 제품·매핑에서 매핑 규칙과 원가·CPA 기준을 확인하세요.');
      if (next.replaceAll('\r\n', '\n') !== approved) throw Error(`Unreviewed C7 API change: ${name}`);
    }
    if (next.replaceAll('\r\n', '\n') !== before?.replaceAll('\r\n', '\n')) {
      if (!expected.delete(name)) throw Error(`Unreviewed C7 API change: ${name}`);
      changed++;
    }
    const group = protectedGroup(name);
    if (group) protectedLegacy[group].push([name, createHash('sha256').update(next.replaceAll('\r\n', '\n')).digest('hex')]);
  }
}
await visit(compiled);
// An additive patch may not silently omit a compiled legacy module. Checking
// only the new tree would miss deletions, even though changes are allowlisted.
async function verifyBaselineFiles(directory) {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, item.name);
    if (item.isDirectory()) { await verifyBaselineFiles(path); continue; }
    if (!item.isFile() || !item.name.endsWith('.js')) continue;
    const name = relative(baseline, path).replaceAll('\\', '/');
    if (!compiledNames.has(name)) throw Error(`Removed C7 API module: ${name}`);
  }
}
await verifyBaselineFiles(baseline);
if (expected.size) throw Error('Expected patch changes missing ' + [...expected].join(','));
const protectedUnchanged = Object.fromEntries(Object.entries(protectedLegacy).map(([group, entries]) => {
  entries.sort(([a], [b]) => a.localeCompare(b));
  return [group, { files: entries.length, sha256: createHash('sha256').update(JSON.stringify(entries)).digest('hex') }];
}));
console.log(JSON.stringify({ event: 'c7-api-patch-verified', checked, changed, protectedUnchanged }));
