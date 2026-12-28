import { Client, type PoolClient } from "pg";
import { ConflictException, HttpException, NotFoundException } from "@nestjs/common";
import { type Action, smartstoreFlags, smartstoreUrl, unavailable } from "./access";

const lockKey = 701121903;
export type Lease = {
  connectionString: string;
  session: Client;
  assertWrite: (client: PoolClient) => Promise<void>;
};
export function busy(): never {
  throw new ConflictException({
    code: "SMARTSTORE_BUSY",
    message: "진행 중인 네이버 작업이 있습니다. 완료 후 다시 시도해 주세요.",
  });
}
export function requireAction(action: Action) {
  if (!smartstoreFlags()[action]) throw new NotFoundException();
}
let running = false;

// One session owns the queue, even across overlapping container deployments.
// Each child transaction also locks and verifies its generation until commit.
export async function withWriter<T>(action: Action, run: (lease: Lease) => Promise<T>) {
  requireAction(action);
  if (running) busy();
  const connectionString = smartstoreUrl();
  const role = decodeURIComponent(new URL(connectionString).username).split(".")[0];
  if (role !== "smartstore_writer") unavailable();
  const session = new Client({
    connectionString,
    application_name: "smartstore-lease",
    connectionTimeoutMillis: 5000,
    statement_timeout: 15000,
    lock_timeout: 3000,
  });
  let connected = true;
  session.on("error", () => {
    connected = false;
  });
  running = true;
  try {
    await session.connect();
    const lock = await session.query("SELECT pg_try_advisory_lock($1::bigint) AS acquired", [lockKey]);
    if (!lock.rows[0]?.acquired) busy();
    const token = (
      await session.query(`UPDATE smartstore_control.runtime
      SET generation=generation+1,owner_pid=pg_backend_pid()
      WHERE singleton AND enabled RETURNING generation,owner_pid`)
    ).rows[0];
    if (!token) unavailable();
    const assertWrite = async (client: PoolClient) => {
      if (!connected || !smartstoreFlags()[action]) unavailable();
      const result = await client.query(
        `SELECT 1 FROM smartstore_control.runtime r
        WHERE singleton AND enabled AND generation=$1 AND owner_pid=$2 AND EXISTS (
          SELECT 1 FROM pg_catalog.pg_locks l WHERE l.pid=r.owner_pid AND l.locktype='advisory'
          AND l.classid=0 AND l.objid=$3 AND l.objsubid=1 AND l.granted
        ) FOR SHARE OF r`,
        [token.generation, token.owner_pid, lockKey],
      );
      if (result.rowCount !== 1) unavailable();
    };
    return await run({ connectionString, session, assertWrite });
  } catch (error) {
    if (error instanceof HttpException) throw error;
    return unavailable();
  } finally {
    connected = false;
    await session.end().catch(() => {});
    running = false;
  }
}
