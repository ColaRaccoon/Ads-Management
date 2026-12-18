import assert from "node:assert/strict";
import test, { after } from "node:test";
import { authCoordinator } from "../apps/web/src/features/auth/auth-coordination";
import { QueryClient } from "@tanstack/react-query";
import { ApiError } from "../apps/web/src/lib/api";
import { readMessage, retrySalesRead, salesRead } from "../apps/web/src/app/sales/sales-read";

// Node also supplies BroadcastChannel. Close the session listener in this test process.
after(() => {
  const channel = Reflect.get(authCoordinator, "channel");
  channel?.close();
});

test("transient failures recover, with two retries at most", async () => {
  const client = new QueryClient();
  let attempts = 0;
  const result = await client.fetchQuery({
    ...salesRead<number>("/sales/test"),
    queryKey: ["sales"],
    retryDelay: 0,
    queryFn: async () => {
      if (++attempts < 3) throw new ApiError(500, "temporary");
      return 12;
    }
  });
  assert.equal(result, 12);
  assert.equal(attempts, 3);
  assert.equal(retrySalesRead(2, new ApiError(503, "busy")), false);
  assert.equal(retrySalesRead(0, new TypeError("network")), true);
  assert.equal(retrySalesRead(0, new DOMException("", "TimeoutError")), true);
  assert.equal(retrySalesRead(0, new DOMException("", "AbortError")), false);
  for (const status of [400, 401, 403, 409, 429]) {
    assert.equal(retrySalesRead(0, new ApiError(status, "stop")), false);
  }
  client.clear();
});

test("only a successful result can show the empty result message", () => {
  const loading = { isFetching: true, isPending: true, isPaused: false, isError: false, failureCount: 0, data: undefined };
  assert.match(readMessage(loading, true)!, /오래/);
  assert.match(readMessage({ ...loading, failureCount: 1 }, true)!, /재시도/);
  const failed = { ...loading, isPending: false, isFetching: false, isError: true };
  assert.match(readMessage(failed, false)!, /실패/);
  assert.match(readMessage({ ...failed, data: [] }, false)!, /이전 결과/);
  assert.equal(readMessage({ ...failed, isError: false, data: [] }, false), null);
});
