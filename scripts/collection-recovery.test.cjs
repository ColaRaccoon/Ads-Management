require("reflect-metadata");
const test = require("node:test");
const assert = require("node:assert/strict");
const { recoveryWindow, recoveryScope } = require("../apps/api/dist/daily-sync/scheduled-recovery");
const { ScheduledSyncService } = require("../apps/api/dist/daily-sync/scheduled-sync.service");
const { assertGoogleMetaRunScope } = require("../apps/api/dist/daily-sync/provider-run-scope");
const { cafe24PaymentMethodCsvMap, assertCafe24RawAllItemsV1Evidence } = require("../apps/api/dist/daily-sync/sync-contract");
const { collectionReason } = require("../apps/api/dist/storefront/collection-failures");
const connection = {id:"11111111-1111-1111-1111-111111111111",provider:"META",timeZone:"Asia/Seoul",
  enabled:true,accessState:"READY", externalAccountId:"123", shopKey:"default"};
const daily = {key:"daily-meta",connectionId:connection.id,anchorAt:"2026-10-25T17:03:00.000Z",windowMinutes:100,kind:"META_DAILY"};
const target = {scheduleKey:daily.key,scheduledFor:"2026-12-14T17:03:00.000Z",day:"2026-12-14"};
Object.assign(process.env,{DAILY_SYNC_FEATURE_ENABLED:"true",DAILY_SYNC_SCHEDULE_ENABLED:"true",
  DAILY_SYNC_ALLOWED_ACCOUNTS:'["META/123/default"]', DAILY_SYNC_SCHEDULES: JSON.stringify([daily])});
const kst = time => new Date("2026-12-15T"+time+":00+09:00");
test("KST recovery is separate from regular collection and persists through a restart",()=>{
  for(const time of ["01:45","02:00","03:59"]) assert.equal(recoveryWindow(kst(time)),null);
  for(const [a,b] of [["04:00","05:59"],["06:00","07:59"],["08:00","23:59"]]){
    assert.equal(+recoveryWindow(kst(a)).start,+kst(a));
    assert.equal(recoveryScope(target,connection,kst(a)).requestKey,recoveryScope(target,connection,kst(b)).requestKey);
  }
  assert.equal(new Set(["04:00","06:00","08:00"].map(t=>recoveryScope(target,connection,kst(t)).requestKey)).size,3);
  assert.equal(+recoveryWindow(kst("01:44")).end,+kst("01:45"));
});
test("only an elapsed matching schedule and one complete day can run",()=>{
  const now=kst("08:44");
  for (const input of [{day:"2026-12-13"},{day:"2026-12-15"},{scheduleKey:"other"},{scheduledFor:"2026-12-14T17:04:00.000Z"}])
    assert.throws(()=>recoveryScope({...target,...input},connection,now));
  assert.throws(()=>recoveryScope(target,connection,new Date("2027-01-21T00:00:00Z")));
  assert.throws(()=>recoveryScope(target,{...connection,id:"other"},now));
  const {requestKey}=recoveryScope(target,connection,now);
  const run={requestKey,connection,trigger:"SCHEDULED",fromDate:new Date(target.day),toDate:new Date(target.day),units:[{unitKey:target.day}]};
  assert.doesNotThrow(()=>assertGoogleMetaRunScope(run,now));
  assert.throws(()=>assertGoogleMetaRunScope({...run,toDate:new Date("2026-12-15")},now));
});
test("honor disabled sources, successful coverage including zero, terminal failures and exhausted attempts",async t=>{
  t.mock.timers.enable({apis:["Date"],now:+kst("08:44")});
  let count=2, prior=null;
  const db={sourceConnection:{findUnique:async()=>connection},syncRun:{findUnique:async()=>prior},sourceCoverage:{count:async()=>count}};
  const service=new ScheduledSyncService(db,{queueRun:async()=>assert.fail("unnecessary request")});
  assert.equal(await service.recover(target),false);
  count=0;
  for(const record of [{status:"SUCCEEDED"},{status:"ACTION_REQUIRED"},{status:"FAILED",units:[{attempts:3}]}]){
    prior=record;assert.equal(await service.recover(target),false);
  }
  prior=null;connection.enabled=false;
  try {assert.equal(await service.recover(target),false);} finally {connection.enabled=true;}
});
test("Meta recovery still obtains FX and executes a fenced single unit",async t=>{
  t.mock.timers.enable({apis:["Date"],now:+kst("08:44")});
  let run=null, calls=[];
  const db={sourceConnection:{findUnique:async()=>connection},syncRun:{findUnique:async()=>run},
    runUnit:{findFirst:async()=>({unitKey:target.day})},sourceCoverage:{count:async()=>0}};
  const foundation={queueRun:async x=>{assert.equal(x.fromDate,target.day);assert.equal(x.toDate,target.day);
    return run={...x,id:"retry",status:"QUEUED",units:[{attempts:0}]};},prepareScheduledRetry:async()=>{calls.push("lease");return true;}};
  const service=new ScheduledSyncService(db,foundation,null,null,{execute:async (id,opts)=>{
    calls.push(id);assert.equal(opts.maxUnits,1);run.status="SUCCEEDED";}},{ensureUsdKrwRatesForDates:async()=>calls.push("fx")});
  assert.equal(await service.recover(target),false);
  assert.deepEqual(calls,["lease","fx","retry"]);
});
test("Cafe24 confirmations never age out, but invalid settings and future dates still fail",()=>{
  const now=kst("08:44");
  const env={DAILY_SYNC_CAFE24_PAYMENT_METHOD_CSV_MAP:'{"card":"Card"}',DAILY_SYNC_CAFE24_PAYMENT_METHOD_MAP_VERIFIED_AT:"2020-01-01",
    DAILY_SYNC_CAFE24_RAW_ALL_ITEMS_V1_VERIFIED:"true",DAILY_SYNC_CAFE24_RAW_ALL_ITEMS_V1_VERIFIED_AT:"2026-11-14"};
  assert.equal(cafe24PaymentMethodCsvMap(env,now).card,"Card");
  assertCafe24RawAllItemsV1Evidence(target.day,env,now);
  for (const date of ["2026-12-16","2026-02-30",""]) {
    assert.throws(()=>assertCafe24RawAllItemsV1Evidence(target.day,{...env,DAILY_SYNC_CAFE24_RAW_ALL_ITEMS_V1_VERIFIED_AT:date},now));
    assert.throws(()=>cafe24PaymentMethodCsvMap({...env,DAILY_SYNC_CAFE24_PAYMENT_METHOD_MAP_VERIFIED_AT:date},now));
  }
  assert.throws(()=>assertCafe24RawAllItemsV1Evidence(target.day,{...env,DAILY_SYNC_CAFE24_RAW_ALL_ITEMS_V1_VERIFIED:"false"},now));
  assert.throws(()=>cafe24PaymentMethodCsvMap({...env,DAILY_SYNC_CAFE24_PAYMENT_METHOD_CSV_MAP:'{"coupon":"Card"}'},now));
});
test("failure text includes only closed diagnostics and validated amounts",()=>{
  assert.match(collectionReason({condition:"HIERARCHY_SPEND_TOTAL",observed:"59.4200",limit:"10.0000"}),/59\.42/);
  assert.equal(collectionReason({diagnostic:"private",condition:"HIERARCHY_SPEND_TOTAL",observed:"private",limit:"10.0000"}),null);
  assert.match(collectionReason({diagnostic:"CAFE24_EVIDENCE_RAW_ALL_ITEMS"}),/카페24/);
});
test("worker handles new windows, checkpoint continuation, separate providers and errors",async t=>{
  t.mock.timers.enable({apis:["Date"],now:+kst("04:00")});
  const { ScheduledRecoveryService }=require("../apps/api/dist/daily-sync/scheduled-recovery.service");
  const calls=[];
  const worker=new ScheduledRecoveryService({
    warnings:async()=>({items:["one","two","three"].map(scheduleKey=>({...target,scheduleKey,warningCode:"MISSING_SCHEDULE",recoveryDates:[target.day],missingDates:[target.day]}))}),
    recover:async x=>{calls.push(x.scheduleKey); if(x.scheduleKey==="two") throw Error("temporary"); return calls.length===1;}
  });
  for(let i=0;i<5;i++)await worker.tick();
  assert.deepEqual(calls,["one","two","three","one"]);
  t.mock.timers.setTime(+kst("06:00"));
  await worker.tick();
  assert.equal(calls.length,5);
  worker.onModuleDestroy();
});
test("production pause check stops work before provider access",async()=>{
  const saved=process.env.SUPABASE_DATABASE_PROJECT_REF;
  process.env.SUPABASE_DATABASE_PROJECT_REF="iygjmosbelbosfxidqxv";
  try {
    assert.equal(await new ScheduledSyncService({$queryRaw:async()=>[]}).recover(target),false);
  } finally {
    if(saved===undefined)delete process.env.SUPABASE_DATABASE_PROJECT_REF;
    else process.env.SUPABASE_DATABASE_PROJECT_REF=saved;
  }
});

