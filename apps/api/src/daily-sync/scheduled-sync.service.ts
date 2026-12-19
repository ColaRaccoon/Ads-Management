import { Injectable } from "@nestjs/common";
import { recoveryEnabled, recoveryScope, RecoveryTarget } from "./scheduled-recovery";
import { SourceProvider, SyncRunStatus, SyncTrigger } from "@prisma/client";
import { PrismaService } from "../common/prisma.service";
import { Cafe24SyncRunnerService } from "./cafe24-sync-runner.service";
import { GoogleSyncRunnerService } from "./google-sync-runner.service";
import { MetaSyncRunnerService } from "./meta-sync-runner.service";
import { occurrence, schedules, SCHEDULE_UNIT_MS } from "./scheduled-occurrence";
import { accountAllowlist, accountKey } from "./source-connections.service";
import { assertEnabled, syncError } from "./sync-contract";
import { SyncFoundationService } from "./sync-foundation.service";
import { cleanupScheduledCheckpoints } from "./scheduled-checkpoint";
import { cafe24ScheduledDayActivated, reconcileCafe24ScheduledDay } from "./cafe24-scheduled-activation";
import { ExchangeRatesService } from "../exchange-rates/exchange-rates.service";
import { definitionCadenceDays } from "./schedule-definition";

@Injectable()
export class ScheduledSyncService {
  constructor(private readonly prisma: PrismaService, private readonly foundation: SyncFoundationService,
    private readonly google: GoogleSyncRunnerService, private readonly cafe24: Cafe24SyncRunnerService,
    private readonly meta: MetaSyncRunnerService, private readonly exchangeRates: ExchangeRatesService) {}

  private readonly checkedArchives = new Set<string>();
  private async scope(input: { scheduleKey: string; scheduledFor: string }, executing = false) {
    assertEnabled();
    if (executing && process.env.DAILY_SYNC_SCHEDULE_ENABLED !== "true") syncError("PROVIDER_UNAVAILABLE", 503);
    const definition = schedules().find((item) => item.key === input.scheduleKey);
    if (!definition) syncError("ACCOUNT_SCOPE_MISMATCH");
    const connection = await this.prisma.sourceConnection.findUnique({ where: { id: definition.connectionId } });
    if (!connection || !accountAllowlist().has(accountKey(connection.provider, connection.externalAccountId, connection.shopKey)))
      syncError("ACCOUNT_SCOPE_MISMATCH");
    return { connection, ...occurrence(definition, connection.provider, connection.timeZone, input.scheduledFor) };
  }
  async step(input: { scheduleKey: string; scheduledFor: string }) {
    const scope = await this.scope(input, true);
    if (scope.connection.provider === "CAFE24") await cleanupScheduledCheckpoints(this.prisma, scope.connection.id);
    const existing = await this.prisma.syncRun.findUnique({ where: { connectionId_requestKey: {
      connectionId: scope.connection.id, requestKey: scope.requestKey } } });
    if(existing?.status===SyncRunStatus.SUCCEEDED && scope.connection.provider==="CAFE24") {
      await reconcileCafe24ScheduledDay(this.prisma,scope.connection.id,scope.fromDate,existing.id);
      return this.status(input);
    }
    if (scope.deadlineAt <= new Date()) {
      if (existing && existing.status !== SyncRunStatus.SUCCEEDED)
        await this.foundation.prepareScheduledRetry(existing.id, scope.deadlineAt);
      const finalized=await this.prisma.syncRun.findUnique({where:{connectionId_requestKey:{connectionId:scope.connection.id,requestKey:scope.requestKey}}});
      if(finalized?.status==="SUCCEEDED" && scope.connection.provider==="CAFE24")
        await reconcileCafe24ScheduledDay(this.prisma,scope.connection.id,scope.fromDate,finalized.id);
      return this.status(input);
    }
    const run = existing ?? await this.foundation.queueRun({ connectionId: scope.connection.id,
      fromDate: scope.fromDate, toDate: scope.toDate, trigger: SyncTrigger.SCHEDULED,
      actorUserId: null, requestKey: scope.requestKey });
    if (run.status === SyncRunStatus.SUCCEEDED || run.status === SyncRunStatus.ACTION_REQUIRED) return this.status(input);
    await this.executeStep(run.id, scope.connection.provider, scope.connection.id, scope.fromDate, scope.deadlineAt);
    return this.status(input);
  }

