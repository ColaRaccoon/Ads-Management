import {readFileSync,existsSync} from 'node:fs';import {resolve,join} from 'node:path';import {createRequire,Module} from 'node:module';import ts from 'typescript';
import test from 'node:test';import assert from 'node:assert/strict';
import {META_MCP_PURCHASE_FIELDS} from '../../../apps/api/src/daily-sync/meta-mcp-wire-reader.ts';
import {createMetaMcpPurchaseResidualProof,validateMetaMcpPurchaseResidualProof} from '../../../apps/api/src/daily-sync/meta-mcp-purchase.ts';
import {normalizeMetaMcpPurchaseSnapshot} from '../../../apps/api/src/daily-sync/meta-mcp-ads.client.ts';
import {validCurrentMetadata} from '../../../apps/api/src/domain/meta-current-metadata.ts';
// Use the same CommonJS module instance as the API for WeakMap evidence.
const requireApi=createRequire(import.meta.url);
const {selectMetaMcpDay}=requireApi('../../../apps/api/src/daily-sync/meta-mcp-capture.ts');
const {getMetaFailureEvidence,safeMetaFailureEvidence}=requireApi('../../../apps/api/src/daily-sync/meta-failure-evidence.ts');
function zeroCapture(){const levels={ad:[],adset:[],campaign:[],ad_account:[{id:'2138525300002203',name:'SYNTHETIC_PRIVATE_ACCOUNT',timezone_name:'Asia/Seoul',amount_spent:{value:'0',unit:'USD'},impressions:'0',link_click:'0',clicks:'0',reach:'0',frequency:'0',omni_purchase:'0',offsite_conversion_fb_pixel_purchase:'0',omni_purchase_values:{value:'0',unit:'USD'},offsite_conversion_fb_pixel_purchase_values:{value:'0',unit:'USD'},date_start:'2026-10-08',date_stop:'2026-10-08'}]};const client='Abcdefghijklmnopq123';return {version:1,transport:'META_ADS_MCP',profile:'PURCHASE_V1',accountId:'2138525300002203',day:'2026-10-08',observedAtUtc:new Date().toISOString(),clientConversationId:client,pageCount:4,byteCount:500,status:'COMPLETE_WIRE_UNVERIFIED_IDENTITY',levels,queries:Object.fromEntries(Object.keys(levels).map(level=>[level,{ad_account_id:'2138525300002203',fields:[...META_MCP_PURCHASE_FIELDS[level]],level,time_range:JSON.stringify({since:'2026-10-08',until:'2026-10-08'}),time_increment:'1',object_state:'live',include_additional_context:false,client_conversation_id:client,limit:1000}])),moneyUnits:['USD'],paginationComplete:true,datesVerified:true,identityVerified:false,missingParentIds:{campaign:[],adset:[]},currencyVerified:false,attributionVerified:false,metricsNormalized:false,productionReady:false};}
const purchaseDefinition="The number of purchase events attributed to your ads, based on information received from one or more of your connected Meta Business Tools, or that occur directly on Meta technologies. This doesn't include purchases from messaging ads delivered to and from Europe and Japan.";
function catalog(capture){return {version:1,server:'https://mcp.facebook.com/ads',tool:'ads_get_field_context',client_conversation_id:capture.clientConversationId,fields:[{name:'omni_purchase',type:'INTEGER',is_metric:true,description:purchaseDefinition,levels:['ad','adset','campaign','ad_account']},{name:'omni_purchase_values',type:'CURRENCY',is_metric:true,description:'The total value of purchases.',levels:['ad','adset','campaign','ad_account']}]};}

