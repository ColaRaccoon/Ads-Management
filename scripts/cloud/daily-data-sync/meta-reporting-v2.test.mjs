import test from 'node:test';
import assert from 'node:assert/strict';
import { metaPurchaseWire, metaPurchaseCatalog } from './meta-day-batch.fixtures.mjs';
import { metaMcpFields, MetaMcpWireReader, validateMetaMcpCatalog } from '../../../apps/api/src/daily-sync/meta-mcp-wire-reader.ts';
import { META_REPORTING_FIELDS, metaReportingFields } from '../../../apps/api/src/domain/meta-reporting-measurements.ts';
import { createMetaMcpPurchaseResidualProof } from '../../../apps/api/src/daily-sync/meta-mcp-purchase.ts';
import { normalizeMetaMcpPurchaseSnapshot } from '../../../apps/api/src/daily-sync/meta-mcp-ads.client.ts';
import { aggregateOutboundClicks } from '../../../apps/api/src/metrics/meta-ad-metric-aggregates.ts';
import { validCurrentMetadata } from '../../../apps/api/src/domain/meta-current-metadata.ts';
import { CanonicalApiWriterService } from '../../../apps/api/src/daily-sync/canonical-api-writer.service.ts';
import { aggregateMetaVideoMetrics } from '../../../apps/api/src/domain/meta-video-metrics.ts';
import { aggregateCreativeLifetimes, creativeLifetimeKey } from '../../../apps/api/src/metrics/meta-creative-lifetimes.ts';
import { selectMetaMcpDay } from '../../../apps/api/src/daily-sync/meta-mcp-capture.ts';

function fixture(profile = 'REPORTING_V2') {
  const wire = metaPurchaseWire(); wire.profile = profile;
  for (const [level, rows] of Object.entries(wire.levels)) {
    wire.queries[level].fields = [...metaMcpFields(profile)[level]];
    if (profile.startsWith('REPORTING_') && ['ad', 'adset'].includes(level)) {
      for (const row of rows) for (const field of metaReportingFields(level === 'ad', profile)) row[META_REPORTING_FIELDS[field]] = '7';
    }
    for (const row of rows) { row.amount_spent.value = '10'; row.impressions = '100'; row.reach = '80'; }
  }
  const catalog = metaPurchaseCatalog(wire);
  const allFields = [...new Set(Object.values(metaMcpFields(profile)).flat())];
  for (const name of allFields) if (!catalog.fields.some(f => f.name === name))
    catalog.fields.push({ name, type: name === 'outbound_clicks_ctr' ? 'FLOAT' : 'INTEGER', is_metric: true, levels: Object.keys(wire.levels).filter(level => metaMcpFields(profile)[level].includes(name)) });
  return { wire, catalog };
}
function normalize({ wire, catalog }) {
  return normalizeMetaMcpPurchaseSnapshot(wire, { version: 1, transport: 'META_ADS_MCP', purchaseProof: createMetaMcpPurchaseResidualProof(wire, catalog) }, catalog);
}

test('V4 orphan metadata exclusion preserves active spend and refuses positive report measurements',()=>{
 const input=fixture('REPORTING_V4'),orphan=structuredClone(input.wire.levels.adset[0]);
 Object.assign(orphan,{id:'888',campaign_id:'999',campaign_name:'ABSENT_CAMPAIGN'});
 for(const f of ['impressions','clicks','reach','frequency','link_click','omni_purchase','offsite_conversion_fb_pixel_purchase',...metaReportingFields(false,'REPORTING_V4').map(k=>META_REPORTING_FIELDS[k])])orphan[f]='0';
 for(const f of ['amount_spent','omni_purchase_values','offsite_conversion_fb_pixel_purchase_values'])orphan[f].value='0';
 input.wire.levels.adset.push(orphan);input.wire.missingParentIds.campaign=['999'];
 const before=JSON.stringify(input.wire),result=normalize(input);
 assert.equal(result.ads.length,1);assert.equal(result.adsets.length,1);assert.equal(result.ads[0].spendUsd,'10.0000');
 assert.equal(result.adsets[0].spendUsd,'10.0000');assert.equal(JSON.stringify(input.wire),before);
 for(const key of metaReportingFields(false,'REPORTING_V4')){
  const changed=structuredClone(input);changed.wire.levels.adset[1][META_REPORTING_FIELDS[key]]='1';
  assert.throws(()=>normalize(changed),e=>e.diagnosticCode==='ADSET_MEMBERSHIP');
 }
});

