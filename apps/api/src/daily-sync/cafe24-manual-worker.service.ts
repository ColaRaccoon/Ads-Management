import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, ServiceUnavailableException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../common/prisma.service";
import { permissionsForRole } from "../auth/role-permissions";
import { writeSecurityAudit } from "../security-audit/security-audit.types";
import { lockCanonicalConnection } from "./canonical-write-policy";
import { Cafe24SyncRunnerService } from "./cafe24-sync-runner.service";
import type { RunInput } from "./daily-sync.dto";
import { assertScheduledCheckpointConfigured, removeScheduledCheckpoint } from "./scheduled-checkpoint";
import { accountAllowlist, accountKey } from "./source-connections.service";
import { assertEnabled, assertSyncRunShape, enabledSync, syncError } from "./sync-contract";
import { SyncFoundationService } from "./sync-foundation.service";

const enabled = () => enabledSync() && process.env.CAFE24_MANUAL_WORKER_ENABLED === "true";
const active = {
  trigger: "MANUAL", actorUserId: { not: null }, nextAttemptAt: { not: null },
  status: { in: ["QUEUED", "RUNNING"] }, connection: { provider: "CAFE24" }
} satisfies Prisma.SyncRunWhereInput;
const current = { id: true, status: true, fromDate: true, attemptCount: true, rowsFetched: true,
  safeErrorCode: true, nextAttemptAt: true, startedAt: true } satisfies Prisma.SyncRunSelect;
const log = new Logger("Cafe24ManualWorker");

function ensureWorker() {
  assertEnabled();
  if (!enabled()) throw new ServiceUnavailableException();
  assertScheduledCheckpointConfigured();
}

/** Only manual Cafe24 runs explicitly dispatched with nextAttemptAt are consumed.
 * A plain POST /sync-runs creates a draft. Scheduled wakes and backfills stay separate. */
