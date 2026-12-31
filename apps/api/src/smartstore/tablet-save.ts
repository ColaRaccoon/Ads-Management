import { ConflictException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { patimaImportUrl, verifyPatimaWriter } from "./access";
import { createSmartstoreDomain, type SmartstoreDomain } from "./domain";
import { hashPayload } from "./domain/database.service";
import { appLine, compare, pcLine, totals } from "./tablet-compare";
import type { TabletRow } from "./tablet-orders";
import { previewEnabled, tabletTargets } from "./tablet-vault";
import { denied } from "./tablet-device";

export type TabletImport = {
  id: string; actor: string; date: string; started: string;
  stores: {storeId: string; channelNo: string; rows: TabletRow[]; baseline: ReturnType<typeof totals>}[];
};
export function savingEnabled() {
  return previewEnabled() && process.env.SMARTSTORE_TABLET_SAVE_ENABLED === "true" &&
    !!process.env.SMARTSTORE_TABLET_DB_VAULT && !!process.env.SMARTSTORE_TABLET_DB_KEY;
}

function conflict(): never {
  throw new ConflictException("PC나 다른 작업에서 주문을 변경했습니다. 저장 내역을 확인하고 다시 조회해 주세요.");
}

async function admission(client: PoolClient, job: TabletImport) {
  const ids = job.stores.map(s => s.storeId);
  if (!ids.length || ids.length > 2 || ids.length !== new Set(ids).size) conflict();
  const check = await client.query(
    `SELECT EXISTS(SELECT 1 FROM public.operations
        WHERE payload->>'storeId'=ANY($1::text[]) AND (payload->>'status' IN ('RUNNING','QUEUED','RETRY_WAIT')
        OR (payload->>'operationType'='ORDER_SYNC' AND updated_at >= $3::timestamptz)))
      OR EXISTS(SELECT 1 FROM public.order_items WHERE payload->>'storeId'=ANY($1::text[])
        AND payload->>'paymentDate'=$2 AND updated_at >= $3::timestamptz)
      OR EXISTS(SELECT 1 FROM public.audit_logs WHERE payload->>'domain'='TABLET_ORDER'
        AND payload->>'storeId'=ANY($1::text[]) AND (payload->>'targetId'=$4 OR
        (payload#>>'{afterJson,date}'=$2 AND updated_at >= $3::timestamptz))) AS busy`,
    [ids, job.date, job.started, job.id]);
  if (check.rows[0]?.busy !== false) conflict();
  for (const store of job.stores) {
    const data = await client.query(
      `SELECT count(i.id)::int AS n FROM public.stores s LEFT JOIN public.order_items i
       ON i.payload->>'storeId'=s.id AND i.payload->>'paymentDate'=$2
       WHERE s.id=$1 AND s.payload->>'platformType'='NAVER_SMARTSTORE' AND s.payload->>'isActive'='true'
       AND s.payload->>'channelNo'=$3 AND s.updated_at < $4::timestamptz GROUP BY s.id`,
      [store.storeId,job.date,store.channelNo,job.started]);
    if (data.rows[0]?.n !== store.baseline.items || store.rows.length < store.baseline.items) conflict();
  }
}

// Use only the transaction supplied by the order database. No queue, token
// requests, credential table or second connection is used for a tablet import.
export async function importTablet(domain: SmartstoreDomain, job: TabletImport) {
  return domain.database.withTabletTransaction(async client => {
    await admission(client, job);
    let count = 0;
    for (const target of job.stores) {
      const { storeId, rows } = target;
      if (!rows.length) continue;
      const result = await domain.database.withSnapshot({
        storeId, tables: ["stores", "canonicalSalesUnits", "products", "orderSourceSignatures"],
      }, () => domain.orders.performSync(storeId, job.date, job.date, "MANUAL",
        { mode: "MANUAL", tabletRows: rows }));
      if (result.syncedItemCount !== rows.length || result.summaryStatus !== "SUCCEEDED" ||
          result.affectedDates.length !== 1 || result.affectedDates[0] !== job.date) conflict();
      const stored = await client.query(
        `SELECT i.payload - 'rawPayload' AS item, o.payload->>'externalOrderId' AS parent
         FROM public.order_items i JOIN public.orders o ON o.id=i.payload->>'orderId'
           AND o.payload->>'storeId'=$1
         WHERE i.payload->>'storeId'=$1 AND i.payload->>'paymentDate'=$2 LIMIT $3`,
        [storeId, job.date, rows.length+1]);
      const reference = stored.rows.map(r => pcLine({ ...r.item, orderId: r.parent }));
      const submitted = rows.map(appLine);
      const parent = new Map(reference.map(row => [row.id, row.group]));
      if (stored.rowCount !== rows.length || submitted.some(row => parent.get(row.id) !== row.group) ||
          Object.values(compare(reference, submitted).diff).some(Boolean)) conflict();
      const audit = {
        id: randomUUID(), storeId, domain: "TABLET_ORDER", action: "IMPORT", targetId: job.id,
        actorType: "SMARTSTORE_ADMIN", actorIdentifier: job.actor, createdAt: new Date().toISOString(),
        beforeJson: null, afterJson: { date: job.date, count: rows.length },
      };
      await client.query("INSERT INTO public.audit_logs (id,payload,payload_hash,updated_at) VALUES ($1,$2,$3,now())",
        [audit.id, JSON.stringify(audit), hashPayload(audit)]);
      count += rows.length;
    }
    if (!count) conflict();
    return count;
  });
}

export async function saveTablet(job: TabletImport) {
  if (!savingEnabled()) denied();
  const targets = tabletTargets();
  if (!job.stores.every(s => targets.some(t => t.storeId === s.storeId && t.channelNo === s.channelNo))) denied();
  const domain = createSmartstoreDomain({
    connectionString: patimaImportUrl(), actorId: job.actor,
    assertWrite: async client => {
      if (!savingEnabled()) denied();
      if (!await verifyPatimaWriter(client, "order_items")) denied();
    },
  });
  try { return await importTablet(domain, job); }
  finally { await domain.close(); }
}
