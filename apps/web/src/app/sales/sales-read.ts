import { ApiError, apiRequest } from "../../lib/api";

const MAX_RETRIES = 2;

export function retrySalesRead(failures: number, error: unknown) {
  if (failures >= MAX_RETRIES) return false;
  if (error instanceof ApiError) return [408, 500, 502, 503, 504].includes(error.status);
  return error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError");
}

export function salesRead<T>(path: string) {
  return {
    retry: retrySalesRead,
    retryDelay: (failures: number) => 1500 * 2 ** failures,
    queryFn: ({ signal }: { signal: AbortSignal }) => apiRequest<T>(path, {
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)])
    })
  };
}

type ReadState = {
  isFetching: boolean;
  isPaused: boolean;
  isError: boolean;
  isPending: boolean;
  failureCount: number;
  data: unknown;
};

export function readMessage(state: ReadState, delayed: boolean) {
  if (state.isPaused) return "네트워크 연결을 기다리고 있습니다.";
  if (state.isFetching) {
    if (state.failureCount) return `조회가 지연되어 자동 재시도 중입니다 (${state.failureCount}/${MAX_RETRIES}).`;
    return delayed ? "조회가 평소보다 오래 걸리고 있습니다." : "조회 중입니다.";
  }
  if (state.isError) return state.data !== undefined
    ? "최신 조회에 실패해 이전 결과를 표시합니다."
    : "조회에 실패했습니다. 수집 여부는 확인되지 않았습니다.";
  return state.isPending ? "조회 대기 중입니다." : null;
}
