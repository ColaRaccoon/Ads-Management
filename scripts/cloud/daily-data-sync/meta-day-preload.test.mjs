import test from 'node:test';import assert from 'node:assert/strict';import {Prisma} from '@prisma/client';
import {beginMetaDayBatch} from '../../../apps/api/src/daily-sync/meta-day-batch.ts';
import {MappingsService} from '../../../apps/api/src/mappings/mappings.service.ts';
import {decodeMetaDayPreload,preloadMetaDay,META_PRELOAD_MODELS,META_PRELOAD_MAX_BYTES,META_PRELOAD_HISTORY_MODEL,META_PRELOAD_POINTER_FIELDS} from '../../../apps/api/src/daily-sync/meta-day-preload.ts';
const all=()=>Object.fromEntries([...META_PRELOAD_MODELS,META_PRELOAD_HISTORY_MODEL].map(n=>[n,[]]));
const descriptor=name=>Prisma.dmmf.datamodel.models.find(m=>m.name[0].toLowerCase()+m.name.slice(1)===name);
function row(name){return Object.fromEntries(descriptor(name).fields.filter(f=>f.kind!=='object').map(f=>[f.name,f.isList?[]:!f.isRequired?null:f.type==='DateTime'?'2026-10-08T01:02:03.456Z':f.type==='BigInt'?'9007199254740993':f.type==='Decimal'?'1234567890123456.123456':f.type==='Int'?1:f.type==='Boolean'?true:f.kind==='enum'?Prisma.dmmf.datamodel.enums.find(e=>e.name===f.type).values[0].name:'synthetic']));}
const encoded=data=>[{oversized:false,payload:JSON.stringify(data)}];
test('the production matcher can read only the promotion count and keeps set keywords distinct in a single batch', async () => {
 const data = all(), metricDate = new Date('2026-12-29T00:00:00Z');
 const rule = (id, priority, pattern, promotionItemCount) => ({
  ...row('productMatchRule'), id, productId:id, priority, pattern, matchType:'CONTAINS', promotionItemCount
 });
 data.productMatchRule = [rule('literal', 1, 'A+B', 0), rule('set', 2, 'A+B', 2), rule('single', 3, 'A', 0)];
 let reads = 0;
 const tx = {$queryRawUnsafe: async sql => {
  reads++;
  assert.match(sql, /SELECT count\(\*\) FROM "promotion_items" pi WHERE pi\.promotion_id=t\.product_id/);
  return encoded(data);
 }};
 const {client} = await beginMetaDayBatch(tx, {connectionId:'test', metricDate, ads:[], adsets:[]});
 const mappings = new MappingsService(client);
 const match = async text => (await mappings.matchProduct('adset', text, metricDate, client)).productId;
 assert.equal(await match('B + A'), 'set');
 assert.equal(await match('A+B'), 'literal');
 assert.equal(await match('A only'), 'single');
 assert.equal(await match('B only'), null);
 const plain = await client.productMatchRule.findMany();
 assert.ok(plain.every(rule => !('product' in rule) && !('promotionItemCount' in rule)));
 const include = {product:{select:{_count:{select:{promotionItems:true}}}}};
 await assert.rejects(client.productMatchRule.findMany({include:{product:true}}));
 await assert.rejects(client.productMatchRule.findMany({include,select:{id:true}}));
 await assert.rejects(client.productMatchRule.findMany({include:{...include, histories:true}}));
 await assert.rejects(client.creative.findMany({include}));
 assert.equal(reads, 1);
});

test('missing or invalid promotion counts cannot silently turn sets into ordinary products', () => {
 for (const count of [undefined, null, '2', -1, 1.5, Number.MAX_SAFE_INTEGER+1]) {
  const data = all();
  data.productMatchRule = [{...row('productMatchRule'), promotionItemCount:count}];
  assert.throws(() => decodeMetaDayPreload(encoded(data)));
 }
});