test("a missed historical check does not replay a complete snapshot or a confirmed zero",async t=>{
  t.mock.timers.enable({apis:["Date"],now:+kst("08:44")});
  const good=["META_AD","META_ADSET"].map(dataKind=>({dataKind,source:"API",metricDate:new Date("2026-12-10"),
    lastSuccessAt:new Date("2026-12-11T02:05:00+09:00"),lastSuccessRunId:"prior",rowCount:0,state:"FAILED"}));
  const db={sourceConnection:{findUnique:async()=>connection},syncRun:{findMany:async()=>[]},
    sourceCoverage:{findMany:async()=>good}};
  const s=new ScheduledSyncService(db);
  const warnings=await s.warnings();
  const old=warnings.items.find(x=>x.fromDate==="2026-12-10");
  assert.deepEqual(old.missingDates,["2026-12-10"]);
  assert.deepEqual(old.recoveryDates,[]);
  assert.deepEqual(warnings.items.find(x=>x.fromDate==="2026-12-09").recoveryDates,["2026-12-09"]);
  good.pop();
  assert.deepEqual((await s.warnings()).items.find(x=>x.fromDate==="2026-12-10").recoveryDates,["2026-12-10"]);
});
test("Meta D-1 can recover after a terminal result from the previous collector without replaying older days",()=>{
 const first = recoveryScope(target,connection,kst("08:00")).requestKey;
 assert.match(first,/^recovery:m3:/);
 assert.equal(first,recoveryScope(target,connection,kst("13:00")).requestKey);
 assert.match(recoveryScope(target,connection,new Date("2026-12-16T08:00:00+09:00")).requestKey,/^recovery:2026-/);
});
