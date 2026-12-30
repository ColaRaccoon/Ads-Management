import {
  BadRequestException, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, ServiceUnavailableException
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { dateRangeDays, parseDateRange } from "../common/date-range";
import { PrismaService } from "../common/prisma.service";
import {
  checkSalesInputs, DailyIssue, discoverSalesDays, salesChangeSignal, salesSourceStatus
} from "./daily-sales-inputs";
import {
  combineSalesDays, DailySalesPresentation, isDailySalesPresentation, snapshotSalesDay
} from "./daily-sales-presentation";
import { SalesMetricsService } from "./sales-metrics.service";

type Query = { from?: string; to?: string };
type Job = { date: string; queuedAt: Date; attempts: number; savedAt: Date | null; issues: string[] };
const dayOf = (date: Date) => date.toISOString().slice(0, 10);
const hour = 3_600_000;
const maxDays = 92;
const validIssues = new Set<DailyIssue>(["NO_CAFE24", "NO_META", "LAST_SUCCESS"]);
const logger = new Logger("DailySales");

function period(query: Query) {
  const range = parseDateRange(query.from, query.to);
  const count = dateRangeDays(range.from, range.to);
  if (!count || count > maxDays || range.from !== query.from || range.to !== query.to)
    throw new BadRequestException({ code: "INVALID_DATE_RANGE", message: "조회 기간은 최대 92일입니다." });
  return { ...range, count };
}

// A single indexed read. No path from the read method invokes the calculator,
// reads individual sales, creates a job or makes a provider request.
export async function readSalesDays(db: PrismaService, query: Query) {
  const { from, to, fromDate, toDate, count } = period(query);
  const records = await db.cafe24DailyResult.findMany({
    where: { businessDate: { gte: fromDate, lte: toDate } },
    select: { businessDate: true, state: true, savedAt: true, payload: true, issues: true }
  });
  const byDate = new Map(records.map(r => [dayOf(r.businessDate), r]));
  const results: DailySalesPresentation[] = [];
  const days = Array.from({ length: count }, (_, i) => {
    const date = dayOf(new Date(fromDate.getTime() + i * 86400000));
    const record = byDate.get(date);
    const issues = (record?.issues ?? []).filter((issue): issue is DailyIssue => validIssues.has(issue as DailyIssue));
    if (record?.savedAt) {
      if (!isDailySalesPresentation(record.payload))
        return { date, status: "FAILED", savedAt: null, issues };
      results.push(record.payload);
    }
    const status = record?.state === "MISSING" && record.savedAt ? "STALE" : record?.state ?? "MISSING";
    return { date, status, savedAt: record?.savedAt?.toISOString() ?? null, issues };
  });
  const report = results.length === count ? combineSalesDays(results) : { rows: [], summary: null, totals: null };
  return { period: { from, to }, days, ...report };
}

export async function queueSalesDays(db: PrismaService, query: Query, actorUserId: string) {
  const { from, to } = period(query);
  if (to > dayOf(new Date(Date.now() + 9 * hour)))
    throw new BadRequestException({ code: "INVALID_DATE_RANGE", message: "미래의 날짜는 저장할 수 없습니다." });
  return db.$transaction(async tx => {
    const queued = await tx.$executeRaw`
      INSERT INTO cafe24_daily_results AS prior (business_date, manual)
      SELECT ${from}::date + offset_days, true FROM generate_series(0,${to}::date-${from}::date) AS offset_days
      ORDER BY 1
      ON CONFLICT (business_date) DO UPDATE SET state='PENDING',manual=true,
         attempts=0,queued_at=clock_timestamp(),retry_at=NULL`;
    await tx.securityAuditEvent.create({ data: {
      actorType: "USER", actorUserId, action: "CAFE24_DAILY_RESULTS_REFRESH", targetType: "CAFE24_DAILY_RESULTS",
      targetId: from + "/" + to, result: "REQUESTED", afterJson: { from, to, queued }
    } });
    return { queued };
  }, { timeout: 30000 });
}

// The date row is the durable queue entry. A crash rolls back the whole day;
// readers see the previous committed JSON until the replacement succeeds.
export async function publishNextSalesDay(db: PrismaService): Promise<string | null> {
  let claimed: Job | undefined;
  try {
    return await db.$transaction(async tx => {
      const [job] = await tx.$queryRaw<Job[]>`
        SELECT business_date::text AS date, queued_at AS "queuedAt", attempts, saved_at AS "savedAt", issues
        FROM cafe24_daily_results
        WHERE state='PENDING' OR (state='FAILED' AND retry_at <= now())
        ORDER BY manual DESC, business_date DESC LIMIT 1 FOR UPDATE SKIP LOCKED`;
      if (!job) return null;
      claimed = job;
      const date = job.date;
      const status = await salesSourceStatus(tx,date);
      const report = await new SalesMetricsService(tx as PrismaService)
        .productPerformance({ from: date, to: date }, true);
      const { missing, issues } = checkSalesInputs(status, report.summary);
      const businessDate = new Date(date);
      const lostSource = job.savedAt && issues.some(issue => issue !== "LAST_SUCCESS" && !job.issues.includes(issue));
      if (missing || lostSource) {
        await tx.cafe24DailyResult.update({ where: { businessDate }, data: {
          state: "MISSING", manual: false, retryAt: null, ...(!job.savedAt ? { issues } : {})
        } });
        return date;
      }
      const payload = snapshotSalesDay(report);
      await tx.cafe24DailyResult.update({ where: { businessDate }, data: {
        state: "READY", payload, issues, savedAt: new Date(), manual: false, retryAt: null, attempts: 0
      } });
      return date;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 4000, timeout: 30_000 });
  } catch (error) {
    if (!claimed) throw error;
    const job = claimed;
    // A concurrent user refresh can win after the transaction rolls back.
    // Never mark a newer job or a completed report as failed.
    await db.cafe24DailyResult.updateMany({
      where: { businessDate: new Date(job.date), queuedAt: job.queuedAt, attempts: job.attempts,
        state: { in: ["PENDING","FAILED"] } },
      data: { state: "FAILED", manual: false, attempts: { increment: 1 },
        retryAt: new Date(Date.now() + Math.min(hour, 60_000 * 2 ** Math.min(job.attempts, 6))) }
    });
    const code = error instanceof Prisma.PrismaClientKnownRequestError ? error.code : "CALCULATION";
    logger.warn(JSON.stringify({event:"CAFE24_DAILY_SAVE_FAILED",date:job.date,code}));
    return job.date;
  }
}

@Injectable()
export class DailySalesService implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private busy = false;
  private stopped = false;
  private pendingWake = false;
  private lastScan = 0;
  private lastSignal = 0;
  private signal?: string;

  constructor(private readonly db: PrismaService) {}

  read(query: Query) { return readSalesDays(this.db, query); }

  async refresh(query: Query, actor: string) {
    if (process.env.CAFE24_DAILY_RESULTS_WORKER_ENABLED !== "true") throw new ServiceUnavailableException();
    const result = await queueSalesDays(this.db,query,actor);
    this.schedule(0);
    return result;
  }

  onApplicationBootstrap() {
    if (process.env.CAFE24_DAILY_RESULTS_WORKER_ENABLED === "true") this.schedule(2500);
  }

  onModuleDestroy() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private schedule(delay: number) {
    if (this.stopped) return;
    if (this.busy) { this.pendingWake = true; return; }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), delay);
    this.timer.unref();
  }

  private async tick() {
    this.busy = true;
    let delay = 30_000;
    try {
      const now = Date.now();
      if (now - this.lastSignal >= 60_000) {
        this.lastSignal = now;
        try {
          // PostgreSQL statistics are an optimization. Still discover changes
          // on startup and hourly if the runtime cannot read that view.
          const current = await salesChangeSignal(this.db).catch(() => undefined);
          if ((current !== undefined && current !== this.signal) || now - this.lastScan >= hour) {
            await discoverSalesDays(this.db);
            this.lastScan = now;
            this.signal = current;
          }
        } catch { logger.warn("CAFE24_DAILY_DISCOVERY_FAILED"); }
      }
      if (await publishNextSalesDay(this.db)) delay = 150;
    } catch { logger.warn("CAFE24_DAILY_QUEUE_UNAVAILABLE"); }
    finally {
      this.busy = false;
      this.schedule(this.pendingWake ? 0 : delay);
      this.pendingWake = false;
    }
  }
}
