import test from "node:test";
import assert from "node:assert/strict";
import { runScheduledReconciliation } from "./reconciliation-scheduled-entrypoint";
import { reconciliationCandidates, reconciliationOptions } from "./reconciliation";
import type { runReconciliation } from "./reconciliation-entrypoint";

const result = { through: "2026-12-04", lookback: 2, limit: 8, examined: 6, unchanged: 4,
  unavailable: 0, enqueued: 2, published: 2, failed: 0, drained: 0, discoveryFailures: [], exhausted: false };

test("scheduled refresh gives Naver a separate first pass before a time-exhausted broad pass", async () => {
  const calls: string[][] = [], events: Record<string, unknown>[] = [];
  const run: typeof runReconciliation = async args => {
    calls.push(args!);
    return { ...result, exhausted: calls.length === 2 };
  };
  assert.deepEqual(await runScheduledReconciliation(run, row => events.push(row), new Date("2026-12-03T16:00:00Z")), { failed: false });
  assert.equal(calls.length, 2);
  assert.equal(reconciliationOptions(calls[0]).platform, "NAVER");
  assert.equal(reconciliationOptions(calls[1]).platform, undefined);
  assert.equal(reconciliationOptions(calls[0]).through, "2026-12-04");
  assert.equal(reconciliationOptions(calls[1]).through, "2026-12-04");
  assert.deepEqual(events.map(row => row.phase), ["naver-priority", "all-platforms"]);
  assert(reconciliationOptions(calls[0]).deadlineMs + reconciliationOptions(calls[1]).deadlineMs < 270000);
});

test("a failed priority pass still runs other platforms and emits no private error text", async () => {
  let calls = 0;
  const events: Record<string, unknown>[] = [];
  const run: typeof runReconciliation = async () => {
    if (++calls === 1) throw Object.assign(Error("private SQL and credential"), { code: "P2024" });
    return result;
  };
  assert.deepEqual(await runScheduledReconciliation(run, row => events.push(row)), { failed: true });
  assert.equal(calls, 2);
  assert.equal(events[0].databaseCode, "P2024");
  assert(!JSON.stringify(events).includes("private"));
});

test("reported publication failures remain visible after a successful general pass", async () => {
  let calls = 0;
  const run: typeof runReconciliation = async () => ({ ...result, failed: ++calls === 1 ? 1 : 0 });
  assert.deepEqual(await runScheduledReconciliation(run, () => {}), { failed: true });
  assert.equal(calls, 2);
});

test("priority capacity includes both stores' recent days even with historical catch-up", () => {
  const scopes = ["store-one", "store-two"].map(scopeKey => ({ platform: "NAVER" as const, scopeKey, label: scopeKey }));
  const recent = scopes.flatMap(scope => ["2026-12-02", "2026-12-03", "2026-12-04"].map(date => ({ ...scope, date, published: true })));
  const history = Array.from({ length: 20 }, (_, index) => ({ ...scopes[index % 2], date: `2026-11-${String(index + 1).padStart(2, "0")}`, published: true }));
  for (const historyFirst of [true, false]) {
    const planned = reconciliationCandidates([...recent, ...history], scopes, "2026-12-02", "2026-12-04", 8, historyFirst);
    assert.equal(planned.filter(row => row.date >= "2026-12-02").length, 6);
    assert.equal(planned.filter(row => row.date < "2026-12-02").length, 2);
  }
});

test("platform CLI filtering accepts only the existing platform enum", () => {
  assert.equal(reconciliationOptions(["--platform=NAVER"]).platform, "NAVER");
  for (const value of ["", "naver", "NAVER,META", "UNKNOWN"]) {
    assert.throws(() => reconciliationOptions([`--platform=${value}`]));
  }
  assert.throws(() => reconciliationOptions(["--platform=NAVER", "--platform=META"]));
});
