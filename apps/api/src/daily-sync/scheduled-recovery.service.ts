import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { ScheduledSyncService } from "./scheduled-sync.service";
import { recoveryEnabled, RecoveryTarget, recoveryWindow } from "./scheduled-recovery";

/** The database's unique request key, fenced lease and encrypted checkpoints
 * are authoritative. This in-memory queue only paces work between scans. */
@Injectable()
export class ScheduledRecoveryService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ScheduledRecoveryService.name);
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private windowStart = 0;
  private scanAfter = 0;
  private pending: RecoveryTarget[] = [];

  constructor(private readonly scheduled: ScheduledSyncService) {}

  onApplicationBootstrap() {
    if (recoveryEnabled()) this.arm(5000);
  }

  onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private arm(wait: number) {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.tick().catch(() => {
        this.logger.warn("SCHEDULE_RECOVERY_SCAN_FAILED");
        return 60000;
      }).then(delay => this.arm(delay));
    }, wait);
    this.timer.unref();
  }

  async tick(): Promise<number> {
    const now = new Date(), window = recoveryWindow(now);
    if (!recoveryEnabled() || !window) return 15000;
    if (this.windowStart !== +window.start || (!this.pending.length && +now >= this.scanAfter)) {
      const { items } = await this.scheduled.warnings();
      this.pending = items.filter(row => row.warningCode === "MISSING_SCHEDULE")
        .flatMap(row => row.recoveryDates.map(day => ({
          scheduleKey: row.scheduleKey, scheduledFor: row.scheduledFor, day
        }))).sort((a,b) => b.day.localeCompare(a.day));
      this.windowStart = +window.start;
      this.scanAfter = +now + 30 * 60000;
      this.logger.log("SCHEDULE_RECOVERY_SCAN pending=" + this.pending.length);
    }
    const target = this.pending.shift();
    if (target) {
      try {
        if (await this.scheduled.recover(target)) this.pending.push(target);
      } catch {
        // A failing provider must not suppress recovery for another channel.
        this.logger.warn("SCHEDULE_RECOVERY_STEP_FAILED " + target.scheduleKey + " " + target.day);
      }
    }
    const delay = this.pending.length ? 5000 : Math.min(30 * 60000, this.scanAfter - Date.now());
    return Math.max(1000, Math.min(delay, +window.end - Date.now()));
  }
}
