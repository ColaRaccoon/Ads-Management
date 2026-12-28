import { Injectable, NotFoundException, type OnModuleDestroy } from "@nestjs/common";
import { Pool, type PoolClient } from "pg";
import { smartstoreFlags, smartstoreUrl, unavailable } from "./access";

@Injectable()
export class SmartstoreReader implements OnModuleDestroy {
  private pool?: Pool;
  async read<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    if (!smartstoreFlags().enabled) throw new NotFoundException();
    if (!this.pool) {
      this.pool = new Pool({
        connectionString: smartstoreUrl(),
        application_name: "smartstore-read",
        max: 2,
        connectionTimeoutMillis: 5000,
        idleTimeoutMillis: 15000,
        statement_timeout: 15000,
        lock_timeout: 3000,
      });
      this.pool.on("error", () => {}); // pg removes the failed idle client.
    }
    const client = await this.pool.connect().catch(() => unavailable());
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await client.query("SET LOCAL search_path = pg_catalog, public");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      if (error instanceof Error && "getStatus" in error) throw error;
      return unavailable();
    } finally {
      client.release();
    }
  }
  async onModuleDestroy() {
    await this.pool?.end();
  }
}
