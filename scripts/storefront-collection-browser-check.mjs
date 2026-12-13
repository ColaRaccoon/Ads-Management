/** Local UI check with synthetic data; all business APIs and external requests are intercepted. */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";

const origin = process.argv[2] ?? "http://127.0.0.1:3327";
assert.ok(["127.0.0.1", "localhost"].includes(new URL(origin).hostname));
const output = process.argv[3] ?? `${process.env.TEMP}/storefront-collection-check`;
await mkdir(output, { recursive: true });
const providers = ["CAFE24", "META", "GOOGLE"];
const connections = providers.map((provider, index) => ({
  id: `00000000-0000-4000-8000-00000000000${index + 1}`, provider,
  displayName: ["자사몰 주문", "브랜드 광고 계정", "검색·쇼핑 광고"][index], externalAccountId: `account-${index}`,
  currencyCode: provider === "META" ? "USD" : "KRW", timeZone: "Asia/Seoul", accessState: "READY",
  enabled: true, updatedAt: "2026-12-11T00:00:00Z", credentialExpiresAt: null, reconnectRequired: false,
  cadenceDays: 1, dailyCollectionOffsets: [1, 7],
  latestAttempt: { id: `run-${index}`, status: index === 1 ? "FAILED" : "SUCCEEDED", at: "2026-12-10T20:00:00Z", safeErrorCode: index === 1 ? "PROVIDER_UNAVAILABLE" : null },
  lastSuccessAt: "2026-12-09T20:00:00Z", completedDates: ["2026-12-09"], stale: index === 1
}));
const coverage = connections.flatMap(connection => ["2026-12-10", "2026-12-09"].map(date => ({
  connectionId: connection.id, provider: connection.provider, account: connection.externalAccountId,
  dataKind: { CAFE24: "CAFE24_ORDER", META: "META_ADSET", GOOGLE: "GOOGLE_CAMPAIGN" }[connection.provider],
  date, currency: connection.currencyCode, timeZone: connection.timeZone, selectedSource: "API",
  state: connection.provider === "META" && date === "2026-12-10" ? "FAILED" : "COMPLETE_ZERO",
  complete: !(connection.provider === "META" && date === "2026-12-10"), lastAttemptAt: connection.latestAttempt.at,
  lastAttemptStatus: connection.latestAttempt.status, lastSuccessAt: connection.lastSuccessAt,
  lastSuccessRunId: "old-run", rowCount: 0, amount: "0", warningCodes: []
})));
const summary = { from: "2026-12-09", to: "2026-12-10", asOf: "2026-12-10T20:00:00Z", complete: false,
  missingSources: ["META", "KAKAO"], missingDates: ["2026-12-09", "2026-12-10"], currencyStatus: "INCOMPLETE",
  totals: { revenueKrw: "19999400", knownSpendKrw: "1500000", totalSpendKrw: null, mer: null },
  channels: [], daily: [], googleCampaigns: [], coverage, connections, exchangeRates: [], warningCodes: [] };
