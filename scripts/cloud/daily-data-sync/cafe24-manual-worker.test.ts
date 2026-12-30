import "reflect-metadata";
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Cafe24ManualWorker } from "../../../apps/api/src/daily-sync/cafe24-manual-worker.service";
import { Cafe24SyncRunnerService } from "../../../apps/api/src/daily-sync/cafe24-sync-runner.service";
import { SyncRunsController } from "../../../apps/api/src/daily-sync/daily-sync.controller";
import { REQUIRED_PERMISSIONS } from "../../../apps/api/src/auth/route-decorators";
import { ProviderFailure } from "../../../apps/api/src/daily-sync/bounded-request";

process.env.DAILY_SYNC_FEATURE_ENABLED = "true";
process.env.CAFE24_MANUAL_WORKER_ENABLED = "true";
process.env.DAILY_SYNC_CHECKPOINT_KEY_B64 = randomBytes(32).toString("base64");
process.env.DAILY_SYNC_ALLOWED_ACCOUNTS = JSON.stringify(["CAFE24/test/shop1"]);

const day = "2026-10-11", at = new Date(day);
const connection = { provider: "CAFE24", externalAccountId: "test", shopKey: "shop1", timeZone: "Asia/Seoul",
  currencyCode: "KRW", enabled: true, accessState: "READY" };
const unit = { status: "QUEUED", unitKey: day, attempts: 0 };
function manualRun() {
  return { id: "run", trigger: "MANUAL", actorUserId: "operator", actor:{isActive:true,role:"ADMIN"},
    connectionId: "connection", connection, fromDate: at, toDate: at, status:"QUEUED", nextAttemptAt: new Date(0),
    attemptCount: 0, units:[{...unit}] };
}

test("manual routes require import permission and accept without waiting for the provider",async () => {
  const proto = SyncRunsController.prototype;
  for (const route of [proto.manualCafe24,proto.manualCafe24Progress,proto.executeCafe24])
    assert.deepEqual(Reflect.getMetadata(REQUIRED_PERMISSIONS,route),["imports.manage"]);
  assert.equal(Reflect.getMetadata("__httpCode__",proto.manualCafe24),202);
  let wrote = 0;
  const worker = new Cafe24ManualWorker({} as any,{queueRun:async (args:any) => {
    assert.equal(args.dispatchCafe24,true);
    assert.equal(args.trigger,"MANUAL");
    assert.equal(args.actorUserId,"operator");
    wrote++;
    return manualRun();
  }} as any, {execute: () => assert.fail()} as any);
  worker.onModuleDestroy();
  const input = { mode:"MANUAL" as const,connectionId:"connection",fromDate:day,toDate:day,requestKey:"test-run-1" };
  await assert.rejects(worker.start({...input,mode:"BACKFILL"},"operator"));
  assert.deepEqual(await worker.start(input,"operator"),{id:"run",status:"QUEUED"});
  assert.equal(wrote,1);
});

test("busy lease does nothing, expired lease resumes, committed unit is not fetched again", async () => {
  const run = manualRun();
  let owned=true,executions=0;
  run.status="RUNNING";run.units[0].status="RUNNING";
  const tx:any={
    $queryRaw:async () => [{owned}],
    syncRun:{ findFirst:async () => run, update:async ({data}:any)=>Object.assign(run,data) },
    runUnit:{ updateMany:async ({data}:any)=>Object.assign(run.units[0],data) },
    securityAuditEvent:{create:async()=>{}}
  };
  const db:any={...tx,$transaction:async (fn:any)=>fn(tx),$executeRaw:async()=>1};
  const worker=new Cafe24ManualWorker(db,{} as any,{execute:async (id:string,options:any)=>{
    executions++;assert.equal(id,run.id);assert.equal(run.units[0].status,"QUEUED");assert.equal(options.manualCafe24,true);
    return {status:"QUEUED"};
  }} as any);
  assert.equal(await worker.processNext(),false);
  owned=false;
  assert.equal(await worker.processNext(),true);
  assert.equal(run.status,"QUEUED");
  run.status="RUNNING";run.units[0].status="SUCCEEDED";
  await worker.processNext();
  assert.equal(executions,1);assert.equal(run.status,"SUCCEEDED");assert.equal(run.nextAttemptAt,null);
});

