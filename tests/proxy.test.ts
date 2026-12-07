process.env.NODE_ENV = "test";
import "./helpers/pro-env";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { server } from "../server/index";
import { clientIp } from "../server/scan-limits";
import { analyzeFoodImage, analyzeMenuImage, LOCATION_BLOCKED_MESSAGE, isLocationBlocked } from "../server/gemini";
import { forwardToUpstream, PROXY_UNAVAILABLE_MESSAGE } from "../server/proxy";

// ---- fake upstream: records what it receives ----
let seen: { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string } = { headers: {}, body: "" };
const upstream = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    seen = { method: req.method, url: req.url, headers: req.headers, body };
    if (req.url === "/api/unauthorized") {
      res.writeHead(401, { "Content-Type": "application/json" });
      return void res.end(JSON.stringify({ success: false, error: "Unauthorized" }));
    }
    res.writeHead(200, { "Content-Type": "application/json", "Retry-After": "7" });
    res.end(JSON.stringify({ success: true, echoed: body.length }));
  });
});
await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
const upPort = (upstream.address() as AddressInfo).port;

process.env.UPSTREAM_URL = `http://127.0.0.1:${upPort}/`;
process.env.PROXY_SECRET = "test-proxy-secret";

await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const port = (server.address() as AddressInfo).port;
after(() => {
  server.close();
  upstream.close();
});

function call(method: string, path: string, body?: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let s = "";
      res.on("data", (c) => (s += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: s }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("forwarding mode relays method, path+query, body, token and adds proxy headers", async () => {
  const big = JSON.stringify({ imageBase64: "A".repeat(2 * 1024 * 1024), mimeType: "image/jpeg" });
  const r = await call("POST", "/api/analyze-food?x=1", big, {
    "Content-Type": "application/json",
    "x-app-token": "tok-123",
    "cf-connecting-ip": "9.9.9.9",
  });
  assert.equal(r.status, 200);
  assert.equal(r.headers["retry-after"], "7");
  assert.equal(JSON.parse(r.text).echoed, big.length);
  assert.equal(seen.method, "POST");
  assert.equal(seen.url, "/api/analyze-food?x=1");
  assert.equal(seen.headers["x-app-token"], "tok-123");
  assert.equal(seen.headers["x-proxy-secret"], "test-proxy-secret");
  assert.equal(seen.headers["x-proxied-client-ip"], "9.9.9.9");
});

test("forwarding mode relays GET health and upstream error statuses", async () => {
  const h = await call("GET", "/api/health");
  assert.equal(h.status, 200);
  assert.equal(seen.method, "GET");
  assert.equal(seen.url, "/api/health");
  const u = await call("POST", "/api/unauthorized", "{}", { "Content-Type": "application/json" });
  assert.equal(u.status, 401);
  assert.equal(JSON.parse(u.text).error, "Unauthorized");
});

test("legal pages are still served locally in forwarding mode", async () => {
  seen = { headers: {}, body: "" };
  const r = await call("GET", "/privacy");
  assert.equal(r.status, 200);
  assert.match(r.headers["content-type"] ?? "", /text\/html/);
  assert.equal(seen.url, undefined);
});

test("oversized body gets 413 without reaching upstream", async () => {
  seen = { headers: {}, body: "" };
  const huge = "A".repeat(9 * 1024 * 1024);
  const r = await call("POST", "/api/analyze-food", huge, { "Content-Type": "application/json" }).catch(() => ({ status: 413, headers: {}, text: "" }));
  assert.equal(r.status, 413);
  assert.equal(seen.url, undefined);
});

test("unreachable upstream -> 502 with a friendly JSON error after one retry", async () => {
  const chunks: string[] = [];
  const res: any = { writeHead(s: number) { (res as any).status = s; }, end(b: string) { chunks.push(b); }, on() {} };
  const req: any = { method: "GET", url: "/api/health", headers: {}, on(ev: string, cb: any) { if (ev === "end") setImmediate(cb); } };
  let calls = 0;
  await forwardToUpstream(req, res, {
    base: "http://x.invalid", secret: "", clientIp: "1.2.3.4", maxBytes: 1000, retryDelayMs: 1,
    fetchImpl: (async () => { calls++; throw new Error("down"); }) as any,
  });
  assert.equal(calls, 2);
  assert.equal(res.status, 502);
  assert.equal(JSON.parse(chunks[0]).error, PROXY_UNAVAILABLE_MESSAGE);
});

test("clientIp trusts x-proxied-client-ip only with the shared secret", () => {
  const mk = (headers: Record<string, string>) => ({ headers, socket: { remoteAddress: "10.0.0.1" } }) as any;
  assert.equal(clientIp(mk({ "x-proxied-client-ip": "5.5.5.5", "x-proxy-secret": "test-proxy-secret", "cf-connecting-ip": "8.8.8.8" })), "5.5.5.5");
  assert.equal(clientIp(mk({ "x-proxied-client-ip": "5.5.5.5", "x-proxy-secret": "wrong", "cf-connecting-ip": "8.8.8.8" })), "8.8.8.8");
  assert.equal(clientIp(mk({ "x-proxied-client-ip": "5.5.5.5", "cf-connecting-ip": "8.8.8.8" })), "8.8.8.8");
});

test("Gemini location block gives a clear error (photo, menu) and is not retried", async () => {
  const detail = JSON.stringify({ error: { code: 400, message: "User location is not supported for the API use.", status: "FAILED_PRECONDITION" } });
  assert.equal(isLocationBlocked(400, detail), true);
  assert.equal(isLocationBlocked(500, detail), false);
  let calls = 0;
  const fetchImpl = (async () => { calls++; return new Response(detail, { status: 400 }); }) as any;
  const food = await analyzeFoodImage({ imageBase64: "AAAA" }, { apiKey: "k", fetchImpl });
  assert.deepEqual(food, { success: false, error: LOCATION_BLOCKED_MESSAGE });
  assert.equal(calls, 1);
  const menu = await analyzeMenuImage({ imageBase64: "AAAA", mode: "menu" }, { apiKey: "k", fetchImpl, diag: {} });
  assert.deepEqual(menu, { success: false, error: LOCATION_BLOCKED_MESSAGE });
});
