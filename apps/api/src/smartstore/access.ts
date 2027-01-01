import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Inject,
  Optional,
  ServiceUnavailableException,
} from "@nestjs/common";
import { createDecipheriv } from "node:crypto";
import type { PoolClient } from "pg";
import type { AuthenticatedRequest } from "../auth/auth.types";
import { setTimeout as delay } from "node:timers/promises";
import { HeavyOperationGate } from "../common/heavy-operation";
import { resolve } from "node:path";
import { validateSupabaseDatabaseTarget } from "../common/supabase-database-target";

// The hosted app keeps its normal reader and the general writer disabled.
function hostedWriterConfigured(env: NodeJS.ProcessEnv) {
  return env.SMARTSTORE_READ === "true" &&
    env.SMARTSTORE_DATABASE_USER === "smartstore_reader" && env.SMARTSTORE_WRITE_ENABLED === "false" &&
    !!env.SMARTSTORE_TABLET_DB_VAULT?.trim() && !!env.SMARTSTORE_TABLET_DB_KEY?.trim();
}

export function hostedUploadEnabled(env = process.env) {
  return hostedWriterConfigured(env) && env.SMARTSTORE_UPLOAD_ENABLED === "true";
}

export function smartstoreFlags(env = process.env) {
  const enabled = env.SMARTSTORE_READ === "true";
  const write =
    enabled &&
    env.SMARTSTORE_WRITE_ENABLED === "true" &&
    env.SMARTSTORE_DATABASE_USER === "smartstore_writer";
  const sync = write && env.SMARTSTORE_SYNC_ENABLED === "true" && !!env.SMARTSTORE_MASTER_KEY?.trim();
  return {
    enabled,
    sync,
    syncAll: sync && env.SMARTSTORE_SYNC_ALL_ENABLED === "true",
    mapping: write && env.SMARTSTORE_MAPPING_ENABLED === "true",
    fakePurchase: hostedWriterConfigured(env) && env.SMARTSTORE_FAKE_PURCHASE_ENABLED === "true",
    upload: hostedUploadEnabled(env) || (write && env.SMARTSTORE_UPLOAD_ENABLED === "true"),
    recalculate: write && env.SMARTSTORE_RECALCULATE_ENABLED === "true",
  };
}

export type Action = "sync" | "mapping" | "upload" | "recalculate";
export function unavailable(): never {
  throw new ServiceUnavailableException({
    code: "SMARTSTORE_UNAVAILABLE",
    message: "스마트스토어 연결을 확인해 주세요.",
  });
}

// The default Meta / Prisma connection must never be used for Smart Store queries.
export function smartstoreUrl(env = process.env) {
  const value = env.SMARTSTORE_DATABASE_URL;
  if (!value || value === env.DATABASE_URL || value === env.UNIFIED_AGGREGATION_DATABASE_URL) unavailable();
  try {
    const url = new URL(value);
    const role = env.SMARTSTORE_DATABASE_USER;
    if (!role || role === env.SUPABASE_DATABASE_RUNTIME_USER || !/^smartstore_(reader|writer)$/.test(role))
      unavailable();
    const target = validateSupabaseDatabaseTarget({ ...env, SUPABASE_DATABASE_RUNTIME_USER: role }, value, {
      tlsTrust: "system",
    });
    if (target.database !== env.SUPABASE_DATABASE_NAME || target.schema !== "public") unavailable();
    // node-postgres needs the project CA independently of Prisma's OS trust store.
    // Scope it to this connection and retain verify-full hostname validation.
    url.searchParams.set("sslrootcert", resolve(__dirname, "../../../../deploy/cloud/certs/supabase-prod-ca-2021.crt"));
    return url.href;
  } catch {
    return unavailable();
  }
}

// Only confirmed tablet orders, administrator ad imports and daily deductions use this identity.
const patimaWriter = "patima_app";
export function patimaImportUrl() {
  const url = new URL(smartstoreUrl());
  const name = decodeURIComponent(url.username);
  if (name.split(".")[0] !== "smartstore_reader") unavailable();
  try {
    const key = Buffer.from(process.env.SMARTSTORE_TABLET_DB_KEY!, "base64");
    const data = Buffer.from(process.env.SMARTSTORE_TABLET_DB_VAULT!, "base64");
    if (key.length !== 32 || data.length < 29 || data.length > 4096) unavailable();
    const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0,12));
    // Preserve the original AAD of the deployed, encrypted PC database credential.
    cipher.setAAD(Buffer.from("smartstore/tablet/orders/v1"));
    cipher.setAuthTag(data.subarray(12,28));
    const value = JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString("utf8"));
    if (value.user !== patimaWriter || value.project !== process.env.SUPABASE_DATABASE_PROJECT_REF?.trim() ||
        value.database !== url.pathname || typeof value.password !== "string" || !value.password) unavailable();
    url.username = patimaWriter + name.slice("smartstore_reader".length);
    url.password = encodeURIComponent(value.password);
    return url.href;
  } catch { return unavailable(); }
}

export async function verifyPatimaWriter(client: PoolClient, table: "ad_excel_uploads" | "order_items" | "daily_fake_purchases") {
  const check = await client.query(
    "SELECT current_user=$1 AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb " +
    "AND EXISTS(SELECT 1 FROM pg_tables WHERE schemaname='public' AND tablename=$2 AND tableowner=current_user) AS ok " +
    "FROM pg_roles WHERE rolname=current_user", [patimaWriter, table]);
  return check.rows[0]?.ok === true;
}

@Injectable()
export class SmartstoreAdminGuard implements CanActivate {
  constructor(@Optional() @Inject(HeavyOperationGate) private readonly heavy?: HeavyOperationGate) {}

  canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const actor = request.authenticatedUser;
    if (
      !actor?.isActive ||
      actor.inviteStatus !== "ACTIVE" ||
      !["ADMIN", "SUPER_ADMIN"].includes(actor.role)
    ) {
      throw new ForbiddenException({ code: "PERMISSION_DENIED", message: "관리자 전용 메뉴입니다." });
    }
    if (this.heavy && ["POST", "PATCH"].includes(request.method) && smartstoreFlags().enabled) {
      return this.waitForCapacity(this.heavy, request);
    }
    return true;
  }

  // Let already-running collection jobs go first. Do not reserve their slot:
  // a later scheduled run must never be rejected because of a Smart Store lease.
  private async waitForCapacity(gate: HeavyOperationGate, request: AuthenticatedRequest) {
    for (let attempt = 0; attempt < 5 && !request.aborted; attempt++) {
      const lease = gate.tryAcquire();
      if (lease) {
        lease.release();
        return true;
      }
      await delay(400);
    }
    throw new ServiceUnavailableException({
      code: "SMARTSTORE_CAPACITY_BUSY",
      message: "기존 수집 작업이 진행 중입니다. 잠시 후 다시 시도해 주세요.",
    });
  }
}
