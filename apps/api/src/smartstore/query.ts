import { BadRequestException, NotFoundException } from "@nestjs/common";
import type { Client, PoolClient } from "pg";

export type Input = Record<string, unknown>;
export function invalid(message = "입력값을 확인해 주세요."): never {
  throw new BadRequestException({ code: "SMARTSTORE_INPUT_INVALID", message });
}
export function input(value: unknown, keys: string[]): Input {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !keys.includes(key))
  )
    invalid();
  return value as Input;
}
export function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(value)) invalid();
  return value;
}
export function day(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^20\d\d-\d\d-\d\d$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString().slice(0, 10) !== value
  )
    invalid("날짜를 확인해 주세요.");
  return value;
}
export function range(q: Input): [string, string] {
  const from = day(q.dateFrom),
    to = day(q.dateTo);
  if (to < from || Date.parse(to) - Date.parse(from) > 92 * 86400000)
    invalid("최대 93일 범위로 조회할 수 있습니다.");
  return [from, to];
}
export async function store(client: PoolClient | Client, value: unknown, active = false) {
  const id = identifier(value);
  const result = await client.query(
    `SELECT 1 FROM public.stores WHERE id=$1 AND payload->>'platformType'='NAVER_SMARTSTORE'
    AND (NOT $2::boolean OR payload->>'isActive'='true')`,
    [id, active],
  );
  if (!result.rowCount)
    throw new NotFoundException({ code: "SMARTSTORE_NOT_FOUND", message: "선택한 스토어를 확인해 주세요." });
  return id;
}

export function pageArgs(q: Input) {
  const page = q.page ?? "1";
  if (typeof page !== "string" || !/^[1-9]\d{0,5}$/.test(page)) invalid();
  const search = q.q ?? "";
  if (typeof search !== "string" || search.length > 150) invalid();
  return { page: Number(page), pageSize: 50, search: search.trim() };
}

async function paged(client: PoolClient, q: Input, query: string, params: unknown[], sort: string) {
  const { page, pageSize } = pageArgs(q);
  const { rows } = await client.query(
    `WITH list AS (${query}), slice AS (
    SELECT * FROM list ORDER BY ${sort} LIMIT $${params.length + 1} OFFSET $${params.length + 2})
    SELECT (SELECT count(*)::int FROM list) AS total, coalesce((SELECT json_agg(slice) FROM slice),'[]') AS items`,
    [...params, pageSize, (page - 1) * pageSize],
  );
  return { ...rows[0], page, pageSize };
}

export async function orders(client: PoolClient, q: Input) {
  input(q, ["storeId", "dateFrom", "dateTo", "page", "q"]);
  const id = await store(client, q.storeId);
  return paged(
    client,
    q,
    `SELECT * FROM (
    SELECT o.id,o.payload->>'paymentDate' AS "paymentDate",
      coalesce(nullif(s.payload->>'rawProductNameSnapshot',''),o.payload->>'rawProductName','') AS "rawProductName",
      coalesce(nullif(s.payload->>'rawOptionInfoSnapshot',''),o.payload->>'rawOptionInfo') AS "rawOptionInfo",
      o.payload->'quantity' AS quantity,o.payload->'productPaymentAmount' AS "productPaymentAmount",
      o.payload->>'saleStatus' AS "saleStatus",o.payload->>'canonicalSalesUnitId' AS "canonicalSalesUnitId"
    FROM public.order_items o LEFT JOIN public.order_source_signatures s
      ON s.id=o.payload->>'orderSourceSignatureId' AND s.payload->>'storeId'=$1
    WHERE o.payload->>'storeId'=$1 AND o.payload->>'paymentDate' BETWEEN $2 AND $3
    ) scoped WHERE strpos(lower(concat_ws(' ',"rawProductName","rawOptionInfo")),lower($4))>0`,
    [id, ...range(q), pageArgs(q).search],
    '"paymentDate" DESC,id',
  );
}

