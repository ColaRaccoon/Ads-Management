import { Prisma } from "@prisma/client";
import type { PrismaService } from "../common/prisma.service";

// PostgreSQL row versions catch in-place rematches as well as replacements and
// deletions. These are change hints only. Every publication reads its sources
// again in one repeatable-read transaction and checks the selected coverage.
export async function discoverSalesDays(db: PrismaService) {
  return db.$executeRaw`
WITH sales AS (
  SELECT l.order_date AS d, count(*) AS n,
    bit_xor(hashtextextended(concat_ws('/',l.id,l.xmin,p.xmin,r.xmin,b.xmin),0)) AS sig
  FROM cafe24_order_lines l
  LEFT JOIN products p ON p.id=l.product_id
  LEFT JOIN cafe24_product_rules r ON r.id=l.cafe24_product_rule_id
  LEFT JOIN cafe24_upload_batches b ON b.id=l.upload_batch_id
  WHERE l.is_current AND l.order_date IS NOT NULL GROUP BY l.order_date
), ads AS (
  SELECT m.metric_date AS d, count(*) AS n,
    bit_xor(hashtextextended(concat_ws('/',m.id,m.xmin,p.xmin),0)) AS sig
  FROM meta_adset_daily_metrics m LEFT JOIN products p ON p.id=m.product_id
  WHERE m.is_current GROUP BY m.metric_date
), published AS (
  SELECT metric_date AS d, bit_xor(hashtextextended(concat_ws('/',connection_id,data_kind,xmin),0)) AS sig
  FROM source_coverage WHERE data_kind IN ('CAFE24_ORDER','META_ADSET')
    AND last_success_run_id IS NOT NULL GROUP BY metric_date
), dates AS (
  SELECT d FROM sales UNION SELECT d FROM ads UNION SELECT d FROM published
  UNION SELECT business_date FROM cafe24_daily_results
), inputs AS (
  SELECT d, concat_ws('|', 'sales-v1', sales.n,sales.sig,ads.n,ads.sig,published.sig,
    (SELECT string_agg(concat(s.id,s.xmin),',' ORDER BY s.id) FROM source_policies s
       WHERE s.data_kind IN ('CAFE24_ORDER','META_ADSET') AND s.from_date <= d AND (s.to_date IS NULL OR s.to_date > d)),
    (SELECT string_agg(concat(e.id,e.xmin),',' ORDER BY e.id) FROM exchange_rates e WHERE e.rate_date=d),
    (SELECT string_agg(concat(c.id,c.xmin),',' ORDER BY c.id) FROM product_cost_rules c
       WHERE c.effective_from <= d AND (c.effective_to IS NULL OR c.effective_to >= d)),
    (SELECT string_agg(concat(c.id,c.xmin),',' ORDER BY c.id) FROM cafe24_coupon_rules c
       WHERE c.valid_from <= d AND (c.valid_to IS NULL OR c.valid_to >= d))) AS stamp
  FROM dates LEFT JOIN sales USING(d) LEFT JOIN ads USING(d) LEFT JOIN published USING(d)
  WHERE d <= (now() AT TIME ZONE 'Asia/Seoul')::date
)
INSERT INTO cafe24_daily_results AS prior (business_date,input_key)
SELECT d,md5(stamp || ${process.env.DAILY_SYNC_FEATURE_ENABLED === "true" ? "|api" : "|csv"}) FROM inputs ORDER BY d
ON CONFLICT (business_date) DO UPDATE SET
  state='PENDING', queued_at=clock_timestamp(), retry_at=NULL, attempts=0, input_key=excluded.input_key
WHERE prior.input_key IS DISTINCT FROM excluded.input_key`;
}

// A cheap wake-up signal for the periodic scanner. A bounded full check also
// runs after restarts, counter resets and delayed statistics updates.
export async function salesChangeSignal(db: PrismaService) {
  const [result] = await db.$queryRaw<{stamp:string}[]>`
    SELECT coalesce(sum(n_tup_ins+n_tup_upd+n_tup_del),0)::text AS stamp
    FROM pg_catalog.pg_stat_user_tables WHERE schemaname=current_schema()
      AND relname IN ('cafe24_order_lines','products','cafe24_product_rules','cafe24_upload_batches',
        'meta_adset_daily_metrics','source_coverage','source_policies','exchange_rates',
        'product_cost_rules','cafe24_coupon_rules')`;
  return result.stamp;
}

export type DailyIssue = "NO_CAFE24" | "NO_META" | "LAST_SUCCESS";
type SourceDay = {
  dataKind: "CAFE24_ORDER" | "META_ADSET";
  rowCount: number | null;
  valid: boolean;
  lastSuccessOnly: boolean;
};

export async function salesSourceStatus(tx: Prisma.TransactionClient, date: string) {
  if (process.env.DAILY_SYNC_FEATURE_ENABLED !== "true") return [];
  // The normal read policy verifies nonempty rows. This additional check also
  // distinguishes an explicitly successful zero from an absent API response.
  return tx.$queryRaw<SourceDay[]>`
    SELECT p.data_kind::text AS "dataKind", c.row_count AS "rowCount",
      (c.source='API' AND c.last_success_at IS NOT NULL AND c.last_success_run_id IS NOT NULL
       AND c.row_count >= 0 AND u.status = 'SUCCEEDED' AND s.connection_id = p.connection_id
       AND (p.data_kind <> 'CAFE24_ORDER' OR
         (c.reconciliation_status IN ('CSV_API_PARITY_VERIFIED','CSV_API_INPUTS_REVIEWED','CAFE24_API_ONLY_VERIFIED')
          AND NOT ('CAFE24_SHADOW_NOT_PRIMARY' = ANY(c.warning_codes))))) IS TRUE AS valid,
      (c.last_attempt_run_id IS DISTINCT FROM c.last_success_run_id) AS "lastSuccessOnly"
    FROM source_policies p
    LEFT JOIN source_coverage c ON c.connection_id=p.connection_id AND c.data_kind=p.data_kind
      AND c.metric_date = ${date}::date
    LEFT JOIN run_units u ON u.run_id=c.last_success_run_id AND u.unit_key=${date}
    LEFT JOIN sync_runs s ON s.id=u.run_id
    WHERE p.primary_source='API' AND p.data_kind IN ('CAFE24_ORDER','META_ADSET')
      AND p.from_date <= ${date}::date AND (p.to_date IS NULL OR p.to_date > ${date}::date)`;
}

export function checkSalesInputs(status: SourceDay[], summary: { salesLineCount: number; adMetricCount: number }) {
  const issues: DailyIssue[] = [];
  let missing = false;
  for (const kind of ["CAFE24_ORDER","META_ADSET"] as const) {
    const required = status.filter(s => s.dataKind === kind);
    const selected = kind === "CAFE24_ORDER" ? summary.salesLineCount : summary.adMetricCount;
    const expected = required.reduce((n,s) => n + (s.rowCount ?? 0),0);
    if (required.some(s => !s.valid) || selected < expected) missing = true;
    if (!required.length && !selected) issues.push(kind === "CAFE24_ORDER" ? "NO_CAFE24" : "NO_META");
  }
  if (status.some(s => s.lastSuccessOnly)) issues.push("LAST_SUCCESS");
  return { missing: missing || (issues.includes("NO_CAFE24") && issues.includes("NO_META")), issues };
}