function hierarchy(){const capture=zeroCapture(),base=capture.levels.ad_account[0];for(const level of ['campaign','adset','ad']){const row=Object.fromEntries(META_MCP_PURCHASE_FIELDS[level].map(field=>[field,null]));for(const field of ['amount_spent','impressions','link_click','clicks','reach','frequency','omni_purchase','offsite_conversion_fb_pixel_purchase','omni_purchase_values','offsite_conversion_fb_pixel_purchase_values'])row[field]=structuredClone(base[field]);Object.assign(row,{id:level==='ad'?'3':level==='adset'?'2':'1',name:'TEST_'+level,account_id:'2138525300002203',status:'ACTIVE',effective_status:'ACTIVE',date_start:'2026-10-08',date_stop:'2026-10-08'});if(level!=='campaign')Object.assign(row,{campaign_id:'1',campaign_name:'TEST_campaign'});if(level==='ad')Object.assign(row,{adset_id:'2',adset_name:'TEST_adset'});capture.levels[level]=[row];}return capture;}
function nullPurchase(row){row.omni_purchase=null;row.omni_purchase_values=null;}
function proof(capture){return createMetaMcpPurchaseResidualProof(capture,catalog(capture));}
function normalize(capture,p=proof(capture)){return normalizeMetaMcpPurchaseSnapshot(capture,{version:1,transport:'META_ADS_MCP',purchaseProof:p},catalog(capture));}
test('top-down zero residual derives paired-null campaign/adset/ad without mutating raw; adset provenance and domain validator explicit',()=>{
 const capture=hierarchy();for(const level of ['campaign','adset','ad'])nullPurchase(capture.levels[level][0]);const raw=JSON.stringify(capture),p=proof(capture);assert.deepEqual(p.targetIds,['3']);assert.deepEqual(p.derivedParentTargets.map(row=>[row.level,row.id]),[['adset','2'],['campaign','1']]);assert.equal(JSON.stringify(capture),raw);
 const normalized=normalize(capture,p);for(const row of [...normalized.ads,...normalized.adsets]){assert.equal(row.purchaseCount,0);assert.equal(row.purchaseValueUsd,'0.0000');assert.equal(row.currentMetadata.sourceContext.rawPurchaseNull,true);assert.equal(row.currentMetadata.sourceContext.purchaseCountValueBasis,'DERIVED_PURCHASE_ZERO_RESIDUAL');assert.equal(validCurrentMetadata(row.currentMetadata),true);const e=row.currentMetadata.sourceContext.purchaseMeasurement;assert.equal(e.derivedZeroAdCount,1);assert.equal(e.derivedZeroCampaignCount,1);assert.equal(e.derivedZeroAdsetCount,1);assert.match(e.proofSemanticFingerprint,/^[a-f0-9]{64}$/);}
});
test('parent-only derivation has a proof fingerprint while non-null children keep SOURCE basis; old proof has no additive parent fields',()=>{
 const capture=hierarchy();const old=proof(capture);assert.equal('derivedParentTargets' in old,false);const before=normalize(capture,old);assert.equal('derivedZeroCampaignCount' in before.ads[0].currentMetadata.sourceContext.purchaseMeasurement,false);
 nullPurchase(capture.levels.campaign[0]);const p=proof(capture),after=normalize(capture,p);assert.deepEqual(p.targetIds,[]);assert.equal(p.derivedParentTargets.length,1);assert.equal(after.ads[0].currentMetadata.sourceContext.rawPurchaseNull,false);assert.equal(after.adsets[0].currentMetadata.sourceContext.purchaseCountValueBasis,'SOURCE_SCALAR');assert.match(after.adsets[0].currentMetadata.sourceContext.purchaseMeasurement.proofSemanticFingerprint,/^[a-f0-9]{64}$/);
 const forged=structuredClone(after.adsets[0].currentMetadata);forged.sourceContext.rawPurchaseNull=true;forged.sourceContext.purchaseCountValueBasis='DERIVED_PURCHASE_ZERO_RESIDUAL';forged.sourceContext.purchaseValueBasis='DERIVED_ZERO_EMPTY_PURCHASE_EVENTS';assert.equal(validCurrentMetadata(forged),false);
});
test('positive residual, positive descendants, account null, unpaired, core/name/page/account/negative and cross-level ID collisions fail closed',()=>{
 const mutations=[c=>{nullPurchase(c.levels.campaign[0]);c.levels.ad_account[0].omni_purchase='1';c.levels.ad_account[0].omni_purchase_values.value='1';},c=>{nullPurchase(c.levels.campaign[0]);c.levels.adset[0].omni_purchase='1';c.levels.adset[0].omni_purchase_values.value='1';},c=>nullPurchase(c.levels.ad_account[0]),c=>{c.levels.campaign[0].omni_purchase=null;},c=>{nullPurchase(c.levels.campaign[0]);c.levels.campaign[0].impressions='1';},c=>{c.levels.ad[0].adset_name='WRONG';},c=>{c.paginationComplete=false;},c=>{c.accountId='999';},c=>{c.levels.ad[0].omni_purchase='-1';},c=>{nullPurchase(c.levels.campaign[0]);nullPurchase(c.levels.adset[0]);c.levels.adset[0].id='1';c.levels.ad[0].adset_id='1';}];
 for(const mutate of mutations){const c=hierarchy();mutate(c);assert.throws(()=>proof(c));}
});
test('parent proof tampering and state changes cannot authorize replacement values',()=>{
 const c=hierarchy();nullPurchase(c.levels.campaign[0]);nullPurchase(c.levels.adset[0]);const p=proof(c),bad=structuredClone(p);bad.derivedParentTargets[0].id='999';assert.throws(()=>validateMetaMcpPurchaseResidualProof(c,catalog(c),bad));const altered=structuredClone(c);altered.levels.ad[0].omni_purchase='1';altered.levels.ad[0].omni_purchase_values.value='1';assert.throws(()=>validateMetaMcpPurchaseResidualProof(altered,catalog(altered),p));assert.throws(()=>normalize(c,bad));
});