export async function uploads(client: PoolClient, q: Input) {
  input(q, ["storeId", "page"]);
  return paged(
    client,
    q,
    `SELECT id AS "uploadId",payload->>'reportDate' AS "reportDate",payload->>'state' AS "uploadStatus",
    payload->'isActive' AS "isActive",payload->>'originalFileName' AS "originalFileName",payload->>'createdAt' AS "createdAt"
    FROM public.ad_excel_uploads WHERE payload->>'storeId'=$1 AND payload->>'sourceType'='NAVER_DA_XLSX'`,
    [await store(client, q.storeId)],
    '"createdAt" DESC,"uploadId"',
  );
}

export const mappingTables = {
  orders: "order_source_signatures",
  ads: "ad_campaign_signatures",
  rules: "campaign_sales_unit_mappings",
} as const;
export type Kind = keyof typeof mappingTables;
export async function mappings(client: PoolClient, q: Input) {
  input(q, ["storeId", "kind", "q", "page", "status", "includeZero"]);
  const { kind, status = "ALL", includeZero = "false" } = q;
  if (kind !== "orders" && kind !== "ads" && kind !== "rules") invalid();
  if (includeZero !== "true" && includeZero !== "false") invalid();
  if (typeof status !== "string" || !["ALL", "UNRESOLVED", "MAPPED", "UNMAPPED", "CONFLICT"].includes(status))
    invalid();
  const name =
    kind === "orders"
      ? "rawProductNameSnapshot"
      : kind === "ads"
        ? "campaignNameSnapshot"
        : "campaignPattern";
  const costs =
    kind === "ads"
      ? `LEFT JOIN (
      SELECT c.payload->>'adCampaignSignatureId' AS signature, SUM((c.payload->>'totalCost')::numeric) AS amount
      FROM public.ad_campaign_daily_costs c JOIN public.ad_excel_uploads u ON u.id=c.payload->>'sourceUploadId'
      WHERE c.payload->>'storeId'=$1 AND u.payload->>'storeId'=$1 AND u.payload->>'isActive'='true'
        AND u.payload->>'state'='CONFIRMED' AND u.payload->>'weekdayValidationStatus'='PASSED'
        AND u.payload->>'sourceType'='NAVER_DA_XLSX'
      GROUP BY c.payload->>'adCampaignSignatureId'
    ) cost ON cost.signature=t.id`
      : "";
  return paged(
    client,
    q,
    `SELECT * FROM (
    SELECT t.id, t.payload->>'${name}' AS name,t.payload->>'rawOptionInfoSnapshot' AS option,
      coalesce((t.payload->>'usageCount')::int,0) AS "usageCount",
      ${kind === "ads" ? "coalesce(cost.amount,0)" : "NULL::numeric"} AS "totalCost",
      t.payload->>'canonicalSalesUnitId' AS "canonicalSalesUnitId",t.payload->>'mappingReason' AS "mappingReason",
      CASE WHEN t.payload->>'mappingStatus'='CONFLICT' OR t.payload->>'mappingReason'='MULTIPLE_RULES' THEN 'CONFLICT'
        WHEN t.payload->>'canonicalSalesUnitId' IS NOT NULL THEN 'MAPPED' ELSE 'UNMAPPED' END AS "mappingStatus",
      coalesce((t.payload->>'isActive')::boolean,true) AS "isEnabled",
      coalesce(t.payload_hash, t.updated_at::text) AS version
    FROM public.${mappingTables[kind]} t ${costs}
    WHERE t.payload->>'storeId'=$1 ${kind === "orders" ? "" : "AND t.payload->>'channel'='NAVER_DA'"}
    ) filtered WHERE strpos(lower(concat_ws(' ',name,option)),lower($2))>0
      AND ($3='ALL' OR "mappingStatus"=$3 OR ($3='UNRESOLVED' AND "mappingStatus"<>'MAPPED'))
      AND ($4::boolean OR ${kind === "rules" ? "true" : kind === "orders" ? '"usageCount">0' : '"totalCost"<>0'})`,
    [await store(client, q.storeId), pageArgs(q).search, status, includeZero === "true"],
    '"usageCount" DESC,name,id',
  );
}