test('DateTime/Decimal/BigInt/null/scalar arrays hydrate exactly across host timezones without Number conversion',()=>{const data=all(),r=row('metaAdDailyMetric');r.spendUsd='1234567890123456.123456';r.purchaseValueUsd='0.000000';r.impressions='9007199254740993';r.attributionWindows=['1d_click'];data.metaAdDailyMetric=[r];const previous=process.env.TZ;try{for(const tz of ['UTC','Asia/Seoul']){process.env.TZ=tz;const v=decodeMetaDayPreload(encoded(data)).get('metaAdDailyMetric')[0];assert.equal(v.metricDate.toISOString(),r.metricDate);assert.equal(v.impressions,9007199254740993n);assert(v.spendUsd.eq(new Prisma.Decimal(r.spendUsd)));assert.equal(v.spendUsd.toFixed(6),'1234567890123456.123456');assert.deepEqual(v.attributionWindows,['1d_click']);assert.equal(v.rawRow,null);}}finally{if(previous===undefined)delete process.env.TZ;else process.env.TZ=previous;}});
test('decoder rejects oversized/missing models/extra or absent columns/noncanonical dates/unsafe scalar conversions',()=>{const malformed=[{oversized:true,payload:null},{oversized:false,payload:'x'.repeat(META_PRELOAD_MAX_BYTES+1)}];for(const r of malformed)assert.throws(()=>decodeMetaDayPreload([r]));const r=row('metaAdDailyMetric');for(const mutate of [v=>delete v.id,v=>v.secret='SYNTHETIC_PRIVATE',v=>v.metricDate='2026-10-08 01:02:03',v=>v.spendUsd=1.5,v=>v.impressions=9007199254740992,v=>v.attributionWindows=[null]]){const data=all(),copy=structuredClone(r);mutate(copy);data.metaAdDailyMetric=[copy];assert.throws(()=>decodeMetaDayPreload(encoded(data)));}const missing=all();delete missing.creative;assert.throws(()=>decodeMetaDayPreload(encoded(missing)));const tooMany=all();tooMany.creative=Array(50001).fill({});assert.throws(()=>decodeMetaDayPreload(encoded(tooMany)));});
test('preload executes one fixed parameterized SELECT; identifiers and scopes never interpolate provider values',async()=>{const marker="'SYNTHETIC_PRIVATE');DROP TABLE x;--";let calls=0;await preloadMetaDay({$queryRawUnsafe:async(sql,param)=>{calls++;assert(!sql.includes(marker));assert(JSON.parse(param).ads.includes(marker));assert(sql.includes('AS metric_day'));assert(sql.includes('MATERIALIZED'));assert(sql.includes('AT TIME ZONE'));assert(sql.includes('t.meta_campaign_id'));assert.equal((sql.match(/\$1/g)||[]).length,1);return encoded(all());}},{connectionId:'11111111-1111-4111-8111-111111111111',metricDate:new Date('2026-10-08T00:00:00Z'),ads:[{adId:marker,adsetId:'2',campaignId:'1',creative:{creativeKey:'synthetic'}}],adsets:[]});assert.equal(calls,1);});

test('historical cache contains only strict pointer scalars while day rows retain complete precision',()=>{const data=all(),full=row('metaAdsetDailyMetric');full.id='historical';full.isCurrent=true;const small=Object.fromEntries(META_PRELOAD_POINTER_FIELDS.map(k=>[k,full[k]]));data[META_PRELOAD_HISTORY_MODEL]=[small];const out=decodeMetaDayPreload(encoded(data));assert.equal(out.get(META_PRELOAD_HISTORY_MODEL)[0].id,'historical');assert.equal(Object.keys(out.get(META_PRELOAD_HISTORY_MODEL)[0]).length,8);assert.equal(out.get(META_PRELOAD_HISTORY_MODEL)[0].metricDate.toISOString(),full.metricDate);for(const change of [r=>r.currentMetadata={private:'SYNTHETIC_PRIVATE'},r=>delete r.id,r=>r.metricDate='2026-10-08 00:00:00']){const x=all(),v=structuredClone(small);change(v);x[META_PRELOAD_HISTORY_MODEL]=[v];assert.throws(()=>decodeMetaDayPreload(encoded(x)));}});
