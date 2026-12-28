import { Body, ConflictException, Controller, HttpCode, Param, Patch, Post, UseGuards } from "@nestjs/common";
import type { Client } from "pg";
import type { AuthenticatedUser } from "../auth/auth.types";
import { CurrentUser, RequirePermissions } from "../auth/route-decorators";
import { SmartstoreAdminGuard } from "./access";
import { identifier, input, invalid, mappingTables, store, type Input, type Kind } from "./query";
import { type SmartstoreDomain, requestSnapshotScope } from "./domain";
import { drain, mutate } from "./runtime";

function text(value: unknown, limit: number) {
  if (typeof value !== "string" || !value.trim() || value.length > limit || /[\u0000-\u001f]/.test(value))
    invalid();
  return value.trim();
}

// Compare the exact set, including the revision of every selected row. The
// single writer lease is held from here until all dependent commits finish.
async function verifyTargets(session: Client, storeId: string, kind: Kind, targets: unknown) {
  if (!Array.isArray(targets) || !targets.length || targets.length > 100) invalid();
  const versions = new Map<string, string>();
  for (const target of targets) {
    const { id, version } = input(target, ["id", "version"]);
    versions.set(identifier(id), text(version, 150));
  }
  if (versions.size !== targets.length) invalid();
  const ids = [...versions.keys()];
  const selected = await session.query(
    `SELECT id, coalesce(payload_hash,updated_at::text) AS version
    FROM public.${mappingTables[kind]} WHERE payload->>'storeId'=$1 AND id=ANY($2::text[])
    ${kind === "orders" ? "" : "AND payload->>'channel'='NAVER_DA'"}`,
    [storeId, ids],
  );
  if (selected.rowCount !== ids.length || selected.rows.some((row) => versions.get(row.id) !== row.version))
    throw new ConflictException();
  return ids;
}

async function unit(session: Client, storeId: string, value: unknown, kind: Kind) {
  const id = identifier(value);
  const result = await session.query(
    `SELECT payload FROM public.canonical_sales_units
    WHERE payload->>'storeId'=$1 AND id=$2 AND payload->>'isActive'='true'`,
    [storeId, id],
  );
  const target = result.rows[0]?.payload;
  if (
    !target ||
    (kind === "orders"
      ? target.isStoreLevel || target.isGroup
      : target.parentSalesUnitId && !target.isStoreLevel && !target.isGroup)
  )
    invalid();
  return id;
}

async function finish(domain: SmartstoreDomain, session: Client, operationId?: string | null) {
  const warning = "저장 후 재계산이 끝나지 않았습니다. 집계 상태를 확인해 주세요.";
  if (operationId) {
    await drain(domain, session, [operationId], 90_000);
    const { rows } = await session.query(
      "SELECT payload->>'status' AS status FROM public.operations WHERE id=$1",
      [operationId],
    );
    if (rows[0]?.status !== "SUCCEEDED") return { success: true, warning };
  }
  return { success: true, warning: domain.summaries.failedRefreshDates.size ? warning : undefined };
}

@Controller("smartstore/v1")
@UseGuards(SmartstoreAdminGuard)
export class SmartstoreMappings {
  @Post("mappings/:kind/batch")
  @HttpCode(200)
  @RequirePermissions("mappings.manage")
  batch(@CurrentUser() user: AuthenticatedUser, @Param("kind") kind: string, @Body() body: Input) {
    return mutate("mapping", user.id, async (domain, session) => {
      if (kind !== "orders" && kind !== "ads") invalid();
      input(body, ["storeId", "targets", "action", "canonicalSalesUnitId", "reasonNote"]);
      const storeId = await store(session, body.storeId, true);
      const ids = await verifyTargets(session, storeId, kind, body.targets);
      const action = body.action;
      if (action !== "map" && (kind !== "ads" || (action !== "ignore" && action !== "recalculate")))
        invalid();
      const target =
        action === "map" ? await unit(session, storeId, body.canonicalSalesUnitId, kind) : undefined;
      const path =
        kind === "orders" ? "order-source-signatures/batch-mapping" : "ad-campaign-signatures/batch-mapping";
      const scope = requestSnapshotScope({ method: "POST", path, body: { signatureIds: ids } });
      await domain.database.withSnapshot({ ...scope, storeId }, async () => {
        if (target) {
          const options = { canonicalSalesUnitId: target };
          if (kind === "orders") await domain.mappings.saveMappings(ids, options);
          else await domain.ads.saveManualMappings(ids, options);
        } else if (action === "ignore") {
          await domain.ads.setIntentionalUnmappedMany(ids, { reasonNote: text(body.reasonNote, 250) });
        } else await domain.ads.recalculateMappings(ids);
      });
      return finish(domain, session);
    });
  }

  @Post("mappings/recalculate")
  @HttpCode(200)
  @RequirePermissions("mappings.manage")
  recalculate(@CurrentUser() user: AuthenticatedUser, @Body() body: Input) {
    return mutate("mapping", user.id, async (domain, session) => {
      const storeId = await store(session, input(body, ["storeId"]).storeId, true);
      const scope = requestSnapshotScope({
        method: "POST",
        path: "stores/" + storeId + "/order-mapping/recalculate",
      });
      const operation = await domain.database.withSnapshot({ ...scope, storeId }, () =>
        domain.mappings.enqueueRecalculate(storeId),
      );
      return finish(domain, session, operation.data.operationId);
    });
  }

  @Post("campaign-rules")
  @HttpCode(200)
  @RequirePermissions("mappings.manage")
  create(@CurrentUser() user: AuthenticatedUser, @Body() body: Input) {
    input(body, ["storeId", "campaignPattern", "canonicalSalesUnitId"]);
    return this.rule(user.id, body);
  }

  @Patch("campaign-rules/:id")
  @RequirePermissions("mappings.manage")
  change(@CurrentUser() user: AuthenticatedUser, @Param("id") id: string, @Body() body: Input) {
    input(body, ["storeId", "version", "action", "campaignPattern", "canonicalSalesUnitId"]);
    return this.rule(user.id, body, identifier(id));
  }

  private rule(actor: string, body: Input, id?: string) {
    return mutate("mapping", actor, async (domain, session) => {
      const storeId = await store(session, body.storeId, true);
      if (id) await verifyTargets(session, storeId, "rules", [{ id, version: body.version }]);
      const scope = requestSnapshotScope({ method: "POST", path: "campaign-mappings" });
      const result = await domain.database.withSnapshot({ ...scope, storeId }, async () => {
        if (id && body.action === "activate") return domain.campaigns.activate(id);
        if (id && body.action === "deactivate") return domain.campaigns.deactivate(id);
        if (id && body.action !== "edit") invalid();
        const canonicalSalesUnitId = await unit(session, storeId, body.canonicalSalesUnitId, "rules");
        const campaignPattern = text(body.campaignPattern, 200);
        return id
          ? domain.campaigns.update(id, { canonicalSalesUnitId, campaignPattern })
          : domain.campaigns.create({ storeId, canonicalSalesUnitId, campaignPattern });
      });
      return finish(domain, session, result.data.operationId);
    });
  }
}
