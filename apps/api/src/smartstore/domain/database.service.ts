import { BadRequestException, ConflictException, Injectable, NotFoundException, OnApplicationShutdown } from "@nestjs/common";
import {
  AdCampaignDailyCost,
  AdCampaignSignature,
  AuditLog,
  DailyFakePurchase,
  CanonicalSalesUnit,
  DatabaseShape,
  DEFAULT_DELIVERY_UNIT_COST,
  MappingStatus,
  MappingStatusFilter,
  OperationRecord,
  OperationStatus,
  OperationType,
  OrderItem,
  OrderSourceSignature,
  PaginationResult,
  StoredDailySalesUnitProfit,
  StoredDailyStoreSummary,
  normalizeText,
} from "./shared";
import { createHash } from "crypto";
import { Pool, PoolClient } from "pg";
import { isDeepStrictEqual } from "node:util";
import { AsyncLocalStorage } from "node:async_hooks";
import { PROFIT_TABLES, SnapshotScope } from "./snapshot-scope";
import { extractNameFromOptionInfo, isMeaningfulName } from "./signature-enrichment";
import {
  applyAdCampaignSignatureToRows,
  ensureAdCampaignSignaturesForStore,
  recalculateAdCampaignSignaturesForStore,
} from "./ad-mapping-engine";
import {
  createEmptyDatabase,
  createId,
  getSignatureMappingStatus,
  migrateCanonicalSalesUnit,
  repairMojibakeText,
  stripOrderItemRepeatedTextFields,
} from "./helpers";
import { buildPaginationResult, createSqlBuilder, normalizePagination } from "./query-builders";

type DatabaseCollectionKey = keyof DatabaseShape;
type StorageMode = "postgres" | "file";

interface PersistenceErrorState {
  message: string;
  occurredAt: string;
}

interface StorageTable {
  key: DatabaseCollectionKey;
  tableName: string;
  queueOwned?: boolean;
}

type ListMappingStatus = "ALL" | MappingStatus;

interface DailyProfitSummaryRows {
  dailySalesUnitProfits: StoredDailySalesUnitProfit[];
  dailyStoreSummaries: StoredDailyStoreSummary[];
}

interface DailyProfitSummaryReplacementResult<T> extends DailyProfitSummaryRows {
  result: T;
}

interface AdUploadsCommitReplacement<T> {
  uploads: DatabaseShape["adExcelUploads"];
  signatures: DatabaseShape["adCampaignSignatures"];
  rows: DatabaseShape["adCampaignDailyCosts"];
  auditLogs: DatabaseShape["auditLogs"];
  result: T;
}

export interface OrderManualMappingCommitResult {
  signatureIds: string[];
  updatedOrderItemCount: number;
  affectedDates: string[];
}

export type AdCampaignMappingCommitAction =
  | { type: "MANUAL_MAPPED"; canonicalSalesUnitId: string; timestamp: string; requireUnmapped?: boolean }
  | { type: "INTENTIONALLY_UNMAPPED"; reasonNote: string; timestamp: string }
  | { type: "RECALCULATE" };

export interface AdCampaignMappingCommitResult {
  signatureIds: string[];
  updatedAdCampaignDailyCostCount: number;
  affectedDates: string[];
}

export interface CanonicalSalesUnitCreateCommitResult {
  salesUnit: CanonicalSalesUnit;
}

export interface OperationListQuery {
  storeId: string;
  status?: OperationStatus;
  operationType?: OperationType;
  page?: number;
  pageSize?: number;
}

export interface OperationExecutionLock {
  lockName: string;
  release: () => Promise<void>;
}

export interface OrderItemListQuery {
  storeId: string;
  dateFrom?: string;
  dateTo?: string;
  productName?: string;
  optionInfo?: string;
  mappingStatus?: ListMappingStatus;
  orderStatus?: string;
  saleStatus?: string;
  paymentDateStatus?: "ALL" | "PRESENT" | "MISSING";
  page?: number;
  pageSize?: number;
}

export interface AdCampaignSignatureListQuery {
  storeId: string;
  dateFrom?: string;
  dateTo?: string;
  mappingStatus?: MappingStatusFilter;
  excludeZeroCost?: boolean;
  q?: string;
  page?: number;
  pageSize?: number;
}

export interface AdCampaignSignatureQueryItem {
  signature: AdCampaignSignature;
  latestRow: AdCampaignDailyCost | null;
  totalCost: number;
  rowCount: number;
}

const parsePgCount = (value: unknown): number => {
  if (typeof value === "number") {
    return value;
  }

  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};

const DEFAULT_OPERATION_MAX_ATTEMPTS = 3;
const OPERATION_LOCK_BUSY_ATTEMPT_DECREMENT = 1;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const HANGUL_REGEX = /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/;

const escapeLikePattern = (value: string): string => value.replace(/[\\%_]/g, (match) => `\\${match}`);

const likePattern = (value: string): string => `%${escapeLikePattern(value)}%`;

const orderItemMappingStatusSql = (itemAlias: string, signatureAlias: string) => `
  CASE
    WHEN ${signatureAlias}.payload IS NOT NULL THEN COALESCE(
      ${signatureAlias}.payload->>'mappingStatus',
      CASE
        WHEN NULLIF(${signatureAlias}.payload->>'canonicalSalesUnitId', '') IS NOT NULL THEN 'MAPPED'
        ELSE 'UNMAPPED'
      END
    )
    WHEN NULLIF(${itemAlias}.payload->>'canonicalSalesUnitId', '') IS NOT NULL THEN 'MAPPED'
    ELSE 'UNMAPPED'
  END
`;

const adCampaignMappingStatusSql = (signatureAlias: string) => `
  CASE
    WHEN ${signatureAlias}.payload->>'mappingReason' = 'MULTIPLE_RULES' THEN 'CONFLICT'
    WHEN NULLIF(${signatureAlias}.payload->>'canonicalSalesUnitId', '') IS NOT NULL THEN 'MAPPED'
    ELSE 'UNMAPPED'
  END
`;

const adCampaignMappingReasonAliasSql = (signatureAlias: string) => `
  CASE ${signatureAlias}.payload->>'mappingReason'
    WHEN 'NO_RULE' THEN 'NO_RULE_MATCH'
    WHEN 'MULTIPLE_RULES' THEN 'MULTIPLE_RULE_MATCHES'
    ELSE COALESCE(${signatureAlias}.payload->>'mappingReason', '')
  END
`;

const STORAGE_TABLES: StorageTable[] = [
  { key: "stores", tableName: "stores" },
  { key: "commerceCredentials", tableName: "commerce_api_credentials" },
  { key: "products", tableName: "products" },
  { key: "canonicalSalesUnits", tableName: "canonical_sales_units" },
  { key: "orderSourceSignatures", tableName: "order_source_signatures" },
  { key: "orders", tableName: "orders" },
  { key: "orderItems", tableName: "order_items" },
  { key: "campaignMappings", tableName: "campaign_sales_unit_mappings" },
  { key: "adCampaignSignatures", tableName: "ad_campaign_signatures" },
  { key: "adExcelUploads", tableName: "ad_excel_uploads" },
  { key: "adUploadPreviewRows", tableName: "ad_upload_preview_rows" },
  { key: "adCampaignDailyCosts", tableName: "ad_campaign_daily_costs" },
  { key: "salesUnitCostSettings", tableName: "sales_unit_cost_settings" },
  { key: "salesUnitCostSnapshots", tableName: "sales_unit_cost_snapshots" },
  { key: "salesUnitCostSnapshotEntries", tableName: "sales_unit_cost_snapshot_entries" },
  { key: "dailyFakePurchases", tableName: "daily_fake_purchases" },
  { key: "dailySalesUnitProfits", tableName: "daily_sales_unit_profits" },
  { key: "dailyStoreSummaries", tableName: "daily_store_summaries" },
  { key: "operations", tableName: "operations", queueOwned: true },
  { key: "orderSyncBatches", tableName: "order_sync_batches", queueOwned: true },
  { key: "orderSyncBatchItems", tableName: "order_sync_batch_items", queueOwned: true },
  { key: "orderSyncStates", tableName: "order_sync_states", queueOwned: true },
  { key: "auditLogs", tableName: "audit_logs" },
];

// Bump when table/index definitions or startup data migrations change.
export const POSTGRES_SCHEMA_VERSION = 4;
export const POSTGRES_UPSERT_BATCH_SIZE = 500;

const toStableJsonValue = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map((item) => toStableJsonValue(item) ?? null);
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const normalized = toStableJsonValue((value as Record<string, unknown>)[key]);
      if (normalized !== undefined) {
        sorted[key] = normalized;
      }
    }
    return sorted;
  }

  if (value === undefined || typeof value === "function" || typeof value === "symbol") {
    return undefined;
  }

  return value;
};

export const stableStringify = (value: unknown): string => JSON.stringify(toStableJsonValue(value)) ?? "null";

export type MappingEvidence = Pick<OrderItem, "storeId" | "orderSourceSignatureId" | "canonicalSalesUnitId" | "paymentDate">;

export const hashPayload = (payload: unknown): string =>
  createHash("sha256").update(stableStringify(payload)).digest("hex");

export async function dailyFakePurchase(client: PoolClient, storeId: string, date: string, lock = false) {
  const { rows } = await client.query<{ id: string; payload: DailyFakePurchase }>(
    `SELECT id, payload FROM public.daily_fake_purchases
     WHERE payload->>'storeId'=$1 AND payload->>'date'=$2 LIMIT 2${lock ? " FOR UPDATE" : ""}`,
    [storeId, date],
  );
  if (!rows.length) return null;
  const row = rows[0].payload;
  if (rows.length !== 1 || row.id !== rows[0].id || !Number.isSafeInteger(row.amount) || row.amount < 0 ||
      typeof row.updatedAt !== "string" || !Number.isFinite(Date.parse(row.updatedAt))) {
    throw new ConflictException({ code: "SMARTSTORE_PURCHASE_INVALID", message: "기존 가구매 내역을 확인해 주세요." });
  }
  return row;
}

// Mapping decisions depend only on these fields. Keep paymentDate in the key:
// deactivation, applied costs and the list of affected profit days depend on it.
const mappingFields = ["storeId", "orderSourceSignatureId", "canonicalSalesUnitId", "paymentDate",
  "externalProductId", "optionCode", "optionManageCode", "rawOptionInfo", "rawProductName", "productId"] as const;

@Injectable()
export class DatabaseService implements OnApplicationShutdown {
  private readonly snapshotContext = new AsyncLocalStorage<{ snapshot: DatabaseShape; raw: DatabaseShape }>();
  private readonly tabletTransaction = new AsyncLocalStorage<PoolClient>();
  private readonly adTransaction = new AsyncLocalStorage<PoolClient>();

  withTabletTransaction<T>(run: (client: PoolClient) => Promise<T>) {
    return this.withImportTransaction(this.tabletTransaction, run);
  }

  withAdTransaction<T>(run: () => Promise<T>) {
    return this.withImportTransaction(this.adTransaction, run);
  }

  // Daily deductions are stored separately from profit-v2. Never rewrite the base profit.
  saveDailyFakePurchase(storeId: string, date: string, amount: number, version: string | null) {
    if (!Number.isSafeInteger(amount) || amount < 0) throw new BadRequestException();
    return this.withImportTransaction(null, async client => {
      // The PC writer also locks the store first, including on the first entry for a day.
      const active = await client.query(
        `SELECT id FROM public.stores WHERE id=$1 AND payload->>'platformType'='NAVER_SMARTSTORE'
         AND payload->>'isActive'='true' FOR UPDATE`, [storeId]);
      if (!active.rowCount) throw new NotFoundException();
      const running = await client.query(
        `SELECT 1 FROM public.operations WHERE payload->>'storeId'=$1 AND payload->>'status'='RUNNING'
         AND (payload->>'leaseExpiresAt' IS NULL OR (payload->>'leaseExpiresAt')::timestamptz > now()) LIMIT 1`,
        [storeId]);
      if (running.rowCount) throw new ConflictException();
      const previous = await dailyFakePurchase(client, storeId, date, true);
      if ((previous?.updatedAt ?? null) !== version) throw new ConflictException();
      const updatedAt = new Date(Math.max(Date.now(), previous ? Date.parse(previous.updatedAt) + 1 : 0)).toISOString();
      const purchase: DailyFakePurchase = {
        id: previous?.id ?? createId(), storeId, date, amount, createdAt: previous?.createdAt ?? updatedAt, updatedAt,
      };
      const audit: AuditLog = {
        id: createId(), storeId, domain: "FAKE_PURCHASE", action: "UPSERT", targetId: storeId + "-" + date,
        actorType: "SMARTSTORE_ADMIN", actorIdentifier: this.actorId, createdAt: updatedAt,
        beforeJson: previous?.amount ?? null, afterJson: amount,
      };
      await this.upsertTableRows(client, { key: "dailyFakePurchases", tableName: "daily_fake_purchases" }, [purchase]);
      await this.upsertTableRows(client, { key: "auditLogs", tableName: "audit_logs" }, [audit]);
      return { storeId, date, amount, updatedAt };
    });
  }

  // Serialize daily deductions with order and ad imports across web instances.
  private async withImportTransaction<T>(context: AsyncLocalStorage<PoolClient> | null, run: (client: PoolClient) => Promise<T>) {
    if (this.tabletTransaction.getStore() || this.adTransaction.getStore()) throw new ConflictException();
    const client = await this.acquirePostgresClient();
    try {
      await this.beginWrite(client);
      await client.query("SET LOCAL search_path=pg_catalog,public");
      await client.query("SET LOCAL idle_in_transaction_session_timeout='45s'");
      await client.query("SET LOCAL lock_timeout='3s'");
      const lock = await client.query("SELECT pg_try_advisory_xact_lock(7192341) AS acquired");
      if (!lock.rows[0].acquired) throw new ConflictException();
      const result = await (context ? context.run(client, () => run(client)) : run(client));
      if ((await client.query("COMMIT")).command !== "COMMIT") throw new ConflictException();
      return result;
    } catch (error) {
      await this.rollbackPostgresTransaction(client, error);
      throw error;
    } finally { client.release(); }
  }

  inTabletTransaction() { return !!this.tabletTransaction.getStore(); }
  private readonly scopedPostgres = true;
  private readonly storageMode: StorageMode = "postgres";
  private readonly pool: Pool;
  private persistenceQueue: Promise<void> = Promise.resolve();
  private pendingWriteCount = 0;
  private lastPersistenceError: PersistenceErrorState | null = null;

  // A domain instance owns one bounded pool. Creating it never opens a connection.
  constructor(
    connectionString: string,
    private readonly assertWrite: (client: PoolClient) => Promise<void>,
    readonly actorId = "SMARTSTORE_ADMIN",
  ) {
    const url = new URL(connectionString);
    if (!["postgresql:", "postgres:"].includes(url.protocol) || !url.hostname || !url.username ||
        url.searchParams.has("options") || url.searchParams.has("host") || !assertWrite) {
      throw new Error("SMARTSTORE_DATABASE_SETTINGS_INVALID");
    }
    this.pool = new Pool({
      connectionString,
      options: "-c search_path=pg_catalog,public",
      max: 4,
      connectionTimeoutMillis: 10_000,
      statement_timeout: 30_000,
      query_timeout: 45_000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      lock_timeout: 10_000,
    });
    // Do not log PostgreSQL errors, which may contain row data or credentials.
    this.pool.on("error", () => { this.lastPersistenceError = { message: "CONNECTION_LOST", occurredAt: new Date().toISOString() }; });
  }

  private async beginWrite(client: PoolClient, repeatable = false) {
    await client.query(repeatable ? "BEGIN ISOLATION LEVEL REPEATABLE READ" : "BEGIN");
    await this.assertWrite(client);
  }