const SNAPSHOT='C:/Users/seong/AppData/Local/MetaAdsPhase08Evaluation/full-app-build-20261015-v8';
test('frozen v8 no-parent proof body/hash and normalized business rows remain exactly unchanged', {skip:!existsSync(join(SNAPSHOT,'apps/api/src/daily-sync/meta-mcp-purchase.ts'))},()=>{
 const require=createRequire(resolve('apps/api/src/daily-sync/.phase08-legacy.cjs'));
 const load=(relative,replacements={})=>{const source=readFileSync(join(SNAPSHOT,relative),'utf8');const compiled=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText;const module=new Module(resolve('apps/api/src/daily-sync/.phase08-legacy.cjs'));module.filename=resolve('apps/api/src/daily-sync/.phase08-legacy.cjs');module.paths=[];module.require=id=>Object.hasOwn(replacements,id)?replacements[id]:require(id);module._compile(compiled,module.filename);return module.exports;};
 const oldPurchase=load('apps/api/src/daily-sync/meta-mcp-purchase.ts'),oldDomain=load('apps/api/src/domain/meta-current-metadata.ts');const oldNormalize=load('apps/api/src/daily-sync/meta-mcp-ads.client.ts',{'./meta-mcp-purchase':oldPurchase,'../domain/meta-current-metadata':oldDomain});
 for(const nullableAd of [false,true]){const c=hierarchy();if(nullableAd)nullPurchase(c.levels.ad[0]);const cat=catalog(c),old=oldPurchase.createMetaMcpPurchaseResidualProof(c,cat),current=proof(c);const strip=p=>{const{observedAtUtc,proofFingerprint,...body}=p;return body;};assert.deepEqual(strip(current),strip(old));assert.deepEqual(validateMetaMcpPurchaseResidualProof(c,cat,old),old);assert.deepEqual(normalize(c,old),oldNormalize.normalizeMetaMcpPurchaseSnapshot(c,{version:1,transport:'META_ADS_MCP',purchaseProof:old},cat));}
});


test('reconciliation diagnostics separate purchase/basic totals, parent identity and malformed captures',()=>{
 const cases=[
  [c=>{c.levels.ad_account[0].omni_purchase='2';c.levels.ad_account[0].omni_purchase_values.value='2';},'PURCHASE_TOTALS'],
  [c=>{c.levels.adset[0].impressions='1';},'BASIC_TOTALS'],
  [c=>{c.levels.ad[0].adset_name='OTHER_SYNTHETIC_NAME';},'PARENT_IDENTITY'],
  [c=>{c.paginationComplete=false;},'CAPTURE_INVALID']
 ];
 for(const [mutate,reason] of cases){const capture=hierarchy();mutate(capture);assert.throws(()=>proof(capture),e=>e.safeCode==='RECONCILIATION_FAILED'&&e.diagnosticCode===reason);}
});

test('parent identity failures identify the exact condition without publishing raw IDs or names',()=>{
 const cases=[
  [c=>{c.levels.adset[0].campaign_name='RENAMED';},'PARENT_CAMPAIGN_NAME_MISMATCH','adset'],
  [c=>{c.levels.ad[0].adset_name='RENAMED';},'PARENT_ADSET_NAME_MISMATCH','ad'],
  [c=>{c.levels.ad[0].campaign_name='RENAMED';},'PARENT_CAMPAIGN_NAME_MISMATCH','ad'],
  [c=>{c.levels.adset=[];c.missingParentIds.adset=['2'];},'PARENT_ADSET_MISSING','ad'],
  [c=>{c.levels.campaign=[];c.missingParentIds.campaign=['1'];},'PARENT_CAMPAIGN_MISSING','adset'],
  [c=>{c.levels.ad=[];c.levels.adset[0].campaign_name='RENAMED';},'UNREFERENCED_CAMPAIGN_NAME_MISMATCH','adset'],
  [c=>{c.levels.campaign.push({...c.levels.campaign[0],id:'9'});c.levels.ad[0].campaign_id='9';},'PARENT_CAMPAIGN_ID_MISMATCH','ad']
 ];
 for(const [mutate,condition,level] of cases){
  const c=hierarchy();mutate(c);const before=JSON.stringify(c);
  assert.throws(()=>selectMetaMcpDay(c),error=>{
   assert.equal(error.diagnosticCode,'PARENT_IDENTITY');
   const evidence=getMetaFailureEvidence(error);
   assert.equal(evidence.check.condition,condition);assert.equal(evidence.check.level,level);
   assert.match(evidence.check.entityFingerprint,/^[a-f0-9]{64}$/);
   assert.deepEqual(safeMetaFailureEvidence(evidence),evidence);
   assert.equal(/RENAMED|TEST_|2138525300002203/.test(JSON.stringify(evidence)),false);
   return true;
  });
  assert.equal(JSON.stringify(c),before);
 }
});

