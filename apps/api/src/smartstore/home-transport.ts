import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { isIPv4 } from "node:net";
import { createInterface } from "node:readline";
import { NaverRequestError } from "./domain/naver-request";

const executable = "/usr/local/bin/smartstore-home";
const key = (value: unknown) => typeof value === "string" && /^[A-Za-z0-9+/]{43}=$/.test(value)
  && Buffer.from(value, "base64").some(b => b !== 0);

export function homeConfig(env = process.env, check = () => accessSync(executable, constants.X_OK)) {
  if (env.SMARTSTORE_HOME_ENABLED !== "true" || !env.SMARTSTORE_HOME_CONFIG) return;
  try {
    const { endpoint, address, privateKey, publicKey, presharedKey } = JSON.parse(env.SMARTSTORE_HOME_CONFIG);
    if (typeof endpoint !== "string" || !/^[a-zA-Z0-9.-]{1,253}:[1-9]\d{0,4}$/.test(endpoint) ||
        Number(endpoint.split(":")[1]) > 65535 || typeof address !== "string" || !isIPv4(address) ||
        !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address) ||
        !key(privateKey) || !key(publicKey) || (presharedKey != null && !key(presharedKey))) return;
    check();
    return { endpoint, address, privateKey, publicKey, presharedKey };
  } catch { return; }
}

export function homeRequest(input: Parameters<typeof fetch>[0], init: RequestInit = {}) {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  const method = init.method ?? "GET";
  const path = url.pathname;
  const orders = "/external/v1/pay-order/seller/product-orders";
  const allowed = method === "POST" ? [orders + "/query", "/external/v1/oauth2/token"] :
    method === "GET" ? [orders, orders + "/last-changed-statuses"] : [];
  if (url.origin !== "https://api.commerce.naver.com" || url.username || url.password || url.hash ||
      !allowed.includes(path) || (init.body != null && typeof init.body !== "string" && !(init.body instanceof URLSearchParams)))
    throw new NaverRequestError("NAVER_HOME_INVALID");
  return { path, method, query: url.search.slice(1), body: init.body?.toString() ?? "",
    authorization: new Headers(init.headers).get("authorization") ?? "" };
}

// One process per explicitly selected batch. No global routing or direct fallback.
export function homeTransport(config: NonNullable<ReturnType<typeof homeConfig>>,
  launch = () => spawn(executable, [], { stdio: ["pipe", "pipe", "ignore"], env: { GOMAXPROCS: "2" } })) {
  const child = launch();
  const lines = createInterface({ input: child.stdout });
  const pending = new Map<number, { resolve: (v: Response) => void; reject: () => void }>();
  let sequence = 0;
  let closed = false;
  const fail = () => new NaverRequestError("NAVER_HOME_UNAVAILABLE");
  function close() {
    if (closed) return;
    closed = true;
    for (const waiter of pending.values()) waiter.reject();
    pending.clear();
    lines.close();
    child.stdin.destroy();
    child.kill();
  }
  child.on("error", close).on("close", close);
  child.stdin.on("error", close);
  child.stdout.on("error", close);
  lines.on("error", close).on("line", line => {
    try {
      const { ID, Status, Body, RetryAfter, Trace } = JSON.parse(line);
      const waiter = pending.get(ID);
      if (!waiter || !Number.isInteger(Status) || Status < 200 || Status >= 600 ||
          (Status >= 300 && Status < 400) || typeof Body !== "string") return close();
      const response = new Response(Buffer.from(Body, "base64"), { status: Status, headers: {
        "retry-after": RetryAfter, "GNCP-GW-Trace-ID": Trace,
      } });
      pending.delete(ID);
      waiter.resolve(response);
    } catch { close(); }
  });
  child.stdin.write(JSON.stringify(config) + "\n");
  const transport: typeof fetch = async (input, init) => {
    const request = homeRequest(input, init);
    const signal = init?.signal;
    signal?.throwIfAborted();
    if (closed || pending.size >= 16) throw fail();
    const id = ++sequence;
    return new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(close, 20000);
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", close); };
      pending.set(id, {
        resolve: value => { cleanup(); resolve(value); },
        reject: () => { cleanup(); reject(fail()); },
      });
      signal?.addEventListener("abort", close, { once: true });
      child.stdin.write(JSON.stringify({ id, ...request }) + "\n");
    });
  };
  return { transport, close };
}
