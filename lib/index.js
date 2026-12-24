// dsh-basalt-monitor — server half.
//
// Holds a persistent SSE connection to a basalt inference server
// (GET <baseUrl>/api/state/stream), keeps the latest snapshot, and exposes a
// derived view-model to the browser half over an authenticated DSH route:
//
//   GET /basalt-monitor/api/state   -> { ok, value: { status, view } }
//   GET /basalt-monitor/api/status  -> { ok, value: { status } }
//   POST /basalt-monitor/api/unload -> proxies POST <baseUrl>/unload
//
// Route fence (DSH >= 0.3.0): the web carrier owns admission. `auth: "required"`
// makes the carrier apply Host/Origin checks and credential verification, and
// pass the admitted Peer to the handler; the handler fails closed if no Peer
// arrives. (0.2.x's ctx.connection.requestRejection is gone in 0.3.0.)
//
// The basalt server's control routes (/unload, /load, /sleep, /wake, ...) are
// POST-only "own page" routes: they demand a JSON body and refuse a foreign
// Origin (serve/handler_pages.py _own_page). The proxy sends no Origin header,
// which passes the check, and forwards the bearer key when one is configured.
//
// API key resolution order: process.env[config.apiKeyEnv] >
// BASALT_API_KEY in ~/.dsh/.credentials.yaml (refs section only) >
// legacy config.apiKey (deprecated, still honored with a warning).
// Secrets belong in the environment or the credentials store, never in
// plain config.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import z from "@deepseek-ai/schemastery";
import { createBasaltCollector, deriveView } from "./collector.js";

export const name = "dsh-basalt-monitor";
export const inject = ["webServer"];

export const Config = z.object({
  baseUrl: z.string().default(""),
  // Deprecated: a secret in plain config. Kept for back-compat (still read,
  // with a warning); prefer apiKeyEnv / the credentials store and remove it.
  apiKey: z.string().default(""),
  apiKeyEnv: z.string().default("BASALT_API_KEY"),
  credentialsFile: z.string().default("~/.dsh/.credentials.yaml"),
});

const PREFIX = "/basalt-monitor/api";

const CONTROL_BODY_MAX = 64 * 1024; // basalt caps control-route bodies at 64 KiB
const UNLOAD_TIMEOUT_MS = 120_000; // unloading a large model can take a while

export function readCredentialFromStore(file) {
  // The DSH credentials store is flat YAML; only refs.<name> is ours. Search
  // strictly inside the top-level `refs:` block so a stray same-named key
  // elsewhere in the file (top level, another section) can never leak in.
  try {
    const text = readFileSync(file.replace(/^~(?=\/)/, homedir()), "utf8");
    let inRefs = false;
    for (const line of text.split(/\r?\n/)) {
      if (/^refs[ \t]*:/.test(line)) { inRefs = true; continue; }
      // A new unindented key ends the refs block.
      if (/^[^\s#]/.test(line)) { if (inRefs) break; continue; }
      if (inRefs) {
        const m = line.match(/^[ \t]+BASALT_API_KEY:[ \t]*(.+?)[ \t]*$/);
        if (m) return m[1].replace(/^["']|["']$/g, "");
      }
    }
    return null;
  } catch {
    return null;
  }
}

function resolveApiKey(config, logger) {
  const fromEnv = config.apiKeyEnv ? process.env[config.apiKeyEnv] : undefined;
  if (fromEnv) return fromEnv;
  const fromStore = readCredentialFromStore(config.credentialsFile);
  if (fromStore) return fromStore;
  // Deprecated plain-config fallback: honored for back-compat, but warn so
  // the secret can be moved to the environment / credentials store.
  if (config.apiKey) {
    logger?.warn?.(
      "basalt-monitor: config.apiKey is deprecated — move the secret to " +
        `process.env[${config.apiKeyEnv || "BASALT_API_KEY"}] or ~/.dsh/.credentials.yaml (refs section) and remove it from config.`,
    );
    return config.apiKey;
  }
  return null;
}

// Read the request body up to `limit` bytes; reject beyond it.
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export function apply(ctx, config) {
  if (!config.baseUrl) {
    ctx.logger?.warn?.(
      "basalt-monitor: no baseUrl configured — set it in the profile cordis.patch.yml " +
        "(- id: basalt-monitor / config: baseUrl: http://host:port). Panel will stay empty.",
    );
  }

  const apiKey = resolveApiKey(config, ctx.logger ?? console);

  const collector = createBasaltCollector({
    baseUrl: config.baseUrl || "http://127.0.0.1:1",
    apiKey,
    logger: ctx.logger ?? console,
  });

  ctx.effect(() => {
    collector.start();
    return () => collector.stop();
  }, "basalt-monitor: state collector");

  const writeJson = (res, status, payload) => {
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(JSON.stringify(payload));
  };

  ctx.effect(() => ctx.webServer.register({
    kind: "prefix",
    path: PREFIX,
    // Session-auth fence: the carrier admits the request (Host/Origin +
    // credentials) and hands the handler the admitted Peer. Fail closed when
    // no Peer arrives — same payload shape as the pre-0.3.0 fence.
    auth: "required",
    handler: (req, res, peer) => {
      if (!peer) {
        writeJson(res, 503, { ok: false, error: { code: "forbidden", message: "forbidden" } });
        return;
      }

      const pathname = new URL(req.url ?? "/", "http://dsh.internal").pathname;
      const sub = pathname.slice(PREFIX.length);

      // POST /unload: relay the basalt control route. The upstream status is
      // forwarded as-is so the panel can show what the server answered.
      if (sub === "/unload" && req.method === "POST") {
        if (!config.baseUrl) {
          writeJson(res, 503, { ok: false, error: { code: "not-configured", message: "basalt-monitor has no baseUrl configured" } });
          return;
        }
        readBody(req, CONTROL_BODY_MAX)
          .then(async (body) => {
            const headers = { accept: "application/json", "content-type": "application/json" };
            if (apiKey) headers.authorization = `Bearer ${apiKey}`;
            const up = await fetch(String(config.baseUrl).replace(/\/+$/, "") + "/unload", {
              method: "POST",
              headers,
              body: body.length ? body : "{}",
              signal: AbortSignal.timeout(UNLOAD_TIMEOUT_MS),
            });
            const text = await up.text().catch(() => "");
            let upstream = null;
            try { upstream = text ? JSON.parse(text) : null; } catch { upstream = text || null; }
            writeJson(res, up.ok ? 200 : up.status, { ok: up.ok, upstream: { status: up.status, body: upstream } });
          })
          .catch((err) => {
            const code = String(err && err.message || err).includes("too large") ? "body-too-large" : "upstream-error";
            writeJson(res, 502, { ok: false, error: { code, message: String((err && err.message) || err) } });
          });
        return;
      }

      if (req.method !== "GET" && req.method !== "HEAD") {
        writeJson(res, 405, { ok: false, error: { code: "method-error", message: "method not allowed" } });
        return;
      }

      const status = collector.status();
      if (sub === "" || sub === "/status") {
        writeJson(res, 200, { ok: true, value: { status } });
        return;
      }
      if (sub === "/state") {
        const snapshot = collector.snapshot;
        writeJson(res, 200, {
          ok: true,
          value: {
            status,
            baseUrl: config.baseUrl || null,
            view: snapshot ? deriveView(snapshot) : null,
          },
        });
        return;
      }
      writeJson(res, 404, { ok: false, error: { code: "not-found", message: "unknown basalt-monitor route" } });
    },
  }), "basalt-monitor: api route");
}