test('V2 preserves source counts, source-default context and purchase reconciliation; old V1 captures remain readable', () => {
  const input = fixture(), original = JSON.stringify(input.wire), snapshot = normalize(input);
  const ad = snapshot.ads[0];
  assert.equal(ad.videoPlay25Count, 7); assert.equal(ad.addToCartCount, 7);
  assert.equal(ad.landingPageViews, 7); assert.equal(ad.shopClicks, 7);
  assert.equal(ad.costPerLandingPageViewUsd, '1.4286');
  assert.equal(ad.purchaseCount, 0); assert.equal(ad.videoPlay3sCount, null);
  assert.equal(ad.metricUnavailableReasons.videoPlay3sCount, 'UNSUPPORTED_FIELD');
  assert.equal(ad.metricUnavailableReasons.videoPlay25Count, undefined);
  assert.equal(ad.attributionSetting, null); assert.equal(ad.actionReportTime, 'MCP_PROVIDER_DEFAULT_UNVERIFIED');
  for (const row of [...snapshot.ads, ...snapshot.adsets]) assert.equal(validCurrentMetadata(row.currentMetadata), true);
  assert.equal(JSON.stringify(input.wire), original);
  assert.equal(aggregateMetaVideoMetrics(snapshot.ads).videoPlay25RatePct, 8.75);
  assert.equal(aggregateMetaVideoMetrics([ad, ad]).videoPlay25RatePct, null);
  const legacy = normalize(fixture('PURCHASE_V1')).ads[0];
  assert.equal(legacy.videoPlay25Count, null); assert.equal(legacy.currentMetadata.sourceContext.reportingMeasurement, undefined);
});

test('null remains unknown, explicit zero remains zero; malformed values, wrong profile and changed proof fail', () => {
  const input = fixture(); input.wire.levels.ad[0].video_p25_watched_actions = null;
  input.wire.levels.ad[0].omni_add_to_cart = '0';
  const ad = normalize(input).ads[0];
  assert.equal(ad.videoPlay25Count, null); assert.equal(ad.metricUnavailableReasons.videoPlay25Count, 'PARTIAL_METRIC');
  assert.equal(ad.addToCartCount, 0); assert.equal(ad.metricUnavailableReasons.addToCartCount, undefined);
  for (const value of ['-1', '0.5', '2147483648', {}, true]) {
    const bad = fixture(); bad.wire.levels.ad[0].video_p25_watched_actions = value;
    assert.throws(() => normalize(bad));
  }
  const wrong = fixture(); wrong.wire.profile = 'PURCHASE_V1'; assert.throws(() => normalize(wrong));
  const proof = createMetaMcpPurchaseResidualProof(input.wire, input.catalog);
  input.wire.levels.ad[0].video_p50_watched_actions = '8';
  assert.throws(() => normalizeMetaMcpPurchaseSnapshot(input.wire, { version: 1, transport: 'META_ADS_MCP', purchaseProof: proof }, input.catalog));
});

test('zero-basic projection cannot silently discard positive optional reporting actions', () => {
  const { wire } = fixture();
  for (const [level, rows] of Object.entries(wire.levels)) for (const row of rows) {
    for (const [key, value] of Object.entries(row)) {
      if (value && typeof value === 'object' && 'unit' in value) value.value = '0';
      if (['impressions', 'clicks', 'reach', 'frequency', 'link_click', 'omni_purchase', 'offsite_conversion_fb_pixel_purchase', ...Object.values(META_REPORTING_FIELDS)].includes(key)) row[key] = '0';
    }
    if (level === 'adset') for (const key of ['impressions', 'clicks', 'reach', 'frequency', 'link_click', 'omni_purchase', 'omni_purchase_values', 'offsite_conversion_fb_pixel_purchase', 'offsite_conversion_fb_pixel_purchase_values']) row[key] = null;
  }
  assert.equal(selectMetaMcpDay(wire).wire.levels.ad.length, 0);
  for (const [level, key] of [['ad', 'omni_add_to_cart'], ['ad', 'video_p25_watched_actions'], ['adset', 'landing_page_view']]) {
    const bad = structuredClone(wire); bad.levels[level][0][key] = '1';
    assert.throws(() => selectMetaMcpDay(bad));
  }
  const unreferenced = structuredClone(wire); unreferenced.levels.ad = [];
  unreferenced.levels.adset[0].shop_clicks = '1';
  assert.throws(() => selectMetaMcpDay(unreferenced));
});

