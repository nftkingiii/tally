import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { createApp, MAX_BODY, type Params } from "./app.ts";
import { requestLine } from "./log.ts";

const handle = createApp();
const minerYaml = readFileSync(new URL("../tally.yaml", import.meta.url));

const LIMIT_PER_MINUTE = Number(process.env.TALLY_LIMIT_PER_MINUTE ?? 240);
const hits = new Map<string, { count: number; reset: number }>();

function allowed(ip: string): boolean {
  const now = Date.now();
  const hit = hits.get(ip);
  if (!hit || hit.reset < now) {
    if (hits.size > 10_000) hits.clear();
    hits.set(ip, { count: 1, reset: now + 60_000 });
    return true;
  }
  return ++hit.count <= LIMIT_PER_MINUTE;
}

function clientIp(req: IncomingMessage): string {
  const forwarded = req.headers["x-real-ip"] ?? req.headers["x-forwarded-for"];
  const raw = (Array.isArray(forwarded) ? forwarded[0] : forwarded) ?? req.socket.remoteAddress ?? "unknown";
  return raw.split(",")[0]!.trim();
}

async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) return null;
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** JSON values that are objects are kept as JSON text so the parser can read them as structured documents. */
function paramsFromJson(text: string): Params | null {
  try {
    const o = JSON.parse(text);
    if (!o || typeof o !== "object" || Array.isArray(o)) return null;
    const out: Params = {};
    for (const [k, v] of Object.entries(o)) out[k] = typeof v === "string" ? v : JSON.stringify(v);
    return out;
  } catch {
    return null;
  }
}

const server = createServer(async (req, res) => {
  const started = performance.now();
  const url = new URL(req.url ?? "/", "http://tally");
  const ip = clientIp(req);
  let status = 0;
  let error: string | undefined;
  const send = (code: number, body: unknown) => {
    status = code;
    if (body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string") {
      error = (body as { error: string }).error;
    }
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  // inputs are synthetic invoice data: the first 300 characters of each are logged so requests can be debugged
  const logged = new URLSearchParams();
  try {
    if (req.method !== "GET" && req.method !== "POST") return send(405, { error: "method_not_allowed" });
    if (url.pathname === "/health") return send(200, { status: "ok" });
    if (url.pathname === "/tally.yaml") {
      status = 200;
      res.writeHead(200, { "content-type": "application/yaml" });
      return res.end(minerYaml);
    }
    if (!allowed(ip)) return send(429, { error: "rate_limited" });
    let params: Params = Object.fromEntries(url.searchParams);
    if (req.method === "POST") {
      const text = await readBody(req);
      if (text === null) return send(413, { error: "body_too_large", max: MAX_BODY });
      const fromBody = paramsFromJson(text);
      // a body that is not a JSON object is read as the question itself
      params = { ...params, ...(fromBody ?? (text.trim() ? { question: text } : {})) };
    }
    for (const [k, v] of Object.entries(params)) logged.set(k, v.slice(0, 300));
    const reply = handle(url.pathname, params);
    send(reply.status, reply.body);
  } catch {
    if (!res.headersSent) send(500, { error: "internal_error" });
  } finally {
    console.log(requestLine({ at: new Date(), route: url.pathname, query: logged, status, error, ms: performance.now() - started, ip }));
  }
});

const port = Number(process.env.PORT ?? 8080);
server.listen(port, process.env.HOST ?? "0.0.0.0", () => console.log(`tally listening on ${port}`));
