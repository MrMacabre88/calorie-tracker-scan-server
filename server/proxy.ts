/**
 * Optional forwarding mode. When UPSTREAM_URL is set, every /api/* request is relayed unchanged
 * (method, path + query, body, auth/token headers) to another copy of this server and the reply is
 * sent back as-is. Used so an older deployment URL (baked into released apps) can hand traffic to a
 * deployment in a region Google's Gemini API accepts.
 *
 *   UPSTREAM_URL  e.g. https://calorie-tracker-scan-us.onrender.com (no trailing slash needed)
 *   PROXY_SECRET  shared secret, set on BOTH servers. The forwarder adds it plus the real client IP
 *                 (x-proxied-client-ip); the upstream only trusts that IP when the secret matches,
 *                 so per-IP scan limits still apply to the real user, not to the forwarder.
 *
 * The body is buffered (capped at maxBytes) so a cold-starting upstream can be retried once.
 * Secrets, tokens and bodies are never logged.
 */
import type http from "node:http";

const FORWARD_REQUEST_HEADERS = ["content-type", "accept", "user-agent", "x-app-token", "authorization"];
const COPY_RESPONSE_HEADERS = [
  "content-type",
  "retry-after",
  "cache-control",
  "access-control-allow-origin",
  "access-control-allow-headers",
  "access-control-allow-methods",
];

export function upstreamBase(env: NodeJS.ProcessEnv = process.env): string {
  return (env.UPSTREAM_URL ?? "").trim().replace(/\/+$/, "");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function readBuffered(req: http.IncomingMessage, maxBytes: number): Promise<Buffer | "too_large"> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on("data", (c: Buffer) => {
      if (over) return;
      size += c.length;
      if (size > maxBytes) {
        over = true;
        resolve("too_large");
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!over) resolve(Buffer.concat(chunks));
    });
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, x-app-token",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  });
  res.end(JSON.stringify(body));
}

export const PROXY_UNAVAILABLE_MESSAGE = "Photo scanning is starting up or temporarily unavailable. Please try again in a minute.";

export async function forwardToUpstream(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: { base: string; secret: string; clientIp: string; maxBytes: number; fetchImpl?: typeof fetch; retryDelayMs?: number; timeoutMs?: number }
): Promise<void> {
  const { base, secret, clientIp, maxBytes, fetchImpl = fetch, retryDelayMs = 4000, timeoutMs = 120_000 } = opts;
  const method = req.method ?? "GET";
  let body: Buffer | undefined;
  if (method !== "GET" && method !== "HEAD") {
    const buf = await readBuffered(req, maxBytes);
    if (buf === "too_large") {
      res.on("finish", () => req.destroy());
      return sendJson(res, 413, { success: false, error: "Photo is too large." });
    }
    body = buf;
  }

  const headers: Record<string, string> = {};
  for (const name of FORWARD_REQUEST_HEADERS) {
    const v = req.headers[name];
    const s = Array.isArray(v) ? v[v.length - 1] : v;
    if (s) headers[name] = s;
  }
  if (secret) {
    headers["x-proxy-secret"] = secret;
    headers["x-proxied-client-ip"] = clientIp;
  }

  const url = `${base}${req.url ?? "/"}`;
  let lastStatus = 0;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const up = await fetchImpl(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
      lastStatus = up.status;
      // 502/503/504 from the platform edge = upstream waking up or restarting: retry once.
      if ([502, 503, 504].includes(up.status) && attempt < 2) {
        await up.arrayBuffer().catch(() => undefined);
        await sleep(retryDelayMs);
        continue;
      }
      const out: Record<string, string> = {};
      for (const name of COPY_RESPONSE_HEADERS) {
        const v = up.headers.get(name);
        if (v) out[name] = v;
      }
      const payload = Buffer.from(await up.arrayBuffer());
      res.writeHead(up.status, out);
      return void res.end(method === "HEAD" ? undefined : payload);
    } catch (error) {
      console.error(`[proxy] upstream call failed (attempt ${attempt}): ${(error as Error).name}`);
      if (attempt < 2) await sleep(retryDelayMs);
    }
  }
  console.error(`[proxy] giving up (last status ${lastStatus || "none"})`);
  return sendJson(res, 502, { success: false, error: PROXY_UNAVAILABLE_MESSAGE });
}