function orphanCapture(){const c=hierarchy();c.levels.adset.push({...structuredClone(c.levels.adset[0]),id:'8',campaign_id:'9',campaign_name:'ABSENT_CAMPAIGN'});c.missingParentIds.campaign=['9'];return c;}
test('purchase mismatches above the tolerance expose bounded numeric evidence',()=>{
 for(const nullParent of [false,true]){
  const c=hierarchy();c.levels.ad_account[0].omni_purchase='2';c.levels.ad_account[0].omni_purchase_values.value='2';
  if(nullParent)nullPurchase(c.levels.campaign[0]);
  assert.throws(()=>proof(c),error=>{
   const evidence=getMetaFailureEvidence(error);
   assert.equal(error.diagnosticCode,'PURCHASE_TOTALS');
   assert.equal(evidence.check.level,'ad_account');assert.equal(evidence.check.metric,'omni_purchase');
   assert.equal(evidence.check.expected,'2');assert.equal(evidence.check.observed,'0');assert.equal(evidence.check.delta,'-2');
   return true;
  });
 }
});
test('zero-activity unreferenced adsets with absent campaign reports do not block dated spend',()=>{
 for(const nullable of [false,true]){
  const c=orphanCapture();
  if(nullable)for(const f of ['impressions','clicks','reach','frequency','link_click','omni_purchase','omni_purchase_values','offsite_conversion_fb_pixel_purchase','offsite_conversion_fb_pixel_purchase_values'])c.levels.adset[1][f]=null;
  const before=JSON.stringify(c),selected=selectMetaMcpDay(c),result=normalize(c);
  assert.deepEqual(selected.selectedAdsets.map(r=>r.id),['2']);assert.equal(selected.excludedAdsets.length,1);
  assert.equal(selected.wire.levels.adset.length,2);assert.deepEqual(selected.wire.missingParentIds,{campaign:['9'],adset:[]});
  assert.equal(result.ads.length,1);assert.equal(result.adsets.length,1);assert.equal(result.ads[0].spendUsd,'0.0000');
  assert.equal(result.ads[0].currentMetadata.sourceContext.measurementEvidence.excludedAdsetCount,1);
  assert.equal(JSON.stringify(c),before);
 }
});
test('orphan exclusion rejects every nonzero basic or purchase metric and every referenced missing campaign',()=>{
 for(const f of ['amount_spent','impressions','clicks','reach','frequency','link_click','omni_purchase','omni_purchase_values','offsite_conversion_fb_pixel_purchase','offsite_conversion_fb_pixel_purchase_values']){
  const c=orphanCapture(),row=c.levels.adset[1];
  if(f==='amount_spent'||f.endsWith('_values'))row[f].value='0.01';else row[f]='1';
  assert.throws(()=>selectMetaMcpDay(c),e=>e.diagnosticCode==='ADSET_MEMBERSHIP');
 }
 const c=orphanCapture();c.levels.ad.push({...structuredClone(c.levels.ad[0]),id:'7',adset_id:'8',campaign_id:'9',campaign_name:'ABSENT_CAMPAIGN'});
 assert.throws(()=>selectMetaMcpDay(c),e=>e.diagnosticCode==='PARENT_IDENTITY');
 const invalid=orphanCapture();invalid.missingParentIds.campaign=[];
 assert.throws(()=>selectMetaMcpDay(invalid),e=>e.diagnosticCode==='CAPTURE_INVALID');
});

