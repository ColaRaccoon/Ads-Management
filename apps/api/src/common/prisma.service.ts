import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { PrismaIdlePool, resolvePrismaIdleDisconnectMs } from "./prisma-idle";

export const DEFAULT_PRISMA_CONNECTION_LIMIT = 1;

export function databaseUrlWithConnectionLimit(
  databaseUrl: string | undefined,
  configuredLimit: string | undefined = process.env.PRISMA_CONNECTION_LIMIT
) {
  if (!databaseUrl) return undefined;

  const connectionLimit = configuredLimit?.trim()
    ? parseConnectionLimit(configuredLimit)
    : DEFAULT_PRISMA_CONNECTION_LIMIT;
  const url = new URL(databaseUrl);
  url.searchParams.set("connection_limit", String(connectionLimit));
  // Prisma 6 does not implement libpq's verify-full mode. Translate the
  // validated deployment setting so neither TLS nor certificate checks fall back.
  if (url.searchParams.get("sslmode") === "verify-full") {
    url.searchParams.set("sslmode", "require");
    url.searchParams.set("sslaccept", "strict");
    const rootCertificate = url.searchParams.get("sslrootcert");
    if (rootCertificate) {
      url.searchParams.set("sslcert", rootCertificate);
      url.searchParams.delete("sslrootcert");
    }
  }
  return url.toString();
}

// A single-replica rolling deployment briefly runs the outgoing and incoming API.
// InfluencerWorkerService opens one additional independent runtime session per API.
export async function verifyRollingConnections(
  client: Pick<PrismaClient, "$queryRaw">,
  pool: "runtime" | "report",
  env: NodeJS.ProcessEnv = process.env
) {
  if (env.APP_ENV !== "production" || env.DEPLOYMENT_MODE !== "cloud_container") return;
  const perApi = parseConnectionLimit(env.PRISMA_CONNECTION_LIMIT ?? "");
  const required = 2 * (perApi + (pool === "runtime" ? 1 : 0));
  const [role] = await client.$queryRaw<{ limit: number }[]>`
    SELECT rolconnlimit AS "limit" FROM pg_catalog.pg_roles WHERE rolname = current_user
  `;
  if (!role || !Number.isInteger(role.limit) || (role.limit !== -1 && role.limit < required)) {
    throw new Error(`INSUFFICIENT_ROLLING_CONNECTIONS pool=${pool} required=${required}`);
  }
  new Logger("DatabaseStartup").log(`ROLLING_CONNECTIONS_OK pool=${pool} required=${required} limit=${role.limit}`);
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly idlePool?: PrismaIdlePool;

  constructor() {
    const datasourceUrl = databaseUrlWithConnectionLimit(process.env.DATABASE_URL);
    super(datasourceUrl ? { datasourceUrl } : {});
    const idleMs = resolvePrismaIdleDisconnectMs(process.env.PRISMA_IDLE_DISCONNECT_MS);
    if (idleMs > 0) {
      const logger = new Logger(PrismaService.name);
      const pool = new PrismaIdlePool(idleMs, () => super.$disconnect(), () => {
        logger.warn("Idle database pool close failed; retrying after the next idle window.");
      });
      this.idlePool = pool;
      this.$use((params, next) => pool.run(() => next(params)));
      // Middleware leases alone do not cover gaps inside an interactive
      // transaction. Keep its entire lifetime (and array transactions) leased.
      const transaction = this.$transaction.bind(this);
      this.$transaction = ((...args: unknown[]) => pool.run(() =>
        Reflect.apply(transaction, this, args)
      )) as typeof this.$transaction;
    }
  }

  async onModuleInit() {
    if (this.idlePool) await this.idlePool.run(() => this.$connect());
    else await this.$connect();
    await verifyRollingConnections(this, "runtime");
  }

  async onModuleDestroy() {
    if (this.idlePool) await this.idlePool.shutdown();
    else await this.$disconnect();
  }
}

function parseConnectionLimit(value: string) {
  const normalized = value.trim();
  if (!/^[1-9]\d*$/.test(normalized)) {
    throw new Error("PRISMA_CONNECTION_LIMIT must be a positive integer.");
  }
  return Number(normalized);
}
