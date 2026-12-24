// dsh-basalt-monitor — client half (browser bundle, hand-written, no build step).
// Boot contract: window.__ModuleLoader__.load({ id, factory }); factory receives
// `require` with the baseline module table (react only here). Registers a
// right-sidebar tab type "Basalt" rendering the live model-server dashboard,
// plus a compact live card in the Session panel beside the transcript.

window.__ModuleLoader__.load({
  id: "dsh-basalt-monitor",
  factory: (require) => {
    "use strict";
    const module = { exports: {} };
    const React = require("react");
    const h = React.createElement;

    const TAB_ID = "dsh-basalt-monitor";
    const TAB_KIND = "basalt-monitor";
    const NS = "basaltMonitor";
    const POLL_MS = 1500;

    const DICTS = {
      en: {
        title: "Basalt",
        desc: "Live model-server monitor: throughput, expert placement, GPU temp.",
        waiting: "Waiting for the state stream…",
        unreachable: "Basalt server unreachable",
        decode: "DECODE · last request",
        prefill: "PREFILL · last request",
        bestSinceDecode: "BEST SINCE START · DECODE",
        bestSincePrefill: "BEST SINCE START · PREFILL",
        experts: "EXPERTS",
        gpu: "GPU",
        requests: "RECENT REQUESTS",
        totals: "TOTALS",
        conversation: "CONVERSATION CACHE",
        shown: "shown",
        recent: "Bright: recent",
        fromRam: "Outline: from RAM",
        noData: "No data yet.",
        served: "Requests served",
        written: "Tokens written",
        prompt: "Prompt tokens",
        reused: "Reused from cache",
        avgDecode: "Average decode",
        avgRead: "Average read",
        uptime: "Server up since",
        parked: "Parked",
        size: "Size",
        evictions: "Evictions",
        restored: "Restored",
        time: "Time",
        id: "ID",
        out: "Out",
        rate: "tok/s",
        dur: "Duration",
        vram: "VRAM",
        pcie: "Over PCIe",
        cpuRam: "CPU · RAM",
        cpu: "CPU",
        ram: "RAM",
        temp: "temp",
        util: "util",
        power: "power",
        throttle: "THROTTLE",
        unload: "Unload",
        unloadConfirm: "Confirm?",
        unloading: "Unloading…",
        unloadDone: "Model unloaded",
        unloadHint: "Unload the model from VRAM; the next request reloads it.",
        unloadIdle: "Model is not loaded",
        pDecode: "Decode",
        pPrefill: "Prefill",
        pGpu: "GPU",
        pVram: "VRAM",
        pQueue: "Queue",
      },
      zh: {
        title: "Basalt",
        desc: "模型服务实时监控：吞吐、专家分布、GPU 温度。",
        waiting: "等待状态流…",
        unreachable: "Basalt 服务器不可达",
        decode: "DECODE · 最近请求",
        prefill: "PREFILL · 最近请求",
        bestSinceDecode: "自启动以来最佳 · 解码",
        bestSincePrefill: "自启动以来最佳 · 预填充",
        experts: "专家",
        gpu: "GPU",
        requests: "最近请求",
        totals: "总计",
        conversation: "会话缓存",
        shown: "已显示",
        recent: "明亮：最近",
        fromRam: "描边：来自 RAM",
        noData: "暂无数据。",
        served: "已服务请求",
        written: "已写入令牌",
        prompt: "提示令牌",
        reused: "缓存复用",
        avgDecode: "平均解码",
        avgRead: "平均读取",
        uptime: "服务器运行自",
        parked: "已停放",
        size: "大小",
        evictions: "驱逐",
        restored: "已恢复",
        time: "时间",
        id: "ID",
        out: "输出",
        rate: "tok/s",
        dur: "时长",
        vram: "显存",
        pcie: "经 PCIe",
        cpuRam: "CPU · RAM",
        cpu: "CPU",
        ram: "RAM",
        temp: "温度",
        util: "利用率",
        power: "功耗",
        throttle: "降频",
        unload: "卸载",
        unloadConfirm: "确认?",
        unloading: "卸载中…",
        unloadDone: "模型已卸载",
        unloadHint: "从显存中卸载模型；下次请求时自动重新加载。",
        unloadIdle: "模型未加载",
        pDecode: "解码",
        pPrefill: "预填充",
        pGpu: "GPU",
        pVram: "显存",
        pQueue: "队列",
      },
    };

    // Safe translation lookup: prefer the host-bound translator, but never
    // surface a raw key — fall back to English, then to the key itself.
    function makeT(external) {
      return (k) => {
        if (typeof external === "function") {
          try {
            const v = external(k);
            if (typeof v === "string" && v && v !== k) return v;
          } catch { /* fall through to English */ }
        }
        return DICTS.en[k] || k;
      };
    }

    // ---- formatting helpers ------------------------------------------------

    const fmtInt = (n) => (n == null ? "–" : Math.round(n).toLocaleString("en-US"));
    const fmtRate = (n) => (n == null ? "–" : n >= 100 ? Math.round(n).toLocaleString("en-US") : n.toFixed(1));
    const fmtPct = (n, d = 1) => (n == null ? "–" : n.toFixed(d) + "%");
    const fmtBytes = (b) => {
      if (b == null) return "–";
      if (b >= 1073741824) return (b / 1073741824).toFixed(1) + " GiB";
      if (b >= 1048576) return (b / 1048576).toFixed(0) + " MiB";
      return (b / 1024).toFixed(0) + " KiB";
    };
    const fmtClock = (epochS) => {
      if (epochS == null) return "–";
      const d = new Date(epochS * 1000);
      const p = (x) => String(x).padStart(2, "0");
      return p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
    };
    const fmtDur = (s) => {
      if (s == null) return "–";
      if (s < 60) return s.toFixed(1) + " s";
      const m = Math.floor(s / 60);
      return m + "m " + Math.round(s % 60) + "s";
    };

    // Host theme tokens (light/dark handled by the host). Only UI chrome —
    // status colors, borders, surfaces — goes through these; data accents
    // (decode orange, prefill blue, PCIe amber, hex-grid tiers) stay literal
    // so tiers stay distinct in both themes.
    const TOK = {
      success: "var(--dsw-alias-state-success-primary)",
      warn: "var(--dsw-alias-state-warn-primary)",
      error: "var(--dsw-alias-state-error-primary)",
      border1: "var(--dsw-alias-border-l1)",
      border2: "var(--dsw-alias-border-l2)",
      bgLayer1: "var(--dsw-alias-bg-layer-1)",
    };
    const tempColor = (c) => (c == null ? "inherit" : c >= 85 ? TOK.error : c >= 72 ? TOK.warn : TOK.success);

    // ---- style helpers -----------------------------------------------------

    const S = {
      // The host renders tab bodies inside a fixed-height flex column with
      // overflow:hidden (sidebar-right `.tabBody`), so this root must be its
      // own scroll container: grow to the pane height and scroll internally
      // (same pattern as the guide tab body). Without flex/min-height/overflow
      // the tall dashboard is clipped and the page cannot scroll.
      wrap: {
        padding: "10px 12px 24px",
        fontSize: 12,
        lineHeight: 1.45,
        fontVariantNumeric: "tabular-nums",
        flex: "1 1 auto",
        minHeight: 0,
        overflowY: "auto",
      },
      muted: { opacity: 0.62 },
      card: {
        border: "1px solid var(--dsw-alias-border-l1)",
        borderRadius: 8,
        padding: "8px 10px",
        background: "var(--dsw-alias-bg-layer-1)",
      },
      sectionTitle: {
        fontSize: 10.5,
        fontWeight: 700,
        letterSpacing: "0.08em",
        opacity: 0.65,
        margin: "14px 0 6px",
        textTransform: "uppercase",
      },
      big: { fontSize: 30, fontWeight: 700, letterSpacing: "-0.02em", lineHeight: 1.05 },
      unit: { fontSize: 11, opacity: 0.6, marginLeft: 4 },
      row: { display: "flex", justifyContent: "space-between", gap: 8, padding: "1.5px 0" },
      grid2: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 },
      chip: {
        display: "inline-block",
        border: "1px solid var(--dsw-alias-border-l2)",
        borderRadius: 999,
        padding: "0 7px",
        fontSize: 10,
        lineHeight: "16px",
        opacity: 0.85,
      },
      table: { width: "100%", borderCollapse: "collapse", fontSize: 11 },
      th: { textAlign: "left", fontWeight: 600, opacity: 0.55, padding: "2px 4px", borderBottom: "1px solid var(--dsw-alias-border-l1)" },
      td: { padding: "2.5px 4px", borderBottom: "1px solid var(--dsw-alias-border-l1)" },
      barTrack: { height: 5, borderRadius: 3, background: "var(--dsw-alias-border-l1)", overflow: "hidden", flex: 1, alignSelf: "center", minWidth: 40 },
    };

    // ---- small components ---------------------------------------------------

    function Section(props) {
      return h("div", null,
        h("div", { style: S.sectionTitle }, props.title),
        props.children,
      );
    }

    function KV(props) {
      return h("div", { style: S.row },
        h("span", { style: S.muted }, props.k),
        h("span", { style: { fontWeight: 600 } }, props.v),
      );
    }

    function MeterBar(props) {
      const pct = Math.max(0, Math.min(100, props.pct || 0));
      return h("div", { style: { display: "flex", alignItems: "center", gap: 6, flex: 1 } },
        h("div", { style: S.barTrack },
          h("div", { style: { height: "100%", width: pct + "%", background: props.color || "#5b9dff", borderRadius: 3 } }),
        ),
        h("span", { style: { ...S.muted, whiteSpace: "nowrap" } }, props.label),
      );
    }

    function Sparkline(props) {
      const data = (props.data || []).filter((x) => typeof x === "number" && isFinite(x));
      const w = props.w || 130;
      const ht = props.h || 26;
      if (data.length < 2) return h("div", { style: { ...S.muted, fontSize: 10 } }, "–");
      let min = Math.min(...data);
      let max = Math.max(...data);
      if (props.min != null) min = props.min;
      if (props.max != null) max = props.max;
      if (max - min < 1e-9) max = min + 1;
      const pts = data.map((v, i) => {
        const x = (i / (data.length - 1)) * (w - 2) + 1;
        const y = ht - 2 - ((v - min) / (max - min)) * (ht - 4);
        return x.toFixed(1) + "," + y.toFixed(1);
      }).join(" ");
      return h("svg", { width: w, height: ht, style: { display: "block" } },
        h("polyline", { points: pts, fill: "none", stroke: props.color || "#5b9dff", strokeWidth: 1.4, strokeLinejoin: "round" }),
      );
    }

    function hexPoints(r) {
      // Pointy-top hexagon centered at 0,0.
      const pts = [];
      for (let i = 0; i < 6; i++) {
        const a = Math.PI / 6 + (i * Math.PI) / 3;
        pts.push((r * Math.cos(a)).toFixed(2) + "," + (r * Math.sin(a)).toFixed(2));
      }
      return pts.join(" ");
    }
    const HEX_PTS = hexPoints(4.6);

    // Basalt mark as an inline SVG glyph: seven pointy-top hexagons (orange
    // gradient center, gray surround) vectorized from the package icon so the
    // right-sidebar guide can draw it at any size without <img> (CSP blocks
    // img-src). Colors sampled from icon.webp.
    const GLYPH_HEX = "0,-9.3 -8.05,-4.65 -8.05,4.65 0,9.3 8.05,4.65 8.05,-4.65";
    const GLYPH_GRAD = "dsh-basalt-monitor-glyph-grad";
    const GLYPH_NEIGHBORS = [
      { x: -8.66, y: -15.0, fill: "#727984" }, // top-left
      { x: 8.66, y: -15.0, fill: "#5a626d" },  // top-right
      { x: -17.32, y: 0, fill: "#4a545c" },    // left
      { x: 17.32, y: 0, fill: "#5a626d" },     // right
      { x: -8.66, y: 15.0, fill: "#5a626d" },  // bottom-left
      { x: 8.66, y: 15.0, fill: "#4a545c" },   // bottom-right
    ];

    function BasaltGlyph(props) {
      const size = props.size || 16;
      return h("svg", {
        width: size,
        height: size,
        className: props.className,
        viewBox: "-26 -25.5 52 51",
        "aria-hidden": "true",
        style: { display: "block" },
      },
        h("defs", null,
          h("linearGradient", {
            id: GLYPH_GRAD, x1: 0, y1: -9.3, x2: 0, y2: 9.3,
            gradientUnits: "userSpaceOnUse",
          },
            h("stop", { offset: "0%", stopColor: "#ea9052" }),
            h("stop", { offset: "100%", stopColor: "#d46637" }),
          ),
        ),
        GLYPH_NEIGHBORS.map((n, i) =>
          h("polygon", {
            key: i,
            points: GLYPH_HEX,
            transform: "translate(" + n.x + "," + n.y + ")",
            fill: n.fill,
          })),
        h("polygon", { points: GLYPH_HEX, fill: "url(#" + GLYPH_GRAD + ")" }),
      );
    }

    function HexGrid(props) {
      const tier = props.tier || [];
      const recent = props.recent || [];
      if (!tier.length) return null;
      const n = tier.length;
      const cols = n <= 700 ? 24 : 32;
      const r = 4.6;
      const cw = Math.sqrt(3) * r + 1.2; // horizontal spacing
      const rh = 1.5 * r + 1.0;          // vertical spacing
      const rows = Math.ceil(n / cols);
      const width = cols * cw + cw / 2;
      const height = rows * rh + r;
      const maxRecent = recent.length ? Math.max(...recent, 0.001) : 1;
      const cells = [];
      for (let i = 0; i < n; i++) {
        const t = tier[i];
        const row = Math.floor(i / cols);
        const col = i % cols;
        const x = col * cw + (row % 2 ? cw / 2 : 0) + cw / 2;
        const y = row * rh + r + 1;
        const isRam = t === 2;
        const isPcie = t === 1;
        const rec = recent[i] || 0;
        const bright = 0.45 + 0.55 * Math.min(1, rec / maxRecent);
        // Normal experts in the basalt mark's orange (lower gradient stop);
        // PCIe stays amber, RAM stays the gray outline, so tiers stay distinct.
        const fill = isPcie ? "#f5a623" : isRam ? "none" : "#d46637";
        cells.push(h("polygon", {
          key: i,
          points: HEX_PTS,
          transform: "translate(" + x.toFixed(1) + "," + y.toFixed(1) + ")",
          fill: isRam ? "rgba(128,128,128,0.12)" : fill,
          "fill-opacity": isRam ? 1 : bright.toFixed(2),
          stroke: isRam ? "rgba(160,160,160,0.75)" : "none",
          "stroke-width": isRam ? 0.8 : 0,
        }));
      }
      return h("svg", { width: "100%", viewBox: "0 0 " + width.toFixed(0) + " " + height.toFixed(0), style: { display: "block", maxWidth: "100%" } }, cells);
    }

    function Stat(props) {
      return h("div", { style: S.card },
        h("div", { style: { ...S.sectionTitle, margin: "0 0 2px" } }, props.label),
        h("div", { style: { display: "flex", alignItems: "baseline" } },
          h("span", { style: { ...S.big, color: props.color || "inherit" } }, props.value),
          h("span", { style: S.unit }, props.unit),
        ),
        props.sub ? h("div", { style: { ...S.muted, marginTop: 2, fontSize: 10.5 } }, props.sub) : null,
      );
    }

    // ---- shared state poll ---------------------------------------------------

    // One shared poller for every mounted consumer (right-sidebar dashboard
    // and Session-panel card). Starts on the first subscriber, stops on the
    // last, skips polls while the document is hidden, and does not re-render
    // subscribers when the payload is unchanged (ignoring the server's
    // per-poll `receivedAt` stamp).
    let sharedState = { loading: true, view: null, status: null, error: null };
    let sharedKey = null;
    let sharedTimer = null;
    let sharedInFlight = false;
    const sharedListeners = new Set();

    function stateKey(json) {
      if (!json || !json.value) return null;
      const v = json.value.view;
      if (!v) return JSON.stringify({ status: json.value.status });
      const { receivedAt, ...rest } = v;
      return JSON.stringify({ status: json.value.status, view: rest });
    }

    function setSharedState(next, key) {
      if (key != null && key === sharedKey) return;
      sharedKey = key;
      sharedState = next;
      for (const fn of sharedListeners) {
        try { fn(sharedState); } catch { /* subscriber errors must not kill polling */ }
      }
    }

    function pollShared() {
      if (sharedInFlight) return;
      if (typeof document !== "undefined" && document.hidden) return;
      let url;
      try { url = new URL("basalt-monitor/api/state", document.baseURI); }
      catch { return; }
      sharedInFlight = true;
      fetch(url, { headers: { accept: "application/json" } })
        .then((r) => r.json())
        .then((json) => {
          setSharedState({
            loading: false,
            view: json && json.ok && json.value ? json.value.view : null,
            status: json && json.value ? json.value.status : null,
            error: json && json.ok ? null : (json && json.error ? json.error : { message: "bad response" }),
          }, stateKey(json));
        })
        .catch((e) => {
          const msg = String((e && e.message) || e);
          setSharedState({ ...sharedState, loading: false, error: { message: msg } }, "error:" + msg);
        })
        .finally(() => { sharedInFlight = false; });
    }

    function onVisibility() {
      if (typeof document !== "undefined" && !document.hidden) pollShared();
    }

    function startSharedPolling() {
      if (sharedTimer) return;
      pollShared();
      sharedTimer = setInterval(pollShared, POLL_MS);
      if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
        document.addEventListener("visibilitychange", onVisibility);
      }
    }

    function stopSharedPolling() {
      if (sharedTimer) { clearInterval(sharedTimer); sharedTimer = null; }
      if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    }

    function useBasaltState() {
      const [state, setState] = React.useState(sharedState);
      React.useEffect(() => {
        const listener = (s) => setState(s);
        sharedListeners.add(listener);
        if (sharedListeners.size === 1) startSharedPolling();
        else setState(sharedState);
        return () => {
          sharedListeners.delete(listener);
          if (sharedListeners.size === 0) stopSharedPolling();
        };
      }, []);
      return state;
    }

    // ---- main body ----------------------------------------------------------

    function MonitorBody(props) {
      const t = makeT(props.t);
      const state = useBasaltState();
      const lastPlacement = React.useRef(null);
      const tabInfo = typeof props.useTabInfo === "function" ? props.useTabInfo() : null;
      const signal = tabInfo && tabInfo.tab ? tabInfo.tab.signal : undefined;

      // Keep the last non-zero placement: basalt reports zero routed lookups
      // while fully idle, which would blank the panel between requests.
      // Updated in an effect, never during render.
      const placement = state.view && state.view.placement;
      const plSum = placement
        ? (placement.vramPct || 0) + (placement.pciePct || 0) + (placement.ramPct || 0)
        : 0;
      React.useEffect(() => {
        if (placement && plSum > 0) lastPlacement.current = placement;
      }, [placement, plSum]);

      // Unload-model control: two-step (arm -> confirm) so a stray click
      // cannot drop the model. Phases: idle | armed | busy | done | err.
      const [unload, setUnload] = React.useState({ phase: "idle", message: null });
      const flashTimer = React.useRef(null);
      React.useEffect(() => () => { if (flashTimer.current) clearTimeout(flashTimer.current); }, []);

      const flash = (phase, message, ms) => {
        setUnload({ phase, message: message || null });
        if (flashTimer.current) { clearTimeout(flashTimer.current); flashTimer.current = null; }
        if (ms) flashTimer.current = setTimeout(() => setUnload({ phase: "idle", message: null }), ms);
      };

      const fireUnload = () => {
        flash("busy", null, 0);
        let url;
        try { url = new URL("basalt-monitor/api/unload", document.baseURI); }
        catch { flash("err", String("bad base URL"), 6000); return; }
        fetch(url, {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json" },
          body: "{}",
          signal,
        })
          .then((r) => r.json().catch(() => null).then((j) => ({ r, j })))
          .then(({ r, j }) => {
            if (r.ok && j && j.ok) {
              flash("done", t("unloadDone"), 6000);
              return;
            }
            const up = j && j.upstream && j.upstream.body;
            const msg =
              (up && typeof up === "object" && (up.error?.message || up.message || up.detail)) ||
              (j && j.error && j.error.message) ||
              (typeof up === "string" && up) ||
              "HTTP " + r.status;
            flash("err", msg, 8000);
          })
          .catch((e) => {
            if (signal && signal.aborted) return;
            flash("err", String((e && e.message) || e), 8000);
          });
      };

      const onUnloadClick = () => {
        if (unload.phase === "busy") return;
        if (unload.phase === "armed") fireUnload();
        else flash("armed", null, 4000);
      };

      const v = state.view;
      const st = state.status || {};
      // null = unknown (older snapshot shape): keep the button enabled.
      const modelLoaded = v && v.server ? v.server.loaded !== false : true;

      const dotColor = st.status === "connected" ? TOK.success
        : st.status === "reconnecting" || st.status === "connecting" ? TOK.warn
        : TOK.error;

      if (state.loading && !v) {
        return h("div", { style: S.wrap }, h("div", { style: S.muted }, t("waiting")));
      }
      if (!v) {
        return h("div", { style: S.wrap },
          h("div", { style: { color: TOK.error, fontWeight: 600, marginBottom: 4 } },
            "● " + (st.status === "connected" ? t("noData") : t("unreachable"))),
          h("div", { style: { ...S.muted, fontSize: 11 } },
            (st.lastError || (state.error && state.error.message) || st.status || "")),
          h("div", { style: { ...S.muted, marginTop: 8, fontSize: 11 } }, t("desc")),
        );
      }

      const gpu = v.gpus && v.gpus[0];
      const pl = plSum > 0 ? placement : (lastPlacement.current || placement || { vramPct: 0, pciePct: 0, ramPct: 0 });
      const gpuHist = v.history || {};
      const totals = v.totals || {};
      const avgDecode = totals.decode_ms > 0 && totals.written != null ? totals.written / (totals.decode_ms / 1000) : null;
      const avgRead = totals.prompt_ms > 0 && totals.prompt != null ? totals.prompt / (totals.prompt_ms / 1000) : null;
      const ramPct = v.ramTotal ? (100 * v.ramUsed) / v.ramTotal : null;
      const slotChip = v.slots.active + "/" + v.slots.total + " · " + (v.slots.state || "idle");

      return h("div", { style: S.wrap },
        // header
        h("div", { style: { display: "flex", alignItems: "center", gap: 6, marginBottom: 2 } },
          h("span", { style: { color: dotColor, fontSize: 10 } }, "●"),
          h("span", { style: { fontWeight: 700, fontSize: 13 } }, t("title")),
          h("span", { style: { ...S.muted, fontSize: 11 } },
            v.server.version ? "v" + v.server.version + (v.server.quant ? " · " + v.server.quant : "") : ""),
          h("span", { style: { flex: 1 } }),
          h("button", {
            type: "button",
            title: modelLoaded ? t("unloadHint") : t("unloadIdle"),
            disabled: !modelLoaded || unload.phase === "busy",
            onClick: onUnloadClick,
            style: {
              border: "1px solid " + (unload.phase === "armed" || unload.phase === "err" ? TOK.error : TOK.border2),
              color: unload.phase === "done" ? TOK.success : unload.phase === "armed" || unload.phase === "err" ? TOK.error : "inherit",
              background: unload.phase === "armed" ? "color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent)" : "transparent",
              borderRadius: 6,
              padding: "1px 8px",
              fontSize: 10.5,
              lineHeight: "16px",
              cursor: !modelLoaded || unload.phase === "busy" ? "default" : "pointer",
              opacity: !modelLoaded || unload.phase === "busy" ? 0.55 : 1,
            },
          },
            unload.phase === "busy" ? t("unloading")
              : unload.phase === "armed" ? t("unloadConfirm")
              : unload.phase === "done" ? "✓"
              : unload.phase === "err" ? "⚠"
              : t("unload"),
          ),
          h("span", { style: S.chip }, slotChip),
        ),
        (unload.phase === "err" || unload.phase === "done") && unload.message
          ? h("div", { style: { fontSize: 10.5, color: unload.phase === "err" ? TOK.error : TOK.success, marginBottom: 6 } }, unload.message)
          : null,
        h("div", { style: { ...S.muted, fontSize: 11, marginBottom: 8 } },
          (v.server.model || "") + (v.phase ? " — " + v.phase : "") +
          (v.queueDepth ? " · queue " + v.queueDepth : "")),

        // decode / prefill — extra space below this row so the last-request
        // cards read as a distinct group from the window-peak row.
        h("div", { style: { ...S.grid2, marginBottom: 14 } },
          h(Stat, {
            label: t("decode"),
            value: fmtRate(v.decode.lastTokS != null ? v.decode.lastTokS : v.slots.tokS),
            unit: "tok/s",
            color: "#f0883e",
            sub: v.decode.bestTokS != null ? "best " + fmtRate(v.decode.bestTokS) + (v.decode.bestId ? " · " + v.decode.bestId : "") : null,
          }),
          h(Stat, {
            label: t("prefill"),
            value: fmtRate(v.prefill.lastTokS),
            unit: "tok/s",
            color: "#5b9dff",
            sub: v.prefill.lastPromptTokens != null
              ? fmtInt(v.prefill.lastPromptTokens) + " tok" +
                (v.prefill.lastPromptMs != null ? " in " + (v.prefill.lastPromptMs / 1000).toFixed(2) + " s" : "") +
                (v.prefill.lastHitRate != null ? " · " + Math.round(v.prefill.lastHitRate * 100) + "% cached" : "")
              : null,
          }),
        ),

        // best since server start — durable maxima reported by basalt
        // (replaces the transient recent-window peaks). Same bottom
        // breathing room as the last-request row above.
        h("div", { style: { ...S.grid2, marginTop: 8, marginBottom: 14 } },
          h(Stat, {
            label: t("bestSinceDecode"),
            value: v.best && v.best.decode ? fmtRate(v.best.decode.tok_s) : "–",
            unit: "tok/s",
            color: "#f0883e",
            sub: v.best && v.best.decode && v.best.decode.id ? v.best.decode.id : null,
          }),
          h(Stat, {
            label: t("bestSincePrefill"),
            value: v.best && v.best.prefill ? fmtRate(v.best.prefill.tok_s) : "–",
            unit: "tok/s",
            color: "#5b9dff",
            sub: v.best && v.best.prefill && v.best.prefill.id ? v.best.prefill.id : null,
          }),
        ),

        // decode sparkline
        h("div", { style: { ...S.card, marginTop: 8, display: "flex", alignItems: "center", gap: 8 } },
          h("div", { style: { flex: 1 } },
            h("div", { style: { ...S.sectionTitle, margin: "0 0 2px" } }, "decode tok/s"),
            h(Sparkline, { data: gpuHist.tokS, w: 220, h: 30, color: "#f0883e", min: 0 }),
          ),
        ),

        // GPU
        h(Section, { title: t("gpu") + (gpu ? " — " + gpu.name : "") },
          gpu ? h("div", { style: S.card },
            h("div", { style: { display: "flex", alignItems: "center", gap: 10, marginBottom: 6 } },
              h("div", null,
                h("span", { style: { fontSize: 24, fontWeight: 700, color: tempColor(gpu.tempC) } },
                  gpu.tempC != null ? gpu.tempC + "°C" : "–"),
                h("span", { style: { ...S.muted, fontSize: 10, marginLeft: 4 } }, t("temp")),
              ),
              h("div", { style: { flex: 1 } },
                h(Sparkline, { data: gpuHist.gpuTemp, w: 120, h: 24, color: tempColor(gpu.tempC) }),
              ),
              gpu.throttle ? h("span", { style: { ...S.chip, color: TOK.error, borderColor: TOK.error } }, t("throttle")) : null,
            ),
            h(KV, { k: t("util"), v: gpu.utilPct != null ? gpu.utilPct + "%" : "–" }),
            h(KV, { k: t("power"), v: gpu.powerW != null ? gpu.powerW.toFixed(0) + " W" + (gpu.powerLimitW ? " / " + gpu.powerLimitW + " W" : "") : "–" }),
            h("div", { style: { marginTop: 4, marginBottom: 4 } },
              h(MeterBar, {
                pct: gpu.memTotal ? (100 * gpu.memUsed) / gpu.memTotal : 0,
                color: "#5b9dff",
                label: t("vram") + " " + fmtBytes(gpu.memUsed) + " / " + fmtBytes(gpu.memTotal),
              }),
            ),
            h(KV, { k: "clocks", v: (gpu.smClock != null ? gpu.smClock + " MHz SM" : "") + (gpu.memClock != null ? " · " + gpu.memClock + " MHz mem" : "") }),
            h(KV, { k: "PCIe", v: (gpu.pcieRxMb != null ? "↓" + fmtInt(gpu.pcieRxMb) + " MB" : "") + (gpu.pcieTxMb != null ? " ↑" + fmtInt(gpu.pcieTxMb) + " MB" : "") }),
          ) : h("div", { style: S.muted }, "–"),
          h("div", { style: { ...S.grid2, marginTop: 8 } },
            h("div", { style: S.card },
              h(KV, { k: t("cpu"), v: v.cpu != null ? v.cpu.toFixed(0) + "%" : "–" }),
            ),
            h("div", { style: S.card },
              h(MeterBar, { pct: ramPct || 0, color: "#9a7ff0", label: t("ram") + " " + (ramPct != null ? fmtPct(ramPct, 0) : "–") }),
            ),
          ),
          v.driver || v.cuda ? h("div", { style: { ...S.muted, fontSize: 10, marginTop: 4 } },
            (v.driver ? "driver " + v.driver : "") + (v.cuda ? " · CUDA " + v.cuda : "")) : null,
        ),

        // experts placement
        h(Section, { title: t("experts") },
          h("div", { style: { ...S.grid2, gridTemplateColumns: "1fr 1fr 1fr", gap: 6, marginBottom: 6 } },
            h("div", null,
              h("div", { style: { ...S.muted, fontSize: 10 } }, t("vram")),
              h("div", { style: { fontWeight: 700, color: "#5b9dff" } }, fmtPct(pl.vramPct))),
            h("div", null,
              h("div", { style: { ...S.muted, fontSize: 10 } }, t("pcie")),
              h("div", { style: { fontWeight: 700, color: "#f5a623" } }, fmtPct(pl.pciePct))),
            h("div", null,
              h("div", { style: { ...S.muted, fontSize: 10 } }, t("cpuRam")),
              h("div", { style: { fontWeight: 700 } }, fmtPct(pl.ramPct))),
          ),
          h(HexGrid, { tier: v.expertsMap.tier, recent: v.expertsMap.recent }),
          h("div", { style: { ...S.muted, fontSize: 10, marginTop: 4, display: "flex", justifyContent: "space-between" } },
            h("span", null, fmtInt(v.placement.shown) + " of " + fmtInt(v.placement.total) + " " + t("shown")),
            h("span", null, t("recent") + " · " + t("fromRam")),
          ),
        ),

        // recent requests
        h(Section, { title: t("requests") },
          h("table", { style: S.table },
            h("thead", null, h("tr", null,
              h("th", { style: S.th }, t("time")),
              h("th", { style: S.th }, t("id")),
              h("th", { style: { ...S.th, textAlign: "right" } }, t("out")),
              h("th", { style: { ...S.th, textAlign: "right" } }, t("rate")),
              h("th", { style: { ...S.th, textAlign: "right" } }, t("dur")),
            )),
            h("tbody", null, (v.requests || []).slice(0, 8).map((r) =>
              h("tr", { key: r.id },
                h("td", { style: S.td }, fmtClock(r.time)),
                h("td", { style: S.td }, r.id),
                h("td", { style: { ...S.td, textAlign: "right" } }, fmtInt(r.outputTokens)),
                h("td", { style: { ...S.td, textAlign: "right" } }, fmtRate(r.decodeTokS)),
                h("td", { style: { ...S.td, textAlign: "right" } }, fmtDur(r.durationS)),
              ),
            )),
          ),
        ),

        // totals
        h(Section, { title: t("totals") },
          h("div", { style: S.card },
            h(KV, { k: t("served"), v: fmtInt(totals.requests) }),
            h(KV, { k: t("written"), v: fmtInt(totals.written) }),
            h(KV, { k: t("prompt"), v: fmtInt(totals.prompt) }),
            h(KV, { k: t("reused"), v: fmtInt(totals.reused) }),
            h(KV, { k: t("avgDecode"), v: avgDecode != null ? fmtRate(avgDecode) + " tok/s" : "–" }),
            h(KV, { k: t("avgRead"), v: avgRead != null ? fmtRate(avgRead) + " tok/s" : "–" }),
            totals.since ? h(KV, { k: t("uptime"), v: fmtClock(totals.since) }) : null,
          ),
        ),

        // conversation cache (best-since-start moved up to the Stat row)
        h(Section, { title: t("conversation") },
          h("div", { style: S.card },
            h(KV, { k: t("parked"), v: fmtInt(v.conversation && v.conversation.parked) }),
            h(KV, { k: t("size"), v: fmtBytes(v.conversation && v.conversation.bytes) }),
            h(KV, { k: t("evictions"), v: fmtInt(v.conversation && v.conversation.evictions) }),
            h(KV, { k: t("restored"), v: fmtInt(v.conversation && v.conversation.restored) }),
          ),
        ),
      );
    }

    // ---- Session panel card ---------------------------------------------------

    // Compact live summary rendered inside the Session panel (the column of
    // cards beside the transcript) through the custom-section slot. The slot
    // owner draws the section title, so this component is the card body only.
    function PanelCard(props) {
      const t = makeT(props.t);
      const state = useBasaltState();
      const v = state.view;
      const st = state.status || {};

      if (state.loading && !v) {
        return h("div", { style: { ...S.muted, fontSize: 11 } }, t("waiting"));
      }
      if (!v) {
        return h("div", { style: { fontSize: 11 } },
          h("div", { style: { color: TOK.error, fontWeight: 600 } },
            "● " + (st.status === "connected" ? t("noData") : t("unreachable"))),
          h("div", { style: { ...S.muted, fontSize: 10.5, marginTop: 2 } },
            (st.lastError || (state.error && state.error.message) || st.status || "")),
        );
      }

      const gpu = v.gpus && v.gpus[0];
      const dotColor = st.status === "connected" ? TOK.success
        : st.status === "reconnecting" || st.status === "connecting" ? TOK.warn
        : TOK.error;
      const row = (k, val, color) =>
        h("div", { style: S.row },
          h("span", { style: S.muted }, k),
          h("span", { style: { fontWeight: 600, color: color || "inherit" } }, val),
        );

      return h("div", { style: { fontSize: 11.5, fontVariantNumeric: "tabular-nums" } },
        h("div", { style: { display: "flex", alignItems: "center", gap: 6, marginBottom: 4 } },
          h("span", { style: { color: dotColor, fontSize: 10 } }, "●"),
          h("span", {
            style: {
              flex: "0 1 auto", minWidth: 0, overflow: "hidden",
              textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: 600,
            },
          }, v.server.model || t("title")),
          h("span", { style: { flex: 1 } }),
          h("span", { style: S.chip }, v.slots.active + "/" + v.slots.total),
        ),
        row(t("pDecode"), fmtRate(v.decode.lastTokS != null ? v.decode.lastTokS : v.slots.tokS) + " tok/s", "#f0883e"),
        row(t("pPrefill"), fmtRate(v.prefill.lastTokS) + " tok/s", "#5b9dff"),
        gpu ? row(t("pGpu"),
          (gpu.tempC != null ? gpu.tempC + " °C" : "–") + (gpu.utilPct != null ? " · " + Math.round(gpu.utilPct) + "%" : ""),
          tempColor(gpu.tempC)) : null,
        gpu && gpu.memTotal ? row(t("pVram"), fmtBytes(gpu.memUsed) + " / " + fmtBytes(gpu.memTotal)) : null,
        v.queueDepth ? row(t("pQueue"), String(v.queueDepth), "#f5a623") : null,
      );
    }

    // ---- plugin entry -------------------------------------------------------

    const inject = ["slots", "locale", "sidebarRightTabs"];

    function apply(ctx) {
      const boundT = typeof ctx.locale?.bind === "function" ? ctx.locale.bind(NS) : null;
      const t = makeT(boundT);
      if (typeof ctx.locale?.register === "function") {
        ctx.effect(() => ctx.locale.register(NS, DICTS), "basalt-monitor: dictionaries");
      }

      // Stage 1: tab type (page type; guide entry makes it discoverable).
      if (typeof ctx.sidebarRightTabs?.register === "function") {
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: TAB_ID,
          kind: TAB_KIND,
          priority: "extension",
          title: () => t("title"),
          guide: [{
            id: "basalt",
            order: 30,
            title: () => t("title"),
            description: () => t("desc"),
            icon: BasaltGlyph,
          }],
        }), "basalt-monitor: tab type");
      }

      // Stage 2: body + title under the same key.
      ctx.slots.inject("sidebar.right.pane.tab", () =>
        ctx.slots.register({ name: "sidebar.right.pane.tab", key: TAB_ID, locale: NS }, MonitorBody),
      );
      ctx.slots.inject("sidebar.right.pane.tab.title", () =>
        ctx.slots.register({ name: "sidebar.right.pane.tab.title", key: TAB_ID }, () =>
          h("span", { style: { display: "inline-flex", alignItems: "center", gap: 5 } },
            h(BasaltGlyph, { size: 12 }),
            h("span", null, t("title")),
          ),
        ),
      );

      // Stage 3: compact live card in the Session panel beside the transcript
      // (custom-section slot; the owner renders the section title from `label`).
      ctx.slots.inject("conversation.session.panel.section", () =>
        ctx.slots.register(
          { name: "conversation.session.panel.section", id: "basalt", order: 10, label: () => t("title") },
          PanelCard,
        ),
      );
    }

    module.exports.apply = apply;
    module.exports.inject = inject;
    return module.exports;
  },
});