test('writer permits only source-bound V2 measurements and rejects forged or missing provenance before publication', async () => {
  const oldTransport = process.env.DAILY_SYNC_META_TRANSPORT, oldUseCase = process.env.DAILY_SYNC_META_MCP_USE_CASE;
  process.env.DAILY_SYNC_META_TRANSPORT = 'MCP'; process.env.DAILY_SYNC_META_MCP_USE_CASE = 'OWN_ACCOUNT_INTERNAL_REPORTING';
  let calls = 0;
  const writer = new CanonicalApiWriterService({}, { publishUnit: async () => { calls++; return 'validated'; } }, {}, {}, {});
  const input = { ...normalize(fixture()), connectionId: '11111111-1111-4111-8111-111111111111', metricDate: new Date('2026-10-08T00:00:00Z'), expectedMetaTransport: 'MCP' };
  try {
    assert.equal(await writer.publishMetaDay(input), 'validated');
    for (const change of [
      r => { r.videoPlay25Count = 99; },
      r => { delete r.currentMetadata.sourceContext.reportingMeasurement; },
      r => { r.currentMetadata.sourceContext.reportingMeasurement.values.videoPlay3sCount = 1; r.videoPlay3sCount = 1; },
      r => { r.metricUnavailableReasons.videoPlay25Count = 'PARTIAL_METRIC'; },
      r => { r.resultCount = 7; }
    ]) {
      const bad = structuredClone(input); change(bad.ads[0]);
      await assert.rejects(() => writer.publishMetaDay(bad));
    }
    assert.equal(calls, 1);
  } finally {
    if (oldTransport === undefined) delete process.env.DAILY_SYNC_META_TRANSPORT; else process.env.DAILY_SYNC_META_TRANSPORT = oldTransport;
    if (oldUseCase === undefined) delete process.env.DAILY_SYNC_META_MCP_USE_CASE; else process.env.DAILY_SYNC_META_MCP_USE_CASE = oldUseCase;
  }
});

test('same-day view restores full scoped lifetime, joins matching legacy campaign and excludes other accounts and future observations', () => {
  const row = (connectionId, campaign, from, to) => ({ connectionId, metaCampaignId: campaign, creative: { creativeKey: 'same-name' }, firstSeenOn: new Date(from), lastSeenOn: new Date(to) });
  const placements = [row('A', '1', '2026-10-07', '2026-10-30'), row(null, '1', '2026-09-01', '2026-10-06'), row('B', '2', '2026-01-01', '2026-10-25'), row(null, '3', '2025-01-01', '2026-10-06'), row('A', '4', '2026-11-01', '2026-11-30')];
  const lifetimes = aggregateCreativeLifetimes(placements, new Date('2026-10-25'));
  assert.equal(lifetimes.get(creativeLifetimeKey('A', 'same-name')).firstSeenOn.toISOString().slice(0, 10), '2026-09-01');
  assert.equal(lifetimes.get(creativeLifetimeKey('A', 'same-name')).lastSeenOn.toISOString().slice(0, 10), '2026-10-25');
  placements.push(row('B', '1', '2026-10-07', '2026-10-25'));
  assert.equal(aggregateCreativeLifetimes(placements, new Date('2026-10-25')).get(creativeLifetimeKey('A', 'same-name')).firstSeenOn.toISOString().slice(0, 10), '2026-10-07');
});

test('catalog validation requires advertised integer fields at the correct level; ad 3-second count is never requested', () => {
  const { wire, catalog } = fixture();
  const reporting = { server: catalog.server, reportingTool: { name: 'ads_get_ad_entities', annotations: { readOnlyHint: true, destructiveHint: false }, inputSchema: { properties: Object.fromEntries(['ad_account_id', 'fields', 'level', 'time_range', 'time_increment', 'object_state', 'include_additional_context', 'client_conversation_id', 'cursor', 'limit'].map(k => [k, { type: k === 'limit' ? 'integer' : 'string' }])) }, outputSchema: { properties: { ad_entities: { type: 'string' } } } } };
  validateMetaMcpCatalog(catalog, reporting, wire.clientConversationId, 'REPORTING_V2');
  assert.equal(metaMcpFields('REPORTING_V2').ad.includes('3_second_video_plays'), false);
  for (const mutation of [f => { f.levels = ['adset']; }, f => { f.type = 'FLOAT'; }, f => { f.is_metric = false; }]) {
    const bad = structuredClone(catalog); mutation(bad.fields.find(f => f.name === 'video_p25_watched_actions'));
    assert.throws(() => validateMetaMcpCatalog(bad, reporting, wire.clientConversationId, 'REPORTING_V2'));
  }
});

test('outbound click counts preserve legacy snapshots and missing values; new reports omit the CTR field', () => {
  const input = fixture('REPORTING_V3');
  function measured(count, rate, impressions) {
    const raw = input.wire.levels.ad[0];
    raw.outbound_clicks = count;
    raw.outbound_clicks_ctr = rate;
    const { currentMetadata } = normalize(input).ads[0];
    assert.deepEqual(currentMetadata.sourceContext.reportingMeasurement.values.outboundClicks,
      count === null ? null : Number(count));
    return { source: 'API', currentMetadata, impressions: BigInt(impressions) };
  }
  const first = measured('3', '2.500000', 120);
  const second = measured('0', '0.000000', 80);
  assert.equal(aggregateOutboundClicks([first, second]), 3);
  const missing = measured(null, null, 30);
  for (const incomplete of [missing, { ...first, currentMetadata: normalize(fixture()).ads[0].currentMetadata }])
    assert.equal(aggregateOutboundClicks([incomplete, first]), null);
  for (const fields of Object.values(metaMcpFields('REPORTING_V4')))
    assert.equal(fields.includes('outbound_clicks_ctr'), false);
  const newAd = normalize(fixture('REPORTING_V4')).ads[0];
  assert.equal(aggregateOutboundClicks([first, { source: 'API', currentMetadata: newAd.currentMetadata }]), 10);
  assert.equal(Object.hasOwn(newAd.currentMetadata.sourceContext.reportingMeasurement.values, 'outboundCtrPct'), false);
});

