import { BadRequestException, ConflictException, HttpException, NotFoundException } from "@nestjs/common";
import { setTimeout as delay } from "node:timers/promises";
import type { Client } from "pg";
import { createSmartstoreDomain, type SmartstoreDomain } from "./domain";
import { type Action } from "./access";
import { AdUploadLimitException } from "./domain/ad-upload-budget";
import { parseAdUploadFileName } from "./domain/shared/ad-upload";
import { withWriter, type Lease } from "./write-control";

export function mutate<T>(
  action: Action,
  actorId: string,
  work: (domain: SmartstoreDomain, session: Client) => Promise<T>,
) {
  return withWriter(action, async (lease) => {
    const domain = openDomain(action, actorId, lease);
    try {
      return await work(domain, lease.session);
    } catch (error) {
      throw safeFailure(error, action);
    } finally {
      await domain.close();
    }
  });
}
function openDomain(action: Action, actorId: string, lease: Lease) {
  return createSmartstoreDomain({
    connectionString: lease.connectionString,
    assertWrite: lease.assertWrite,
    actorId,
    masterKey: action === "sync" ? process.env.SMARTSTORE_MASTER_KEY : undefined,
    allowNaverApi: action === "sync" && process.env.NODE_ENV === "production",
  });
}

// Do not return raw errors from the provider, database, or uploaded spreadsheets.
export function safeFailure(error: unknown, action?: Action) {
  if (error instanceof AdUploadLimitException) return error;
  if (action === "upload" && error instanceof BadRequestException) {
    // Return only a recognized filename and fixed guidance, never raw workbook values.
    const body = error.getResponse() as { fileName?: unknown; errors?: { reason?: string }[] };
    const name = body.fileName;
    const prefix = typeof name === "string" && parseAdUploadFileName(name) ? name.normalize("NFC") + " · " : "";
    const messages = new Map([
      ["AD_UPLOAD_INVALID_FILENAME", "파일명의 날짜와 스토어를 확인해 주세요."],
      ["STORE_INACTIVE", "비활성 스토어가 있습니다. 스토어의 활성 상태를 확인해 주세요."],
      ["STORE_WRITE_BUSY", "스토어에서 진행 중인 작업이 끝난 뒤 다시 시도해 주세요."],
      ["AD_UPLOAD_INVALID_WORKBOOK", "엑셀 파일을 읽을 수 없습니다. 네이버 광고 보고서를 XLSX로 다시 내려받아 주세요."],
      ["UPLOAD_XLSX_MACRO_NOT_ALLOWED", "매크로가 포함된 형식은 지원하지 않습니다. 매크로 없는 XLSX 보고서를 선택해 주세요."],
      ["UPLOAD_XLSX_EXTERNAL_LINK_NOT_ALLOWED", "외부 연결이 포함된 엑셀 파일은 업로드할 수 없습니다."],
      ["AD_UPLOAD_STORE_AMBIGUOUS_OR_MISSING", "파일명과 일치하는 스토어를 하나로 확인할 수 없습니다."],
      ["AD_UPLOAD_WEEKDAY_VALIDATION_FAILED", "보고서의 요일이 없거나 파일명 날짜와 일치하지 않습니다."],
      ["EXCEL_REQUIRED_COLUMNS_MISSING", "네이버 광고 보고서의 필수 열을 확인해 주세요."],
      ["AD_UPLOAD_DUPLICATE_IN_FILE", "파일 안에 중복된 캠페인 ID가 있습니다."],
      ["AD_UPLOAD_DUPLICATE_WITH_ACTIVE_UPLOAD", "같은 스토어와 보고일에 중복된 캠페인이 있습니다. 선택한 파일과 저장 이력을 확인해 주세요."],
    ]);
    const message = messages.get(body.errors?.[0]?.reason ?? "") ?? "활성 스토어, 진행 중인 작업과 엑셀 형식을 확인해 주세요.";
    return new BadRequestException({ code: "SMARTSTORE_UPLOAD_INVALID", message: prefix + message });
  }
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