@Injectable()
export class Cafe24ManualWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private busy = false;
  private wake = false;

  constructor(private readonly db: PrismaService, private readonly foundation: SyncFoundationService,
    private readonly runner: Cafe24SyncRunnerService) {}

  async start(body: RunInput, actorUserId: string) {
    ensureWorker();
    if (body.mode !== "MANUAL") syncError("RUN_LIMIT_EXCEEDED",400);
    const run = await this.foundation.queueRun({ connectionId: body.connectionId, fromDate: body.fromDate,
      toDate: body.toDate, requestKey: body.requestKey, trigger: "MANUAL", reason: body.reason,
      actorUserId, dispatchCafe24: true });
    if (run.status === "QUEUED" && !run.nextAttemptAt) return this.dispatch(run.id,actorUserId);
    this.schedule(0);
    return { id: run.id, status: run.status };
  }

  // Support the previous two-step UI without keeping its HTTP request open.
  async dispatch(id: string, actorUserId: string) {
    assertEnabled();
    const draft = await this.db.syncRun.findUnique({ where: { id }, select: {
      trigger: true, connectionId: true, actorUserId: true, connection: { select: { provider: true } }
    } });
    if (!draft || draft.connection.provider !== "CAFE24") syncError("ACCOUNT_SCOPE_MISMATCH");
    if (draft.trigger === "BACKFILL") return this.runner.execute(id);
    if (draft.trigger !== "MANUAL" || draft.actorUserId !== actorUserId) syncError("ACCOUNT_SCOPE_MISMATCH");
    ensureWorker();
    const result = await this.db.$transaction(async tx => {
      await lockCanonicalConnection(tx, draft.connectionId);
      const run = await tx.syncRun.findUniqueOrThrow({ where: { id }, include: { connection: true, units: true } });
      const day = run.fromDate.toISOString().slice(0,10);
      assertSyncRunShape({ ...run, provider: run.connection.provider, timeZone: run.connection.timeZone,
        fromDate: day, toDate: run.toDate.toISOString().slice(0,10) });
      if (run.connection.provider !== "CAFE24" || run.connection.currencyCode !== "KRW" ||
          run.connection.timeZone !== "Asia/Seoul" || run.units.length !== 1 || run.units[0].unitKey !== day)
        syncError("ACCOUNT_SCOPE_MISMATCH");
      if (run.nextAttemptAt || run.status === "SUCCEEDED") return { id, status: run.status };
      if (run.status !== "QUEUED") syncError("RECONCILIATION_FAILED");
      const other = await tx.syncRun.findFirst({ where: { ...active, connectionId: draft.connectionId } });
      if (other) syncError("LEASE_LOST");
      return tx.syncRun.update({ where: { id }, data: { nextAttemptAt: new Date() },
        select: { id: true, status: true } });
    });
    this.schedule(0);
    return result;
  }

  async progress(connectionId: string) {
    assertEnabled();
    const r = await this.db.syncRun.findFirst({ where: { connectionId, trigger: "MANUAL",
      connection: { provider: "CAFE24" }, actorUserId: { not: null },
      OR: [{ nextAttemptAt: { not: null } }, { startedAt: { not: null } }] },
      orderBy: [{ nextAttemptAt: { sort: "desc", nulls: "last" } }, { startedAt: "desc" }], select: current });
    return { run: r ? { id: r.id, day: r.fromDate.toISOString().slice(0,10),
      status: r.status === "PARTIAL" ? "FAILED" : r.status,
      chunks: Math.max(0,r.attemptCount - Number(r.status === "RUNNING")),
      rowsFetched: r.rowsFetched, safeErrorCode: r.safeErrorCode } : null };
  }

  onApplicationBootstrap() { if (enabled()) this.schedule(2000); }
  onModuleDestroy() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }
  private schedule(ms: number) {
    if (this.stopped || !enabled()) return;
    if (this.busy) { this.wake = true; return; }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), ms);
    this.timer.unref();
  }
  private async tick() {
    this.busy = true;
    let delay = 20_000;
    try { if (await this.processNext()) delay = 600; }
    catch { log.warn("CAFE24_MANUAL_STEP_DELAYED"); delay = 10_000; }
    finally {
      this.busy = false;
      this.schedule(this.wake ? Math.min(delay,600) : delay);
      this.wake = false;
    }
  }

  async processNext() {
    if (!enabled()) return false;
    const candidate = await this.db.syncRun.findFirst({
      where: { ...active, nextAttemptAt: { lte: new Date() } },
      orderBy: [{ nextAttemptAt: "asc" }, { id: "asc" }],
      select: { id: true, connectionId: true, fromDate: true }
    });
    if (!candidate) return false;
    const { id, connectionId } = candidate;
    const day = candidate.fromDate.toISOString().slice(0,10);
    const action = await this.db.$transaction(async tx => {
      await lockCanonicalConnection(tx,connectionId);
      // Re-read the lease under lock. A rolling deployment may be running two workers.
      const lease = await tx.$queryRaw<{ owned: boolean }[]>`
        SELECT expires_at > clock_timestamp() AS owned FROM sync_leases
        WHERE connection_id = ${connectionId}::uuid FOR UPDATE`;
      if (lease[0]?.owned) return "wait";
      const run = await tx.syncRun.findFirst({ where: { ...active, id, nextAttemptAt: { lte: new Date() } },
        include: { connection: true, units: true, actor: { select: { role: true, isActive: true } } } });
      if (!run) return "wait";
      const unit = run.units[0], connection = run.connection;
      const valid = run.units.length === 1 && run.toDate.getTime() === run.fromDate.getTime() && unit.unitKey === day;
      const committed = valid && unit.status === "SUCCEEDED";
      const authorized = run.actor?.isActive && permissionsForRole(run.actor.role).includes("imports.manage") &&
        connection.enabled && connection.accessState === "READY" && connection.timeZone === "Asia/Seoul" &&
        connection.currencyCode === "KRW" && (!connection.credentialExpiresAt || connection.credentialExpiresAt > new Date()) &&
        accountAllowlist().has(accountKey("CAFE24",connection.externalAccountId,connection.shopKey));
      if (committed || !valid || !authorized || unit.attempts >= 3 || unit.status === "ACTION_REQUIRED") {
        // A committed unit always wins, even after a crash between publish and finishRun.
        const status = committed ? "SUCCEEDED" : "ACTION_REQUIRED";
        const code = committed ? null : !authorized ? "PROVIDER_AUTH_REQUIRED" :
          !valid ? "ACCOUNT_SCOPE_MISMATCH" : run.safeErrorCode ?? "LEASE_LOST";
        if (!committed) await tx.runUnit.updateMany({ where: { runId: id, status: { not: "SUCCEEDED" } },
          data: { status: "ACTION_REQUIRED" } });
        await tx.syncRun.update({ where: { id }, data: { status, safeErrorCode: code, nextAttemptAt: null,
          deadlineAt: null, finishedAt: new Date(), startedAt: run.startedAt ?? new Date() } });
        await writeSecurityAudit(tx,{ actorType: "SYSTEM", action: "SYNC_RUN_FINISHED", targetType: "SYNC_RUN",
          targetId: id, result: committed ? "SUCCESS" : "FAILURE", afterJson: { status, safeErrorCode: code } });
        return "finished";
      }
      if (run.status === "RUNNING") {
        await tx.runUnit.updateMany({ where: { runId: id, status: "RUNNING" }, data: { status: "QUEUED" } });
        await tx.syncRun.update({ where: { id }, data: { status: "QUEUED", deadlineAt: null } });
      }
      return "work";
    }, { timeout: 8000 });
    if (action === "wait") return false;
    if (action === "work") {
      const result = await this.runner.execute(id,{ maxUnits: 1, deadlineAt: Date.now() + 180_000, manualCafe24: true });
      if (result.status === "QUEUED") return true;
    }
    await removeScheduledCheckpoint(this.db,id,day).catch(() => log.warn("CAFE24_MANUAL_CLEANUP_DELAYED"));
    return true;
  }
}
