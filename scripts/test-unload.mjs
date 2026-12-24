// Integration test for the unload control route, against a STUB basalt
// server (never the live one — unloading is destructive):
//
//   POST /basalt-monitor/api/unload  ->  POST <stub>/unload
//
// Checks: method gating (GET -> 405), fail-closed fence (no peer -> 503),
// the proxied request's shape (bearer key, JSON content-type, no Origin),
// and relaying of both a success and an upstream error answer.
import { EventEmitter } from "node:events";
import http from "node:http";
import { createRequire } from "node:module";

const require_ = createRequire(import.meta.url);
const mod = await import("../lib/index.js");

// --- stub basalt server ---
let stubReply = { status: 200, body: { ok: true, unloaded: true } };
let lastCall = null;
const stub = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    lastCall = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: Buffer.concat(chunks).toString(),
    };
    res.writeHead(stubReply.status, { "content-type": "application/json" });
    res.end(JSON.stringify(stubReply.body));
  });
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const stubUrl = `http://127.0.0.1:${stub.address().port}`;

// --- fake DSH host ---
let route = null;
const disposers = [];
const ctx = {
  logger: { warn: () => {}, info: () => {} },
  webServer: {
    register: (r) => {
      if (route) throw new Error("duplicate route");
      route = r;
      return () => { route = null; };
    },
  },
  effect: (fn, label) => { const d = fn(); if (typeof d === "function") disposers.push(d); return d; },
};

const validated = mod.Config({
  baseUrl: stubUrl,
  apiKey: "test-key",
  apiKeyEnv: "BASALT_API_KEY",
  credentialsFile: "/nonexistent",
});
mod.apply(ctx, validated);
if (!route) throw new Error("no route registered");

const ADMITTED_PEER = { id: "test-peer", principal: { kind: "owner" } };

function call(method, pathname, body, peer = ADMITTED_PEER) {
  return new Promise((resolve, reject) => {
    const req = Object.assign(new EventEmitter(), { url: pathname, method, headers: {} });
    const res = {
      statusCode: 0, headersSent: false, body: "",
      writeHead(code, hdrs) { this.statusCode = code; this.headersSent = true; this.hdrs = hdrs; },
      end(chunk) { if (chunk) this.body += chunk; resolve({ code: this.statusCode, body: this.body }); },
    };
    try {
      route.handler(req, res, peer);
      if (body != null) req.emit("data", Buffer.from(body));
      req.emit("end");
    } catch (e) { reject(e); }
  });
}

let failures = 0;
const check = (name, cond, detail) => {
  console.log(cond ? `  ok  ${name}` : `  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  if (!cond) failures++;
};

// 1. GET on the control route is not proxied. basalt itself answers GET on
// its control routes with 404 "not found" (they are POST-only), so mirror that.
const g = await call("GET", "/basalt-monitor/api/unload", null);
check("GET -> 404 (basalt parity)", g.code === 404, `got ${g.code}`);

// 2. Other methods on unknown paths still hit the method gate.
const m = await call("POST", "/basalt-monitor/api/nope", "{}");
check("POST unknown path -> 405", m.code === 405, `got ${m.code}`);

// 3. Unadmitted request fails closed.
const dn = await call("POST", "/basalt-monitor/api/unload", "{}", null);
check("no peer -> 503", dn.code === 503, `got ${dn.code}`);

// 4. Happy path: proxied shape + relayed success.
const okRes = await call("POST", "/basalt-monitor/api/unload", "{}");
const okJson = JSON.parse(okRes.body);
check("success -> 200 ok", okRes.code === 200 && okJson.ok === true, okRes.body.slice(0, 200));
check("upstream status relayed", okJson.upstream && okJson.upstream.status === 200);
check("upstream body relayed", okJson.upstream && okJson.upstream.body && okJson.upstream.body.unloaded === true);
check("stub saw POST /unload", lastCall && lastCall.method === "POST" && lastCall.url === "/unload",
  lastCall ? `${lastCall.method} ${lastCall.url}` : "no call");
check("bearer key forwarded", lastCall && lastCall.headers.authorization === "Bearer test-key",
  lastCall && String(lastCall.headers.authorization));
check("json content-type", lastCall && lastCall.headers["content-type"] === "application/json",
  lastCall && String(lastCall.headers["content-type"]));
check("no Origin header (own-page check passes)", lastCall && lastCall.headers.origin === undefined,
  lastCall && String(lastCall.headers.origin));

// 5. Upstream error is relayed with its status.
stubReply = { status: 409, body: { error: { message: "model already unloaded" } } };
const errRes = await call("POST", "/basalt-monitor/api/unload", "{}");
const errJson = JSON.parse(errRes.body);
check("upstream 409 relayed", errRes.code === 409 && errJson.ok === false, errRes.body.slice(0, 200));
check("upstream error message relayed",
  errJson.upstream && errJson.upstream.body && errJson.upstream.body.error.message === "model already unloaded");

for (const d of disposers) { try { await d(); } catch {} }
stub.close();
if (failures) { console.error(`INTEGRATION FAILED (${failures})`); process.exit(1); }
console.log("UNLOAD INTEGRATION OK");
process.exit(0);