function setPurchase(row,count){row.omni_purchase=String(count);row.omni_purchase_values={value:String(count),unit:'USD'};}
test('daily purchase tolerance preserves 29/30 source counts, raw capture and records a warning',()=>{
 for(const parentCount of [29,31]){
  const c=hierarchy();for(const level of ['ad','adset','campaign','ad_account'])setPurchase(c.levels[level][0],30);
  setPurchase(c.levels.adset[0],parentCount);const before=JSON.stringify(c),result=normalize(c);
  assert.equal(JSON.stringify(c),before);assert.equal(result.ads[0].purchaseCount,30);assert.equal(result.adsets[0].purchaseCount,parentCount);
  const e=result.ads[0].currentMetadata.sourceContext.purchaseMeasurement.purchaseCountReconciliation;
  assert.equal(e.maxAbsoluteDifference,1);assert.equal(e.absoluteDifferences.adToAdset,1);assert.equal(e.countsAllocated,false);
  assert.equal(validCurrentMetadata(result.ads[0].currentMetadata),true);
  const forged=structuredClone(result.ads[0].currentMetadata);forged.sourceContext.purchaseMeasurement.purchaseCountReconciliation.limit=3;
  assert.equal(validCurrentMetadata(forged),false);
 }
});
test('one-count tolerance cannot fabricate a null zero; independent exact ancestor still permits zero',()=>{
 const c=hierarchy();for(const level of ['adset','campaign','ad_account'])setPurchase(c.levels[level][0],1);nullPurchase(c.levels.ad[0]);
 assert.throws(()=>proof(c));
 setPurchase(c.levels.campaign[0],0);setPurchase(c.levels.ad_account[0],0);
 const p=proof(c),result=normalize(c,p);assert.equal(result.ads[0].purchaseCount,0);assert.equal(result.adsets[0].purchaseCount,1);
 assert.equal(p.parentProof.find(p=>p.level==='adset').residualCount,'1');
});
test('two one-count discrepancies pass, while accumulation and cancellation above the day-wide budget fail',()=>{
 for(const deltas of [[-1,1],[-1,-1,1],[-1,-1,1,1]]){
  const c=hierarchy(),set=c.levels.adset[0],ad=c.levels.ad[0];
  c.levels.adset=deltas.map((delta,i)=>{const row={...structuredClone(set),id:String(20+i),name:'SET_'+i};setPurchase(row,30+delta);return row});
  c.levels.ad=deltas.map((_,i)=>{const row={...structuredClone(ad),id:String(40+i),adset_id:String(20+i),adset_name:'SET_'+i};setPurchase(row,30);return row});
  setPurchase(c.levels.campaign[0],30*deltas.length);setPurchase(c.levels.ad_account[0],30*deltas.length);
  if(deltas.length===2){const n=normalize(c);assert.equal(n.ads[0].currentMetadata.sourceContext.purchaseMeasurement.purchaseCountReconciliation.maxAbsoluteDifference,2);assert.deepEqual(n.adsets.map(r=>r.purchaseCount),[29,31]);}
  else assert.throws(()=>proof(c),error=>{assert.equal(getMetaFailureEvidence(error).check.condition,'PURCHASE_DAILY_LIMIT');return true});
 }
});

test('writer requires exact day-wide purchase evidence and forwards the persisted warning evidence',async()=>{
 const {CanonicalApiWriterService}=await import('../../../apps/api/src/daily-sync/canonical-api-writer.service.ts');
 process.env.DAILY_SYNC_META_TRANSPORT='MCP';process.env.DAILY_SYNC_META_MCP_USE_CASE='OWN_ACCOUNT_INTERNAL_REPORTING';
 const c=hierarchy();for(const level of ['ad','adset','campaign','ad_account'])setPurchase(c.levels[level][0],30);setPurchase(c.levels.adset[0],29);
 const n=normalize(c);let published;
 const writer=new CanonicalApiWriterService({}, {publishUnit:async input=>{published=input;return {published:2};}}, {},{},{});
 const input={connectionId:'c',runId:'r',generation:1n,metricDate:new Date('2026-10-08Z'),pageCount:4,adPolicyVersion:1,adsetPolicyVersion:1,
  expectedCredentialRef:'protected',expectedCredentialExpiresAt:new Date(Date.now()+30*86400000),expectedMetaTransport:'MCP',ads:n.ads,adsets:n.adsets};
 await writer.publishMetaDay(input);assert.equal(published.metaPurchaseReconciliation.adCount,30);assert.equal(published.metaPurchaseReconciliation.adsetCount,29);
 for(const mutate of [i=>{i.ads[0].purchaseCount=31},i=>{for(const r of [...i.ads,...i.adsets])delete r.currentMetadata.sourceContext.purchaseMeasurement.purchaseCountReconciliation},i=>{for(const r of [...i.ads,...i.adsets])r.currentMetadata.sourceContext.purchaseMeasurement.purchaseCountReconciliation.day='2026-10-09'}]){
  const forged=structuredClone(input);mutate(forged);await assert.rejects(()=>writer.publishMetaDay(forged));
 }
});
