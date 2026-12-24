// Integration test: simulates the DSH host, mounts the real server half,
// and exercises the /basalt-monitor/api routes against the live basalt server.
import { createRequire } from "node:module";

const require_ = createRequire(import.meta.url);
const mod = await import("../lib/index.js");

// --- fake host ---
let route = null;
const disposers = [];
const ctx = {
  logger: { warn: (...a) => console.log("[warn]", ...a), info: () => {} },
  webServer: {
    register: (r) => {
      if (route) throw new Error("duplicate route");
      route = r;
      return () => { route = null; };
    },
  },
  effect: (fn, label) => { const d = fn(); if (typeof d === "function") disposers.push(d); return d; },
};

const config = {
  baseUrl: process.env.BASALT_URL || "http://ridapc.tailc8b243.ts.net:8080",
  apiKey: "",
  apiKeyEnv: "BASALT_API_KEY",
  credentialsFile: process.env.HOME + "/.dsh/.credentials.yaml",
};

// validate config through the real schema (like the loader does)
const validated = mod.Config(config);
console.log("[config]", JSON.stringify(validated));

mod.apply(ctx, validated);
if (!route) throw new Error("no route registered");
console.log("[route]", route.kind, route.path, "auth:", route.auth);

// DSH >= 0.3.0: the carrier admits the request and passes the Peer to the
// handler. The fake host supplies a stand-in Peer; passing null simulates a
// request the carrier did not admit (must fail closed).
const ADMITTED_PEER = { id: "test-peer", principal: { kind: "owner" } };
function call(pathname, peer = ADMITTED_PEER) {
  return new Promise((resolve, reject) => {
    const req = { url: pathname, method: "GET", headers: {} };
    const res = {
      statusCode: 0, headersSent: false, body: "",
      writeHead(code, hdrs) { this.statusCode = code; this.headersSent = true; this.hdrs = hdrs; },
      end(chunk) { if (chunk) this.body += chunk; resolve({ code: this.statusCode, body: this.body, hdrs: this.hdrs }); },
    };
    try { route.handler(req, res, peer); } catch (e) { reject(e); }
  });
}

// wait for the collector to get its first snapshot
await new Promise((r) => setTimeout(r, 3500));

const st = await call("/basalt-monitor/api/status");
console.log("[status]", st.code, st.body.slice(0, 200));

const state = await call("/basalt-monitor/api/state");
console.log("[state] http", state.code, "bytes", state.body.length);
const j = JSON.parse(state.body);
if (!j.ok || !j.value || !j.value.view) { console.error("FAILED state payload", j); process.exit(1); }
const v = j.value.view;
console.log("[view] model:", v.server.model, "| state:", v.connection, "| gpu temp:", v.gpus[0]?.tempC + "°C",
  "| placement:", v.placement.vramPct.toFixed(1) + "/" + v.placement.pciePct.toFixed(1) + "/" + v.placement.ramPct.toFixed(1),
  "| last decode:", v.decode.lastTokS, "| prefill(last):", v.prefill.lastTokS && v.prefill.lastTokS.toFixed(0),
  "| requests:", v.requests.length, "| hexcells:", v.expertsMap.tier.length,
  "| max tok/s:", v.peaks && v.peaks.maxTokS, "| peak prefill:", v.peaks && v.peaks.peakPrefillTokS && v.peaks.peakPrefillTokS.toFixed(0));
console.log("[view] model loaded:", v.server.loaded, "| asleep:", v.server.asleep, "| status:", v.server.status);

const denied = await call("/basalt-monitor/api/state", null);
console.log("[fence] unadmitted request (no peer) ->", denied.code, denied.body.slice(0, 80));
if (denied.code !== 503) { console.error("FAILED: expected fail-closed 503"); process.exit(1); }

const nf = await call("/basalt-monitor/api/nope");
console.log("[404]", nf.code);

for (const d of disposers) { try { await d(); } catch {} }
console.log("INTEGRATION OK");
process.exit(0);
