import { ConflictException } from "@nestjs/common";
import type { SmartstoreReader } from "./connection";
import { appLine, compare, maxItems, reference, totals } from "./tablet-compare";
import { denied, proofHash } from "./tablet-device";
import { tabletOrder, type TabletRow } from "./tablet-orders";
import { saveTablet, savingEnabled, type TabletImport } from "./tablet-save";
import { day, input, invalid, type Input } from "./query";

type Target = { storeId: string; channelNo: string };
type Baseline = Awaited<ReturnType<typeof reference>>[number];
type Store = {
  target: Target; name: string; rows: Baseline["rows"]; items: ReturnType<typeof appLine>[];
  issued: boolean; next: number; report?: ReturnType<typeof compare>;
  projected: TabletRow[];
};
export const minutes = 15 * 60_000;
export function previewDate(value: unknown) {
  const date = day(value);
  if (date >= new Date(Date.now() + 9*3600_000).toISOString().slice(0,10)) invalid("한국시간 어제까지 선택해 주세요.");
  return date;
}

// Only allowlisted, customer-free fields live in memory until an explicit
// web confirmation, cancellation or expiry. Native requests never write.
export class TabletPreview {
  private saveState: "pending" | "saving" | "saved" | "failed" = "pending";
  private saved = 0;
  private proofDigest?: string;
  private bytes = 0;
  private readonly ids = new Set<string>();
  private readonly stores: Store[];
  constructor(readonly date: string, base: Baseline[], private readonly started = new Date().toISOString(),
    private readonly collect = savingEnabled()) {
    if (base.length < 1 || base.length > 2 || new Set(base.map(x => x.storeId)).size !== base.length ||
        new Set(base.map(x => x.channelNo)).size !== base.length) invalid();
    this.stores = base.map(({ storeId, channelNo, name, rows }) => ({
      target: { storeId, channelNo }, name, rows, items: [], projected: [], issued: false, next: 0,
    }));
  }
  static async prepare(reader: SmartstoreReader, rawDate: unknown, targets: Target[]) {
    const date = previewDate(rawDate);
    const started = new Date().toISOString();
    const base = await reference(reader, date, targets);
    return new TabletPreview(date, base, started);
  }
  summary() {
    return {
      date: this.date, complete: this.stores.every(s => !!s.report),
      ...(this.collect ? { saveState: this.saveState, saved: this.saved, canSave: this.ready() } : {}),
      stores: this.stores.map(s => ({
        name: s.name, issued: s.issued, received: s.report?.tablet.items ?? s.items.length,
        baseline: s.report?.pc ?? totals(s.rows), report: s.report,
      })),
    };
  }
  claim(jobId: string, digest: string) {
    if (this.proofDigest || this.stores.some(s => s.issued)) denied();
    this.proofDigest = digest;
    return { jobId, date: this.date, stores: this.stores.map(s => ({ ...s.target, name: s.name })) };
  }
  private next(body: Input) {
    const s = this.stores.find(store => !store.report);
    if (!s || !this.proofDigest || proofHash(body.proof) !== this.proofDigest || body.storeId !== s.target.storeId) denied();
    return s;
  }
  grant(body: Input, issue: (target: Target) => string) {
    input(body, ["jobId", "storeId", "proof"]);
    const s = this.next(body);
    if (s.issued) denied();
    s.issued = true;
    const form = issue(s.target);
    s.next = 1;
    return { form };
  }
  page(body: Input) {
    input(body, ["jobId", "storeId", "proof", "items", "page", "hasNext"]);
    const s = this.next(body);
    const {items, hasNext, page} = body;
    if (!s.issued || !s.next || page !== s.next || typeof hasNext !== "boolean" ||
        !Array.isArray(items) || items.length > 30 || (items.length === 0 && (hasNext || page !== 1)) ||
        s.items.length + items.length > maxItems) invalid();
    const size = Buffer.byteLength(JSON.stringify(body));
    if (size > 131072 || this.bytes + size > 16 * 1024 * 1024) invalid();
    const projected = items.map(row => tabletOrder(row, this.date));
    const batch = projected.map(appLine);
    const ids = new Set(batch.map(item => item.id));
    if (ids.size !== batch.length || batch.some(item => this.ids.has(item.id))) throw new ConflictException();
    for (const id of ids) this.ids.add(id);
    this.bytes += size;
    if (this.collect) s.projected.push(...projected);
    s.next++;
    s.items.push(...batch);
    if (!hasNext) {
      s.report = compare(s.rows, s.items);
      s.rows = [];
      s.items = [];
      if (this.stores.every(store => !!store.report)) {
        this.proofDigest = undefined;
        this.ids.clear();
      }
    }
    return { accepted: true };
  }
  get saving() { return this.saveState === "saving"; }
  private ready() {
    return this.collect && this.saveState === "pending" && this.stores.some(s => s.projected.length > 0) &&
      this.stores.every(s => s.report && s.projected.length === s.report.tablet.items &&
        !s.report.diff.pcOnly && !s.report.diff.grouping);
  }
  async confirm(actor: string, id: string, date: unknown, count: unknown,
    persist: (job: TabletImport) => Promise<number> = saveTablet) {
    if (date !== this.date || count !== this.stores.reduce((n,s) => n + (s.report?.tablet.items ?? 0), 0)) denied();
    if (this.saveState === "saved") return;
    if (!this.ready()) throw new ConflictException();
    this.saveState = "saving";
    try {
      this.saved = await persist({ id, actor, date: this.date, started: this.started,
        stores: this.stores.map(s => ({ ...s.target, rows: s.projected, baseline: s.report!.pc })) });
      this.saveState = "saved";
    } catch (error) {
      this.saveState = "failed";
      throw error;
    } finally { this.dispose(); }
  }
  dispose() {
    this.proofDigest = undefined;
    this.ids.clear();
    for (const s of this.stores) { s.rows = []; s.items = []; s.projected = []; }
  }
}
