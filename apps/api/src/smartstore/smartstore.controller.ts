import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  UseGuards,
  applyDecorators,
} from "@nestjs/common";
import { SmartstoreSync } from "./sync.service";
import { mutate, safeFailure } from "./runtime";
import { DatabaseService, dailyFakePurchase } from "./domain/database.service";
import { CurrentUser } from "../auth/route-decorators";
import type { AuthenticatedUser } from "../auth/auth.types";
import { SmartstoreReader } from "./connection";
import {
  day,
  identifier,
  input,
  invalid,
  mappings,
  orders,
  range,
  store,
  uploads,
  type Input,
} from "./query";
import { getProfits, getProfitDetail } from "./read-profits";
import { RequirePermissions } from "../auth/route-decorators";
import { SmartstoreAdminGuard, smartstoreFlags, patimaImportUrl, unavailable, verifyPatimaWriter } from "./access";
import { tabletCheckEnabled } from "./tablet-device";

function Read(path: string) {
  return applyDecorators(
    Get(path),
    Header("Cache-Control", "private, no-store"),
    RequirePermissions("data.read"),
  );
}

@Controller("smartstore/v1")
@UseGuards(SmartstoreAdminGuard)
export class SmartstoreController {
  constructor(
    @Inject(SmartstoreReader) private readonly reader: SmartstoreReader,
    @Inject(SmartstoreSync) private readonly sync: SmartstoreSync,
  ) {}

  @Read("sync-batches")
  batches() {
    return this.sync.history();
  }

  @Read("sync-batches/:id")
  batch(@Param("id") id: string) {
    return this.sync.history(id);
  }

  @Post("sync-batches")
  @HttpCode(202)
  @RequirePermissions("operations.run")
  start(@CurrentUser() user: AuthenticatedUser, @Body() body: Input) {
    return this.sync.execute(user.id, "start", body);
  }

  @Post("sync-batches/:id/retry-failed")
  @HttpCode(202)
  @RequirePermissions("operations.run")
  retryFailed(@CurrentUser() user: AuthenticatedUser, @Param("id") id: string, @Body() body: Input) {
    return this.sync.execute(user.id, "retry-failed", body, id);
  }

  @Post("sync-batches/:id/retry-summary")
  @HttpCode(202)
  @RequirePermissions("operations.run")
  retrySummary(@CurrentUser() user: AuthenticatedUser, @Param("id") id: string, @Body() body: Input) {
    return this.sync.execute(user.id, "retry-summary", body, id);
  }

  @Post("sync-batches/:id/resume")
  @HttpCode(202)
  @RequirePermissions("operations.run")
  resume(@CurrentUser() user: AuthenticatedUser, @Param("id") id: string, @Body() body: Input) {
    return this.sync.execute(user.id, "resume", body, id);
  }

  @Read("stores")
  stores() {
    return this.reader.read(async (client) => ({
      items: (
        await client.query(`
      SELECT id,payload->>'name' AS name,payload->'isActive' AS "isActive"
      FROM public.stores WHERE payload->>'platformType'='NAVER_SMARTSTORE'
      ORDER BY (payload->>'isPrimary')::boolean DESC, name,id`)
      ).rows,
    }));
  }

  @Read("sales-units")
  units(@Query() query: Input) {
    input(query, ["storeId"]);
    return this.reader.read(async (client) => ({
      items: (
        await client.query(
          `
      SELECT id,payload->>'displayName' AS "displayName",payload->'isActive' AS "isActive",
        payload->'isGroup' AS "isGroup",payload->'isStoreLevel' AS "isStoreLevel",
        payload->>'parentSalesUnitId' AS "parentSalesUnitId"
      FROM public.canonical_sales_units WHERE payload->>'storeId'=$1 ORDER BY "displayName",id`,
          [await store(client, query.storeId)],
        )
      ).rows,
    }));
  }

  @Read("orders")
  orderList(@Query() query: Input) {
    return this.reader.read((client) => orders(client, query));
  }

  @Read("mappings")
  mappingList(@Query() query: Input) {
    return this.reader.read((client) => mappings(client, query));
  }

  @Read("uploads")
  uploadList(@Query() query: Input) {
    return this.reader.read((client) => uploads(client, query));
  }

  @Read("fake-purchases")
  fakePurchase(@Query() query: Input) {
    if (!smartstoreFlags().fakePurchase) throw new NotFoundException();
    input(query, ["storeId", "date"]);
    const date = day(query.date);
    return this.reader.read(async client => {
      const storeId = await store(client, query.storeId);
      const row = await dailyFakePurchase(client, storeId, date);
      return { storeId, date, amount: row?.amount ?? 0, updatedAt: row?.updatedAt ?? null };
    });
  }

  @Post("fake-purchases")
  @HttpCode(200)
  @RequirePermissions("products.manage")
  async saveFakePurchase(@CurrentUser() user: AuthenticatedUser, @Body() body: Input) {
    if (!smartstoreFlags().fakePurchase) throw new NotFoundException();
    input(body, ["storeId", "date", "amount", "version"]);
    const storeId = identifier(body.storeId);
    const date = day(body.date);
    const { amount, version } = body;
    if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0 || amount > 999_999_999_999)
      invalid("가구매 금액은 0원 이상 999,999,999,999원 이하의 정수로 입력해 주세요.");
    if (version !== null && (typeof version !== "string" || version.length > 50 || !Number.isFinite(Date.parse(version))))
      invalid("기존 가구매 금액을 다시 조회해 주세요.");
    const db = new DatabaseService(patimaImportUrl(), async client => {
      if (!smartstoreFlags().fakePurchase || !await verifyPatimaWriter(client, "daily_fake_purchases")) unavailable();
    }, user.id);
    try {
      return await db.saveDailyFakePurchase(storeId, date, amount, version);
    } catch (error) {
      throw safeFailure(error);
    } finally {
      await db.onApplicationShutdown();
    }
  }

  @Post("profits/recalculate")
  @HttpCode(200)
  @RequirePermissions("operations.run")
  recalculate(@CurrentUser() user: AuthenticatedUser, @Body() body: Input) {
    input(body, ["storeId", "date"]);
    const date = day(body.date);
    if (date > new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10)) invalid();
    return mutate("recalculate", user.id, async (domain, session) => {
      const storeId = await store(session, body.storeId, true);
      return domain.database.withSnapshot({ tables: ["stores"], storeId }, async () => {
        await domain.summaries.recalculateStoreDates({
          storeId,
          dateFrom: date,
          dateTo: date,
          reason: "MANUAL",
        });
        return { success: true };
      });
    });
  }

  @Read("profits")
  profits(@Query() q: Input) {
    input(q, ["storeId", "dateFrom", "dateTo"]);
    return this.reader.read(async (client) =>
      getProfits(client, await store(client, q.storeId), ...range(q)),
    );
  }

  @Read("profits/:unitId")
  profitDetail(@Query() q: Input, @Param("unitId") unitId: string) {
    input(q, ["storeId", "date"]);
    return this.reader.read(async (client) =>
      getProfitDetail(client, await store(client, q.storeId), identifier(unitId), day(q.date)),
    );
  }

  @Read("capabilities")
  capabilities(@CurrentUser() user: AuthenticatedUser) {
    const flags = smartstoreFlags();
    return user?.role === "SUPER_ADMIN" && tabletCheckEnabled() ? { ...flags, tabletCheck: true } : flags;
  }
}