  private async executeStep(runId: string, provider: SourceProvider, connectionId: string, day: string, deadlineAt: Date) {
    if (!await this.foundation.prepareScheduledRetry(runId, deadlineAt)) return;
    const options = { maxUnits: 1, deadlineAt: scheduledUnitDeadline(provider, deadlineAt) };
    if (options.deadlineAt <= Date.now()) return;
    if (provider === "META") {
      const unit = await this.prisma.runUnit.findFirst({ where: { runId, status: { not: "SUCCEEDED" }, attempts: { lt: 3 } },
        orderBy: { unitKey: "asc" }, select: { unitKey: true } });
      if (unit) await this.exchangeRates.ensureUsdKrwRatesForDates([new Date(`${unit.unitKey}T00:00:00.000Z`)]);
      if (options.deadlineAt <= Date.now()) return;
    }
    const runner = provider === "CAFE24" ? this.cafe24 : provider === "GOOGLE" ? this.google : this.meta;
    await runner.execute(runId, options);
    if(provider==="CAFE24") {
      const finalized=await this.prisma.syncRun.findUnique({where:{id:runId}});
      if(finalized?.status==="SUCCEEDED") await reconcileCafe24ScheduledDay(this.prisma,connectionId,day,runId);
    }
  }

  async recover(target: RecoveryTarget): Promise<boolean> {
    if (!recoveryEnabled()) return false;
    if (process.env.SUPABASE_DATABASE_PROJECT_REF === "iygjmosbelbosfxidqxv") {
      const active = await this.prisma.$queryRaw<Array<{ key: string }>>`SELECT key FROM active_recovery_schedules WHERE key = ${target.scheduleKey}`;
      if (!active.length) return false;
    }
    const { connection, requestKey: originalKey } = await this.scope(target, true);
    if (!connection.enabled || connection.accessState !== "READY" ||
        (connection.credentialExpiresAt && connection.credentialExpiresAt <= new Date())) return false;
    const { requestKey, deadline } = recoveryScope(target, connection);
    const connectionId = connection.id, provider = connection.provider;
    const metricDate = new Date(target.day + "T00:00:00.000Z");
    const prior = await this.prisma.syncRun.findUnique({ where: {
      connectionId_requestKey: { connectionId, requestKey }
    }, include: { units: true } });
    if (prior?.status === "SUCCEEDED") {
      if (provider === "CAFE24") await reconcileCafe24ScheduledDay(this.prisma, connectionId, target.day, prior.id);
      return false;
    }
    if (prior?.status === "ACTION_REQUIRED" || prior?.units.some(u => u.attempts >= 3 && u.status !== "SUCCEEDED")) {
      // Verify the durable copy once after retries end, including after restart.
      if (provider === "META" && prior.units?.some(u=>u.checkpointValue?.startsWith("meta-review/")) &&
          !this.checkedArchives.has(prior.id)) {
        const review = await this.meta.review(prior.id,target.day);
        if (this.checkedArchives.size >= 128) this.checkedArchives.clear();
        this.checkedArchives.add(prior.id);
        console.info(JSON.stringify({event:"META_RAW_VERIFIED",runId:prior.id,day:target.day,
          published:review.published, levels:review.levels.map(({level,rows,spend})=>({
            level,rows:rows.length,spend,missingParents:rows.filter(r=>r.missing).length
          }))}));
      }
      return false;
    }
    // Re-read after queueing in memory. A manual repair or another worker can win.
    const completed = await this.prisma.sourceCoverage.count({ where: {
      // Skip old rechecks when there is already a complete published snapshot.
      connectionId, metricDate, source: "API",
      dataKind: { in: provider === "META" ? ["META_AD", "META_ADSET"] : provider === "GOOGLE" ? ["GOOGLE_CAMPAIGN"] : ["CAFE24_ORDER"] },
      lastSuccessRunId: { not: null }, rowCount: { not: null },
      ...(Date.now() - Date.parse(target.scheduledFor) >= 86400000
        ? { lastSuccessAt: { not: null } }
        : { lastSuccessAt: { gte: new Date(target.scheduledFor) },
            lastSuccessRun: { is: { OR: [{ trigger: { in: ["MANUAL" as const, "BACKFILL" as const] } },
              { requestKey: { startsWith: "recovery:" } }, { requestKey: originalKey }] } } })
    } });
    if (completed === (provider === "META" ? 2 : 1)) {
      if (provider === "CAFE24") {
        const coverage = await this.prisma.sourceCoverage.findFirst({ where: { connectionId, metricDate, dataKind: "CAFE24_ORDER" } });
        if (coverage?.lastSuccessRunId && coverage.reconciliationStatus !== "CAFE24_API_ONLY_VERIFIED")
          await reconcileCafe24ScheduledDay(this.prisma, connectionId, target.day, coverage.lastSuccessRunId);
      }
      return false;
    }
    const run = prior ?? await this.foundation.queueRun({ connectionId, trigger: SyncTrigger.SCHEDULED,
      actorUserId: null, requestKey, fromDate: target.day, toDate: target.day,
      recovery: target, reason: "MISSING_SCHEDULE" });
    await this.executeStep(run.id, provider, connectionId, target.day, deadline);
    const current = await this.prisma.syncRun.findUnique({ where: { id: run.id }, include: { units: true } });
    return !!current && !["SUCCEEDED", "ACTION_REQUIRED"].includes(current.status) &&
      current.units.some(u => u.status !== "SUCCEEDED" && u.attempts < 3);
  }
  async status(input: { scheduleKey: string; scheduledFor: string }) {
    const scope = await this.scope(input);
    const run = await this.prisma.syncRun.findUnique({ where: {
      connectionId_requestKey: { connectionId: scope.connection.id, requestKey: scope.requestKey } }, include: { units: true } });
    const expired = scope.deadlineAt <= new Date();
    const pendingActivation=scope.connection.provider==="CAFE24" && run?.status==="SUCCEEDED" &&
      !await cafe24ScheduledDayActivated(this.prisma,scope.connection.id,scope.fromDate,run.id);
    return { scheduleKey: input.scheduleKey, scheduledFor: input.scheduledFor,
      fromDate: scope.fromDate, toDate: scope.toDate, id: run?.id ?? null,
      status: pendingActivation ? "ACTION_REQUIRED" : run?.status === "SUCCEEDED" || run?.status === "ACTION_REQUIRED" ? run.status : expired ? "EXPIRED" : run?.status ?? "NOT_STARTED",
      completedUnits: run?.units.filter((unit) => unit.status === "SUCCEEDED").length ?? 0,
      totalUnits: scope.totalUnits,
      safeErrorCode: pendingActivation ? "SOURCE_SELECTION_REQUIRED" : run?.safeErrorCode ?? null,
      nextAttemptAt: run?.nextAttemptAt?.toISOString() ?? null,
      deadlineAt: scope.deadlineAt.toISOString() };
  }