test('creative quartiles weight ad/day reach and exclude undelivered rows, while preserving unknown delivered counts', () => {
  const ad = normalize(fixture()).ads[0];
  const first = { ...ad, source: 'API', impressions: 5006n, reach: 4361, videoPlay25Count: 183, videoPlay50Count: 98, videoPlay75Count: 61 };
  const second = { ...first, impressions: 3623n, reach: 3246, videoPlay25Count: 147, videoPlay50Count: 89, videoPlay75Count: 58 };
  const idle = { ...first, impressions: 0n, reach: 0, videoPlay25Count: null, videoPlay50Count: null, videoPlay75Count: null };
  const combined = aggregateMetaVideoMetrics([first, second, idle], 'creative');
  assert.equal(combined.reach, null);
  assert.deepEqual([combined.videoPlay25RatePct, combined.videoPlay50RatePct, combined.videoPlay75RatePct],
    [330, 187, 119].map(count => count / 7607 * 100));
  assert.equal(aggregateMetaVideoMetrics([first, { ...second, videoPlay25Count: null }], 'creative').videoPlay25RatePct, null);
  assert.equal(aggregateMetaVideoMetrics([{ ...first, videoPlay25Count: 0 }], 'creative').videoPlay25RatePct, 0);
  assert.equal(aggregateMetaVideoMetrics([idle], 'creative').videoPlay25RatePct, null);
});
import { Readable } from "node:stream";
import { archiveMetaDay, projectInactiveOrphans, readMetaReview } from '../../../apps/api/src/daily-sync/meta-review.ts';
import { createRequire } from 'node:module';
const { withArchivedCounts } = createRequire(import.meta.url)('../../../apps/api/src/daily-sync/meta-count-review.ts');
import { gunzipSync } from 'node:zlib';

test('archive includes all raw rows, projected inactive orphan does not alter source or totals', async () => {
 const input=fixture('REPORTING_V4'), {wire}=input, orphan=structuredClone(wire.levels.ad[0]);
 Object.assign(orphan,{id:'888',adset_id:'999',adset_name:'ABSENT_ADSET'});
 for(const f of ['impressions','clicks','reach','frequency','link_click','omni_purchase','offsite_conversion_fb_pixel_purchase',...metaReportingFields(true,'REPORTING_V4').map(k=>META_REPORTING_FIELDS[k])])orphan[f]='0';
 for(const f of ['amount_spent','omni_purchase_values','offsite_conversion_fb_pixel_purchase_values'])orphan[f].value='0';
 wire.levels.ad.push(orphan);wire.missingParentIds.adset=['999'];
 const original=structuredClone(wire);
 assert.throws(()=>normalize(input));
 const scope={accountId:wire.accountId,day:wire.day,zone:wire.levels.ad_account[0].timezone_name,currency:'USD',runId:'test'};
 let writes=0, saved;
 const store={put:async ({body,expectedHashSha256})=>{
   writes++;saved=body;assert.deepEqual(JSON.parse(gunzipSync(body)),original);
   return {size:body.length,hash:expectedHashSha256};
 }};
 const receipt=await archiveMetaDay(store,wire,scope);
 const read={getStream:async()=>({stream:Readable.from([saved]),size:saved.length})};
 const review=await readMetaReview(read,receipt.key,scope.runId,scope.day,scope.accountId);
 assert.equal(review.levels[3].rows[1].missing,true);
 assert.equal(review.levels[3].spend,"10.0000");
 assert.equal(JSON.stringify(review).includes(wire.clientConversationId),false);
 await assert.rejects(readMetaReview(read,receipt.key,scope.runId,scope.day,"0"));
 saved[0]^=1;
 await assert.rejects(readMetaReview(read,receipt.key,scope.runId,scope.day,scope.accountId));
 assert.equal(receipt.excluded,1);assert.equal(receipt.rows,3);
 for(const bad of [{accountId:'0'},{day:'2026-01-01'},{currency:'KRW'},{zone:'invalid'}])
   await assert.rejects(archiveMetaDay(store,wire,{...scope,...bad}));
 await assert.rejects(archiveMetaDay(store,{...wire,paginationComplete:false},scope));
 assert.equal(writes,1);
 const result=normalize({...input,wire:projectInactiveOrphans(wire)});
 assert.equal(result.ads.length,1);assert.equal(result.ads[0].spendUsd,'10.0000');
 assert.deepEqual(wire,original);
 for(const f of ['outbound_clicks','clicks','omni_purchase','impressions']) {
   orphan[f]='1';assert.equal(projectInactiveOrphans(wire),wire);orphan[f]='0';
 }
 orphan.amount_spent.value='0.01';assert.equal(projectInactiveOrphans(wire),wire);
});

