require("reflect-metadata");
const test = require("node:test");
const assert = require("node:assert/strict");
const { SalesMetricsService } = require("../apps/api/dist/sales/sales-metrics.service");
const { ApiExceptionFilter } = require("../apps/api/dist/common/api-exception.filter");
const { Prisma } = require("@prisma/client");

test("only overlapping page reads of the same period share orders, including on failure", async () => {
  const service = new SalesMetricsService({});
  let calls = 0;
  service.cafe24SalesLines = async () => {
    if (++calls === 1) throw new Error("temporary failure");
    return calls;
  };
  const range = { from: "2026-12-01", to: "2026-12-17" };
  const first = service.salesPageLines(range);
  assert.equal(first, service.salesPageLines({ ...range }));
  const second = service.salesPageLines({ ...range, to: "2026-12-16" });
  await assert.rejects(first, /temporary failure/);
  assert.equal(await second, 2);
  const retry = service.salesPageLines(range);
  assert.equal(retry, service.salesPageLines(range));
  assert.equal(await retry, 3);
  assert.equal(await service.salesPageLines(range), 4);
});

test("pool error codes are logged internally without SQL or Prisma metadata", () => {
  const filter = new ApiExceptionFilter();
  let log, payload;
  filter.logger.error = message => { log = JSON.parse(message); };
  const response = { setHeader() {}, status() { return this; }, json(value) { payload = value; } };
  const context = { getRequest: () => ({ headers: {}, url: "/api/sales" }), getResponse: () => response };
  for (const code of ["P2024", "P2037"]) {
    filter.catch(new Prisma.PrismaClientKnownRequestError("sensitive SQL", {
      code, clientVersion: "test", meta: { detail: "sensitive data" }
    }), { switchToHttp: () => context });
    assert.equal(log.prismaCode, code);
    assert.doesNotMatch(JSON.stringify(payload), /P20|sensitive/);
    assert.doesNotMatch(JSON.stringify(log), /sensitive/);
  }
});
