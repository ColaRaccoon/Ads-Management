import { SourceProvider } from "@prisma/client";
import { occurrence, schedules } from "./scheduled-occurrence";
import { syncError } from "./sync-contract";

const hour = 3600000;
const day = 24 * hour;
const offset = 9 * hour;

/** KST. Never contend with the next regular 02:00 collection. After a restart
 * resume only the current window, not every earlier retry in succession. */
export function recoveryWindow(now: Date) {
  const midnight = Math.floor((now.getTime() + offset) / day) * day - offset;
  const elapsed = now.getTime() - midnight;
  const start = elapsed < 4 * hour ? midnight - day : midnight;
  const slot = elapsed < 4 * hour || elapsed >= 8 * hour ? 8 : elapsed >= 6 * hour ? 6 : 4;
  const end = start + (slot === 8 ? 25.75 : slot + 2) * hour;
  if (now.getTime() >= end) return null;
  return { start: new Date(start + slot * hour), end: new Date(end) };
}

export type RecoveryTarget = { scheduleKey: string; scheduledFor: string; day: string };

/** Only server-derived, elapsed occurrences can create a one-day recovery.
 * Overlapping weekly/daily misses share a single provider read per window. */
export function recoveryScope(target: RecoveryTarget, connection: {
  id: string; provider: SourceProvider; timeZone: string;
}, now = new Date()) {
  const window = recoveryWindow(now);
  const definition = schedules().find(d => d.key === target.scheduleKey && d.connectionId === connection.id);
  if (!definition || !window) syncError("RUN_LIMIT_EXCEEDED");
  const slot = occurrence(definition, connection.provider, connection.timeZone, target.scheduledFor, now);
  if (slot.deadlineAt > window.start || now.getTime() - Date.parse(target.scheduledFor) >=
      (slot.totalUnits === 1 ? 31 : 35) * day ||
      !/^\d{4}-\d\d-\d\d$/.test(target.day) || target.day < slot.fromDate || target.day > slot.toDate)
    syncError("RUN_LIMIT_EXCEEDED");
  // A new Google capture includes asset-group validation. Never inherit
  // a terminal failure produced by the old ad-only collector.
  // Archived zero-delivery placeholders can now be skipped. Give only yesterday's
  // missing report a fresh recovery key, shared by daily and weekly scans.
  const yesterday = new Date(window.start.getTime() + offset - day).toISOString().slice(0,10);
  const prefix = connection.provider === "GOOGLE" ? "recovery:g2:" :
    connection.provider === "META" && target.day === yesterday ? "recovery:m4:" : "recovery:";
  return { requestKey: prefix + target.day + ":" + window.start.getTime(), deadline: window.end };
}

export function recoveryEnabled() {
  return process.env.DAILY_SYNC_FEATURE_ENABLED === "true" &&
    process.env.DAILY_SYNC_SCHEDULE_ENABLED === "true" &&
    process.env.DAILY_SYNC_RECOVERY_ENABLED !== "false";
}