test('bounded count review keeps independent source values and never leaks into strict captures',()=>{
 const input=fixture('REPORTING_V4');
 input.wire.levels.ad[0].impressions='101';
 assert.throws(()=>normalize(input));
 const result=withArchivedCounts(()=>normalize(input));
 assert.equal(String(result.ads[0].impressions),'101');
 assert.equal(String(result.adsets[0].impressions),'100');
 assert.throws(()=>normalize(input));
 input.wire.levels.ad[0].impressions='102';
 assert.throws(()=>withArchivedCounts(()=>normalize(input)));
});
for (const [ads,sets] of [[1,1],[4,1],[12,4],[32,32]]) {
test(`exact spend preserves ${ads} ads referencing ${sets} missing sets without inventing parents`,async()=>{
 const {withArchivedOrphans}=createRequire(import.meta.url)('../../../apps/api/src/daily-sync/meta-count-review.ts');
 const {exactSpendOrphans}=createRequire(import.meta.url)('../../../apps/api/src/daily-sync/meta-review.ts');
 const input=fixture("REPORTING_V4"),{wire}=input;
 const ad=structuredClone(wire.levels.ad[0]);
 Object.assign(ad,{id:"888",adset_id:"999",adset_name:"ABSENT_ADSET",clicks:"0",impressions:"0",reach:"0",frequency:"0",link_click:"0"});
 ad.amount_spent.value="0";
 wire.missingParentIds.adset=Array.from({length:sets},(_,i)=>String(900+i)).sort();
 for(let i=0;i<ads;i++) wire.levels.ad.push({...ad,id:String(800+i),adset_id:wire.missingParentIds.adset[i%sets]});
 const {links,evidence:orphan}=exactSpendOrphans(wire);
 assert.equal(orphan.count,ads);
 assert.deepEqual(exactSpendOrphans({...wire,levels:{...wire.levels,ad:[...wire.levels.ad].reverse()}}).evidence,orphan);
 assert.throws(()=>normalize(input));
 const day=withArchivedOrphans(links,()=>normalize(input));
 assert.equal(day.ads.length,ads+1);assert.equal(day.adsets.length,1);
 assert.equal(day.ads[1].adsetId,"900");assert.equal(day.ads[1].outboundClicks,7);
 assert.equal(day.adsets[0].spendUsd,"10.0000");
 const writer=new CanonicalApiWriterService({}, {publishUnit:async p=>p.slices.map(s=>s.totalAmount.toString())},{},{},{});
 const publish={...day,connectionId:"11111111-1111-4111-8111-111111111111",metricDate:new Date(wire.day),expectedMetaTransport:"MCP"};
 const old={...process.env};
 try{
 process.env.DAILY_SYNC_META_TRANSPORT="MCP";process.env.DAILY_SYNC_META_MCP_USE_CASE="OWN_ACCOUNT_INTERNAL_REPORTING";
 await assert.rejects(()=>writer.publishMetaDay(publish));
 assert.deepEqual(await writer.publishMetaDay({...publish,metaReceipt:{orphan}}),["10","10"]);
 await assert.rejects(()=>writer.publishMetaDay({...publish,metaReceipt:{orphan:{...orphan,spend:"9"}}}));
 const wrong=structuredClone(day.ads);
 wrong.at(-1).adsetId="777";
 await assert.rejects(()=>writer.publishMetaDay({...publish,ads:wrong,metaReceipt:{orphan}}));
 await assert.rejects(()=>writer.publishMetaDay({...publish,ads:day.ads.slice(0,-1),metaReceipt:{orphan}}));
 assert.throws(()=>withArchivedOrphans(links.slice(0,-1),()=>normalize(input)));
 assert.throws(()=>normalize(input));
 }finally{process.env=old;}
 for(const level of Object.keys(wire.levels)){
   const bad=structuredClone(wire);bad.levels[level][0].amount_spent.value="10.0001";
   assert.equal(exactSpendOrphans(bad),undefined);
 }
 wire.levels.ad.at(-1).campaign_id="987654";
 assert.equal(exactSpendOrphans(wire),undefined);
});
}

