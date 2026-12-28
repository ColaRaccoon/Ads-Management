import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Inject,
  Optional,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { AuthenticatedRequest } from "../auth/auth.types";
import { setTimeout as delay } from "node:timers/promises";
import { HeavyOperationGate } from "../common/heavy-operation";
import { homeConfig } from "./home-transport";
import { resolve } from "node:path";
import { validateSupabaseDatabaseTarget } from "../common/supabase-database-target";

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
    ...(sync && homeConfig(env) ? { homeSync: true } : {}),
    mapping: write && env.SMARTSTORE_MAPPING_ENABLED === "true",
    upload: write && env.SMARTSTORE_UPLOAD_ENABLED === "true",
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
