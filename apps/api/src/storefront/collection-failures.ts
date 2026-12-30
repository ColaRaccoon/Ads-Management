import { Prisma } from "@prisma/client";
import { isCafe24FailureDiagnosticCode } from "../daily-sync/cafe24-failure-diagnostic";

type Failure = { id: string; diagnostic: string | null; condition: string | null; observed: string | null; limit: string | null };
export function collectionReason(row: Failure) {
  if (row.diagnostic === "META_PUBLISH_HTTP") return "Meta 수집 자료를 검증하거나 저장하는 중 오류가 발생했습니다.";
  if (row.condition === "PARENT_ADSET_MISSING") return "Meta 광고가 참조한 광고세트를 조회 결과에서 찾지 못했습니다.";
  if (row.condition === "HIERARCHY_SPEND_TOTAL" && row.limit === "10.0000" &&
      row.observed && /^\d{1,14}(?:\.\d{1,4})?$/.test(row.observed)) {
    return "Meta 광고비 집계 차이 $" + Number(row.observed).toLocaleString("en-US", {
      minimumFractionDigits: 2, maximumFractionDigits: 4
    }) + "가 허용 기준 $10를 초과했습니다.";
  }
  if (row.diagnostic === "META_NORMALIZE_PROVIDER_BASIC_TOTALS") return "Meta의 광고·광고세트·캠페인·계정별 집계가 일치하지 않습니다.";
  if (row.diagnostic === "META_NORMALIZE_PROVIDER_PURCHASE_TOTALS") return "Meta 구매 건수 합계가 허용 범위를 벗어났습니다.";
  if (row.diagnostic === "META_NORMALIZE_PROVIDER_LINK_TOTALS") return "Meta 링크 클릭 합계가 일치하지 않습니다.";
  if (!isCafe24FailureDiagnosticCode(row.diagnostic)) return null;
  const messages: Record<string, string> = {
    CAFE24_EVIDENCE_RAW_ALL_ITEMS: "카페24 취소·반품·교환 주문의 상품 포함 기준을 확인하지 못했습니다.",
    CAFE24_EVIDENCE_PAYMENT_MAP: "카페24 결제수단 코드와 표시명 매핑을 확인하세요.",
    CAFE24_EVIDENCE_APP_VERSION: "카페24 API 버전 설정을 확인하세요.",
    CAFE24_EVIDENCE_SELLER_OPTIONS: "카페24 판매자 옵션 설정을 확인하세요.",
    CAFE24_STATUS_APPROVAL_MISMATCH: "카페24에서 미등록 주문 상태가 발견됐습니다.",
    CAFE24_PROVIDER_TIME_FUTURE: "수집 중 카페24 주문 정보가 변경됐습니다."
  };
  return messages[row.diagnostic] ?? "카페24 주문 응답 검증 실패 (" + row.diagnostic.slice(7) + ")";
}

// Return only a fixed message and validated numeric differences, never audit payloads.
export async function collectionFailures(db: Prisma.TransactionClient, ids: string[]) {
  if (!ids.length) return new Map<string, string | null>();
  const rows = await db.$queryRaw<Failure[]>(Prisma.sql`
    SELECT DISTINCT ON (u.run_id) u.run_id::text AS id,
      a.after_json->>'diagnosticCode' AS diagnostic,
      a.after_json#>>'{metaEvidence,check,condition}' AS condition,
      a.after_json#>>'{metaEvidence,check,observed}' AS observed,
      a.after_json#>>'{metaEvidence,check,expected}' AS "limit"
    FROM run_units u JOIN security_audit_events a ON a.target_id = u.run_id::text || ':' || u.unit_key
    WHERE u.run_id IN (${Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))})
      AND a.target_type='RUN_UNIT' AND a.action IN ('SYNC_UNIT_FAILED','SYNC_UNIT_ACTION_REQUIRED')
    ORDER BY u.run_id, a.created_at DESC`);
  return new Map(rows.map(row => [row.id, collectionReason(row)]));
}