test('archived inactive ad with missing delivery metrics and a retained sibling does not block the day',()=>{
 const input=fixture('REPORTING_V4'), {wire}=input, blank=structuredClone(wire.levels.ad[0]);
 blank.id='888';
 for(const f of ['impressions','clicks','reach','frequency','link_click','omni_purchase','offsite_conversion_fb_pixel_purchase',...metaReportingFields(true,'REPORTING_V4').map(k=>META_REPORTING_FIELDS[k])])blank[f]='0';
 for(const f of ['amount_spent','omni_purchase_values','offsite_conversion_fb_pixel_purchase_values'])blank[f].value='0';
 blank.reach=null;blank.frequency=null;blank.link_click=null;
 wire.levels.ad.push(blank);
 assert.throws(()=>normalize(input));
 const projected=projectInactiveOrphans(wire);
 assert.equal(normalize({...input,wire:projected}).ads.length,1);
 assert.equal(wire.levels.ad.length,2);
 blank.clicks='1';assert.equal(projectInactiveOrphans(wire),wire);
 blank.clicks='0';wire.levels.ad.shift();assert.equal(projectInactiveOrphans(wire),wire);
});

import {scheduledRunDayCount} from '../../../apps/api/src/daily-sync/schedule-definition.ts';
test('Meta recovery is one day for current and prior request keys',()=>{
 for(const version of [2,3,4,5]) assert.equal(scheduledRunDayCount({
   provider:'META',requestKey:'recovery:m'+version+':2026-12-25:1798239600000'
 }),1);
});

import {projectUndeliveredAds} from '../../../apps/api/src/daily-sync/meta-review.ts';
test('archived ads retain attributed purchases and spend when delivery is provably zero',()=>{
 const input=fixture('REPORTING_V4'), {wire}=input, ad=wire.levels.ad[0];
 const sibling=structuredClone(ad);
 sibling.id='888'; sibling.amount_spent.value='0';
 for(const f of ['omni_purchase','offsite_conversion_fb_pixel_purchase','link_click'])sibling[f]='0';
 for(const f of ['omni_purchase_values','offsite_conversion_fb_pixel_purchase_values'])sibling[f].value='0';
 wire.levels.ad.push(sibling);
 for(const f of ['impressions','clicks','reach','frequency'])ad[f]=null;
 const projected=projectUndeliveredAds(wire);
 assert.equal(ad.clicks,null);
 const day=normalize({...input,wire:projected});
 assert.equal(day.ads.length,2);
 assert.equal(day.ads[0].purchaseCount,Number(ad.omni_purchase));
 assert.equal(day.ads[0].spendUsd,'10.0000');
 sibling.impressions='99';assert.equal(projectUndeliveredAds(wire),wire);
});

import {MetaMcpAdsClient} from '../../../apps/api/src/daily-sync/meta-mcp-ads.client.ts';
import {aggregateMetaProviderPurchases} from '../../../apps/api/src/metrics/meta-provider-purchases.ts';
import {Prisma} from '@prisma/client';
function reportingSchema(catalog) {
   const reporting = { server: catalog.server, reportingTool: { name: 'ads_get_ad_entities', annotations: { readOnlyHint: true, destructiveHint: false }, inputSchema: { properties: Object.fromEntries(['ad_account_id', 'fields', 'level', 'time_range', 'time_increment', 'object_state', 'include_additional_context', 'client_conversation_id', 'cursor', 'limit'].map(k => [k, { type: k === 'limit' ? 'integer' : 'string' }])) }, outputSchema: { properties: { ad_entities: { type: 'string' } } } } };
   return reporting;
}
for(const field of ['amount_spent','omni_purchase','link_click','impressions','clicks','mixed'])test('complete Meta '+field+' mismatch publishes both original levels with warnings',async()=>{
 const {wire,catalog}=fixture('REPORTING_V4');
 const reporting = reportingSchema(catalog);
 const ad=wire.levels.ad[0];
 if(field==='amount_spent')ad.amount_spent.value='999.99';
 else if(field==='mixed'){
   ad.amount_spent.value='9000';
   Object.assign(ad,{clicks:null,reach:null,frequency:null,impressions:null,link_click:null,omni_purchase:null,omni_purchase_values:null});
 }else ad[field]='789';
 const old={...process.env};
 try{
  process.env.DAILY_SYNC_META_TRANSPORT='MCP';process.env.DAILY_SYNC_META_MCP_USE_CASE='OWN_ACCOUNT_INTERNAL_REPORTING';
  const reader=new MetaMcpAdsClient(catalog,reporting,{fetchDay:async()=>wire});
  let receipt;
  const runId='test';
  const scope={accountId:wire.accountId,day:wire.day,zone:wire.levels.ad_account[0].timezone_name,currency:'USD',runId};
  const options={...scope,deadlineAt:Date.now()+60000,settings:{actionReportTime:'MCP_PROVIDER_DEFAULT_UNVERIFIED',attributionWindows:[]},
    archiveMismatch:async raw=>{receipt=await archiveMetaDay({put:async({body,expectedHashSha256})=>({size:body.length,hash:expectedHashSha256})},raw,scope)}};
  const day=await reader.fetchDay(options);
  const writer=new CanonicalApiWriterService({}, {publishUnit:async p=>p},{},{},{});
  const publish={...day,runId,connectionId:'11111111-1111-4111-8111-111111111111',metricDate:new Date(wire.day),expectedMetaTransport:'MCP',metaReceipt:receipt};
  const result=await writer.publishMetaDay(publish);
  assert.ok(result.metaReceipt.warnings.includes('META_SOURCE_DIFFERENCE'));
  assert.deepEqual(result.slices.map(s=>s.totalAmount.toString()),[ad.amount_spent.value,'10']);
  const metrics=aggregateMetaProviderPurchases(day.ads.map(row=>({...row,source:'API',spendUsd:new Prisma.Decimal(row.spendUsd),purchaseValueUsd:new Prisma.Decimal(row.purchaseValueUsd)})));
  assert.equal(metrics.providerPurchaseCount,Number(ad.omni_purchase));
  assert.equal(day.ads[0].inlineLinkClicks,Number(ad.link_click));
  assert.equal(day.ads[0].clicksAll,Number(ad.clicks));
  assert.equal(day.ads[0].impressions,ad.impressions??'0');
  if(field==='mixed'){
    assert.equal(day.ads[0].frequency,null);
    assert.ok(result.metaReceipt.warnings.includes('META_MISSING_METRICS'));
    assert.ok(result.metaReceipt.warnings.includes('META_SPEND_MISMATCH'));
  }
  await assert.rejects(writer.publishMetaDay({...publish,metaReceipt:undefined}));
  day.ads[0].spendUsd='111.0000';await assert.rejects(writer.publishMetaDay(publish));
  wire.paginationComplete=false;await assert.rejects(reader.fetchDay(options));
 }finally{process.env=old}
});