const mutations = [], unexpected = [], errors = [];
let permissions = ["data.read", "imports.manage", "settings.manage"];
let failExecution = false;
let failAuthentication = false;
const browser = await chromium.launch({ headless: true, channel: "msedge" });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
  await context.route("**/*", async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) { unexpected.push(url.origin); return route.abort(); }
    if (!url.pathname.startsWith("/backend-api/")) return route.continue();
    const path = url.pathname.slice("/backend-api".length);
    const json = (value, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
    if (path === "/auth/me") return json({ user: { id: "synthetic", username: "synthetic", email: null, name: "화면 검증", role: "USER", isActive: true, inviteStatus: "ACTIVE" }, permissions, authorizationVersion: "v1" });
    if (path === "/storefront/summary") return json(summary);
    if (/\/source-connections\/.+\/authentication$/.test(path)) return json({ state: "READY",
      expiresAt: null, collectionCutoffAt: null, expiryKind: "UNKNOWN", canRefresh: !path.includes(connections[1].id),
      canReconnect: path.includes(connections[0].id), reconnectHelp: "관리자 로그인 연결 설정 필요", checkedAt: null });
    if (/\/source-connections\/.+\/authentication\/refresh$/.test(path)) {
      mutations.push({ path, body: request.postDataJSON() });
      if (failAuthentication) return json({ code: "PROVIDER_AUTH_REQUIRED" }, 400);
      return json({ state: "READY", message: "인증을 갱신하고 확인했습니다." });
    }
    if (path === "/source-coverage/schedule-warnings") return json({ items: [], history: [], automaticBackfill: false });
    if (/\/storefront\/connections\/.+\/runs$/.test(path)) return json({ items: [{ id: "old-run", fromDate: "2026-12-10", toDate: "2026-12-10", status: "FAILED", trigger: "SCHEDULED", startedAt: "2026-12-10T20:00:00Z", finishedAt: "2026-12-10T20:01:00Z", safeErrorCode: "PROVIDER_UNAVAILABLE" }], nextPage: null });
    if (path === "/sync-runs") { mutations.push({ path, body: request.postDataJSON() }); return json({ id: "synthetic-run" }, 202); }
    if (path === "/sync-runs/synthetic-run/execute-meta") {
      mutations.push({ path });
      return failExecution ? json({ code: "PROVIDER_UNAVAILABLE", message: "Synthetic failure" }, 503) : json({ status: "SUCCEEDED" });
    }
    unexpected.push(`${request.method()} ${path}`);
    return json({ message: "Unmocked API blocked" }, 503);
  });
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(error.message));
  const url = `${origin}/storefront?from=2026-12-09&to=2026-12-10`;
  await page.goto(url);
  await page.getByRole("heading", { name: "데이터 수동 수집", exact: true }).waitFor();
  const meta = page.getByRole("article", { name: "Meta 연결", exact: true });
  await meta.waitFor();
  assert.equal(await page.getByRole("link", { name: "데이터 수동 수집", exact: true }).count(), 1);
  assert.equal(await meta.getByRole("button", { name: "이 하루 동기화", exact: true }).isDisabled(), true);
  assert.equal(await page.locator(".collection-reports").getAttribute("open"), null);
  assert.equal(mutations.length, 0);
  for (const size of [{ width: 1440, height: 900 }, { width: 1366, height: 768 }]) {
    await page.setViewportSize(size);
    for (const button of await page.getByRole("button", { name: "이 하루 동기화", exact: true }).all()) {
      const box = await button.boundingBox();
      assert.ok(box && box.y + box.height < size.height, "Every provider action fits above the desktop fold");
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "No page horizontal overflow");
    await page.screenshot({ path: `${output}/desktop-${size.width}.png`, fullPage: true });
  }
  await meta.getByLabel("Meta 미완료 날짜 선택").selectOption("2026-12-10");
  assert.equal(await meta.getByLabel("Meta 수동 수집 날짜").inputValue(), "2026-12-10");
  await meta.getByRole("button", { name: "이 하루 동기화", exact: true }).click();
  await meta.getByText("수동 수집: 성공. 최신 상태를 확인하세요.").waitFor();
  assert.equal(mutations[0].body.connectionId, connections[1].id);
  assert.equal(mutations[0].body.fromDate, "2026-12-10");
  assert.equal(mutations[0].body.toDate, "2026-12-10");
  assert.equal(mutations[0].body.mode, "MANUAL");
  assert.equal(mutations[1].path, "/sync-runs/synthetic-run/execute-meta");
  await meta.getByRole("button", { name: "실행 이력", exact: true }).click();
  await meta.getByRole("heading", { name: "최근 실행 이력" }).waitFor();
  await meta.getByRole("button", { name: "이력 닫기", exact: true }).click();
  failExecution = true;
  await meta.getByRole("button", { name: "이 하루 동기화", exact: true }).click();
  await meta.getByRole("alert").waitFor();
  await meta.getByRole("button", { name: "전일 선택", exact: true }).click();
  await meta.getByRole("alert").waitFor({ state: "hidden" });
  const status = page.getByRole("region", { name: "날짜별 수집 상태" });
  await status.getByRole("checkbox", { name: /미완료만/ }).check();
  assert.equal(await status.locator("tbody tr").count(), 1);
  await status.getByLabel("수집 상태 채널 필터").selectOption("GOOGLE");
  await status.getByText("필터에 해당하는 수집 자료가 없습니다.").waitFor();
  await status.getByRole("button", { name: "필터 초기화" }).click();
  assert.equal(await status.locator("tbody tr").count(), 6);
  const google = page.getByRole("article", { name: "Google 연결", exact: true });
  await google.getByRole("button", { name: "인증 갱신", exact: true }).click();
  await google.getByText("인증을 갱신하고 확인했습니다.", { exact: true }).waitFor();
  assert.deepEqual(mutations.at(-1), { path: `/source-connections/${connections[2].id}/authentication/refresh`,
    body: { expectedUpdatedAt: connections[2].updatedAt } });
  failAuthentication = true;
  await google.getByRole("button", { name: "인증 갱신", exact: true }).click();
  await google.getByRole("alert").waitFor();
  await google.getByText("관리자 로그인 연결 설정 필요", { exact: true }).waitFor();
  assert.equal(await meta.getByRole("button", { name: "인증 갱신", exact: true }).count(), 0);
  assert.equal(await meta.getByRole("button", { name: "인증 확인", exact: true }).count(), 1);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => scrollTo(0, 0));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "No mobile page overflow");
  await page.screenshot({ path: `${output}/mobile.png`, fullPage: true });
  permissions = ["data.read"];
  await page.reload();
  await page.getByText("수동 동기화·실행 이력은 가져오기 관리 권한이 필요합니다.").waitFor();
  assert.equal(await page.getByRole("button", { name: "이 하루 동기화", exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "수집 중지", exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "인증 갱신", exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "다시 연결", exact: true }).count(), 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  console.log(JSON.stringify({ status: "PASS", screenshots: output, checks: ["1440/1366 desktop density", "390 mobile overflow", "explicit day required", "missing-day selection", "manual recovery request", "history", "failure feedback", "coverage filters", "read-only permissions"], realCollectionRequests: 0 }));
} finally { await browser.close(); }