  private get database(): DatabaseShape {
    const context = this.snapshotContext.getStore();
    if (!context) throw new Error("POSTGRES_SNAPSHOT_SCOPE_REQUIRED");
    return context.snapshot;
  }

  private set database(snapshot: DatabaseShape) {
    const context = this.snapshotContext.getStore();
    if (!context) throw new Error("POSTGRES_SNAPSHOT_SCOPE_REQUIRED");
    context.snapshot = snapshot;
  }

  usesScopedPostgres(): boolean { return true; }

  async onApplicationShutdown() {
    await this.persistenceQueue;
    await this.pool.end();
  }

  private readonly mappingMembers = new WeakMap<DatabaseShape, Map<string, string[]>>();

  mappedOrderCount(storeId: string) {
    const context = this.snapshotContext.getStore();
    const members = context && this.mappingMembers.get(context.raw);
    return this.database.orderItems.reduce((total, row) =>
      total + (row.storeId === storeId ? members?.get(row.id)?.length ?? 1 : 0), 0);
  }

  private readonly costCounts = new WeakMap<DatabaseShape, Map<string, number>>();

  costAppliedCount(id: string) {
    return this.costCounts.get(this.database)?.get(id);
  }

  async costChangeDates(storeId: string, changes: [string, string][]): Promise<string[]> {
    const installed = await this.getPool().query("SELECT to_regclass('order_unit_daily_usage') AS relation");
    const source = installed.rows[0].relation
      ? "SELECT i.paid AS day FROM changes c JOIN order_unit_daily_usage i ON i.unit_id=c.unit AND i.paid>=c.first_day WHERE i.store_id=$1 AND i.quantity>0"
      : "SELECT i.payload->>'paymentDate' AS day FROM changes c JOIN order_items i ON i.payload->>'canonicalSalesUnitId'=c.unit AND i.payload->>'paymentDate'>=c.first_day WHERE i.payload->>'storeId'=$1";
    const result = await this.getPool().query(
      `WITH changes AS (SELECT * FROM unnest($2::text[], $3::text[]) AS c(unit, first_day))
       ${source}
       UNION SELECT a.payload->>'reportDate' FROM changes c JOIN ad_campaign_daily_costs a
         ON a.payload->>'canonicalSalesUnitId'=c.unit AND a.payload->>'reportDate'>=c.first_day
         WHERE a.payload->>'storeId'=$1`, [storeId, changes.map(([unit]) => unit), changes.map(([,date]) => date)]);
    return result.rows.map(row => row.day);
  }

  async knownProfitDates(storeId: string, from: string): Promise<string[]> {
    const result = await this.getPool().query(
      `SELECT payload->>'date' AS date FROM daily_store_summaries WHERE payload->>'storeId'=$1 AND payload->>'date'>=$2
       UNION SELECT payload->>'paymentDate' FROM order_items WHERE payload->>'storeId'=$1 AND payload->>'paymentDate'>=$2
       UNION SELECT payload->>'reportDate' FROM ad_campaign_daily_costs WHERE payload->>'storeId'=$1 AND payload->>'reportDate'>=$2 ORDER BY date`,
      [storeId, from]);
    return result.rows.map(row => row.date);
  }

  async syncProductOrderIds(storeId: string): Promise<string[]> {
    const result = await this.getPool().query("SELECT payload->>'externalProductOrderId' AS id FROM order_items WHERE payload->>'storeId'=$1", [storeId]);
    return result.rows.map(row => row.id);
  }

  async withSnapshot<T>(scope: SnapshotScope, action: () => Promise<T> | T): Promise<T> {
    const raw = await this.readScopedSnapshot(scope, this.tabletTransaction.getStore());
    const snapshot = this.normalizeSnapshot(raw, false);
    const counts = this.costCounts.get(raw);
    if (counts) this.costCounts.set(snapshot, counts);
    return this.snapshotContext.run({ snapshot, raw }, action);
  }

  private async readScopedSnapshot(scope: SnapshotScope, transaction?: PoolClient): Promise<DatabaseShape> {
    const snapshot = createEmptyDatabase();
    if (!Array.isArray(scope.tables) || scope.tables.includes("orders")) throw new Error("UNBOUNDED_SNAPSHOT");
    if (scope.tables.includes("orderItems") && !(scope.storeId || scope.owner)) throw new BadRequestException("STORE_ID_REQUIRED");
    if (scope.tables.includes("orderItems") && !(scope.mappingGroups || scope.costUsageOnly || scope.syncRecovery ||
      scope.dates?.length || (scope.dateFrom && scope.dateTo && (!scope.dateTables || scope.dateTables.includes("orderItems"))))) {
      throw new Error("UNBOUNDED_ORDER_ITEMS");
    }
    const tables = STORAGE_TABLES.filter((table) => scope.tables.includes(table.key));
    if (!tables.length) return snapshot;
    const client = transaction ?? await this.acquirePostgresClient();
    try {
      if (!transaction) await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      if (scope.owner) {
        const ownerTable = STORAGE_TABLES.find(t => t.tableName === scope.owner!.table);
        if (!ownerTable) throw new Error("INVALID_SCOPE_OWNER");
        const owner = await client.query("SELECT payload->>'storeId' AS store FROM " + ownerTable.tableName + " WHERE id=$1", [scope.owner.id]);
        scope = { ...scope, storeId: owner.rows[0]?.store ?? "__missing_store__" };
      }
      for (const table of tables) {
        if (table.key === "orderItems" && scope.mappingGroups) {
          if (!scope.storeId) throw new Error("MAPPING_STORE_REQUIRED");
          const fields = mappingFields.map(key => 'r."' + key + '"').join(", ");
          const columns = mappingFields.map(key => '"' + key + '" text').join(", ");
          const groups = await client.query<{ fields: Array<string | null>; ids: string[] }>(
            "SELECT ARRAY[" + fields + "] AS fields, array_agg(id ORDER BY id) AS ids " +
            "FROM order_items CROSS JOIN LATERAL jsonb_to_record(payload) AS r(" + columns + ") " +
            "WHERE payload->>'storeId'=$1 GROUP BY 1 ORDER BY min(id)", [scope.storeId]);
          const members = new Map<string, string[]>();
          for (const group of groups.rows) {
            const id = group.ids[0];
            members.set(id, group.ids);
            const values = Object.fromEntries(mappingFields.map((key, i) => [key, group.fields[i]]));
            snapshot.orderItems.push({ ...values, id } as OrderItem);
          }
          this.mappingMembers.set(snapshot, members);
          continue;
        }
        if (table.key === "orderItems" && scope.costUsageOnly) {
          const evidence = await client.query<{ payload: OrderItem }>(
            `WITH root AS (SELECT COALESCE(NULLIF(payload->>'parentSalesUnitId', ''), id) AS id
               FROM canonical_sales_units WHERE id = $2 AND payload->>'storeId' = $1)
             SELECT DISTINCT item.payload FROM sales_unit_cost_settings cost
             CROSS JOIN LATERAL (SELECT payload FROM order_items item
               WHERE item.payload->>'storeId' = cost.payload->>'storeId'
                 AND item.payload->>'canonicalSalesUnitId' = cost.payload->>'canonicalSalesUnitId'
                 AND item.payload->>'paymentDate' >= cost.payload->>'effectiveFrom'
                 AND (NULLIF(cost.payload->>'effectiveTo', '') IS NULL OR item.payload->>'paymentDate' <= cost.payload->>'effectiveTo')
               LIMIT 1) item WHERE cost.payload->>'storeId' = $1
               AND cost.payload->>'canonicalSalesUnitId' IN (
                 SELECT id FROM canonical_sales_units WHERE id IN (SELECT id FROM root) OR payload->>'parentSalesUnitId' IN (SELECT id FROM root)
               )`, [scope.storeId ?? "", scope.costUsageUnitId ?? ""],
          );
          snapshot.orderItems = evidence.rows.map((row) => row.payload);
          continue;
        }
        const values: unknown[] = [];
        const conditions: string[] = [];
        if (table.key === "stores") conditions.push("payload->>'platformType' = 'NAVER_SMARTSTORE'");
        const param = (value: unknown) => { values.push(value); return `$${values.length}`; };
        if (table.key === "operations" && scope.activeOperationsOnly) {
          const predicates = ["payload->>'status' IN ('QUEUED', 'RUNNING')"];
          if (scope.operationId) predicates.push("id = " + param(scope.operationId));
          if (scope.batchId) predicates.push("id IN (SELECT payload->>'operationId' FROM order_sync_batch_items WHERE payload->>'batchId' = " + param(scope.batchId) + ")");
          conditions.push("(" + predicates.join(" OR ") + ")");
        }
        if (table.key === "orderSyncBatches") conditions.push("id = " + param(scope.batchId ?? ""));
        if (table.key === "orderSyncBatchItems") conditions.push("payload->>'batchId' = " + param(scope.batchId ?? ""));
        if (table.key === "auditLogs") conditions.push("payload->>'targetId' = " + param(scope.auditTarget ?? ""));
        if (table.key === "adUploadPreviewRows") conditions.push("payload->>'uploadId' = " + param(scope.uploadId ?? ""));
        if (table.key === "adExcelUploads" && scope.uploadId !== undefined) {
          const upload = param(scope.uploadId);
          // Confirmation checks duplicates against other uploads for the same day.
          conditions.push(scope.operationId
            ? "payload->>'reportDate' = (SELECT payload->>'reportDate' FROM ad_excel_uploads WHERE id=" + upload + ")"
            : "id = " + upload);
        }
        if (scope.targetIds && (table.key === "orderSourceSignatures" || table.key === "adCampaignDailyCosts")) {
          conditions.push("id = ANY(" + param(scope.targetIds) + "::text[])");
        }
        if (table.key === "orderItems" && scope.syncRecovery) {
          conditions.push("NULLIF(payload->>'canonicalSalesUnitId','') IS NULL AND NULLIF(payload->>'externalProductId','') IS NOT NULL AND payload->>'orderSourceSignatureId' IN (SELECT id FROM order_source_signatures WHERE COALESCE(payload->>'rawProductNameSnapshot','') ~* '^[[:space:]]*($|NAVER_PRODUCT_)')");
        }
        // Credentials are consulted only for the selected store.
        // Batch views must include every store in the batch.
        if (scope.storeId && !["stores", "orderSyncBatches", "orderSyncBatchItems", "operations", "orderSyncStates"].includes(table.key)) {
          if (table.key === "adUploadPreviewRows") {
            conditions.push(`payload->>'uploadId' IN (SELECT id FROM ad_excel_uploads WHERE payload->>'storeId' = ${param(scope.storeId)})`);
          } else conditions.push(`payload->>'storeId' = ${param(scope.storeId)}`);
        }
        const dateField = ({ orderItems: "paymentDate", adCampaignDailyCosts: "reportDate", adExcelUploads: "reportDate",
          dailySalesUnitProfits: "date", dailyStoreSummaries: "date", dailyFakePurchases: "date" } as Record<string, string>)[table.key];
        if (dateField && (!scope.dateTables || scope.dateTables.includes(table.key))) {
          if (scope.dates) conditions.push("payload->>'" + dateField + "' = ANY(" + param(scope.dates) + "::text[])");
          if (scope.dateFrom) conditions.push(`payload->>'${dateField}' >= ${param(scope.dateFrom)}`);
          if (scope.dateTo) conditions.push(`payload->>'${dateField}' <= ${param(scope.dateTo)}`);
        }
        let afterId: string | undefined;
        for (;;) {
          const pageValues = [...values, 2000];
          const pageConditions = [...conditions];
          if (afterId !== undefined) { pageValues.push(afterId); pageConditions.push(`id > $${pageValues.length}`); }
          const result = await client.query<{ id: string; payload: unknown }>(
            `SELECT id, payload FROM ${table.tableName}${pageConditions.length ? ` WHERE ${pageConditions.join(" AND ")}` : ""} ORDER BY id LIMIT $${values.length + 1}`,
            pageValues,
          );
          (snapshot[table.key] as unknown[]).push(...result.rows.map((row) => row.payload));
          if (result.rows.length < 2000) break;
          afterId = result.rows.at(-1)!.id;
        }
      }
      if (scope.costCounts && snapshot.salesUnitCostSettings.length) {
        // Existing installations can keep serving requests during migration.
        const installed = await client.query("SELECT to_regclass('order_unit_daily_usage') AS relation");
        const usage = await client.query<{ id: string; count: number }>(
          installed.rows[0].relation ?
          `SELECT c.id, COALESCE(sum(u.quantity),0)::int AS count FROM sales_unit_cost_settings c
           LEFT JOIN order_unit_daily_usage u ON u.store_id=c.payload->>'storeId'
             AND u.unit_id=c.payload->>'canonicalSalesUnitId'
             AND u.paid>=c.payload->>'effectiveFrom'
             AND u.paid<=COALESCE(NULLIF(c.payload->>'effectiveTo',''),'infinity')
           WHERE c.id=ANY($1::text[]) GROUP BY c.id` :
          `SELECT c.id, (SELECT count(*)::int FROM order_items i WHERE i.payload->>'storeId'=c.payload->>'storeId'
             AND i.payload->>'canonicalSalesUnitId'=c.payload->>'canonicalSalesUnitId'
             AND i.payload->>'paymentDate' >= c.payload->>'effectiveFrom'
             AND i.payload->>'paymentDate' <= COALESCE(NULLIF(c.payload->>'effectiveTo',''), 'infinity')) AS count
           FROM sales_unit_cost_settings c WHERE c.id=ANY($1::text[])`, [snapshot.salesUnitCostSettings.map(row => row.id)]);
        this.costCounts.set(snapshot, new Map(usage.rows.map(row => [row.id, row.count])));
      }
      if (!transaction) await client.query("COMMIT");
      return snapshot;
    } catch (error) {
      if (!transaction) await this.rollbackPostgresTransaction(client, error);
      throw error;
    } finally { if (!transaction) client.release(); }
  }

  async queryLatestActivityDate(storeId: string) {
    if (!storeId) throw new BadRequestException("storeId is required");
    const orders = `SELECT o.payload->>'paymentDate' AS date FROM order_items o
      WHERE o.payload->>'storeId' = $1 AND o.payload->>'saleStatus' = 'SALE'
      AND NULLIF(o.payload->>'paymentDate', '') IS NOT NULL
      AND o.payload->>'canonicalSalesUnitId' = ANY(ARRAY(SELECT id FROM canonical_sales_units WHERE payload->>'storeId' = $1))`;
    const ads = `SELECT a.payload->>'reportDate' AS date FROM ad_campaign_daily_costs a
      WHERE a.payload->>'storeId' = $1
      AND a.payload->>'canonicalSalesUnitId' = ANY(ARRAY(SELECT id FROM canonical_sales_units WHERE payload->>'storeId' = $1))
      AND a.payload->>'sourceUploadId' = ANY(ARRAY(SELECT id FROM ad_excel_uploads
        WHERE payload->>'storeId' = $1 AND payload->>'isActive' = 'true'
        AND payload->>'weekdayValidationStatus' = 'PASSED' AND payload->>'state' = 'CONFIRMED'))`;
    const result = await this.getPool().query<{ latestOrderDate: string | null; latestAdDate: string | null; latestOverlapDate: string | null }>(
      `SELECT (${orders} ORDER BY o.payload->>'paymentDate' DESC LIMIT 1) AS "latestOrderDate",
       (${ads} ORDER BY a.payload->>'reportDate' DESC LIMIT 1) AS "latestAdDate",
       (${ads} AND EXISTS (${orders} AND o.payload->>'paymentDate' = a.payload->>'reportDate')
        ORDER BY a.payload->>'reportDate' DESC LIMIT 1) AS "latestOverlapDate"`, [storeId],
    );
    const row = result.rows[0];
    return { date: row.latestOverlapDate ?? row.latestOrderDate ?? row.latestAdDate ?? null, ...row };
  }