// Exercise the provider response parser, durable receipt, and canonical publish
// checks together. Only the HTTP transport and external storage are simulated.
async function publishReportingDay(change) {
  const {wire, catalog} = fixture('REPORTING_V4');
  for (const row of Object.values(wire.levels).flat()) {
    Object.assign(row, {link_click:'20', clicks:'30', frequency:'1.25', omni_purchase:'5'});
    row.omni_purchase_values.value = '50';
  }
  change(wire.levels);
  const request = async (_, options) => {
    const {level} = JSON.parse(options.body).params.arguments;
    const rows = wire.levels[level];
    const structuredContent = {ad_entities:JSON.stringify(rows), summary:{total_count:rows.length}};
    return Response.json({jsonrpc:'2.0', id:1, result:{structuredContent}});
  };
  const client = new MetaMcpAdsClient(catalog, reportingSchema(catalog),
    new MetaMcpWireReader(request, response => response.json()));
  const scope = {accountId:wire.accountId, day:wire.day, zone:'Asia/Seoul', currency:'USD', runId:'test'};
  let receipt, saved;
  const store = {put:async ({body,expectedHashSha256}) => {
    assert.equal(saved,undefined);
    saved = JSON.parse(gunzipSync(body));
    return {size:body.length,hash:expectedHashSha256};
  }};
  const old = {...process.env};
  try {
    process.env.DAILY_SYNC_META_TRANSPORT='MCP';
    process.env.DAILY_SYNC_META_MCP_USE_CASE='OWN_ACCOUNT_INTERNAL_REPORTING';
    const day = await client.fetchDay({...scope, deadlineAt:Date.now()+60000, accessToken:'x'.repeat(48),
      settings:{actionReportTime:'MCP_PROVIDER_DEFAULT_UNVERIFIED',attributionWindows:[]},
      archiveMismatch:async raw => {receipt=await archiveMetaDay(store,raw,scope)}});
    const writer = new CanonicalApiWriterService({}, {publishUnit:async p=>p},{},{},{});
    const result = await writer.publishMetaDay({...day,runId:scope.runId,connectionId:'11111111-1111-4111-8111-111111111111',
      metricDate:new Date(wire.day),expectedMetaTransport:'MCP',metaReceipt:receipt});
    return {day,result,saved};
  } finally { process.env = old; }
}

