import "reflect-metadata";
import assert from "node:assert/strict";
import test from "node:test";
import { cafe24Chunk, type Cafe24ChunkState } from "../../../apps/api/src/daily-sync/cafe24-scheduled-chunk";

process.env.DAILY_SYNC_CAFE24_VERIFIED_V1_STATUSES = JSON.stringify(["N10"]);

const scope = { connectionId: "connection", mallId: "didadi0729", shopKey: "shop1", day: "2026-10-11" };
const order = (index: number) => ({ order_id: `TEST-${index}`, shop_no: 1, order_date: "2026-10-11T12:00:00+09:00",
  payment_amount: "100", currency: "KRW", payment_method: ["card"],
  actual_order_amount: { order_price_amount: "100", payment_amount: "100", shipping_fee: "0" } });
const item = (id: string) => ({ order_item_code: `${id}-item`, product_no: "1", product_name: "test product",
  option_value: "test option", quantity: "1", product_price: "100", order_status: "N10" });

for (const size of [1_000, 8_000]) {
  test(`manual ${size} orders survive restarts, two complete reads and a READY retry`, async t => {
    const start = Date.parse("2026-10-12T00:00:00Z");
    const responseMs = 200, stepDelayMs = 600;
    let now = start, counts = 0, pages = 0, reads = 0, waits = 0;
    let state: Cafe24ChunkState | null = null;
    const expectedPages = 2 * (size / 100 + 1); // Exact multiples require a final empty page.
    const itemSteps = 2 * size / 20;
    const steps = expectedPages + itemSteps;
    for (let step = 0; step < steps; step++) {
      const stage: Cafe24ChunkState["stage"] = state?.stage ?? "LIST_FIRST";
      const before = reads;
      const result: Awaited<ReturnType<typeof cafe24Chunk>> = await cafe24Chunk({
        ...scope, state, now: () => now, deadlineAt: now + 180_000,
        count: async () => { counts++; now += responseMs; return size; },
        listing: async offset => {
          assert.equal(offset, pages % (size / 100 + 1) * 100);
          pages++;
          now += responseMs;
          return Array.from({ length: Math.min(100, size - offset) }, (_, i) => order(offset + i));
        },
        items: async id => {
          assert.equal(stage, reads < size ? "ITEMS_FIRST" : "ITEMS_VERIFY");
          assert.equal(id, `TEST-${reads % size}`);
          reads++;
          now += responseMs;
          return [item(id)];
        },
        wait: async ms => { assert.equal(ms, 500 - responseMs); waits++; now += ms; }
      });
      assert.equal(reads - before, stage.startsWith("ITEMS_") ? 20 : 0);
      assert.equal(Boolean(result.snapshot), step === steps - 1);
      state = result.state;
      state.manual ??= { policyVersion: 1, primarySource: "API", lastSuccessRunId: null };
      if (result.snapshot) state.manual.verifiedAt = result.snapshot.fetchedAt.toISOString();
      // Restore every step at 1k. At 8k avoid repeatedly copying the entire day in the test.
      if (size === 1_000 || stage !== state.stage || step % 100 === 0) state = JSON.parse(JSON.stringify(state));
      now += stepDelayMs;
    }
    assert.ok(state && state.stage === "READY");
    assert.equal(state.verifiedItems, size);
    assert.equal(counts, 2);
    assert.equal(pages, expectedPages);
    assert.equal(reads, 2 * size);
    assert.equal(waits, 19 * itemSteps);
    const elapsed = now - start;
    assert.equal(elapsed, steps * stepDelayMs + (counts + pages + reads) * responseMs + waits * (500 - responseMs));
    assert.ok(elapsed > 10 * 60_000);
    assert.equal(state.manual?.verifiedAt, new Date(now - stepDelayMs).toISOString());
    const bytes = Buffer.byteLength(JSON.stringify(state));
    assert.ok(bytes < 16 * 1024 * 1024);
    const unexpectedRead = async (): Promise<never> => assert.fail("READY must not repeat provider reads");
    const { snapshot } = await cafe24Chunk({ ...scope, state, now: () => now, deadlineAt: now + 180_000,
      count: unexpectedRead, listing: unexpectedRead, items: unexpectedRead });
    assert.ok(snapshot);
    assert.equal(snapshot.orderCount, size);
    assert.equal(snapshot.orders.length, size);
    assert.equal(snapshot.pageCount, expectedPages);
    assert.ok(snapshot.orders.every((line, i) => line.orderNo === `TEST-${i}` && line.quantity === "1.0000"));
    t.diagnostic(`${steps} steps, ${reads} item reads, ${elapsed} ms simulated, ${bytes} bytes at READY`);
  });
}

test("manual order count over 8,000 stops before listing", async () => {
  const noRead = async (): Promise<never> => assert.fail("oversized day must stop before listing");
  await assert.rejects(cafe24Chunk({ ...scope, state: null, deadlineAt: Date.now() + 180_000,
    count: async () => 8_001, listing: noRead, items: noRead }), { safeCode: "RECONCILIATION_FAILED" });
});