  async warnings() {
    assertEnabled();
    const items = [];
    const history = [];
    for (const definition of schedules()) {
      const connection = await this.prisma.sourceConnection.findUnique({ where: { id: definition.connectionId } });
      if (!connection || !accountAllowlist().has(accountKey(connection.provider, connection.externalAccountId, connection.shopKey))) continue;
      const cadence = definitionCadenceDays(connection.provider, definition);
      const distinctPurposes = schedules().filter(d => d.connectionId === connection.id).length > 1;
      const anchor = new Date(definition.anchorAt).getTime(), interval = cadence * 86_400_000;
      if (Date.now() < anchor) continue;
      const latest = Math.floor((Date.now() - anchor) / interval);
      // Historical warning reads do not queue or fetch missed dates.
      const slots = Array.from({ length: Math.min(latest + 1, cadence === 1 ? 31 : 5) }, (_, offset) =>
        occurrence(definition, connection.provider, connection.timeZone, new Date(anchor + (latest - offset) * interval).toISOString()));
      history.push({ scheduleKey: definition.key, trackingFromDate: slots[slots.length - 1].fromDate,
        truncatedEarlierWindows: latest + 1 > slots.length,
        warningCode: latest + 1 > slots.length ? "OLDER_SCHEDULE_HISTORY_NOT_SCANNED" : null });
      const runs = await this.prisma.syncRun.findMany({ where: { connectionId: connection.id,
        requestKey: { in: slots.map((slot) => slot.requestKey) } }, include: { units: true }, take: 31 });
      const kinds = connection.provider === "CAFE24" ? ["CAFE24_ORDER" as const] : connection.provider === "GOOGLE"
        ? ["GOOGLE_CAMPAIGN" as const] : ["META_AD" as const, "META_ADSET" as const];
      const coverage = await this.prisma.sourceCoverage.findMany({ where: { connectionId: connection.id, source: "API", dataKind: { in: kinds },
        metricDate: { gte: new Date(`${slots[slots.length - 1].fromDate}T00:00:00.000Z`),
          lte: new Date(`${slots[0].toDate}T00:00:00.000Z`) } }, include: { lastSuccessRun: { select: { trigger: true, requestKey: true } } }, take: 70 });
      for (const slot of slots) {
        const run = runs.find((row) => row.requestKey === slot.requestKey);
        const succeeded = new Set(run?.units.filter((unit) => unit.status === "SUCCEEDED").map((unit) => unit.unitKey));
        if(connection.provider==="CAFE24" && run?.status==="SUCCEEDED" &&
          !coverage.some(row=>row.metricDate.toISOString().slice(0,10)===slot.fromDate &&
            row.lastSuccessRunId===run.id && row.reconciliationStatus==="CAFE24_API_ONLY_VERIFIED" &&
            !row.warningCodes.some(code=>["CAFE24_SHADOW_NOT_PRIMARY","CAFE24_SOURCE_ACTIVATION_REQUIRED"].includes(code)))) succeeded.clear();
        const totalUnits = cadence;
        const missingDates = Array.from({ length: totalUnits }, (_, offset) =>
          new Date(Date.parse(`${slot.fromDate}T00:00:00.000Z`) + offset * 86_400_000).toISOString().slice(0, 10))
          .filter((day) => !succeeded.has(day) && !kinds.every((kind) => coverage.some((row) =>
            row.source === "API" && row.dataKind === kind && row.metricDate.toISOString().slice(0, 10) === day && row.lastSuccessRunId &&
            row.lastSuccessAt && row.lastSuccessAt >= new Date(slot.scheduledFor) &&
            (!distinctPurposes || row.lastSuccessRunId === run?.id ||
              row.lastSuccessRun?.trigger === "MANUAL" || row.lastSuccessRun?.trigger === "BACKFILL" ||
              row.lastSuccessRun?.requestKey.startsWith("recovery:")) &&
            (connection.provider!=="CAFE24" || row.reconciliationStatus==="CAFE24_API_ONLY_VERIFIED" &&
              !row.warningCodes.some(code=>["CAFE24_SHADOW_NOT_PRIMARY","CAFE24_SOURCE_ACTIVATION_REQUIRED"].includes(code))) &&
            (row.state === "COMPLETE_ZERO" || row.state === "COMPLETE_NONZERO"))));
        // Rechecks can fail even though the original snapshot is intact. Keep
        // them visible in history without replaying weeks of successful days.
        const recoveryDates = missingDates.filter(day =>
          Date.now() - Date.parse(slot.scheduledFor) < 86400000 ||
          !kinds.every(kind => coverage.some(row => row.dataKind === kind &&
            row.metricDate.toISOString().slice(0, 10) === day && row.lastSuccessRunId &&
            row.lastSuccessAt && row.rowCount != null &&
            (connection.provider !== "CAFE24" || row.reconciliationStatus === "CAFE24_API_ONLY_VERIFIED"))));
        if (missingDates.length) items.push({ recoveryDates, scheduleKey: definition.key, scheduledFor: slot.scheduledFor,
          fromDate: slot.fromDate, toDate: slot.toDate, id: run?.id ?? null,
          status: run?.status === "ACTION_REQUIRED" ? "ACTION_REQUIRED" : slot.deadlineAt <= new Date() ? "EXPIRED" : run?.status ?? "NOT_STARTED",
          missingDates, warningCode: slot.deadlineAt <= new Date() ? "MISSING_SCHEDULE" : "SCHEDULE_INCOMPLETE" });
      }
    }
    return { items, history, historyLimits: { cafe24Occurrences: 31, adsOccurrences: 5 }, automaticBackfill: recoveryEnabled() };
  }
}

export function scheduledUnitDeadline(provider: "CAFE24" | "GOOGLE" | "META", deadlineAt: Date, now = Date.now()) {
  return Math.min(now + (provider === "META" ? 65_000 : SCHEDULE_UNIT_MS), deadlineAt.getTime() - 10_000);
}
