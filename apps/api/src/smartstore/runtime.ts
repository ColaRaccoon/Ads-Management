import { BadRequestException, ConflictException, HttpException, NotFoundException } from "@nestjs/common";
import { setTimeout as delay } from "node:timers/promises";
import type { Client } from "pg";
import { createSmartstoreDomain, type SmartstoreDomain } from "./domain";
import { type Action, unavailable } from "./access";
import { AdUploadLimitException } from "./domain/ad-upload-budget";
import { withWriter, type Lease } from "./write-control";
import { homeConfig, homeTransport } from "./home-transport";

export function mutate<T>(
  action: Action,
  actorId: string,
  work: (domain: SmartstoreDomain, session: Client) => Promise<T>,
  homeRoute = false,
) {
  return withWriter(action, async (lease) => {
    const config = homeRoute ? homeConfig() : undefined;
    if (homeRoute && (action !== "sync" || !config || process.env.NODE_ENV !== "production")) unavailable();
    const home = config ? homeTransport(config) : undefined;
    try {
      const domain = openDomain(action, actorId, lease, home?.transport);
      try {
        return await work(domain, lease.session);
      } finally {
        await domain.close();
      }
    } catch (error) {
      throw safeFailure(error);
    } finally {
      home?.close();
    }
  });
}
function openDomain(action: Action, actorId: string, lease: Lease, naverFetch?: typeof fetch) {
  return createSmartstoreDomain({
    connectionString: lease.connectionString,
    naverFetch,
    assertWrite: lease.assertWrite,
    actorId,
    masterKey: action === "sync" ? process.env.SMARTSTORE_MASTER_KEY : undefined,
    allowNaverApi: action === "sync" && process.env.NODE_ENV === "production",
  });
}

// Do not return raw errors from the provider, database, or uploaded spreadsheets.
export function safeFailure(error: unknown) {
  if (error instanceof AdUploadLimitException) return error;
  if (error instanceof HttpException) {
    const status = error.getStatus();
    if (status === 409)
      return new ConflictException({
        code: "SMARTSTORE_CONFLICT",
        message: "처리 중이거나 데이터가 변경되었습니다. 새로고침 후 다시 시도해 주세요.",
      });
    if (status === 404) return new NotFoundException();
    if (status === 400)
      return new BadRequestException({
        code: "SMARTSTORE_INVALID",
        message: "스토어, 대상 항목과 입력값을 확인해 주세요.",
      });
  }
  return new HttpException(
    {
      code: "SMARTSTORE_OPERATION_FAILED",
      message: "작업 결과를 확인하지 못했습니다. 이력을 확인해 주세요.",
    },
    503,
  );
}

export async function drain(domain: SmartstoreDomain, session: Client, ids: string[], maxMs: number) {
  const end = Date.now() + maxMs;
  while (ids.length && Date.now() < end) {
    if (await domain.operations.pollOnce(ids)) continue;
    const pending = await session.query(
      `SELECT 1 FROM public.operations
      WHERE id=ANY($1::text[]) AND payload#>>'{requestJson,origin}'='SMARTSTORE'
      AND payload->>'status' IN ('QUEUED','RUNNING') LIMIT 1`,
      [ids],
    );
    if (!pending.rowCount) return;
    await delay(1500);
  }
}
