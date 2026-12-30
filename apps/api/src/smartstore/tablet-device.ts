import { createHash, createPublicKey, verify } from "node:crypto";
import { ForbiddenException, SetMetadata, type ExecutionContext } from "@nestjs/common";
import type { Request } from "express";
import { input, type Input } from "./query";

// A signed native request has no web session or CSRF cookie. This policy
// belongs only to the three marked native POST handlers. The controller
// requires the signed claim and its one-use high entropy proof on later calls.
const verificationHandler = Symbol("smartstore.tablet.check");
export const NativeTabletCheck = () => SetMetadata(verificationHandler, true);
export function isNativeTabletCheck(context: ExecutionContext, request: Request) {
  return request.method === "POST" && /^\/api\/smartstore\/v1\/tablet\/(claim|grant|page)$/.test(request.originalUrl) &&
    Reflect.getOwnMetadata(verificationHandler, context.getHandler()) === true;
}
export function requireNativeRequest(req: Request) {
  if (["origin", "cookie", "authorization", "x-csrf-token", "referer"].some(k => k in req.headers) ||
      Object.keys(req.headers).some(k => k.startsWith("sec-fetch-")) || !req.is("application/json")) denied();
}

export function tabletCheckEnabled(env = process.env) {
  return env.SMARTSTORE_READ === "true" && env.SMARTSTORE_TABLET_CHECK_ENABLED === "true" &&
    env.SMARTSTORE_TABLET_ENABLED !== "true" && !!tabletDevice(env);
}

export function tabletDevice(env = process.env) {
  const origin = env.SMARTSTORE_TABLET_ORIGIN;
  const fingerprint = env.SMARTSTORE_TABLET_DEVICE_SHA256?.toLowerCase();
  if (!origin || !fingerprint || !/^[0-9a-f]{64}$/.test(fingerprint)) return;
  try {
    const url = new URL(origin);
    if (origin !== url.origin || url.protocol !== "https:" || url.port ||
        !/^(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$/.test(url.hostname)) return;
    return { origin, fingerprint };
  } catch { return; }
}

export function denied(): never {
  throw new ForbiddenException({ code: "TABLET_DENIED", message: "기기 등록과 웹의 수집 승인을 확인해 주세요." });
}

export function proofHash(value: unknown) {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) denied();
  return createHash("sha256").update(value).digest("hex");
}

// The short code displayed to the operator is a digest prefix. It cannot be
// used as the bearer proof, and a signed claim is bound to this HTTPS origin.
export function authenticateDevice(body: Input) {
  input(body, ["proof", "publicKey", "signature"]);
  const hash = proofHash(body.proof);
  const device = tabletDevice();
  if (!device || typeof body.publicKey !== "string" || typeof body.signature !== "string" ||
      body.publicKey.length > 180 || body.signature.length > 120) denied();
  try {
    const der = Buffer.from(body.publicKey, "base64");
    if (der.toString("base64") !== body.publicKey ||
        createHash("sha256").update(der).digest("hex") !== device.fingerprint) denied();
    const pub = createPublicKey({ key: der, format: "der", type: "spki" });
    if (pub.asymmetricKeyType !== "ec" || pub.asymmetricKeyDetails?.namedCurve !== "prime256v1" ||
        !verify("sha256", Buffer.from("patima-tablet/v1\n" + device.origin + "\n" + body.proof),
          pub, Buffer.from(body.signature, "base64"))) denied();
    return hash;
  } catch { return denied(); }
}
