# dsh-basalt-monitor

A [DeepSeek Harness](https://github.com/deepseek-ai) plugin that brings the
**basalt** model-server dashboard into the DSH Web GUI as a right-sidebar tab —
decode/prefill throughput, expert placement (VRAM / PCIe / RAM), **GPU
temperature, power and utilization**, recent requests, totals, best-since-start
and conversation-cache stats.

It keeps one persistent SSE connection to the basalt server
(`GET <baseUrl>/api/state/stream`) inside the DSH host process and re-serves a
derived view-model to the browser over an authenticated local route, so no CORS
setup and no browser-side streaming are needed.

![Basalt](icon.webp)

## Data source

Everything comes from the basalt server's `state` stream — no sidecar, no SSH:

| Panel | basalt field |
|---|---|
| Decode / prefill tok/s, cache % | `requests[]`, `best`, `slots[]`, `live` |
| Best since start: decode / prefill | `best` (durable, server-uptime scoped) |
| GPU temp / util / power / clocks / throttle | `hardware.gpus[]` + `hardware_static.gpus[]` |
| GPU temp & decode sparklines | `history.gpus[].temp`, `history.tok_s` |
| Expert placement % + hex grid | `experts_map.tier` / `.routed` (tier 0=VRAM, 1=PCIe, 2=RAM) |
| Recent requests table | `requests[]` |
| Totals / best / conversation cache | `totals`, `best`, `conversation` |

Prefill tok/s counts only the **uncached** part of the prompt (basalt-UI
semantics: `28,361 tok, 85% cached, 1.56 s → 2,729 tok/s`).

The second Stat row shows **best since start** — basalt's durable `best`
records for decode and prefill, scoped to server uptime, with the request ID
under each value. (The derived view model still computes transient
recent-window peaks as `view.peaks`, but the tab no longer renders them.)

## Install

Requires DSH `^0.3.0-rc.3` (the route fence uses the 0.3.0 web-carrier
admission: `auth: "required"` + admitted `peer`; the 0.2.x
`connection.requestRejection` API is gone).

```sh
# 1. Quit the DeepSeek Harness desktop app completely (Cmd+Q).
# 2. Install from this checkout (link: keeps it live-editable):
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
  plugin --profile desktop add link:<path-to-this-checkout>
# 3. Relaunch the app; hard-refresh the GUI (Cmd+Shift+R) if it was open.
```

Remove again with:

```sh
".../runtime/cli/bin/dsh" plugin --profile desktop remove dsh-basalt-monitor
```

## Configure

The bundle ships no host (`baseUrl: ""` in `cordis.patch.yml`); the panel stays
empty with a warning until you set one. Add a matching override to your profile
patch (`~/.dsh/profiles/<profile>/cordis.patch.yml`) — a matching override
replaces the complete config, so repeat every key you want to keep:

```yaml
- id: basalt-monitor
  name: dsh-basalt-monitor
  config:
    baseUrl: "http://your-basalt-host:8080"
    apiKeyEnv: "BASALT_API_KEY"
```

API keys never belong in config. Resolution order: `process.env[config.apiKeyEnv]`
→ `BASALT_API_KEY` in the `refs:` section of `~/.dsh/.credentials.yaml` (the
same store the LLM provider uses) → legacy `config.apiKey`, which is deprecated
and only read with a warning so existing setups keep working.

## Open it

Right sidebar → guide (compass) → **Basalt** capsule. The tab polls
`/basalt-monitor/api/state` every 1.5 s and stops when closed.

The Session panel beside the transcript also carries a compact **Basalt**
card (status dot + model, decode/prefill tok/s, GPU temp/util, VRAM, queue),
registered through the `conversation.session.panel.section` custom-section
slot. It shares the same poll hook as the tab, so either view can mount
alone.

## Controls

The tab header carries an **Unload** button: the first click arms it
("Confirm?", 4 s window), the second sends `POST /basalt-monitor/api/unload`.
The host relays that to the basalt server's `/unload` control route — a
POST-only "own page" route that wants a JSON body and refuses a foreign
Origin, so the proxy sends none — and shows the server's answer under the
header. The button disables itself when the model is not loaded; the next
request reloads the model automatically.

Test without touching the live server:

```sh
"$NODE" scripts/test-unload.mjs   # stub upstream; never POSTs to the real server
```

## Layout

```
package.json        identity + dsh manifest (bundle patch + web client)
cordis.patch.yml    bundle layer: mounts the plugin, default config
lib/index.js        server half: SSE collector + authenticated DSH route
lib/collector.js    framework-agnostic basalt state-stream client + view model
lib/client.js       browser half: right-sidebar tab dashboard + Session-panel card (React, no build)
scripts/            collector + server integration tests (run against live server)
locale/             plugin-page display metadata (en/zh)
```

## Dev loop

Edit `lib/*.js`, then restart the app (a `link:`ed package's changes are picked
up at the next profile recomposition; a plain restart is always reliable).

One-time setup: the Node ESM loader resolves symlinks to their real path, so
the peer dependency does not resolve from this checkout — link it in:

```sh
mkdir -p node_modules/@deepseek-ai
ln -sfn ~/.dsh/profiles/web/node_modules/@deepseek-ai/schemastery \
  node_modules/@deepseek-ai/schemastery
```

Tests:

```sh
NODE="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node"
"$NODE" scripts/test-collector.mjs   # live SSE snapshot → derived view
"$NODE" scripts/test-server.mjs      # fake host + real route + live server
"$NODE" scripts/test-unload.mjs      # stub upstream: unload control route, safe
```