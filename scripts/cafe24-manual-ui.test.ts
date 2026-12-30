import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { authCoordinator } from "../apps/web/src/features/auth/auth-coordination";
import { cafe24ManualQuery, ConnectionOperations, startManualSync } from "../apps/web/src/components/storefront-operations";
import type { StorefrontConnection } from "../apps/web/src/types/storefront";

after(() => Reflect.get(authCoordinator, "channel")?.close());

const day = "2026-10-11";
const connection: StorefrontConnection = {
  id: "mall-a", provider: "CAFE24", displayName: "테스트", externalAccountId: "mall",
  currencyCode: "KRW", timeZone: "Asia/Seoul", accessState: "READY", enabled: true,
  updatedAt: "2026-10-12T01:00:00Z", credentialExpiresAt: null, reconnectRequired: false,
  cadenceDays: 1, completedDates: [], stale: false, lastSuccessAt: null,
  latestAttempt: { id: "run", status: "PARTIAL", safeErrorCode: "PARTIAL_PAGE", at: null }
};
const options = cafe24ManualQuery(connection.id);
type Status = "RUNNING" | "QUEUED" | "SUCCEEDED" | "FAILED" | "ACTION_REQUIRED";

function render(status: Status | null, account = connection, canManageImports = true) {
  const client = new QueryClient();
  try {
    const run = status ? {
      id: "run", day, status, chunks: 17, rowsFetched: 1234,
      safeErrorCode: status === "FAILED" ? "PROVIDER_UNAVAILABLE" : null
    } : null;
    client.setQueryData(options.queryKey, { run });
    const query = client.getQueryCache().build(client, { ...options, queryKey: [...options.queryKey] });
    assert.ok(typeof options.refetchInterval === "function");
    const interval = options.refetchInterval(query);
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client },
      createElement(ConnectionOperations, { connection: account, canManageImports,
        canManageSettings: false, onRefresh: async () => {} })));
    return { html, interval };
  } finally {
    client.clear();
  }
}

test("Cafe24 resumes a queued or active day, disables repeat submission and polls only during collection", () => {
  for (const status of ["QUEUED", "RUNNING"] as const) {
    const { html, interval } = render(status);
    assert.equal(interval, 10_000);
    assert.match(html, /2026-10-11 수동 수집 (대기|진행) 중/);
    assert.match(html, /17단계 처리/);
    assert.match(html, /화면을 닫아도 계속 수집/);
    assert.match(html, /<input[^>]*disabled=""[^>]*value="2026-10-11"/);
    assert.match(html, /disabled="">이 하루 동기화/);
    assert.doesNotMatch(html, /부분 수집|전체 조회가 끝나지/);
  }
  for (const status of [null, "SUCCEEDED", "FAILED", "ACTION_REQUIRED"] as const) {
    assert.equal(render(status).interval, false);
  }
  assert.match(render("SUCCEEDED").html, /완료 · 품목 1,234건/);
  assert.match(render("FAILED").html, /현재 연결을 사용할 수 없습니다/);
  assert.match(render("ACTION_REQUIRED").html, /실행 이력을 확인하세요/);
});

test("status is scoped to the Cafe24 account and import permission", () => {
  const readonly = render("RUNNING", connection, false).html;
  assert.doesNotMatch(readonly, /17단계 처리|이 하루 동기화|화면을 닫아도 계속 수집/);
  assert.doesNotMatch(render("RUNNING", { ...connection, id: "mall-b" }).html, /17단계 처리/);
  assert.doesNotMatch(render("RUNNING", { ...connection, provider: "META" }).html, /17단계 처리/);
});

test("Cafe24 starts with one POST and reads with GET; other providers keep their queue and execute calls", async t => {
  const calls: { path: string; method: string; body?: Record<string, string> }[] = [];
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    calls.push({ path: path.replace(/^.*\/sync-runs/, "/sync-runs"), method: init.method!,
      body: init.body ? JSON.parse(String(init.body)) : undefined });
    return init.method === "GET" ? Response.json({ run: null }) : Response.json({ id: "run", status: "QUEUED" }, { status: 202 });
  });
  const client = new QueryClient();
  try {
    await startManualSync(connection, day);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].path, "/sync-runs/cafe24-manual");
    const body = calls[0].body!;
    assert.match(body.requestKey, /^storefront-[0-9a-f-]{36}$/);
    assert.deepEqual(body, { connectionId: "mall-a", fromDate: day, toDate: day, mode: "MANUAL",
      requestKey: body.requestKey, reason: "MANUAL_DAY_RECOVERY" });
    await client.fetchQuery(options);
    assert.deepEqual(calls[1], { path: "/sync-runs/cafe24-manual/mall-a", method: "GET", body: undefined });
    for (const provider of ["META", "GOOGLE"]) {
      await startManualSync({ ...connection, provider }, day);
      assert.deepEqual(calls.slice(-2).map(c => c.path), ["/sync-runs", "/sync-runs/run/execute-" + provider.toLowerCase()]);
    }
  } finally {
    client.clear();
  }
});
