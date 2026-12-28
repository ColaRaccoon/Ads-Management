/**
 * Patima calculation and persistence rules, ported from patima-naver-ss@2588458.
 * This module does not bootstrap Nest, import dotenv, prepare schemas, seed
 * credentials, schedule workers, or read any deployment settings on import.
 */
import type { PoolClient } from "pg";
import { DatabaseService } from "./database.service";
import { AuditLogService } from "./audit-log.service";
import { ProfitService } from "./profit.service";
import { ProfitSummaryService } from "./profit-summary.service";
import { OrderSyncBatchService } from "./order-sync-batch.service";
import { OperationService } from "./operation.service";
import { NaverCommerceService } from "./naver-commerce.service";
import { NaverRequestError } from "./naver-request";
import { CryptoService } from "./crypto.service";
import { OrderSyncService } from "./order-sync.service";
import { StoreService } from "./store.service";
import { OrderMappingService } from "./order-mapping.service";
import { AdsService } from "./ads.service";
import { CampaignMappingService } from "./campaign-mapping.service";

export { PROFIT_TABLES, requestSnapshotScope, workerSnapshotScope, type SnapshotScope } from "./snapshot-scope";

export interface SmartstoreDomainOptions {
  connectionString: string;
  masterKey?: string;
  actorId?: string;
  assertWrite: (client: PoolClient) => Promise<void>;
  allowNaverApi?: boolean;
  naverFetch?: typeof fetch;
}

export function createSmartstoreDomain(options: SmartstoreDomainOptions) {
  const database = new DatabaseService(options.connectionString, options.assertWrite, options.actorId);
  const audit = new AuditLogService(database);
  const summaries = new ProfitSummaryService(database);
  const profits = new ProfitService(database, summaries);
  const batches = new OrderSyncBatchService(database);
  const operations = new OperationService(database, audit, batches);
  const stores = new StoreService(database, operations);
  const transport: typeof fetch = options.allowNaverApi === true
    ? options.naverFetch ?? fetch
    : async () => { throw new NaverRequestError("NAVER_API_DISABLED"); };
  const commerce = new NaverCommerceService(database, new CryptoService(options.masterKey), transport);
  const orders = new OrderSyncService(database, operations, commerce, summaries, batches);
  const mappings = new OrderMappingService(database, operations, stores, summaries);
  const ads = new AdsService(database, stores, audit, summaries);
  const campaigns = new CampaignMappingService(database, stores, operations, summaries);

  // Only register the in-memory executors. Processing is scoped to the IDs
  // supplied by the host application in an explicit pollOnce(ids) call.
  orders.onModuleInit();
  mappings.onModuleInit();
  campaigns.onModuleInit();

  return {
    database, orders, batches, operations, mappings, ads, campaigns, profits, summaries,
    close: () => database.onApplicationShutdown(),
  };
}

export type SmartstoreDomain = ReturnType<typeof createSmartstoreDomain>;
