import "reflect-metadata";
import { test } from "node:test";
import assert from "node:assert/strict";
import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import type { PoolClient } from "pg";
import { REQUIRED_PERMISSIONS } from "../auth/route-decorators";
import type { AuthenticatedUser } from "../auth/auth.types";
import { smartstoreFlags } from "./access";
import { SmartstoreController } from "./smartstore.controller";
import { DatabaseService, dailyFakePurchase } from "./domain/database.service";
import type { DailyFakePurchase } from "./domain/shared";

const config = {
  SMARTSTORE_READ: "true", SMARTSTORE_DATABASE_USER: "smartstore_reader",
  SMARTSTORE_WRITE_ENABLED: "false", SMARTSTORE_TABLET_DB_KEY: "test",
  SMARTSTORE_TABLET_DB_VAULT: "test", SMARTSTORE_FAKE_PURCHASE_ENABLED: "true",
};

test("daily deductions are an independent administrator action with strict inputs", async t => {
  assert.equal(smartstoreFlags(config).fakePurchase, true);
  assert.equal(smartstoreFlags(config).upload, false);
  for (const key of Object.keys(config)) {
    assert.equal(smartstoreFlags({ ...config, [key]: undefined }).fakePurchase, false);
  }
  const controller = new SmartstoreController(null!, null!);
  assert.deepEqual(Reflect.getMetadata(REQUIRED_PERMISSIONS, controller.saveFakePurchase), ["products.manage"]);
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...config };
  const body = { storeId: "s1", date: "2026-12-31", amount: 0, version: null };
  const save = (changes: Record<string, unknown>) =>
    controller.saveFakePurchase({ id: "admin" } as AuthenticatedUser, { ...body, ...changes });
  for (const amount of [-1, 1.25, "", "500", null, 1e12, NaN]) await assert.rejects(save({ amount }), BadRequestException);
  for (const change of [{ date: "2026-02-29" }, { storeId: "" }, { version: undefined }, { actorId: "user" }])
    await assert.rejects(save(change), BadRequestException);
  delete process.env.SMARTSTORE_FAKE_PURCHASE_ENABLED;
  await assert.rejects(save({}), NotFoundException);
});

test("daily save replaces one amount, audits corrections and rolls back stale writes", async t => {
  let row: DailyFakePurchase | null = null;
  const history: unknown[] = [];
  const queries: string[] = [];
  const client = {
    release() {},
    async query(sql: string, values: string[]) {
      queries.push(sql);
      if (sql.includes("pg_try_advisory")) return { rows: [{ acquired: true }] };
      if (sql.includes("FROM public.stores")) return { rowCount: 1 };
      if (sql.includes("FROM public.operations")) return { rowCount: 0 };
      if (sql.includes("FROM public.daily_fake_purchases")) {
        assert.deepEqual(values, ["s1", "2026-12-31"]);
        return { rows: row ? [{ id: row.id, payload: row }] : [] };
      }
      if (sql.includes("INSERT INTO daily_fake_purchases")) row = JSON.parse(values[1]);
      if (sql.includes("INSERT INTO audit_logs")) {
        const record = JSON.parse(values[1]);
        history.push([record.actorIdentifier, record.beforeJson, record.afterJson]);
      }
      return { command: sql };
    },
  } as unknown as PoolClient;
  const db = new DatabaseService("postgresql://test@localhost/test", async () => {}, "admin");
  t.after(() => db.onApplicationShutdown());
  t.mock.method(db as unknown as { acquirePostgresClient: () => Promise<PoolClient> }, "acquirePostgresClient", async () => client);
  const save = (amount: number, version: string | null) => db.saveDailyFakePurchase("s1", "2026-12-31", amount, version);
  const first = await save(3500, null);
  const read = () => dailyFakePurchase(client, "s1", "2026-12-31");
  const id = (await read())!.id;
  const second = await save(4500, first.updatedAt);
  await assert.rejects(save(5000, first.updatedAt), ConflictException);
  assert.equal(queries.at(-1), "ROLLBACK");
  await save(0, second.updatedAt);
  assert.equal((await read())!.id, id);
  assert.equal((await read())!.amount, 0);
  assert.deepEqual(history, [["admin", null, 3500], ["admin", 3500, 4500], ["admin", 4500, 0]]);
  assert.equal(queries.filter(q => q === "COMMIT").length, 3);
  assert.ok(queries.every(q => !q.includes("daily_store_summaries")));
});
