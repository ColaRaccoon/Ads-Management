require("reflect-metadata");
const test = require("node:test");
const assert = require("node:assert/strict");
const { verifyRollingConnections } = require("../apps/api/dist/common/prisma.service");

const cloud = { APP_ENV: "production", DEPLOYMENT_MODE: "cloud_container", PRISMA_CONNECTION_LIMIT: "3" };
const client = limit => ({ $queryRaw: async ([sql]) => {
  assert.match(sql, /rolname = current_user/);
  return limit == null ? [] : [{ limit }];
} });

for (const [pool, previous, required] of [["runtime", 5, 8], ["report", 3, 6]]) {
  test(pool + " capacity accounts for both generations and only its own workers", async () => {
    for (const bad of [undefined, previous, required - 1]) {
      await assert.rejects(verifyRollingConnections(client(bad), pool, cloud), /INSUFFICIENT_ROLLING_CONNECTIONS/);
    }
    await verifyRollingConnections(client(required), pool, cloud);
    await verifyRollingConnections(client(required - 2), pool, { ...cloud, PRISMA_CONNECTION_LIMIT: "2" });
    await verifyRollingConnections(client(-1), pool, cloud);
  });
}

test("non-cloud environments need no extra database probe", async () => {
  await verifyRollingConnections({}, "runtime", {});
  await verifyRollingConnections({}, "report", { ...cloud, DEPLOYMENT_MODE: "local_lan" });
});