test('V4 missing delivery and purchase metrics survive equal, small and large differences at all levels', async () => {
  for (const level of ['ad','adset','campaign','ad_account']) {
    for (const field of ['impressions','clicks','reach','frequency','link_click','omni_purchase','omni_purchase_values']) {
      for (const spend of ['10','9.99','20.01']) {
        const {day,result,saved} = await publishReportingDay(levels => {
          levels.ad[0].amount_spent.value = spend;
          if (spend==='10') delete levels[level][0][field];
          else levels[level][0][field] = null;
        });
        assert.equal(saved.levels[level][0][field],null);
        assert.equal(day.ads[0].spendUsd,Number(spend).toFixed(4));
        assert.equal(day.adsets[0].spendUsd,'10.0000');
        assert.ok(result.metaReceipt.warnings.includes('META_MISSING_METRICS'));
        assert.equal(day.ads[0].frequency,level==='ad' && field==='frequency' ? null : '1.250000');
        assert.equal(day.ads[0].reach,level==='ad' && field==='reach' ? 0 : 80);
        assert.equal(day.ads[0].purchaseCount,level==='ad' && field==='omni_purchase' ? 0 : 5);
        assert.equal(day.ads[0].purchaseValueUsd,level==='ad' && field==='omni_purchase_values' ? '0.0000' : '50.0000');
      }
    }
  }
});

test('V4 missing reach on a count retry and missing clicks with all-zero parents remain publishable', async () => {
  for (const difference of [0,1,2]) {
    const {day,result} = await publishReportingDay(levels => {
      for (const row of Object.values(levels).flat()) row.clicks='0';
      Object.assign(levels.ad[0],{reach:null,clicks:null,impressions:String(100-difference)});
    });
    assert.deepEqual(day.ads[0].currentMetadata.sourceContext.archivedMetrics.missing,['clicks','reach']);
    assert.ok(result.metaReceipt.warnings.includes('META_MISSING_METRICS'));
    assert.equal(day.ads[0].impressions,String(100-difference));
  }
});

test('V4 warns about campaign-only and offsetting purchase values without changing amounts',async()=>{
  const control = await publishReportingDay(()=>{});
  assert.equal(control.result.metaValueDifference,false);
  const campaign = await publishReportingDay(levels=>{levels.campaign[0].omni_purchase_values.value='51'});
  assert.equal(campaign.result.metaValueDifference,true);
  const offset = await publishReportingDay(({ad,adset,campaign,ad_account})=>{
    ad.push({...structuredClone(ad[0]),id:'31',adset_id:'21'});
    adset.push({...structuredClone(adset[0]),id:'21'});
    ad[0].omni_purchase_values.value='49';
    ad[1].omni_purchase_values.value='51';
    for (const row of [campaign[0],ad_account[0]]) {
      row.amount_spent.value='20';row.omni_purchase_values.value='100';
      Object.assign(row,{omni_purchase:'10',impressions:'200',clicks:'60',link_click:'40'});
    }
  });
  assert.equal(offset.result.metaValueDifference,true);
  assert.deepEqual(offset.day.ads.map(row=>row.purchaseValueUsd),['49.0000','51.0000']);
  assert.deepEqual(offset.day.adsets.map(row=>row.purchaseValueUsd),['50.0000','50.0000']);
});

test('a complete empty V4 day needs explicit zero spend and no other activity',async()=>{
  const empty = levels => {
    levels.ad=[];levels.adset=[];levels.campaign=[];
    const account=levels.ad_account[0];
    for(const field of ['link_click','impressions','reach','frequency','clicks','omni_purchase','omni_purchase_values'])
      account[field]=null;
    account.amount_spent.value='0';
    return account;
  };
  const {result,saved}=await publishReportingDay(empty);
  assert.equal(saved.levels.ad_account[0].frequency,null);
  assert.ok(result.metaReceipt.warnings.includes('META_MISSING_METRICS'));
  assert.deepEqual(result.slices.map(s=>s.fetchedCount),[0,0]);
  await assert.rejects(publishReportingDay(levels=>{empty(levels).amount_spent.value='0.01'}));
  await assert.rejects(publishReportingDay(levels=>{empty(levels).omni_purchase='1'}));
  await assert.rejects(publishReportingDay(levels=>{levels.ad=[];levels.ad_account[0].frequency=null}));
  await assert.rejects(publishReportingDay(levels=>{levels.adset=[];levels.ad[0].reach=null}));
  await assert.rejects(publishReportingDay(levels=>{
    levels.campaign[0].omni_purchase_values.unit='KRW';
    levels.ad[0].reach=null;
  }),{safeCode:'MONEY_INVALID'});
});

test('V4 missing metrics never excuse invalid spend, values, account, dates or duplicates',async()=>{
  for (const [change,code] of [
    [row=>delete row.amount_spent,'MONEY_INVALID'],
    [row=>row.impressions='bad','METRIC_INVALID'],
    [row=>row.omni_purchase_values.value='-1','MONEY_INVALID'],
    [row=>row.account_id='111','ACCOUNT_SCOPE_MISMATCH'],
    [row=>row.date_start='2026-01-02','DATE_MISMATCH'],
    [(row,rows)=>rows.push(row),'DUPLICATE_ID']
  ]) await assert.rejects(publishReportingDay(({ad})=>{
    delete ad[0].frequency;
    change(ad[0],ad);
  }),{safeCode:code});
});
