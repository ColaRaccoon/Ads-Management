import { queryOptions } from "@tanstack/react-query";
import { apiPost, rangeQuery } from "../../lib/api";
import type { CouponAggregateStatus } from "../../lib/cafe24-coupon";
import type { DateRange } from "../../lib/date-range";
import { salesRead } from "./sales-read";

export type SalesProductPerformance = {
  rows: SalesProductRow[];
  summary: {
    salesLineCount: number;
    salesUnmatchedCount: number;
    adUnmatchedMetricCount: number;
    adUnmatchedSpendUsd: number;
    adUnmatchedSpendKrw: number | null;
    couponDetectedOrderCount: number;
    couponAppliedOrderCount: number;
    couponExactOrderCount: number;
    couponEstimatedOrderCount: number;
    couponUnmatchedOrderCount: number;
    couponUnknownOrderCount: number;
    couponDeductionKrw: number | null;
    couponIgnoredResidualKrw: number;
    couponMissingTotalOrderCount: number;
  };
};

export type SalesProductRow = {
  productId: string;
  product?: { displayName?: string | null; name?: string | null; code?: string | null } | null;
  quantity: number;
  revenueKrw: number;
  totalPaidKrw?: number | null;
  adSpendUsd: number;
  adSpendKrw: number | null;
  grossCostKrw: number | null;
  totalCostKrw: number | null;
  marginBeforeCouponKrw: number | null;
  couponDeductionKrw: number | null;
  marginKrw: number | null;
  roas: number | null;
  cpaKrw: number | null;
  couponOrderCount: number;
  couponExactOrderCount: number;
  couponEstimatedOrderCount: number;
  couponUnmatchedOrderCount: number;
  couponUnknownOrderCount: number;
  couponIgnoredResidualKrw: number;
  couponStatus: CouponAggregateStatus;
};

export type SalesProductTotals = {
  quantity: number | null;
  revenueKrw: number | null;
  couponDeductionKrw: number | null;
  adSpendKrw: number | null;
  totalCostKrw: number | null;
  marginBeforeCouponKrw: number | null;
  marginKrw: number | null;
  roas: number | null;
  cpaKrw: number | null;
};

const sourceMessages = {
  NO_CAFE24: "카페24 주문 자료가 없어 매출을 0원으로 확정할 수 없습니다.",
  NO_META: "Meta 광고 자료가 없어 광고비를 0원으로 확정할 수 없습니다.",
  LAST_SUCCESS: "최근 재수집에 실패해 마지막 정상 자료를 사용했습니다."
} as const;

type SourceIssue = keyof typeof sourceMessages;

export type SavedDay = {
  date: string;
  status: "READY" | "PENDING" | "MISSING" | "STALE" | "FAILED";
  savedAt: string | null;
  issues?: SourceIssue[];
};

export function salesSourceNotices(days: SavedDay[]) {
  return (Object.keys(sourceMessages) as SourceIssue[]).flatMap(issue => {
    const affected = days.filter(day => day.issues?.includes(issue));
    if (!affected.length) return [];
    const dates = affected.slice(0, 2).map(day => day.date).join(", ");
    const other = affected.length > 2 ? ` 외 ${affected.length - 2}일` : "";
    return [`${sourceMessages[issue]} (${dates}${other})`];
  });
}

export type DailyResults = {
  period: DateRange;
  days: SavedDay[];
  rows: SalesProductRow[];
  summary: SalesProductPerformance["summary"] | null;
  totals: SalesProductTotals | null;
};

const dayMs = 86_400_000;

function validDate(value: string) {
  const stamp = Date.parse(value);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(stamp) &&
    new Date(stamp).toISOString().slice(0, 10) === value;
}

export function salesRangeError({ from, to }: DateRange) {
  if (!validDate(from) || !validDate(to) || from > to) return "상단에서 올바른 조회 기간을 선택하세요.";
  if (Date.parse(to) - Date.parse(from) >= 92 * dayMs) return "조회 기간을 92일 이내로 줄여 주세요.";
  return null;
}

export function moveSalesRange(range: DateRange, direction: -1 | 1) {
  const offset = direction * (Date.parse(range.to) - Date.parse(range.from) + dayMs);
  const shift = (day: string) => new Date(Date.parse(day) + offset).toISOString().slice(0, 10);
  return { from: shift(range.from), to: shift(range.to) };
}

export function salesPeriod({ from, to }: DateRange) {
  return from === to ? from : `${from} ~ ${to}`;
}

export function salesReviewHref(range: DateRange) {
  return `/storefront?${rangeQuery(range)}#cafe24-review`;
}

export function checkDailyResults(range: DateRange, data: DailyResults): DailyResults {
  // Never show a mismatched date or an incomplete interval as a zero-sales day.
  const days = new Set(data.days.map(day => day.date));
  const count = (Date.parse(range.to) - Date.parse(range.from)) / dayMs + 1;
  if (range.from !== data.period.from || range.to !== data.period.to ||
      data.days.length !== count || days.size !== count ||
      data.days.some(({ date }) => !validDate(date) || date < range.from || date > range.to)) {
    throw new Error("조회 기간과 일별 저장 결과가 일치하지 않습니다.");
  }
  if (data.days.some(({ status, savedAt }) =>
    (savedAt !== null && !Number.isFinite(Date.parse(savedAt))) ||
    ((status === "READY" || status === "STALE") && !savedAt) || (status === "MISSING" && savedAt))) {
    throw new Error("일별 저장 시각을 확인할 수 없습니다.");
  }
  const saved = data.days.every(day => day.savedAt);
  if (saved !== !!data.totals || saved !== !!data.summary || (!saved && data.rows.length > 0)) {
    throw new Error("저장 상태가 일치하지 않습니다.");
  }
  return data;
}

export function dailyResultsQuery(range: DateRange) {
  const read = salesRead<DailyResults>(`/sales/daily-results?${rangeQuery(range)}`);
  return queryOptions({
    ...read,
    queryKey: ["sales-daily-results", range] as const,
    queryFn: async ({ signal }) => checkDailyResults(range, await read.queryFn({ signal })),
    staleTime: query => query.state.data?.days.every(day => day.status === "READY") ? 60_000 : 5_000,
    refetchOnWindowFocus: false,
    gcTime: 10 * 60_000
  });
}

export function refreshDailyResults(range: DateRange) {
  return apiPost<{ queued: number }>(`/sales/daily-results/refresh?${rangeQuery(range)}`, {});
}
