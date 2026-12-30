import "reflect-metadata";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type { Request } from "express";
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import type { ExecutionContext } from "@nestjs/common";
import { HttpSecurityGuard } from "../auth/http-security.guard";
import { AuthenticatedMutationRateGuard } from "../auth/authenticated-mutation-rate.guard";
import type { AuthRequestSecurityService } from "../auth/request-security.service";
import type { AuthenticatedUser } from "../auth/auth.types";
import { TabletCheckController } from "./tablet-check.controller";
import { tabletCheckEnabled } from "./tablet-device";

const origin = "https://fixture.invalid";
const admin = { id: "test", role: "SUPER_ADMIN" } as AuthenticatedUser;
const web = { headers: { origin } } as Request;
const native = { headers: {}, is: () => "application/json" } as unknown as Request;
const hash = (v: Buffer | string) => createHash("sha256").update(v).digest("hex");
const fixture = () => {
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const exported = keys.publicKey.export({ type: "spki", format: "der" });
  const proof = randomBytes(32).toString("hex");
  return {
    proof, code: hash(proof).slice(0, 16), fingerprint: hash(exported),
    claim: (site = origin, p = proof) => ({ proof: p, publicKey: exported.toString("base64"),
      signature: sign("sha256", Buffer.from("patima-tablet/v1\n" + site + "\n" + p), keys.privateKey).toString("base64") }),
  };
};
function run(work: (api: TabletCheckController, device: ReturnType<typeof fixture>) => void) {
  const device = fixture();
  const env = process.env;
  try {
    process.env = { SMARTSTORE_READ: "true", SMARTSTORE_TABLET_CHECK_ENABLED: "true",
      SMARTSTORE_TABLET_ORIGIN: origin, SMARTSTORE_TABLET_DEVICE_SHA256: device.fingerprint };
    work(new TabletCheckController(), device);
  } finally { process.env = env; }
}

test("Off unless explicitly configured. Never mixed with the order collector.", () => run(api => {
  assert.equal(tabletCheckEnabled(), true);
  for (const override of [{ SMARTSTORE_READ: "false" }, { SMARTSTORE_TABLET_ORIGIN: "http://fixture.invalid" },
    { SMARTSTORE_TABLET_DEVICE_SHA256: "bad" }, { SMARTSTORE_TABLET_CHECK_ENABLED: "" },
    { SMARTSTORE_TABLET_ENABLED: "true" }]) {
    assert.equal(tabletCheckEnabled({ ...process.env, ...override }), false);
  }
  delete process.env.SMARTSTORE_TABLET_CHECK_ENABLED;
  assert.throws(() => api.status(admin), NotFoundException);
  assert.throws(() => api.claim(native, {}), NotFoundException);
}));

test("Only the approving super administrator can view or cancel. No browser claims.", () => run((api, d) => {
  const other = { ...admin, id: "other" };
  const body = { code: d.code };
  assert.throws(() => api.start({ ...admin, role: "ADMIN" }, web, body), ForbiddenException);
  assert.throws(() => api.start(admin, native, body), ForbiddenException);
  assert.throws(() => api.start(admin, web, { code: d.fingerprint }));
  assert.throws(() => api.start(admin, web, { ...body, storeId: "x" }));
  const { check } = api.start(admin, web, body);
  assert(check);
  assert.deepEqual(api.status(other), { check: null });
  assert.throws(() => api.end(other, web, { id: check.id }), ForbiddenException);
  assert.throws(() => api.start(other, web, {code: fixture().code}), ConflictException);
  for (const headers of [{ origin }, { cookie: "fixture" }, { "sec-fetch-mode": "cors" },
    { authorization: "fixture" }, { "x-csrf-token": "fixture" }, { referer: origin }])
    assert.throws(() => api.claim({ ...native, headers } as Request, d.claim()), ForbiddenException);
  api.end(admin, web, { id: check.id });
  assert.throws(() => api.claim(native, d.claim()), ForbiddenException);
  assert.throws(() => api.start(admin, web, body), ConflictException);
}));

test("A registered signature proves the device once, yields no order job and cannot issue a grant.", () => run((api, d) => {
  assert.throws(() => api.claim(native, d.claim()), ForbiddenException);
  api.start(admin, web, { code: d.code });
  assert.throws(() => api.claim(native, fixture().claim(origin, d.proof)), ForbiddenException);
  assert.throws(() => api.claim(native, d.claim("https://other.invalid")), ForbiddenException);
  assert.throws(() => api.claim(native, d.claim(origin, fixture().proof)), ForbiddenException);
  assert.equal(api.status(admin).check?.verified, null);
  assert.deepEqual(api.claim(native, d.claim()), { verified: true });
  const result = api.status(admin).check;
  assert(result?.verified);
  assert.deepEqual(Object.keys(result).sort(), ["expires", "id", "verified"]);
  assert.throws(() => api.claim(native, d.claim()), ForbiddenException);
  assert.throws(() => api.grant(native, { jobId: result.id, proof: d.proof }), ForbiddenException);
  assert.throws(() => api.page(native, { jobId: result.id, proof: d.proof }), ForbiddenException);
  assert.equal(api.status(admin).check?.preview, undefined);
}));

test("Only the marked native POST uses device proof. Browser routes keep both global checks.", async () => {
  const calls: string[] = [];
  const guards = {
    assertTrustedTransport: () => calls.push("transport"),
    assertGeneralRead: () => calls.push("ip limit"),
    assertGeneralMutationTransport: () => calls.push("browser origin and csrf"),
    assertAuthenticatedMutationRate: () => calls.push("user limit"),
  } as unknown as AuthRequestSecurityService;
  const transport = new HttpSecurityGuard(guards);
  const rate = new AuthenticatedMutationRateGuard(guards);
  const path = "/api/smartstore/v1/tablet/claim";
  const { claim, start } = TabletCheckController.prototype;
  const check = async (url: string, handler: typeof claim | typeof start, headers = {}) => {
    calls.length = 0;
    const request = { ...native, headers, originalUrl: url, method: "POST" };
    const ctx = { getHandler: () => handler, switchToHttp: () => ({ getRequest: () => request }) } as unknown as ExecutionContext;
    await transport.canActivate(ctx);
    await rate.canActivate(ctx);
    return calls.slice();
  };
  assert.deepEqual(await check(path, claim), ["transport", "ip limit"]);
  await assert.rejects(check(path, claim, { cookie: "fixture" }), ForbiddenException);
  const usual = ["transport", "browser origin and csrf", "user limit"];
  assert.deepEqual(await check(path, start), usual);
  for (const url of [path + "/", path + "?x=1", path + "-other", "/api/smartstore/v1/tablet/check",
    "/api/smartstore/v1/sync-batches", "/api/source-connections"]) assert.deepEqual(await check(url, claim), usual);
});

test("The window closes after three minutes and results disappear after five minutes", t => run((api, d) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  api.start(admin, web, { code: d.code });
  t.mock.timers.tick(180000);
  assert.throws(() => api.claim(native, d.claim()), ForbiddenException);
  const next = fixture().proof;
  api.start(admin, web, { code: hash(next).slice(0, 16) });
  api.claim(native, d.claim(origin, next));
  t.mock.timers.tick(300000);
  assert.deepEqual(api.status(admin), { check: null });
}));