test("an expired manual authorization is stopped before reading any provider data",async () => {
  const run=manualRun();run.actor.isActive=false;
  const tx:any={$queryRaw:async()=>[{owned:false}],
    syncRun:{findFirst:async()=>run,update:async({data}:any)=>Object.assign(run,data)},
    runUnit:{updateMany:async()=>({count:1})},securityAuditEvent:{create:async()=>{}}};
  const worker=new Cafe24ManualWorker({...tx,$transaction:async(fn:any)=>fn(tx),$executeRaw:async()=>1},
    {} as any,{execute:async()=>assert.fail()} as any);
  await worker.processNext();assert.equal(run.status,"ACTION_REQUIRED");
});

test("manual READY checkpoint survives a transient publication error and retains the original observation time",async () => {
  const run=manualRun(),verifiedAt=new Date("2026-10-12T03:12:00Z");
  let encrypted:any=null, step=0, yields=0, publishes=0, commits=0;
  const tx:any={$queryRaw:async()=>[{generation:1n}],$executeRaw:async(sql:any)=>{
    assert.equal(sql.values[5],true);
    encrypted={ciphertext:sql.values[2],iv:sql.values[3],auth_tag:sql.values[4],expires_at:new Date(Date.now()+60000)};
  },syncRun:{findUnique:async()=>({trigger:"MANUAL",status:"RUNNING",deadlineAt:new Date(Date.now()+180000)}),
    update:async()=>{}},runUnit:{update:async({data}:any)=>Object.assign(run.units[0],data)}};
  const db:any={$queryRaw:async()=>encrypted?[encrypted]:[],$transaction:async(fn:any)=>fn(tx),$executeRaw:async()=>1,
    syncRun:{findUnique:async()=>run,findUniqueOrThrow:async()=>run},
    sourcePolicy:{findFirst:async()=>({version:5,primarySource:"API"})},
    sourceCoverage:{findUnique:async()=>({lastSuccessRunId:"prior"})}};
  const foundation:any={claimRun:async()=>({runId:"run",connectionId:"connection",generation:1n,release(){}}),
    beginScheduledUnit:async()=>{},renewLease:async()=>true,failUnit:async()=>assert.fail(),
    yieldCafe24Day:async(_:any,_day:string,retry:any)=>{yields++;if(retry)assert.equal(retry.code,"PROVIDER_UNAVAILABLE")},
    finishRun:async()=>{commits++;run.status="SUCCEEDED"}};
  const client:any={fetchDaySnapshot:async()=>assert.fail(),fetchScheduledChunk:async(_:any,d:string,_deadline:number,state:any)=>{
    step++;
    if(step>1) assert.equal(state.stage,"READY");
    return {state:state??{stage:"READY",day:d},snapshot:{fetchedAt:step===1?verifiedAt:new Date(),pageCount:2,orders:[]}};
  }};
  const writer:any={publishCafe24Day:async(input:any)=>{
    assert.equal(input.manualBaseline.lastSuccessRunId,"prior");
    assert.equal(input.fetchedAt.getTime(),verifiedAt.getTime());
    if (++publishes === 1) throw new ProviderFailure("PROVIDER_UNAVAILABLE",true);
  }};
  const execute=()=>new Cafe24SyncRunnerService(db,foundation,client,writer).execute("run",{
    maxUnits:1,manualCafe24:true,deadlineAt:Date.now()+180000});
  assert.equal((await execute()).status,"QUEUED");assert.equal(publishes,0);
  assert.equal((await execute()).status,"QUEUED");assert.equal(commits,0);
  assert.equal((await execute()).status,"SUCCEEDED");assert.equal(commits,1);assert.equal(yields,2);
});