  async withOrderSyncBatchPage<T>(query: { id?: string; active?: boolean; page: number; pageSize: number },
    render: (ids: string[], total: number) => T): Promise<T> {
    const snapshot = createEmptyDatabase();
    const client = await this.acquirePostgresClient();
    let ids: string[] = [];
    let total = 0;
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      // Scope counts, page boundaries and single-ID lookups alike. A fully
      // skipped batch has no operations, so mark the batch itself on admission.
      const conditions = [
        "b.payload->>'origin' = 'SMARTSTORE'",
        `NOT EXISTS (
          SELECT 1 FROM order_sync_batch_items item LEFT JOIN operations op ON op.id = item.payload->>'operationId'
          WHERE item.payload->>'batchId' = b.id AND item.payload->>'operationId' IS NOT NULL
            AND (op.payload#>>'{requestJson,origin}' IS DISTINCT FROM 'SMARTSTORE'
              OR op.payload#>>'{requestJson,batchId}' IS DISTINCT FROM b.id
              OR op.payload->>'storeId' IS DISTINCT FROM item.payload->>'storeId')
        )`,
      ];
      const values: unknown[] = [];
      if (query.id) { values.push(query.id); conditions.push("b.id = $1"); }
      if (query.active) conditions.push(`EXISTS (
        SELECT 1 FROM order_sync_batch_items item JOIN operations op ON op.id = item.payload->>'operationId'
        WHERE item.payload->>'batchId' = b.id AND item.payload->>'eligibility' IS DISTINCT FROM 'SKIPPED'
          AND op.payload->>'status' IN ('QUEUED', 'RUNNING'))`);
      const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
      const count = await client.query<{ total: string }>(`SELECT COUNT(*)::text AS total FROM order_sync_batches b ${where}`, values);
      total = Number(count.rows[0]?.total ?? 0);
      const batches = await client.query<{ payload: DatabaseShape["orderSyncBatches"][number] }>(
        `SELECT b.payload FROM order_sync_batches b ${where} ORDER BY b.payload->>'createdAt' DESC, b.id
         LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
        [...values, query.pageSize, (query.page - 1) * query.pageSize],
      );
      snapshot.orderSyncBatches = batches.rows.map((row) => row.payload);
      ids = snapshot.orderSyncBatches.map((row) => row.id);
      if (ids.length) {
        const items = await client.query<{ payload: DatabaseShape["orderSyncBatchItems"][number] }>(
          "SELECT payload FROM order_sync_batch_items WHERE payload->>'batchId' = ANY($1::text[]) ORDER BY payload->>'storeId', id", [ids],
        );
        snapshot.orderSyncBatchItems = items.rows.map((row) => row.payload);
        const operations = await client.query<{ payload: OperationRecord }>(
          "SELECT payload FROM operations WHERE id = ANY($1::text[])", [snapshot.orderSyncBatchItems.map((row) => row.operationId).filter(Boolean)],
        );
        snapshot.operations = operations.rows.map((row) => row.payload);
        const states = await client.query<{ payload: DatabaseShape["orderSyncStates"][number] }>(
          "SELECT payload FROM order_sync_states WHERE payload->>'storeId' = ANY($1::text[])",
          [[...new Set(snapshot.orderSyncBatchItems.map((row) => row.storeId))]],
        );
        snapshot.orderSyncStates = states.rows.map((row) => row.payload);
      }
      await client.query("COMMIT");
    } catch (error) { await this.rollbackPostgresTransaction(client, error); throw error; }
    finally { client.release(); }
    return this.snapshotContext.run({ snapshot, raw: this.cloneSnapshot(snapshot) }, () => render(ids, total));
  }

  async loadSignaturePageContext(storeId: string, signatures: OrderSourceSignature[]): Promise<void> {
    if (!this.scopedPostgres || !signatures.length) return;
    const raw = new Map((this.snapshotContext.getStore()?.raw.orderSourceSignatures ?? signatures).map((row) => [row.id, row]));
    // Sync already maintains these counters atomically with its order chunks.
    // Only legacy records with absent counters require a compatibility aggregate.
    const missingCounts = signatures.filter((row) => typeof raw.get(row.id)?.usageCount !== "number").map((row) => row.id);
    const aggregates = missingCounts.length ? await this.getPool().query<{ id: string; count: string; first_seen: string | null; last_seen: string | null }>(
      `SELECT payload->>'orderSourceSignatureId' AS id, COUNT(*)::text AS count,
       MIN(COALESCE(payload->>'paymentDate', payload->>'orderDate', payload->>'createdAt')) AS first_seen,
       MAX(COALESCE(payload->>'paymentDate', payload->>'orderDate', payload->>'createdAt')) AS last_seen
       FROM order_items WHERE payload->>'storeId' = $1 AND payload->>'orderSourceSignatureId' = ANY($2::text[]) GROUP BY 1`, [storeId, missingCounts],
    ) : { rows: [] };
    const sampleIds = signatures.filter((row) =>
      (!isMeaningfulName(row.rawProductNameSnapshot, row.rawOptionInfoSnapshot) &&
        !isMeaningfulName(extractNameFromOptionInfo(row.rawOptionInfoSnapshot ?? ""))) ||
      !Object.hasOwn(raw.get(row.id) ?? {}, "sampleExternalProductId"),
    ).map((row) => row.id);
    const samples = sampleIds.length ? await this.getPool().query<{ payload: OrderItem }>(
      `SELECT sample.payload FROM unnest($2::text[]) AS signature(id)
       CROSS JOIN LATERAL (
         SELECT DISTINCT ON (payload->>'externalProductId', payload->>'rawProductName', payload->>'rawOptionInfo') id, payload
         FROM order_items WHERE payload->>'storeId' = $1 AND payload->>'orderSourceSignatureId' = signature.id
         ORDER BY payload->>'externalProductId', payload->>'rawProductName', payload->>'rawOptionInfo', id
       ) sample ORDER BY sample.id`, [storeId, sampleIds],
    ) : { rows: [] };
    this.database.orderItems = samples.rows.map((row) => row.payload);
    const byId = new Map(aggregates.rows.map((row) => [row.id, row]));
    for (const signature of signatures) {
      const stats = byId.get(signature.id);
      if (!missingCounts.includes(signature.id)) continue;
      signature.usageCount = Number(stats?.count ?? 0);
      signature.firstSeenAt = stats?.first_seen ?? signature.firstSeenAt;
      signature.lastSeenAt = stats?.last_seen ?? signature.lastSeenAt;
    }
  }

  getStorageMode() {
    return this.storageMode;
  }

  getPersistenceStatus(): {
    storageMode: StorageMode;
    hasPendingWrite: boolean;
    lastPersistenceError: PersistenceErrorState | null;
  } {
    return {
      storageMode: this.storageMode,
      hasPendingWrite: this.pendingWriteCount > 0,
      lastPersistenceError: this.lastPersistenceError,
    };
  }

  async queryOperations(query: OperationListQuery): Promise<PaginationResult<OperationRecord>> {

    const pagination = normalizePagination(query.page, query.pageSize);
    const builder = createSqlBuilder();
    builder.addCondition("payload#>>'{requestJson,origin}' = {param}", "SMARTSTORE");
    builder.addCondition("payload->>'storeId' = {param}", query.storeId);
    if (query.status) {
      builder.addCondition("payload->>'status' = {param}", query.status);
    }
    if (query.operationType) {
      builder.addCondition("payload->>'operationType' = {param}", query.operationType);
    }

    const whereClause = builder.whereClause();
    const countQuery = builder.build(`SELECT COUNT(*)::int AS total_count FROM operations ${whereClause}`);
    const countResult = await this.getPool().query<{ total_count: number | string }>(
      countQuery.text,
      countQuery.params,
    );
    const totalCount = parsePgCount(countResult.rows[0]?.total_count);

    const itemsQuery = builder.buildPaginated(
      `SELECT payload
       FROM operations
       ${whereClause}
       ORDER BY payload->>'createdAt' DESC, id DESC`,
      pagination,
    );
    const rows = await this.getPool().query<{ payload: OperationRecord }>(itemsQuery.text, itemsQuery.params);

    return buildPaginationResult(
      rows.rows.map((row) => this.normalizeOperationRecord(row.payload)),
      totalCount,
      pagination,
    );
  }

  async getOperationById(operationId: string): Promise<OperationRecord | null> {

    const result = await this.getPool().query<{ payload: OperationRecord }>(
      "SELECT payload FROM operations WHERE id = $1 AND payload#>>'{requestJson,origin}' = 'SMARTSTORE'",
      [operationId],
    );
    const operation = result.rows[0]?.payload;
    if (!operation) {
      return null;
    }

    const normalized = this.normalizeOperationRecord(operation);
    this.upsertOperationInMemory(normalized);
    return this.cloneSnapshot(normalized);
  }

  /** Serialize queue-owned writes with normal snapshot commits; publish memory only after COMMIT. */
  async commitOrderSync<T>(
    mutator: (draft: DatabaseShape, evidence?: (ids: Set<string>) => Promise<MappingEvidence[]>) => T,
    fence?: { id: string; owner: string; attempt: number },
    storeId?: string,
    scope?: { orderIds: Set<string>; itemIds: Set<string> },
    admission?: { key: string; sourceId?: string },
  ): Promise<T> {
    const checkFence = (draft: DatabaseShape) => {
      if (!fence) return;
      const operation = draft.operations.find((item) => item.id === fence.id);
      if (
        !operation ||
        operation.status !== "RUNNING" ||
        operation.leaseOwner !== fence.owner ||
        operation.attemptCount !== fence.attempt ||
        !operation.leaseExpiresAt ||
        operation.leaseExpiresAt <= new Date().toISOString()
      )
        throw new Error("OPERATION_LEASE_LOST");
    };
    return this.runPostgresCommitted(async () => {
      const outer = this.tabletTransaction.getStore();
      const client = outer ?? await this.acquirePostgresClient();
      try {
        if (!outer) {
          await this.beginWrite(client);
          await client.query("SET LOCAL lock_timeout = '10s'");
          await client.query("SET LOCAL statement_timeout = '30s'");
          await client.query("SELECT pg_advisory_xact_lock(7192341)");
        } else if (fence || admission || !storeId || !scope) throw new ConflictException();
        const keys: Array<keyof DatabaseShape> = [
          "operations",
          "orderSyncBatches",
          "orderSyncBatchItems",
          "orderSyncStates",
          ...(storeId
            ? ([
                "orders",
                "orderItems",
                "products",
                "orderSourceSignatures",
                "stores",
                "auditLogs",
              ] as Array<keyof DatabaseShape>)
            : []),
        ];
        const draft = { ...this.database };
        if (this.scopedPostgres && storeId && scope) {
          // Changes may reference payments outside the requested date range.
          // Match the actual Naver IDs in this chunk under the writer lock.
          const orders = await client.query("SELECT payload FROM orders WHERE payload->>'storeId'=$1 AND payload->>'externalOrderId'=ANY($2::text[]) FOR UPDATE", [storeId, [...scope.orderIds]]);
          const items = await client.query("SELECT payload FROM order_items WHERE payload->>'storeId'=$1 AND payload->>'externalProductOrderId'=ANY($2::text[]) FOR UPDATE", [storeId, [...scope.itemIds]]);
          draft.orders = orders.rows.map(row => row.payload);
          draft.orderItems = items.rows.map(row => row.payload);
          if (outer && (new Set(draft.orders.map(row => row.externalOrderId)).size !== draft.orders.length ||
              new Set(draft.orderItems.map(row => row.externalProductOrderId)).size !== draft.orderItems.length))
            throw new ConflictException();
        }
        const writableRows = new Set<unknown>();
        for (const key of keys) {
          (draft[key] as unknown[]) = (
            draft[key] as Array<{
              id: string;
              storeId?: string;
              externalOrderId?: string;
              externalProductOrderId?: string;
            }>
          ).map((row) => {
            const selected =
              key === "orders" && scope
                ? scope.orderIds.has(row.externalOrderId ?? "") &&
                  row.storeId === storeId
                : key === "orderItems" && scope
                  ? scope.itemIds.has(row.externalProductOrderId ?? "") &&
                    row.storeId === storeId
                  : storeId &&
                      [
                        "products",
                        "orderSourceSignatures",
                        "auditLogs",
                      ].includes(key)
                    ? row.storeId === storeId
                    : key === "operations" && fence
                      ? row.id === fence.id
                      : true;
            if (!selected) return row;
            const copy = this.cloneSnapshot(row);
            writableRows.add(copy);
            return copy;
          });
        }
        if (fence) {
          const locked = await client.query<{ payload: OperationRecord }>(
            "SELECT payload FROM operations WHERE id = $1 FOR UPDATE",
            [fence.id],
          );
          const index = draft.operations.findIndex(
            (item) => item.id === fence.id,
          );
          if (!locked.rows[0] || index < 0)
            throw new Error("OPERATION_LEASE_LOST");
          draft.operations[index] = locked.rows[0].payload;
          writableRows.add(draft.operations[index]);
        }
        checkFence(draft);
        // Idempotency lookup must use committed rows under the cross-request transaction lock.
        if (admission) {
          const batches = await client.query(
            "SELECT payload FROM order_sync_batches WHERE payload->>'idempotencyKey' = $1 OR id = $2",
            [admission.key, admission.sourceId ?? null],
          );
          draft.orderSyncBatches = batches.rows.map(row => row.payload);
          const ids = draft.orderSyncBatches.map(row => row.id);
          if (ids.length) {
            const items = await client.query("SELECT payload FROM order_sync_batch_items WHERE payload->>'batchId' = ANY($1::text[]) ORDER BY id", [ids]);
            draft.orderSyncBatchItems = items.rows.map(row => row.payload);
            const related = await client.query("SELECT payload FROM operations WHERE id = ANY($1::text[])", [draft.orderSyncBatchItems.map(row => row.operationId)]);
            const byId = new Map(draft.operations.map(row => [row.id, row]));
            for (const row of related.rows) byId.set(row.payload.id, row.payload);
            draft.operations = [...byId.values()];
          }
        }
        const before = new Map(
          keys.map((key) => [
            key,
            new Map(
              (draft[key] as Array<{ id: string }>).map((row) => [
                row.id,
                writableRows.has(row) ? hashPayload(row) : null,
              ]),
            ),
          ]),
        );
        const leaseExpiresAt = fence ? draft.operations.find((item) => item.id === fence.id)?.leaseExpiresAt : null;
        const loadEvidence = this.scopedPostgres && storeId && scope ? async (ids: Set<string>) => {
          if (!ids.size) return [];
          // A unit is assignable before its deactivation date, so only the
          // earliest payment per candidate outside this chunk is needed.
          const result = await client.query(
            `SELECT payload->>'orderSourceSignatureId' AS signature, payload->>'canonicalSalesUnitId' AS unit,
               min(NULLIF(payload->>'paymentDate','')) AS paid
             FROM order_items WHERE payload->>'storeId'=$1
               AND NULLIF(payload->>'canonicalSalesUnitId','') IS NOT NULL
               AND payload->>'orderSourceSignatureId'=ANY($2::text[])
               AND NOT (payload->>'externalProductOrderId'=ANY($3::text[])) GROUP BY 1,2`,
            [storeId, [...ids], [...scope.itemIds]]);
          return result.rows.map(row => ({ storeId, orderSourceSignatureId: row.signature,
            canonicalSalesUnitId: row.unit, paymentDate: row.paid }));
        } : undefined;
        const result = await mutator(draft, loadEvidence);
        for (const key of keys) {
          const table = STORAGE_TABLES.find(
            (candidate) => candidate.key === key,
          )!;
          const changed = (draft[key] as Array<{ id: string }>).filter(
            (row) =>
              (writableRows.has(row) || !before.get(key)?.has(row.id)) &&
              before.get(key)?.get(row.id) !== hashPayload(row),
          );
          if (outer && changed.length && !["orders", "orderItems", "products", "orderSourceSignatures"].includes(key))
            throw new ConflictException();
          if (key === "stores") {
            // This module may only record the outcome of an existing Naver store's sync.
            // Reject a stale snapshot instead of replacing any PC-managed setting.
            for (const row of changed) {
              if (row.id !== storeId) throw new Error("STORE_SCOPE_MISMATCH");
              const updated = await client.query(
                `UPDATE public.stores SET payload=$2::jsonb, payload_hash=$3, updated_at=NOW()
                 WHERE id=$1 AND payload->>'platformType'='NAVER_SMARTSTORE'
                 AND (payload - $4::text[]) = ($2::jsonb - $4::text[])`,
                [storeId, JSON.stringify(row), hashPayload(row), ["lastOrderSyncAt", "lastOrderSyncStatus", "updatedAt"]],
              );
              if (updated.rowCount !== 1) throw new Error("STORE_SETTINGS_CHANGED");
            }
          } else if (changed.length) {
            await this.upsertTableRows(client, table, changed);
          }
        }
        if (leaseExpiresAt && leaseExpiresAt <= new Date().toISOString()) throw new Error("OPERATION_LEASE_LOST");
        if (!outer) await client.query("COMMIT");
        this.database = draft;
        return result;
      } catch (error) {
        if (!outer) await this.rollbackPostgresTransaction(client, error);
        throw error;
      } finally {
        if (!outer) client.release();
      }
    });
  }

  async insertOperation(operation: OperationRecord): Promise<OperationRecord> {
    const normalized = this.normalizeOperationRecord(operation);


    return this.runPostgresCommitted(async () => {
      const client = await this.acquirePostgresClient();
      try {
        await this.beginWrite(client);
        await client.query(
          `INSERT INTO operations (id, payload, payload_hash, updated_at)
           VALUES ($1, $2::jsonb, $3, NOW())`,
          [normalized.id, JSON.stringify(normalized), hashPayload(normalized)],
        );
        await client.query("COMMIT");
        this.upsertOperationInMemory(normalized);
        return this.cloneSnapshot(normalized);
      } catch (error) {
        await this.rollbackPostgresTransaction(client, error);
        throw error;
      } finally {
        client.release();
      }
    });
  }

  async releaseExpiredOperationLeases(now: Date, operationIds: readonly string[]): Promise<number> {
    if (!operationIds.length) return 0;
    const nowAt = now.toISOString();


    return this.runPostgresCommitted(async () => {
      const client = await this.acquirePostgresClient();
      try {
        await this.beginWrite(client);
        const result = await client.query<{ payload: OperationRecord }>(
          `SELECT payload
           FROM operations
           WHERE id = ANY($2::text[]) AND payload#>>'{requestJson,origin}' = 'SMARTSTORE'
             AND payload->>'status' = 'RUNNING'
             AND COALESCE(NULLIF(payload->>'leaseExpiresAt', ''), '0001-01-01T00:00:00.000Z') <= $1
           FOR UPDATE`,
          [nowAt, operationIds],
        );

        let recoveredCount = 0;
        for (const row of result.rows) {
          const recovered = this.recoverExpiredOperationLease(row.payload, nowAt);
          if (recovered === row.payload) {
            continue;
          }
          recoveredCount += 1;
          await this.updateOperationPayload(client, recovered);
          this.upsertOperationInMemory(recovered);
        }

        await client.query("COMMIT");
        return recoveredCount;
      } catch (error) {
        await this.rollbackPostgresTransaction(client, error);
        throw error;
      } finally {
        client.release();
      }
    });
  }

  async acquireNextOperation(
    leaseOwner: string,
    leaseDurationMs: number,
    now: Date,
    operationIds: readonly string[],
  ): Promise<OperationRecord | null> {
    if (!operationIds.length) return null;
    const nowAt = now.toISOString();


    return this.runPostgresCommitted(async () => {
      const client = await this.acquirePostgresClient();
      try {
        await this.beginWrite(client);
        const result = await client.query<{ id: string; payload: OperationRecord }>(
          `SELECT id, payload
           FROM operations
           WHERE id = ANY($2::text[]) AND payload#>>'{requestJson,origin}' = 'SMARTSTORE'
             AND (
             (
               payload->>'status' = 'QUEUED'
               AND (NULLIF(payload->>'runAfter', '') IS NULL OR payload->>'runAfter' <= $1)
             )
             OR (
               payload->>'status' = 'RUNNING'
               AND (NULLIF(payload->>'leaseExpiresAt', '') IS NULL OR payload->>'leaseExpiresAt' <= $1)
             )
           )
           AND COALESCE(NULLIF(payload->>'attemptCount', '')::int, 0)
             < COALESCE(NULLIF(payload->>'maxAttempts', '')::int, ${DEFAULT_OPERATION_MAX_ATTEMPTS})
           AND NOT EXISTS (
             SELECT 1
             FROM operations active
             WHERE active.id <> operations.id
               AND active.payload->>'storeId' = operations.payload->>'storeId'
               AND active.payload->>'operationType' = operations.payload->>'operationType'
               AND ((active.payload->>'status' = 'RUNNING'
                 AND COALESCE(NULLIF(active.payload->>'leaseExpiresAt', ''), '0001-01-01T00:00:00.000Z') > $1)
                 OR (operations.payload->>'operationType' = 'ORDER_SYNC' AND active.payload->>'status' = 'QUEUED'
                   AND (active.payload->>'createdAt', active.id) < (operations.payload->>'createdAt', operations.id)))
           )
           ORDER BY
             CASE WHEN payload->>'status' = 'RUNNING' THEN 0 ELSE 1 END,
             COALESCE(NULLIF(payload->>'runAfter', ''), payload->>'createdAt'),
             payload->>'createdAt',
             id
           LIMIT 1
           FOR UPDATE SKIP LOCKED`,
          [nowAt, operationIds],
        );

        const row = result.rows[0];
        if (!row) {
          await client.query("COMMIT");
          return null;
        }

        const leased = this.prepareLeasedOperation(
          this.normalizeOperationRecord(row.payload),
          leaseOwner,
          leaseDurationMs,
          nowAt,
        );
        await this.updateOperationPayload(client, leased);
        await client.query("COMMIT");
        this.upsertOperationInMemory(leased);
        return this.cloneSnapshot(leased);
      } catch (error) {
        await this.rollbackPostgresTransaction(client, error);
        throw error;
      } finally {
        client.release();
      }
    });
  }

  async heartbeatOperation(
    operationId: string,
    leaseOwner: string,
    leaseDurationMs: number,
    progressJson?: Record<string, unknown> | null,
    now: Date = new Date(),
  ): Promise<OperationRecord | null> {
    const heartbeatAt = now.toISOString();
    const leaseExpiresAt = new Date(now.getTime() + leaseDurationMs).toISOString();
    return this.updateOperationRecord(operationId, leaseOwner, (operation) => ({
      ...operation,
      heartbeatAt,
      leaseExpiresAt,
      ...(progressJson !== undefined ? { progressJson } : {}),
    }));
  }

  async markOperationSucceeded(
    operationId: string,
    leaseOwner: string,
    resultJson: Record<string, unknown>,
    finishedAt: string = new Date().toISOString(),
  ): Promise<OperationRecord | null> {
    return this.updateOperationRecord(operationId, leaseOwner, (operation) => ({
      ...operation,
      status: "SUCCEEDED",
      resultJson,
      errorMessage: null,
      finishedAt,
      runAfter: null,
      leaseOwner: null,
      leaseExpiresAt: null,
    }));
  }

  async markOperationFailedOrQueued(
    operationId: string,
    leaseOwner: string,
    params: {
      errorMessage: string;
      shouldRetry: boolean;
      runAfter: string | null;
      finishedAt?: string;
    },
  ): Promise<OperationRecord | null> {
    return this.updateOperationRecord(operationId, leaseOwner, (operation) => {
      if (params.shouldRetry) {
        return {
          ...operation,
          status: "QUEUED",
          errorMessage: params.errorMessage,
          runAfter: params.runAfter,
          leaseOwner: null,
          leaseExpiresAt: null,
          finishedAt: null,
        };
      }

      return {
        ...operation,
        status: "FAILED",
        errorMessage: params.errorMessage,
        runAfter: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        finishedAt: params.finishedAt ?? new Date().toISOString(),
      };
    });
  }

  async deferOperationLease(
    operationId: string,
    leaseOwner: string,
    params: {
      runAfter: string;
      errorMessage: string;
      decrementAttempt?: boolean;
    },
  ): Promise<OperationRecord | null> {
    return this.updateOperationRecord(operationId, leaseOwner, (operation) => ({
      ...operation,
      status: "QUEUED",
      attemptCount: Math.max(
        0,
        operation.attemptCount - (params.decrementAttempt ? OPERATION_LOCK_BUSY_ATTEMPT_DECREMENT : 0),
      ),
      errorMessage: params.errorMessage,
      runAfter: params.runAfter,
      leaseOwner: null,
      leaseExpiresAt: null,
      finishedAt: null,
    }));
  }

  async tryAcquireOperationExecutionLock(
    storeId: string,
    operationType: OperationType,
  ): Promise<OperationExecutionLock | null> {
    const lockName = `operation:${storeId}:${operationType}`;


    const client = await this.acquirePostgresClient();
    try {
      const result = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock(hashtext($1)) AS locked",
        [lockName],
      );
      if (!result.rows[0]?.locked) {
        client.release();
        return null;
      }
    } catch (error) {
      client.release(true);
      throw error;
    }

    let released = false;
    return {
      lockName,
      release: async () => {
        if (released) {
          return;
        }
        released = true;
        try {
          await client.query("SELECT pg_advisory_unlock(hashtext($1))", [lockName]);
        } catch (error) {
          client.release(true);
          throw error;
        }
        client.release();
      },
    };
  }

  async queryOrderItems(query: OrderItemListQuery): Promise<PaginationResult<OrderItem>> {

    const pagination = normalizePagination(query.page, query.pageSize);
    const builder = createSqlBuilder();
    const fromClause = `
      FROM order_items items
      LEFT JOIN order_source_signatures signatures
        ON signatures.id = items.payload->>'orderSourceSignatureId'
    `;
    builder.addCondition("items.payload->>'storeId' = {param}", query.storeId);

    if (query.dateFrom && query.dateTo) {
      builder.addCondition("NULLIF(items.payload->>'paymentDate', '') IS NOT NULL");
      builder.addCondition("items.payload->>'paymentDate' >= {param}", query.dateFrom);
      builder.addCondition("items.payload->>'paymentDate' <= {param}", query.dateTo);
    }

    const keywordProduct = query.productName ? normalizeText(query.productName) : null;
    if (keywordProduct) {
      builder.addCondition(
        "COALESCE(NULLIF(signatures.payload->>'normalizedProductName', ''), items.payload->>'normalizedProductName', '') LIKE {param} ESCAPE '\\'",
        likePattern(keywordProduct),
      );
    }

    const keywordOption = query.optionInfo ? normalizeText(query.optionInfo) : null;
    if (keywordOption) {
      builder.addCondition(
        "COALESCE(NULLIF(signatures.payload->>'normalizedOptionInfo', ''), items.payload->>'normalizedOptionInfo', '') LIKE {param} ESCAPE '\\'",
        likePattern(keywordOption),
      );
    }

    if (query.mappingStatus && query.mappingStatus !== "ALL") {
      builder.addCondition(`${orderItemMappingStatusSql("items", "signatures")} = {param}`, query.mappingStatus);
    }
    if (query.orderStatus) {
      builder.addCondition("items.payload->>'orderStatus' = {param}", query.orderStatus);
    }
    if (query.saleStatus) {
      builder.addCondition("items.payload->>'saleStatus' = {param}", query.saleStatus);
    }
    if (query.paymentDateStatus && query.paymentDateStatus !== "ALL") {
      builder.addCondition(
        query.paymentDateStatus === "PRESENT"
          ? "NULLIF(items.payload->>'paymentDate', '') IS NOT NULL"
          : "NULLIF(items.payload->>'paymentDate', '') IS NULL",
      );
    }

    const whereClause = builder.whereClause();
    const countQuery = builder.build(`SELECT COUNT(*)::int AS total_count ${fromClause} ${whereClause}`);
    const countResult = await this.getPool().query<{ total_count: number | string }>(
      countQuery.text,
      countQuery.params,
    );
    const totalCount = parsePgCount(countResult.rows[0]?.total_count);

    const itemsQuery = builder.buildPaginated(
      `SELECT items.payload
       ${fromClause}
       ${whereClause}
       ORDER BY COALESCE(items.payload->>'paymentDate', '') DESC, items.id ASC`,
      pagination,
    );
    const rows = await this.getPool().query<{ payload: OrderItem }>(itemsQuery.text, itemsQuery.params);
    if (this.scopedPostgres && this.snapshotContext.getStore()) {
      const related = await this.getPool().query<{ payload: DatabaseShape["orders"][number] }>(
        "SELECT payload FROM orders WHERE id = ANY($1::text[])",
        [[...new Set(rows.rows.map((row) => row.payload.orderId))]],
      );
      this.database.orders = related.rows.map((row) => row.payload);
    }

    return buildPaginationResult(
      rows.rows.map((row) => row.payload),
      totalCount,
      pagination,
    );
  }

  async queryAdPage<K extends "adExcelUploads" | "adCampaignDailyCosts">(
    key: K, query: AdCampaignSignatureListQuery,
  ): Promise<PaginationResult<DatabaseShape[K][number]>> {
    const page = normalizePagination(query.page, query.pageSize);
    const uploads = key === "adExcelUploads";
    const table = uploads ? "ad_excel_uploads" : "ad_campaign_daily_costs";
    const sort = uploads ? "createdAt" : "reportDate";
    const builder = createSqlBuilder();
    builder.addCondition("a.payload->>'storeId' = {param}", query.storeId);
    if (uploads) builder.addCondition("a.payload->>'state' IS DISTINCT FROM 'DELETED'");
    else {
      builder.addCondition(`EXISTS (SELECT 1 FROM ad_excel_uploads u WHERE u.id=a.payload->>'sourceUploadId'
        AND u.payload->>'storeId'=a.payload->>'storeId' AND u.payload->>'isActive'='true'
        AND u.payload->>'weekdayValidationStatus'='PASSED' AND u.payload->>'state'='CONFIRMED')`);
      if (query.dateFrom && query.dateTo) {
        builder.addCondition("a.payload->>'reportDate' >= {param}", query.dateFrom);
        builder.addCondition("a.payload->>'reportDate' <= {param}", query.dateTo);
      }
      if (query.mappingStatus && query.mappingStatus !== "ALL")
        builder.addCondition(adCampaignMappingStatusSql("a") + " = {param}", query.mappingStatus);
    }
    const sql = builder.buildPaginated("SELECT * FROM matches ORDER BY sort_value DESC, id", page);
    const result = await this.getPool().query(
      `WITH matches AS MATERIALIZED (SELECT a.id, a.payload->>'${sort}' AS sort_value FROM ${table} a ${builder.whereClause()}),
         page AS (${sql.text})
       SELECT counts.total, a.payload FROM (SELECT count(*)::int AS total FROM matches) counts
       LEFT JOIN page ON TRUE LEFT JOIN ${table} a ON a.id=page.id ORDER BY page.sort_value DESC, page.id`, sql.params);
    return buildPaginationResult(result.rows.flatMap(row => row.payload ? [row.payload] : []), result.rows[0].total, page);
  }

  async queryAdCampaignSignatures(
    query: AdCampaignSignatureListQuery,
  ): Promise<PaginationResult<AdCampaignSignatureQueryItem>> {

    const pagination = normalizePagination(query.page, query.pageSize);
    const builder = createSqlBuilder();
    const store = builder.addParam(query.storeId);
    builder.addCondition(`signatures.payload->>'storeId' = ${store}`);
    if (query.mappingStatus === "UNRESOLVED") {
      builder.addCondition(`${adCampaignMappingStatusSql("signatures")} = ANY({param}::text[])`, ["UNMAPPED", "CONFLICT"]);
    } else if (query.mappingStatus && query.mappingStatus !== "ALL") {
      builder.addCondition(`${adCampaignMappingStatusSql("signatures")} = {param}`, query.mappingStatus);
    }

    const keyword = query.q ? normalizeText(query.q) : null;
    const pattern = keyword ? builder.addParam(likePattern(keyword)) : null;
    const matchesKeyword = pattern
      ? [
          "signatures.payload->>'campaignNameSnapshot'",
          "signatures.payload->>'normalizedCampaignName'",
          "signatures.payload->>'campaignId'",
          "sales_units.payload->>'displayName'",
          "signatures.payload->>'mappingReason'",
          adCampaignMappingReasonAliasSql("signatures"),
          "signatures.payload->>'reasonNote'",
          "signatures.payload->>'firstSeenDate'",
          "signatures.payload->>'lastSeenDate'",
        ].map((field) => `LOWER(COALESCE(${field}, '')) LIKE ${pattern} ESCAPE '\\'`)
      : [];
    if (keyword && HANGUL_REGEX.test(keyword)) {
      // Legacy mis-decoded text must be repaired in JS. Only read signature
      // metadata; aggregation, filtering by active upload and paging stay in SQL.
      const repaired = this.database.adCampaignSignatures.filter(row =>
        [row.campaignNameSnapshot, row.reasonNote].some(value =>
          normalizeText(repairMojibakeText(value)).includes(keyword)));
      // Add the parameter before pagination freezes the parameter list.
      if (repaired.length) matchesKeyword.push("signatures.id = ANY(" + builder.addParam(repaired.map(row => row.id)) + "::text[])");
    }
    const dateFilters = [];
    if (query.dateFrom) dateFilters.push(`AND costs.payload->>'reportDate' >= ${builder.addParam(query.dateFrom)}`);
    if (query.dateTo) dateFilters.push(`AND costs.payload->>'reportDate' <= ${builder.addParam(query.dateTo)}`);
    const page = builder.buildPaginated(
      "SELECT * FROM matches ORDER BY sort_date DESC, id ASC", pagination,
    );

    // Materialize candidate costs before joining uploads so the planner doesn't
    // probe the cost index once per (candidate, upload) pair. Include zero rows
    // in usage, latest upload and date searches before filtering the net sum.
    const sql = `
      WITH candidates AS MATERIALIZED (
        SELECT signatures.id, signatures.payload FROM ad_campaign_signatures signatures
        ${builder.whereClause()}
      ), active_uploads AS MATERIALIZED (
        SELECT id FROM ad_excel_uploads
        WHERE payload->>'storeId' = ${store}
          AND (payload->>'isActive')::boolean IS TRUE
          AND payload->>'weekdayValidationStatus' = 'PASSED'
          AND payload->>'state' = 'CONFIRMED'
      ), candidate_costs AS MATERIALIZED (
        SELECT signatures.id AS signature_id, costs.id, costs.payload->>'sourceUploadId' AS upload_id,
               costs.payload->>'reportDate' AS report_date, costs.payload->>'updatedAt' AS updated_at,
               COALESCE((costs.payload->>'totalCost')::numeric, 0) AS amount
        FROM candidates signatures
        JOIN ad_campaign_daily_costs costs ON costs.payload->>'adCampaignSignatureId' = signatures.id
        WHERE costs.payload->>'storeId' = ${store}
          ${dateFilters.join(" ")}
      ), summaries AS (
        SELECT costs.signature_id AS id, SUM(costs.amount) AS total_cost, COUNT(*)::int AS row_count,
               (ARRAY_AGG(costs.id ORDER BY costs.report_date DESC, costs.updated_at DESC))[1] AS latest_id
               ${pattern ? `, BOOL_OR(LOWER(COALESCE(costs.report_date, '')) LIKE ${pattern} ESCAPE '\\') AS date_matches` : ""}
        FROM candidate_costs costs
        JOIN active_uploads ON active_uploads.id = costs.upload_id
        GROUP BY costs.signature_id
        ${query.excludeZeroCost ? "HAVING SUM(costs.amount) <> 0" : ""}
      ), matches AS MATERIALIZED (
        SELECT summaries.*, COALESCE(NULLIF(signatures.payload->>'lastSeenDate', ''), signatures.payload->>'updatedAt') AS sort_date
        FROM summaries JOIN candidates signatures ON signatures.id = summaries.id
        ${pattern ? `LEFT JOIN canonical_sales_units sales_units ON sales_units.id = signatures.payload->>'canonicalSalesUnitId'
        WHERE summaries.date_matches OR ${matchesKeyword.join(" OR ")}` : ""}
      ), page AS (${page.text})
      SELECT counts.total_count, signatures.payload AS signature_payload, latest.payload AS latest_row_payload,
             page.total_cost, page.row_count
      FROM (SELECT COUNT(*)::int AS total_count FROM matches) counts
      LEFT JOIN page ON TRUE
      LEFT JOIN ad_campaign_signatures signatures ON signatures.id = page.id
      LEFT JOIN ad_campaign_daily_costs latest ON latest.id = page.latest_id
      ORDER BY page.sort_date DESC, page.id ASC`;
    const result = await this.getPool().query<{
      total_count: number;
      signature_payload: AdCampaignSignature | null;
      latest_row_payload: AdCampaignDailyCost | null;
      total_cost: number | string | null;
      row_count: number | null;
    }>(sql, page.params);

    return buildPaginationResult(
      result.rows.flatMap((row) => row.signature_payload ? [{
        signature: row.signature_payload,
        latestRow: row.latest_row_payload,
        totalCost: Number(row.total_cost),
        rowCount: parsePgCount(row.row_count),
      }] : []),
      parsePgCount(result.rows[0]?.total_count),
      pagination,
    );
  }

  getSnapshot(): DatabaseShape {
    if (this.scopedPostgres && !this.snapshotContext.getStore()) throw new Error("POSTGRES_SNAPSHOT_SCOPE_REQUIRED");
    return this.database;
  }

  async writeCommitted<T>(
    mutator: (draft: DatabaseShape) => T,
    // Scoped PostgreSQL callers must include every collection changed by the mutator.
    tableKeys?: ReadonlyArray<keyof DatabaseShape>,
  ): Promise<T> {
    return this.enqueueSnapshotCommit(mutator, tableKeys);
  }

  private async enqueueSnapshotCommit<T>(
    mutator: (draft: DatabaseShape) => T,
    tableKeys?: ReadonlyArray<keyof DatabaseShape>,
  ): Promise<T> {
    return this.runPostgresCommitted(async () => {
      const baseline = this.database;
      const draft = this.cloneSnapshot(baseline);
      const result = mutator(draft);
      await this.persistSnapshotToPostgres(draft, { tableKeys, deltaBaseline: baseline });
      this.database = draft;
      return result;
    });
  }

  async commitAdUploadsCommitted<T>(params: {
    storeId: string;
    reportDate: string;
    campaignIds: string[];
    build: (working: DatabaseShape) => AdUploadsCommitReplacement<T>;
  }): Promise<T> {
    return this.commitAdUploadBatchCommitted({
      scopes: [{ storeId: params.storeId, reportDate: params.reportDate, campaignIds: params.campaignIds }],
      build: params.build,
    });
  }

  /** Commit an entire multi-store/date admission atomically without cloning unrelated data. */
  async commitAdUploadBatchCommitted<T>(params: {
    scopes: Array<{ storeId: string; reportDate: string; campaignIds: string[] }>;
    build: (working: DatabaseShape) => AdUploadsCommitReplacement<T>;
  }): Promise<T> {
    const campaignsByStoreDate = new Map<string, Map<string, Set<string>>>();
    const campaignsByStore = new Map<string, Set<string>>();
    for (const scope of params.scopes) {
      const dates = campaignsByStoreDate.get(scope.storeId) ?? new Map<string, Set<string>>();
      const dateCampaigns = dates.get(scope.reportDate) ?? new Set<string>();
      const storeCampaigns = campaignsByStore.get(scope.storeId) ?? new Set<string>();
      for (const id of scope.campaignIds) {
        const normalized = id.trim();
        if (normalized) {
          dateCampaigns.add(normalized);
          storeCampaigns.add(normalized);
        }
      }
      dates.set(scope.reportDate, dateCampaigns);
      campaignsByStoreDate.set(scope.storeId, dates);
      campaignsByStore.set(scope.storeId, storeCampaigns);
    }
    if (campaignsByStoreDate.size === 0) throw new Error("AD_UPLOAD_COMMIT_EMPTY_SCOPE");
    // Every batch takes store locks in the same order, including overlapping batches.
    const storeIds = [...campaignsByStoreDate.keys()].sort();
    const scopes = storeIds.flatMap((storeId) =>
      [...campaignsByStoreDate.get(storeId)!.keys()].sort().map((reportDate) => ({ storeId, reportDate })));
    const assertWritableStore = (store: DatabaseShape["stores"][number] | undefined) => {
      if (!store) {
        throw new NotFoundException({
          success: false,
          message: "스토어를 찾을 수 없습니다.",
          errors: [{ field: "storeId", reason: "STORE_NOT_FOUND" }],
        });
      }
      if (!store.isActive) {
        throw new BadRequestException({
          success: false,
          message: "비활성화된 스토어에는 쓰기 작업을 할 수 없습니다.",
          errors: [{ field: "storeId", reason: "STORE_INACTIVE" }],
        });
      }
    };
    const build = (working: DatabaseShape) => {
      const replacement = params.build(working);
      if (
        replacement.uploads.some((row) => !campaignsByStoreDate.get(row.storeId)?.has(row.reportDate)) ||
        replacement.rows.some((row) => !campaignsByStoreDate.get(row.storeId)?.get(row.reportDate)?.has(row.campaignId.trim())) ||
        replacement.signatures.some((row) => !campaignsByStore.get(row.storeId)?.has(row.campaignId?.trim() ?? "")) ||
        replacement.auditLogs.some((row) => !row.storeId || !campaignsByStore.has(row.storeId))
      ) {
        throw new Error("AD_UPLOAD_COMMIT_SCOPE_MISMATCH");
      }
      for (const rows of [replacement.uploads, replacement.signatures, replacement.rows, replacement.auditLogs]) {
        if (new Set(rows.map((row) => row.id)).size !== rows.length || rows.some((row) => !row.id)) {
          throw new Error("AD_UPLOAD_COMMIT_INVALID_IDS");
        }
      }
      return replacement;
    };
    const mergeRows = <R extends { id: string }>(existing: R[], changed: R[]): R[] => {
      if (changed.length === 0) return existing;
      const changes = new Map(changed.map((row) => [row.id, this.cloneSnapshot(row)]));
      const merged = existing.map((row) => {
        const replacement = changes.get(row.id);
        if (!replacement) return row;
        changes.delete(row.id);
        return replacement;
      });
      for (const row of changes.values()) merged.push(row);
      return merged;
    };
    return this.runPostgresCommitted(async () => {
      const client = this.adTransaction.getStore();
      if (!client) throw new ConflictException();
      for (const storeId of storeIds) {
        const storeResult = await client.query<{ payload: DatabaseShape["stores"][number] }>(
          "SELECT payload FROM stores WHERE id = $1 AND payload->>'platformType'='NAVER_SMARTSTORE' FOR UPDATE", [storeId],
        );
        assertWritableStore(storeResult.rows[0]?.payload);
        if (storeResult.rows[0].payload.name !== this.database.stores.find(s => s.id === storeId)?.name)
          throw new ConflictException();
      }
      const busy = await client.query(`SELECT 1 FROM operations WHERE payload->>'storeId'=ANY($1::text[])
        AND payload->>'status' IN ('QUEUED','RUNNING','RETRY_WAIT') LIMIT 1`, [storeIds]);
      if (busy.rowCount) throw new ConflictException();
      const uploads: DatabaseShape["adExcelUploads"] = [];
      const rows: DatabaseShape["adCampaignDailyCosts"] = [];
      const signatures: DatabaseShape["adCampaignSignatures"] = [];
      for (const scope of scopes) {
        const uploadResult = await client.query<{ payload: DatabaseShape["adExcelUploads"][number] }>(
          "SELECT payload FROM ad_excel_uploads WHERE payload->>'storeId' = $1 AND payload->>'reportDate' = $2 FOR UPDATE",
          [scope.storeId, scope.reportDate],
        );
        uploads.push(...uploadResult.rows.map((row) => row.payload));
        const rowResult = await client.query<{ payload: DatabaseShape["adCampaignDailyCosts"][number] }>(
          "SELECT payload FROM ad_campaign_daily_costs WHERE payload->>'storeId' = $1 AND payload->>'reportDate' = $2 FOR UPDATE",
          [scope.storeId, scope.reportDate],
        );
        rows.push(...rowResult.rows.map((row) => row.payload));
      }
      for (const storeId of storeIds) {
        const signatureResult = await client.query<{ payload: DatabaseShape["adCampaignSignatures"][number] }>(
          "SELECT payload FROM ad_campaign_signatures WHERE payload->>'storeId' = $1 AND BTRIM(payload->>'campaignId') = ANY($2::text[]) FOR UPDATE",
          [storeId, [...campaignsByStore.get(storeId)!].sort()],
        );
        signatures.push(...signatureResult.rows.map((row) => row.payload));
      }
      // Only these four collections are writable. Other collections are read-only inputs to mapping.
      const working: DatabaseShape = {
        ...this.database,
        adExcelUploads: uploads.map((row) => this.cloneSnapshot(row)),
        adCampaignDailyCosts: rows.map((row) => this.cloneSnapshot(row)),
        adCampaignSignatures: signatures.map((row) => this.cloneSnapshot(row)),
        auditLogs: [],
      };
      const replacement = build(working);
      await this.upsertTableRows(client, { key: "adExcelUploads", tableName: "ad_excel_uploads" }, replacement.uploads);
      await this.upsertTableRows(client, { key: "adCampaignSignatures", tableName: "ad_campaign_signatures" }, replacement.signatures);
      await this.upsertTableRows(client, { key: "adCampaignDailyCosts", tableName: "ad_campaign_daily_costs" }, replacement.rows);
      await this.upsertTableRows(client, { key: "auditLogs", tableName: "audit_logs" }, replacement.auditLogs);
      // Refresh the locked scope as well as our changes: another process may have added,
      // edited or deleted same-day rows since this process loaded its memory snapshot.
      const isSameDate = (row: { storeId: string; reportDate: string }) =>
        campaignsByStoreDate.get(row.storeId)?.has(row.reportDate) ?? false;
      this.database.adExcelUploads = mergeRows(
        this.database.adExcelUploads.filter((row) => !isSameDate(row)),
        mergeRows(uploads, replacement.uploads),
      );
      this.database.adCampaignDailyCosts = mergeRows(
        this.database.adCampaignDailyCosts.filter((row) => !isSameDate(row)),
        mergeRows(rows, replacement.rows),
      );
      this.database.adCampaignSignatures = mergeRows(
        this.database.adCampaignSignatures.filter((row) =>
          !campaignsByStore.get(row.storeId)?.has(row.campaignId?.trim() ?? "")),
        mergeRows(signatures, replacement.signatures),
      );
      this.database.auditLogs = mergeRows(this.database.auditLogs, replacement.auditLogs);
      return replacement.result;
    });
  }

  async saveOrderManualMappingsCommitted(params: {
    storeId: string;
    signatureIds: string[];
    canonicalSalesUnitId: string;
    timestamp: string;
    requireUnmapped?: boolean;
  }): Promise<OrderManualMappingCommitResult> {
    const signatureIds = this.normalizeCommittedIdList(params.signatureIds);
    if (signatureIds.length === 0) {
      return { signatureIds, updatedOrderItemCount: 0, affectedDates: [] };
    }


    return this.runPostgresCommitted(async () => {
      const client = await this.acquirePostgresClient();
      try {
        await this.beginWrite(client);
        const signatureResult = await client.query<{ id: string; payload: OrderSourceSignature }>(
          `SELECT id, payload
           FROM order_source_signatures
           WHERE id = ANY($1::text[])
             AND payload->>'storeId' = $2
           FOR UPDATE`,
          [signatureIds, params.storeId],
        );

        if (signatureResult.rows.length !== signatureIds.length) {
          throw new Error("ORDER_MANUAL_MAPPING_TARGET_NOT_FOUND");
        }

        const itemResult = await client.query<{ id: string; payload: OrderItem }>(
          `SELECT id, payload
           FROM order_items
           WHERE payload->>'storeId' = $1
             AND payload->>'orderSourceSignatureId' = ANY($2::text[])
           FOR UPDATE`,
          [params.storeId, signatureIds],
        );

        const targetIdSet = new Set(signatureIds);
        const updatedSignatures = signatureResult.rows.map((row) => {
          const signature = this.cloneSnapshot(row.payload);
          if (!targetIdSet.has(signature.id) || signature.storeId !== params.storeId) {
            throw new Error("ORDER_MANUAL_MAPPING_SCOPE_MISMATCH");
          }
          return this.applyOrderManualMappingToSignature(signature, params);
        });
        const updatedOrderItems = itemResult.rows.map((row) => {
          const item = this.cloneSnapshot(row.payload);
          if (
            item.storeId !== params.storeId ||
            !item.orderSourceSignatureId ||
            !targetIdSet.has(item.orderSourceSignatureId)
          ) {
            throw new Error("ORDER_MANUAL_MAPPING_SCOPE_MISMATCH");
          }
          return this.applyOrderManualMappingToItem(item, params);
        });

        await this.updateTableRowsPayloads(client, "order_source_signatures", updatedSignatures);
        await this.updateTableRowsPayloads(client, "order_items", updatedOrderItems);
        await client.query("COMMIT");

        this.upsertOrderManualMappingRowsInSnapshot(this.database, {
          signatures: updatedSignatures,
          orderItems: updatedOrderItems,
        });

        return {
          signatureIds,
          updatedOrderItemCount: updatedOrderItems.length,
          affectedDates: this.collectAffectedPaymentDates(updatedOrderItems),
        };
      } catch (error) {
        await this.rollbackPostgresTransaction(client, error);
        throw error;
      } finally {
        client.release();
      }
    });
  }

  async saveAdCampaignMappingsCommitted(params: {
    storeId: string;
    targetIds: string[];
    action: AdCampaignMappingCommitAction;
  }): Promise<AdCampaignMappingCommitResult> {
    const targetIds = this.normalizeCommittedIdList(params.targetIds);
    if (targetIds.length === 0) {
      return { signatureIds: [], updatedAdCampaignDailyCostCount: 0, affectedDates: [] };
    }


    return this.runPostgresCommitted(async () => {
      const client = await this.acquirePostgresClient();
      try {
        await this.beginWrite(client);

        const targetSignatureResult = await client.query<{ id: string; payload: AdCampaignSignature }>(
          `SELECT id, payload
           FROM ad_campaign_signatures
           WHERE id = ANY($1::text[])
             AND payload->>'storeId' = $2
           FOR UPDATE`,
          [targetIds, params.storeId],
        );
        const targetRowResult = await client.query<{ id: string; payload: AdCampaignDailyCost }>(
          `SELECT id, payload
           FROM ad_campaign_daily_costs
           WHERE id = ANY($1::text[])
             AND payload->>'storeId' = $2
           FOR UPDATE`,
          [targetIds, params.storeId],
        );

        const foundTargetIds = new Set([
          ...targetSignatureResult.rows.map((row) => row.id),
          ...targetRowResult.rows.map((row) => row.id),
        ]);
        if (targetIds.some((id) => !foundTargetIds.has(id))) {
          throw new Error("AD_CAMPAIGN_MAPPING_TARGET_NOT_FOUND");
        }

        const working = this.createAdCampaignMappingWorkingSnapshot({
          storeId: params.storeId,
          signatures: targetSignatureResult.rows.map((row) => this.cloneSnapshot(row.payload)),
          rows: targetRowResult.rows.map((row) => this.cloneSnapshot(row.payload)),
        });
        const initiallyUnlinkedTargetRowIds = new Set(
          targetRowResult.rows
            .filter((row) => !row.payload.adCampaignSignatureId)
            .map((row) => row.id),
        );
        const materializedSignatureIds = this.materializeAdCampaignSignatureIdsInSnapshot(
          working,
          params.storeId,
          targetIds,
        );
        const materializedSignatureIdByInitiallyUnlinkedRowId = this.collectAdCampaignRowSignatureIds(
          working,
          initiallyUnlinkedTargetRowIds,
        );
        const lockedSignatureIds = new Set(targetSignatureResult.rows.map((row) => row.id));
        const unlockedMaterializedSignatureIds = Array.from(materializedSignatureIds).filter(
          (signatureId) => !lockedSignatureIds.has(signatureId),
        );
        const existingMaterializedSignatureIds = new Set(targetSignatureResult.rows.map((row) => row.id));
        if (unlockedMaterializedSignatureIds.length > 0) {
          const materializedSignatureResult = await client.query<{ id: string; payload: AdCampaignSignature }>(
            `SELECT id, payload
             FROM ad_campaign_signatures
             WHERE id = ANY($1::text[])
               AND payload->>'storeId' = $2
            FOR UPDATE`,
            [unlockedMaterializedSignatureIds, params.storeId],
          );
          materializedSignatureResult.rows.forEach((row) => existingMaterializedSignatureIds.add(row.id));
          this.replaceAdCampaignSignaturesInWorkingSnapshot(
            working,
            materializedSignatureResult.rows.map((row) => this.cloneSnapshot(row.payload)),
          );
        }
        const signatureIds = Array.from(materializedSignatureIds);

        const relatedRowResult = await client.query<{ id: string; payload: AdCampaignDailyCost }>(
          `SELECT id, payload
           FROM ad_campaign_daily_costs
           WHERE payload->>'storeId' = $1
             AND (
               payload->>'adCampaignSignatureId' = ANY($2::text[])
               OR id = ANY($3::text[])
             )
           FOR UPDATE`,
          [params.storeId, signatureIds, targetIds],
        );
        this.replaceAdCampaignRowsInWorkingSnapshot(
          working,
          relatedRowResult.rows.map((row) => this.cloneSnapshot(row.payload)),
        );
        this.reapplyAdCampaignMaterializationSideEffects(working, {
          storeId: params.storeId,
          materializedSignatureIdByRowId: materializedSignatureIdByInitiallyUnlinkedRowId,
          signatureIds: existingMaterializedSignatureIds,
        });
        this.materializeAdCampaignSignatureIdsInSnapshot(working, params.storeId, targetIds);

        const commitResult = this.applyAdCampaignMappingsToSnapshot(working, {
          ...params,
          targetIds,
        });
        const touchedCanonicalSalesUnits = this.collectNewCanonicalSalesUnits(working);
        const updatedSignatures = working.adCampaignSignatures.filter((signature) =>
          commitResult.signatureIds.includes(signature.id),
        );
        const updatedRows = working.adCampaignDailyCosts.filter(
          (row) => row.adCampaignSignatureId && commitResult.signatureIds.includes(row.adCampaignSignatureId),
        );

        await this.upsertTableRows(
          client,
          { key: "adCampaignSignatures", tableName: "ad_campaign_signatures" },
          updatedSignatures,
        );
        await this.updateTableRowsPayloads(client, "ad_campaign_daily_costs", updatedRows);
        if (touchedCanonicalSalesUnits.length > 0) {
          await this.upsertTableRows(
            client,
            { key: "canonicalSalesUnits", tableName: "canonical_sales_units" },
            touchedCanonicalSalesUnits,
          );
        }
        await client.query("COMMIT");

        this.upsertAdCampaignMappingRowsInSnapshot(this.database, {
          signatures: updatedSignatures,
          adCampaignDailyCosts: updatedRows,
          canonicalSalesUnits: touchedCanonicalSalesUnits,
        });

        return commitResult;
      } catch (error) {
        await this.rollbackPostgresTransaction(client, error);
        throw error;
      } finally {
        client.release();
      }
    });
  }

  async replaceDailyProfitSummariesCommitted<T>(params: {
    storeId: string;
    dates: string[];
    buildReplacement: (database: DatabaseShape, days?: string[]) => DailyProfitSummaryReplacementResult<T>;
    combineResults?: (parts: T[]) => T;
  }): Promise<T | null> {
    const dates = this.normalizeCommittedDateList(params.dates);
    if (dates.length === 0) {
      return null;
    }


    return this.runPostgresCommitted(async () => {
      // Upload/mapping callers may only have a small admission snapshot. Always
      // calculate from committed rows for these dates, never from unloaded arrays.
      const outer = this.tabletTransaction.getStore() ?? this.adTransaction.getStore();
      const client = outer ?? await this.acquirePostgresClient();
      try {
        if (!outer) await this.beginWrite(client, true);
        const size = this.scopedPostgres && params.combineResults ? 7 : dates.length;
        const parts: DailyProfitSummaryReplacementResult<T>[] = [];
        for (let i = 0; i < dates.length; i += size) {
          const days = dates.slice(i, i + size);
          const inputs = this.scopedPostgres
            ? this.normalizeSnapshot(await this.readScopedSnapshot({
                tables: PROFIT_TABLES.filter(key => key !== "dailyStoreSummaries" && key !== "dailySalesUnitProfits"),
                storeId: params.storeId, dates: days,
              }, client), false)
            : this.database;
          parts.push(this.buildDailyProfitSummaryReplacement(inputs, {
            storeId: params.storeId, dates: days, buildReplacement: db => params.buildReplacement(db, days),
          }));
        }
        const replacement = {
          dailySalesUnitProfits: parts.flatMap(part => part.dailySalesUnitProfits),
          dailyStoreSummaries: parts.flatMap(part => part.dailyStoreSummaries),
          result: params.combineResults ? params.combineResults(parts.map(part => part.result)) : parts[0].result,
        };
        await this.deleteDailyProfitSummaryRowsFromPostgres(client, params.storeId, dates);
        await this.upsertTableRows(
          client,
          { key: "dailySalesUnitProfits", tableName: "daily_sales_unit_profits" },
          replacement.dailySalesUnitProfits,
        );
        await this.upsertTableRows(
          client,
          { key: "dailyStoreSummaries", tableName: "daily_store_summaries" },
          replacement.dailyStoreSummaries,
        );
        if (!outer) await client.query("COMMIT");
        this.replaceDailyProfitSummaryRowsInSnapshot(this.database, {
          storeId: params.storeId,
          dates,
          dailySalesUnitProfits: replacement.dailySalesUnitProfits,
          dailyStoreSummaries: replacement.dailyStoreSummaries,
        });
        return replacement.result;
      } catch (error) {
        if (!outer) await this.rollbackPostgresTransaction(client, error);
        throw error;
      } finally {
        if (!outer) client.release();
      }
    });
  }

  async removeDailyProfitSummariesCommitted(params: { storeId: string; dates: string[] }): Promise<void> {
    const dates = this.normalizeCommittedDateList(params.dates);
    if (dates.length === 0) {
      return;
    }


    await this.runPostgresCommitted(async () => {
      const client = await this.acquirePostgresClient();
      try {
        await this.beginWrite(client);
        await this.deleteDailyProfitSummaryRowsFromPostgres(client, params.storeId, dates);
        await client.query("COMMIT");
        this.removeDailyProfitSummaryRowsFromSnapshot(this.database, params.storeId, dates);
      } catch (error) {
        await this.rollbackPostgresTransaction(client, error);
        throw error;
      } finally {
        client.release();
      }
    });
  }

  private async runPostgresCommitted<T>(operationFactory: () => Promise<T>): Promise<T> {
    this.pendingWriteCount += 1;

    const operation = this.persistenceQueue
      .catch(() => undefined)
      .then(async () => {
        try {
          const result = await operationFactory();
          this.lastPersistenceError = null;
          return result;
        } catch (error) {
          if (!(error instanceof ConflictException)) this.recordPersistenceError(error);
          throw error;
        }
      });

    this.persistenceQueue = operation
      .then(() => undefined, () => undefined)
      .finally(() => {
        this.pendingWriteCount -= 1;
      });

    return operation;
  }

  private async updateOperationRecord(
    operationId: string,
    leaseOwner: string,
    mutator: (operation: OperationRecord) => OperationRecord | null,
  ): Promise<OperationRecord | null> {

    return this.runPostgresCommitted(async () => {
      const client = await this.acquirePostgresClient();
      try {
        await this.beginWrite(client);
        const result = await client.query<{ payload: OperationRecord }>(
          "SELECT payload FROM operations WHERE id = $1 FOR UPDATE",
          [operationId],
        );
        const row = result.rows[0];
        if (!row) {
          await client.query("COMMIT");
          return null;
        }

        const current = this.normalizeOperationRecord(row.payload);
        if (current.leaseOwner !== leaseOwner || current.status !== "RUNNING" || !current.leaseExpiresAt || current.leaseExpiresAt <= new Date().toISOString()) {
          await client.query("COMMIT");
          return null;
        }

        const next = mutator(current);
        if (!next) {
          await client.query("COMMIT");
          return null;
        }

        await this.updateOperationPayload(client, next);
        await client.query("COMMIT");
        this.upsertOperationInMemory(next);
        return this.cloneSnapshot(next);
      } catch (error) {
        await this.rollbackPostgresTransaction(client, error);
        throw error;
      } finally {
        client.release();
      }
    });
  }

  private cloneSnapshot<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
  }

  private isOperationLeaseExpired(operation: OperationRecord, nowAt: string): boolean {
    return !operation.leaseExpiresAt || operation.leaseExpiresAt <= nowAt;
  }

  private prepareLeasedOperation(
    operation: OperationRecord,
    leaseOwner: string,
    leaseDurationMs: number,
    nowAt: string,
  ): OperationRecord {
    const nowMs = Date.parse(nowAt);
    return {
      ...this.normalizeOperationRecord(operation),
      status: "RUNNING",
      attemptCount: Math.max(0, operation.attemptCount ?? 0) + 1,
      errorMessage: null,
      heartbeatAt: nowAt,
      leaseOwner,
      leaseExpiresAt: new Date(nowMs + leaseDurationMs).toISOString(),
      lockedAt: nowAt,
      runAfter: null,
      startedAt: operation.startedAt ?? nowAt,
      finishedAt: null,
    };
  }

  private recoverExpiredOperationLease(
    operation: OperationRecord,
    nowAt: string,
  ): OperationRecord {
    const current = this.normalizeOperationRecord(operation);
    if (current.status !== "RUNNING" || !this.isOperationLeaseExpired(current, nowAt)) {
      return operation;
    }

    if (current.attemptCount >= current.maxAttempts) {
      return {
        ...current,
        status: "FAILED",
        errorMessage: current.errorMessage ?? "OPERATION_LEASE_EXPIRED",
        runAfter: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        finishedAt: nowAt,
      };
    }

    return {
      ...current,
      status: "QUEUED",
      errorMessage: "OPERATION_LEASE_EXPIRED",
      runAfter: nowAt,
      leaseOwner: null,
      leaseExpiresAt: null,
      finishedAt: null,
    };
  }

  private async updateOperationPayload(client: Pool | PoolClient, operation: OperationRecord) {
    await client.query(
      `UPDATE operations
       SET payload = $2::jsonb,
           payload_hash = $3,
           updated_at = NOW()
       WHERE id = $1`,
      [operation.id, JSON.stringify(operation), hashPayload(operation)],
    );
  }

  private upsertOperationInMemory(operation: OperationRecord) {
    if (this.scopedPostgres && !this.snapshotContext.getStore()) return;
    const normalized = this.normalizeOperationRecord(operation);
    const index = this.database.operations.findIndex((item) => item.id === normalized.id);
    if (index === -1) {
      this.database.operations.push(this.cloneSnapshot(normalized));
      return;
    }
    this.database.operations[index] = this.cloneSnapshot(normalized);
  }

  private normalizeCommittedIdList(ids: string[]): string[] {
    return Array.from(new Set(ids.filter(Boolean)));
  }

  private applyOrderManualMappingToSignature(
    signature: OrderSourceSignature,
    params: { canonicalSalesUnitId: string; timestamp: string; requireUnmapped?: boolean },
  ): OrderSourceSignature {
    if (params.requireUnmapped && signature.canonicalSalesUnitId) {
      if (signature.canonicalSalesUnitId !== params.canonicalSalesUnitId) {
        throw new ConflictException("다른 판매 구성에 연결된 주문 조합입니다. 상품 상태를 새로고침해 주세요.");
      }
      if (signature.confirmedAt) return signature;
    }
    signature.canonicalSalesUnitId = params.canonicalSalesUnitId;
    signature.mappingStatus = "MAPPED";
    signature.confirmedAt = params.timestamp;
    signature.updatedAt = params.timestamp;
    return signature;
  }

  private applyOrderManualMappingToItem(
    item: OrderItem,
    params: { canonicalSalesUnitId: string; timestamp: string },
  ): OrderItem {
    item.canonicalSalesUnitId = params.canonicalSalesUnitId;
    item.updatedAt = params.timestamp;
    return stripOrderItemRepeatedTextFields(item);
  }

  private collectAffectedPaymentDates(orderItems: OrderItem[]): string[] {
    return Array.from(new Set(orderItems.map((item) => item.paymentDate).filter((date): date is string => Boolean(date))))
      .sort((left, right) => left.localeCompare(right));
  }

  private upsertOrderManualMappingRowsInSnapshot(
    snapshot: DatabaseShape,
    params: {
      signatures: OrderSourceSignature[];
      orderItems: OrderItem[];
    },
  ): void {
    params.signatures.forEach((signature) => {
      const index = snapshot.orderSourceSignatures.findIndex((item) => item.id === signature.id);
      if (index === -1) {
        snapshot.orderSourceSignatures.push(this.cloneSnapshot(signature));
        return;
      }
      Object.assign(snapshot.orderSourceSignatures[index], this.cloneSnapshot(signature));
    });

    params.orderItems.forEach((orderItem) => {
      const index = snapshot.orderItems.findIndex((item) => item.id === orderItem.id);
      if (index === -1) {
        snapshot.orderItems.push(this.cloneSnapshot(orderItem));
        return;
      }
      snapshot.orderItems[index] = this.cloneSnapshot(orderItem);
    });
  }

  private applyAdCampaignMappingsToSnapshot(
    snapshot: DatabaseShape,
    params: {
      storeId: string;
      targetIds: string[];
      action: AdCampaignMappingCommitAction;
    },
  ): AdCampaignMappingCommitResult {
    const signatureIds = this.materializeAdCampaignSignatureIdsInSnapshot(
      snapshot,
      params.storeId,
      params.targetIds,
    );
    const targetSignatureIdSet = new Set(signatureIds);

    const action = params.action;
    if (action.type === "MANUAL_MAPPED" && action.requireUnmapped) {
      const wasAssigned = (item: AdCampaignSignature | AdCampaignDailyCost) =>
        item.mappingReason === "INTENTIONALLY_UNMAPPED" ||
        Boolean(item.canonicalSalesUnitId && item.canonicalSalesUnitId !== action.canonicalSalesUnitId);
      const assignedSignature = snapshot.adCampaignSignatures.some((signature) =>
        signature.storeId === params.storeId && targetSignatureIdSet.has(signature.id) && wasAssigned(signature));
      const assignedRow = snapshot.adCampaignDailyCosts.some((row) =>
        row.storeId === params.storeId && row.adCampaignSignatureId && targetSignatureIdSet.has(row.adCampaignSignatureId) &&
        wasAssigned(row));
      if (assignedSignature || assignedRow) {
        throw new ConflictException("연결 상태가 바뀐 캠페인이 있습니다. 상품 상태를 새로고침해 주세요.");
      }
    }
    if (action.type === "RECALCULATE") {
      recalculateAdCampaignSignaturesForStore(snapshot, params.storeId, {
        signatureIds: targetSignatureIdSet,
        applyToRows: true,
      });
    } else {
      snapshot.adCampaignSignatures.forEach((signature) => {
        if (!targetSignatureIdSet.has(signature.id)) {
          return;
        }

        if (action.type === "MANUAL_MAPPED") {
          if (action.requireUnmapped && signature.mappingReason === "MANUAL_MAPPED" &&
            signature.canonicalSalesUnitId === action.canonicalSalesUnitId && signature.confirmedAt) return;
          signature.canonicalSalesUnitId = action.canonicalSalesUnitId;
          signature.mappingReason = "MANUAL_MAPPED";
          signature.reasonNote = null;
        } else {
          signature.canonicalSalesUnitId = null;
          signature.mappingReason = "INTENTIONALLY_UNMAPPED";
          signature.reasonNote = action.reasonNote;
        }
        signature.matchedRuleCount = 0;
        signature.reasonNoteInherited = false;
        signature.confirmedAt = action.timestamp;
        signature.updatedAt = action.timestamp;
      });
      applyAdCampaignSignatureToRows(snapshot, {
        storeId: params.storeId,
        signatureIds: targetSignatureIdSet,
      });
    }

    const updatedRows = snapshot.adCampaignDailyCosts.filter(
      (row) => row.storeId === params.storeId && row.adCampaignSignatureId && targetSignatureIdSet.has(row.adCampaignSignatureId),
    );

    return {
      signatureIds: Array.from(targetSignatureIdSet),
      updatedAdCampaignDailyCostCount: updatedRows.length,
      affectedDates: this.collectAffectedAdReportDates(updatedRows),
    };
  }

  private materializeAdCampaignSignatureIdsInSnapshot(
    snapshot: DatabaseShape,
    storeId: string,
    ids: string[],
  ): Set<string> {
    const directSignatureIds = new Set(
      ids.filter((id) =>
        snapshot.adCampaignSignatures.some((signature) => signature.id === id && signature.storeId === storeId),
      ),
    );
    const rowIds = ids.filter((id) =>
      snapshot.adCampaignDailyCosts.some((row) => row.id === id && row.storeId === storeId),
    );
    const materializedFromRows = ensureAdCampaignSignaturesForStore(snapshot, storeId, rowIds);

    snapshot.adCampaignDailyCosts.forEach((row) => {
      if (row.storeId === storeId && rowIds.includes(row.id) && row.adCampaignSignatureId) {
        materializedFromRows.add(row.adCampaignSignatureId);
      }
    });

    return new Set([...directSignatureIds, ...materializedFromRows]);
  }

  private createAdCampaignMappingWorkingSnapshot(params: {
    storeId: string;
    signatures: AdCampaignSignature[];
    rows: AdCampaignDailyCost[];
  }): DatabaseShape {
    const snapshot = createEmptyDatabase();
    snapshot.stores = this.database.stores
      .filter((store) => store.id === params.storeId)
      .map((store) => this.cloneSnapshot(store));
    snapshot.canonicalSalesUnits = this.database.canonicalSalesUnits
      .filter((salesUnit) => salesUnit.storeId === params.storeId)
      .map((salesUnit) => this.cloneSnapshot(salesUnit));
    snapshot.campaignMappings = this.database.campaignMappings
      .filter((mapping) => mapping.storeId === params.storeId)
      .map((mapping) => this.cloneSnapshot(mapping));

    const signatureById = new Map<string, AdCampaignSignature>();
    params.signatures.forEach((signature) => signatureById.set(signature.id, this.cloneSnapshot(signature)));
    const rowSignatureIds = new Set(
      params.rows.map((row) => row.adCampaignSignatureId).filter((id): id is string => Boolean(id)),
    );
    const rowSignatureKeys = new Set(params.rows.map((row) => this.getAdCampaignRowSignatureKey(row)));
    this.database.adCampaignSignatures.forEach((signature) => {
      if (
        signature.storeId === params.storeId &&
        (rowSignatureIds.has(signature.id) || rowSignatureKeys.has(this.getAdCampaignSignatureKey(signature)))
      ) {
        signatureById.set(signature.id, this.cloneSnapshot(signature));
      }
    });

    snapshot.adCampaignSignatures = Array.from(signatureById.values());
    snapshot.adCampaignDailyCosts = params.rows.map((row) => this.cloneSnapshot(row));
    return snapshot;
  }

  private replaceAdCampaignRowsInWorkingSnapshot(
    snapshot: DatabaseShape,
    rows: AdCampaignDailyCost[],
  ): void {
    const materializedSignatureIdsByRowId = new Map(
      snapshot.adCampaignDailyCosts
        .filter((row) => row.adCampaignSignatureId)
        .map((row) => [row.id, row.adCampaignSignatureId!]),
    );

    snapshot.adCampaignDailyCosts = rows.map((row) => {
      const next = this.cloneSnapshot(row);
      next.adCampaignSignatureId = next.adCampaignSignatureId ?? materializedSignatureIdsByRowId.get(next.id) ?? null;
      return next;
    });
  }

  private replaceAdCampaignSignaturesInWorkingSnapshot(
    snapshot: DatabaseShape,
    signatures: AdCampaignSignature[],
  ): void {
    signatures.forEach((signature) => {
      const index = snapshot.adCampaignSignatures.findIndex((item) => item.id === signature.id);
      if (index === -1) {
        snapshot.adCampaignSignatures.push(this.cloneSnapshot(signature));
        return;
      }
      snapshot.adCampaignSignatures[index] = this.cloneSnapshot(signature);
    });
  }

  private collectAdCampaignRowSignatureIds(
    snapshot: DatabaseShape,
    rowIds: Set<string>,
  ): Map<string, string> {
    const signatureIdsByRowId = new Map<string, string>();
    snapshot.adCampaignDailyCosts.forEach((row) => {
      if (rowIds.has(row.id) && row.adCampaignSignatureId) {
        signatureIdsByRowId.set(row.id, row.adCampaignSignatureId);
      }
    });
    return signatureIdsByRowId;
  }

  private reapplyAdCampaignMaterializationSideEffects(
    snapshot: DatabaseShape,
    params: {
      storeId: string;
      materializedSignatureIdByRowId: Map<string, string>;
      signatureIds: Set<string>;
    },
  ): void {
    const rowIdsToRematerialize = Array.from(params.materializedSignatureIdByRowId.entries())
      .filter(([, signatureId]) => params.signatureIds.has(signatureId))
      .map(([rowId]) => rowId);
    if (rowIdsToRematerialize.length === 0) {
      return;
    }

    const rowIdSet = new Set(rowIdsToRematerialize);
    snapshot.adCampaignDailyCosts.forEach((row) => {
      if (row.storeId === params.storeId && rowIdSet.has(row.id)) {
        row.adCampaignSignatureId = null;
      }
    });
    ensureAdCampaignSignaturesForStore(snapshot, params.storeId, rowIdSet);
  }

  private collectNewCanonicalSalesUnits(snapshot: DatabaseShape): CanonicalSalesUnit[] {
    const existingIds = new Set(this.database.canonicalSalesUnits.map((salesUnit) => salesUnit.id));
    return snapshot.canonicalSalesUnits
      .filter((salesUnit) => !existingIds.has(salesUnit.id))
      .map((salesUnit) => this.cloneSnapshot(salesUnit));
  }

  private collectAffectedAdReportDates(rows: AdCampaignDailyCost[]): string[] {
    return Array.from(new Set(rows.map((row) => row.reportDate).filter(Boolean))).sort((left, right) =>
      left.localeCompare(right),
    );
  }

  private upsertAdCampaignMappingRowsInSnapshot(
    snapshot: DatabaseShape,
    params: {
      signatures: AdCampaignSignature[];
      adCampaignDailyCosts: AdCampaignDailyCost[];
      canonicalSalesUnits: CanonicalSalesUnit[];
    },
  ): void {
    params.canonicalSalesUnits.forEach((salesUnit) => {
      const index = snapshot.canonicalSalesUnits.findIndex((item) => item.id === salesUnit.id);
      if (index === -1) {
        snapshot.canonicalSalesUnits.push(this.cloneSnapshot(salesUnit));
        return;
      }
      Object.assign(snapshot.canonicalSalesUnits[index], this.cloneSnapshot(salesUnit));
    });

    params.signatures.forEach((signature) => {
      const index = snapshot.adCampaignSignatures.findIndex((item) => item.id === signature.id);
      if (index === -1) {
        snapshot.adCampaignSignatures.push(this.cloneSnapshot(signature));
        return;
      }
      Object.assign(snapshot.adCampaignSignatures[index], this.cloneSnapshot(signature));
    });

    params.adCampaignDailyCosts.forEach((row) => {
      const index = snapshot.adCampaignDailyCosts.findIndex((item) => item.id === row.id);
      if (index === -1) {
        snapshot.adCampaignDailyCosts.push(this.cloneSnapshot(row));
        return;
      }
      Object.assign(snapshot.adCampaignDailyCosts[index], this.cloneSnapshot(row));
    });
  }

  private normalizeCommittedDateList(dates: string[]): string[] {
    return Array.from(new Set(dates.filter(Boolean))).sort((left, right) => left.localeCompare(right));
  }

  private assertDailyProfitSummaryScope(
    storeId: string,
    dates: string[],
    dailySalesUnitProfits: StoredDailySalesUnitProfit[],
    dailyStoreSummaries: StoredDailyStoreSummary[],
  ): void {
    const dateSet = new Set(dates);
    const isOutOfScopeSalesUnitRow = dailySalesUnitProfits.some(
      (row) => row.storeId !== storeId || !dateSet.has(row.date),
    );
    const isOutOfScopeStoreSummaryRow = dailyStoreSummaries.some(
      (row) => row.storeId !== storeId || !dateSet.has(row.date),
    );
    if (isOutOfScopeSalesUnitRow || isOutOfScopeStoreSummaryRow) {
      throw new Error("DAILY_PROFIT_SUMMARY_SCOPE_MISMATCH");
    }
  }

  private buildDailyProfitSummaryReplacement<T>(
    snapshot: DatabaseShape,
    params: {
      storeId: string;
      dates: string[];
      buildReplacement: (database: DatabaseShape) => DailyProfitSummaryReplacementResult<T>;
    },
  ): DailyProfitSummaryReplacementResult<T> {
    const replacement = params.buildReplacement(snapshot);
    this.assertDailyProfitSummaryScope(
      params.storeId,
      params.dates,
      replacement.dailySalesUnitProfits,
      replacement.dailyStoreSummaries,
    );
    return replacement;
  }

  private async deleteDailyProfitSummaryRowsFromPostgres(
    client: PoolClient,
    storeId: string,
    dates: string[],
  ): Promise<void> {
    await client.query(
      `DELETE FROM daily_sales_unit_profits
       WHERE payload->>'storeId' = $1
         AND payload->>'date' = ANY($2::text[])`,
      [storeId, dates],
    );
    await client.query(
      `DELETE FROM daily_store_summaries
       WHERE payload->>'storeId' = $1
         AND payload->>'date' = ANY($2::text[])`,
      [storeId, dates],
    );
  }

  private replaceDailyProfitSummaryRowsInSnapshot(
    snapshot: DatabaseShape,
    params: {
      storeId: string;
      dates: string[];
      dailySalesUnitProfits: StoredDailySalesUnitProfit[];
      dailyStoreSummaries: StoredDailyStoreSummary[];
    },
  ): void {
    this.removeDailyProfitSummaryRowsFromSnapshot(snapshot, params.storeId, params.dates);
    snapshot.dailySalesUnitProfits.push(...this.cloneSnapshot(params.dailySalesUnitProfits));
    snapshot.dailyStoreSummaries.push(...this.cloneSnapshot(params.dailyStoreSummaries));
  }

  private removeDailyProfitSummaryRowsFromSnapshot(
    snapshot: DatabaseShape,
    storeId: string,
    dates: string[],
  ): void {
    const dateSet = new Set(dates);
    snapshot.dailySalesUnitProfits = snapshot.dailySalesUnitProfits.filter(
      (row) => row.storeId !== storeId || !dateSet.has(row.date),
    );
    snapshot.dailyStoreSummaries = snapshot.dailyStoreSummaries.filter(
      (row) => row.storeId !== storeId || !dateSet.has(row.date),
    );
  }

  private normalizeOperationRecord(operation: OperationRecord | Partial<OperationRecord>): OperationRecord {
    const source = isRecord(operation) ? operation : {};
    const createdAt = typeof source.createdAt === "string" ? source.createdAt : new Date().toISOString();
    const status = this.normalizeOperationStatus(source.status);
    const maxAttempts =
      typeof source.maxAttempts === "number" && Number.isInteger(source.maxAttempts) && source.maxAttempts > 0
        ? source.maxAttempts
        : DEFAULT_OPERATION_MAX_ATTEMPTS;

    return {
      id: typeof source.id === "string" ? source.id : hashPayload({ source, createdAt }).slice(0, 32),
      storeId: typeof source.storeId === "string" ? source.storeId : "",
      operationType: this.normalizeOperationType(source.operationType),
      status,
      retryOfOperationId: typeof source.retryOfOperationId === "string" ? source.retryOfOperationId : null,
      requestedBy: typeof source.requestedBy === "string" ? source.requestedBy : null,
      requestJson: isRecord(source.requestJson) ? source.requestJson : null,
      resultJson: isRecord(source.resultJson) ? source.resultJson : null,
      errorMessage: typeof source.errorMessage === "string" ? source.errorMessage : null,
      cutoffAt: typeof source.cutoffAt === "string" ? source.cutoffAt : createdAt,
      createdAt,
      startedAt: typeof source.startedAt === "string" ? source.startedAt : null,
      finishedAt: typeof source.finishedAt === "string" ? source.finishedAt : null,
      attemptCount:
        typeof source.attemptCount === "number" && Number.isInteger(source.attemptCount) && source.attemptCount >= 0
          ? source.attemptCount
          : 0,
      maxAttempts,
      runAfter: typeof source.runAfter === "string" ? source.runAfter : null,
      heartbeatAt: typeof source.heartbeatAt === "string" ? source.heartbeatAt : null,
      leaseOwner: typeof source.leaseOwner === "string" ? source.leaseOwner : null,
      leaseExpiresAt: typeof source.leaseExpiresAt === "string" ? source.leaseExpiresAt : null,
      lockedAt: typeof source.lockedAt === "string" ? source.lockedAt : null,
      progressJson: isRecord(source.progressJson) ? source.progressJson : null,
    };
  }

  private normalizeOperationStatus(status: unknown): OperationStatus {
    return status === "RUNNING" || status === "SUCCEEDED" || status === "FAILED" ? status : "QUEUED";
  }

  private normalizeOperationType(operationType: unknown): OperationType {
    return operationType === "AD_UPLOAD_CONFIRM" ||
      operationType === "RECALCULATE_ORDER_MAPPING" ||
      operationType === "RECALCULATE_AD_MAPPING"
      ? operationType
      : "ORDER_SYNC";
  }

  private normalizeSnapshot(snapshot: DatabaseShape, _repairHistory = false): DatabaseShape {
    const normalized = {
      ...createEmptyDatabase(),
      ...this.cloneSnapshot(snapshot),
    };

    for (const table of STORAGE_TABLES) {
      if (!Array.isArray(normalized[table.key])) {
        (normalized[table.key] as unknown[]) = [];
      }
    }

    normalized.dailyFakePurchases = Array.isArray(normalized.dailyFakePurchases)
      ? normalized.dailyFakePurchases
      : [];
    normalized.dailySalesUnitProfits = Array.isArray(normalized.dailySalesUnitProfits)
      ? normalized.dailySalesUnitProfits
      : [];
    normalized.dailyStoreSummaries = Array.isArray(normalized.dailyStoreSummaries)
      ? normalized.dailyStoreSummaries
      : [];
    normalized.adCampaignSignatures = Array.isArray(normalized.adCampaignSignatures)
      ? normalized.adCampaignSignatures
      : [];

    // 스토어 deliveryUnitCost 기본값 보정 (마이그레이션)
    normalized.stores = normalized.stores.map((store) => ({
      ...store,
      deliveryUnitCost:
        typeof store.deliveryUnitCost === "number" && store.deliveryUnitCost >= 0
          ? store.deliveryUnitCost
          : DEFAULT_DELIVERY_UNIT_COST,
    }));

    normalized.canonicalSalesUnits = normalized.canonicalSalesUnits.map((item) =>
      migrateCanonicalSalesUnit(item as never),
    );
    normalized.orderSourceSignatures = normalized.orderSourceSignatures.map((item) => ({
      ...item,
      mappingStatus: getSignatureMappingStatus(item),
      usageCount: typeof item.usageCount === "number" ? item.usageCount : 0,
      firstSeenAt: item.firstSeenAt ?? item.createdAt ?? null,
      lastSeenAt: item.lastSeenAt ?? item.updatedAt ?? null,
      sampleExternalProductId: item.sampleExternalProductId ?? null,
      sampleOptionCode: item.sampleOptionCode ?? null,
      sampleOptionManageCode: item.sampleOptionManageCode ?? null,
      lastAutoMappedAt: item.lastAutoMappedAt ?? null,
      mappingRuleHash: item.mappingRuleHash ?? null,
    }));
    normalized.operations = normalized.operations.map((operation) => this.normalizeOperationRecord(operation));

    return normalized;
  }

  private getAdCampaignSignatureKey(signature: Pick<AdCampaignSignature, "storeId" | "channel" | "campaignId" | "normalizedCampaignName">): string {
    return [
      signature.storeId,
      signature.channel,
      signature.campaignId?.trim() ? `id:${signature.campaignId.trim()}` : `name:${signature.normalizedCampaignName}`,
    ].join("|");
  }

  private getAdCampaignRowSignatureKey(row: Pick<DatabaseShape["adCampaignDailyCosts"][number], "storeId" | "campaignId" | "normalizedCampaignName">): string {
    return [
      row.storeId,
      "NAVER_DA",
      row.campaignId?.trim() ? `id:${row.campaignId.trim()}` : `name:${row.normalizedCampaignName}`,
    ].join("|");
  }

  private recordPersistenceError(_error: unknown): void {
    this.lastPersistenceError = {
      message: "SMARTSTORE_COMMIT_FAILED",
      occurredAt: new Date().toISOString(),
    };
  }

  private async rollbackPostgresTransaction(client: PoolClient, error: unknown): Promise<void> {
    // pg reports a read timeout before it receives the server's reply. Discard
    // that connection so neither ROLLBACK nor the next writer waits behind it.
    if (error instanceof Error && error.message === "Query read timeout") {
      client.release(true);
      return;
    }
    try {
      await client.query("ROLLBACK");
    } catch {
      client.release(true);
    }
  }

  private async acquirePostgresClient(): Promise<PoolClient> {
    const client = await this.getPool().connect();
    if (typeof client.on !== "function") {
      return client;
    }

    let hasConnectionError = false;
    const handleClientError = () => {
      hasConnectionError = true;
      this.lastPersistenceError = { message: "CONNECTION_LOST", occurredAt: new Date().toISOString() };
    };
    const releaseClient = client.release.bind(client);
    let released = false;

    client.on("error", handleClientError);
    client.release = ((error?: Error | boolean) => {
      if (released) {
        return;
      }

      released = true;
      client.off?.("error", handleClientError);
      releaseClient(error ?? (hasConnectionError ? true : undefined));
    }) as PoolClient["release"];

    return client;
  }

  private async persistMappingGroups(client: PoolClient, table: StorageTable,
    members: Map<string, string[]>, before: OrderItem[], after: OrderItem[]) {
    const original = new Map(before.map(row => [row.id, row]));
    if (before.length !== after.length) throw new Error("MAPPING_SCOPE_CANNOT_INSERT_OR_DELETE");
    const changes = new Map<string, { prior: OrderItem; next: OrderItem }>();
    for (const next of after) {
      const prior = original.get(next.id);
      const ids = members.get(next.id);
      if (!prior || !ids) throw new Error("INVALID_MAPPING_GROUP");
      if (prior.canonicalSalesUnitId === next.canonicalSalesUnitId) continue;
      for (const id of ids) changes.set(id, { prior, next });
    }
    // Never persist a projected representative as a complete order. Lock only
    // changed members and merge the mapping into their current full payload.
    const ids = [...changes.keys()].sort();
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500);
      const locked = await client.query<{ id: string; payload: OrderItem }>(
        "SELECT id, payload FROM order_items WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE", [part]);
      if (locked.rows.length !== part.length) throw new ConflictException("주문 내역이 변경되었습니다.");
      const updated = locked.rows.map(({ id, payload }) => {
        const { prior, next } = changes.get(id)!;
        if (mappingFields.some(key => (payload[key] ?? null) !== prior[key])) {
          throw new ConflictException("주문 매핑이 변경되었습니다. 새로고침 후 다시 시도해 주세요.");
        }
        return { ...payload, canonicalSalesUnitId: next.canonicalSalesUnitId, updatedAt: next.updatedAt ?? payload.updatedAt };
      });
      await this.upsertTableRows(client, table, updated);
    }
  }

  private async persistSnapshotToPostgres(
    snapshot: DatabaseShape,
    options: {
      includeQueueOwnedTables?: boolean;
      tableKeys?: ReadonlyArray<keyof DatabaseShape>;
      deltaBaseline: DatabaseShape;
    },
  ) {
    const client = await this.acquirePostgresClient();

    try {
      await this.beginWrite(client);
      for (const table of STORAGE_TABLES) {
        if (options.tableKeys && !options.tableKeys.includes(table.key)) continue;
        if (table.queueOwned && !options.includeQueueOwnedTables) {
          continue;
        }
        const rows = snapshot[table.key] as Array<{ id: string }>;
        if (options.deltaBaseline) {
          const raw = this.snapshotContext.getStore()?.raw;
          const members = raw && table.key === "orderItems" && this.mappingMembers.get(raw);
          if (members) {
            await this.persistMappingGroups(client, table, members, options.deltaBaseline.orderItems, snapshot.orderItems);
            continue;
          }
          const previous = new Map((options.deltaBaseline[table.key] as Array<{ id: string }>).map((row) => [row.id, row]));
          const changed = rows.filter((row) => !isDeepStrictEqual(row, previous.get(row.id)));
          const ids = new Set(rows.map((row) => row.id));
          const removed = this.scopedPostgres ? [...previous.keys()].filter((id) => !ids.has(id)) : [];
          if (this.scopedPostgres && (changed.length || removed.length)) {
            const context = this.snapshotContext.getStore();
            if (!context) throw new Error("POSTGRES_SNAPSHOT_SCOPE_REQUIRED");
            const expected = new Map((context.raw[table.key] as Array<{ id: string }>).map((row) => [row.id, row]));
            const affectedIds = [...changed.map((row) => row.id), ...removed].sort();
            const locked = await client.query<{ id: string; payload: unknown }>(
              `SELECT id, payload FROM ${table.tableName} WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE`, [affectedIds],
            );
            const current = new Map(locked.rows.map((row) => [row.id, row.payload]));
            if (affectedIds.some((id) => !isDeepStrictEqual(expected.get(id), current.get(id)))) {
              throw new ConflictException("다른 작업이 데이터를 변경했습니다. 새로고침 후 다시 시도해 주세요.");
            }
          }
          await this.upsertTableRows(client, table, changed);
          // Absence outside the loaded scope NEVER means deletion.
          if (removed.length) await client.query(`DELETE FROM ${table.tableName} WHERE id = ANY($1::text[])`, [removed]);
        }
      }

      await client.query("COMMIT");
      if (this.scopedPostgres && options.deltaBaseline) {
        const context = this.snapshotContext.getStore()!;
        for (const table of STORAGE_TABLES) {
          if (options.tableKeys && !options.tableKeys.includes(table.key)) continue;
          if (table.queueOwned && !options.includeQueueOwnedTables) continue;
          const previous = new Map((options.deltaBaseline[table.key] as Array<{ id: string }>).map((row) => [row.id, row]));
          const rows = snapshot[table.key] as Array<{ id: string }>;
          const current = new Map(rows.map((row) => [row.id, row]));
          const raw = new Map((context.raw[table.key] as Array<{ id: string }>).map((row) => [row.id, row]));
          for (const [id, row] of current) if (!isDeepStrictEqual(row, previous.get(id))) raw.set(id, this.cloneSnapshot(row));
          for (const id of previous.keys()) if (!current.has(id)) raw.delete(id);
          (context.raw[table.key] as unknown[]) = [...raw.values()];
        }
      }
    } catch (error) {
      await this.rollbackPostgresTransaction(client, error);
      throw error;
    } finally {
      client.release();
    }
  }

  private async upsertTableRows(
    client: PoolClient,
    table: StorageTable,
    rows: Array<{ id: string }>,
  ): Promise<void> {
    for (let offset = 0; offset < rows.length; offset += POSTGRES_UPSERT_BATCH_SIZE) {
      const batch = rows.slice(offset, offset + POSTGRES_UPSERT_BATCH_SIZE);
      const values: unknown[] = [];
      const tuples = batch.map((row, index) => {
        const parameterIndex = index * 3;
        values.push(row.id, JSON.stringify(row), hashPayload(row));
        return `($${parameterIndex + 1}, $${parameterIndex + 2}::jsonb, $${parameterIndex + 3}, NOW())`;
      });

      await client.query(
        `INSERT INTO ${table.tableName} (id, payload, payload_hash, updated_at)
         VALUES ${tuples.join(", ")}
         ON CONFLICT (id) DO UPDATE
         SET payload = EXCLUDED.payload,
             payload_hash = EXCLUDED.payload_hash,
             updated_at = NOW()
         WHERE ${table.tableName}.payload_hash IS DISTINCT FROM EXCLUDED.payload_hash`,
        values,
      );
    }
  }

  private async updateTableRowsPayloads(
    client: PoolClient,
    tableName: string,
    rows: Array<{ id: string }>,
  ): Promise<void> {
    for (let offset = 0; offset < rows.length; offset += POSTGRES_UPSERT_BATCH_SIZE) {
      const batch = rows.slice(offset, offset + POSTGRES_UPSERT_BATCH_SIZE);
      if (batch.length === 0) {
        continue;
      }

      const values: unknown[] = [];
      const tuples = batch.map((row, index) => {
        const parameterIndex = index * 3;
        values.push(row.id, JSON.stringify(row), hashPayload(row));
        return `($${parameterIndex + 1}, $${parameterIndex + 2}::jsonb, $${parameterIndex + 3})`;
      });

      await client.query(
        `UPDATE ${tableName} AS target
         SET payload = source.payload,
             payload_hash = source.payload_hash,
             updated_at = NOW()
         FROM (VALUES ${tuples.join(", ")}) AS source(id, payload, payload_hash)
         WHERE target.id = source.id`,
        values,
      );
    }
  }

  private getPool() {
    if (!this.pool) {
      throw new Error("DATABASE_NOT_INITIALIZED");
    }
    return this.pool;
  }
}
