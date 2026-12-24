// Basalt state-stream collector.
//
// Connects to a basalt inference server's SSE endpoint (GET /api/state/stream)
// and keeps the latest `state` snapshot in memory, with reconnect/backoff.
// Framework-agnostic: usable from the DSH plugin server half or standalone.
//
// basalt emits `event: state` with a full JSON snapshot on connect and on
// changes. The snapshot contains: slots, engine, live, requests, best,
// experts_map, gaps, totals, conversation, hardware, hardware_static,
// history, models, swap, startup.

const DEFAULT_RECONNECT_MS = 2000;
const MAX_RECONNECT_MS = 30000;

export function createBasaltCollector({
  baseUrl,
  apiKey,
  fetchImpl = globalThis.fetch,
  logger = null,
} = {}) {
  if (!baseUrl) throw new Error('basalt-monitor: baseUrl is required');
  const url = String(baseUrl).replace(/\/+$/, '') + '/api/state/stream';

  let snapshot = null;
  let status = 'idle'; // idle | connecting | connected | reconnecting | down
  let lastEventAt = 0;
  let lastError = null;
  let connectCount = 0;
  let reconnectDelay = DEFAULT_RECONNECT_MS;
  let closed = false;
  let controller = null;
  const listeners = new Set();

  function emit(event) {
    for (const fn of listeners) {
      try { fn(event, snapshot); } catch { /* listener errors must not kill the stream */ }
    }
  }

  function setStatus(next, detail) {
    status = next;
    if (detail !== undefined) lastError = detail;
    emit({ type: 'status', status, lastError, lastEventAt });
  }

  // Top-level export below; the local alias keeps the call sites unchanged.
  const parseSseChunkLocal = parseSseChunk;

  async function connectOnce() {
    controller = new AbortController();
    const headers = { Accept: 'text/event-stream' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    let res;
    try {
      res = await fetchImpl(url, { headers, signal: controller.signal });
    } catch (err) {
      if (!closed) throw err;
      return;
    }
    if (!res.ok || !res.body) {
      const body = await res.text().catch(() => '');
      throw new Error(`state stream HTTP ${res.status}${body ? `: ${body.slice(0, 200)}` : ''}`);
    }
    setStatus('connected');
    reconnectDelay = DEFAULT_RECONNECT_MS;

    const decoder = new TextDecoder();
    let buf = '';
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      // Normalize CRLF / lone CR to LF so block splitting works regardless
      // of the server's line endings (SSE allows both).
      buf = (buf + decoder.decode(value, { stream: true }))
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n');
      // Keep only the trailing incomplete block.
      const lastSep = buf.lastIndexOf('\n\n');
      const complete = lastSep >= 0 ? buf.slice(0, lastSep + 2) : '';
      if (lastSep >= 0) buf = buf.slice(lastSep + 2);
      for (const { event, data } of parseSseChunkLocal(complete)) {
        if (event !== 'state') continue;
        try {
          const parsed = JSON.parse(data);
          snapshot = parsed;
          lastEventAt = Date.now();
          lastError = null;
          emit({ type: 'state' });
        } catch (err) {
          logger?.warn?.('basalt-monitor: bad state JSON', err);
        }
      }
    }
    // Stream ended (server closed): fall through to reconnect.
    throw new Error('state stream closed by server');
  }

  async function run() {
    closed = false;
    runAbort = new AbortController();
    while (!closed) {
      connectCount += 1;
      setStatus(connectCount === 1 ? 'connecting' : 'reconnecting');
      try {
        await connectOnce();
      } catch (err) {
        if (closed) break;
        lastError = err;
        logger?.warn?.(`basalt-monitor: stream error (${err?.message || err}); retrying in ${reconnectDelay}ms`);
        setStatus('reconnecting', err);
        await sleep(reconnectDelay, runAbort.signal);
        reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_MS);
      }
    }
  }

  let runPromise = null;
  let runAbort = null;
  function start() {
    if (!runPromise) runPromise = run();
    return runPromise;
  }

  async function stop() {
    closed = true;
    try { runAbort?.abort(); } catch { /* noop */ }
    try { controller?.abort(); } catch { /* noop */ }
    if (runPromise) {
      await runPromise.catch(() => {});
      runPromise = null;
    }
    setStatus('idle');
  }

  // Resolves after `ms`, or immediately when `signal` aborts (e.g. stop()).
  function sleep(ms, signal) {
    return new Promise((resolve) => {
      if (signal?.aborted) { resolve(); return; }
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  return {
    start,
    stop,
    get snapshot() { return snapshot; },
    status() { return { status, lastEventAt, lastError: lastError ? String(lastError.message || lastError) : null, connectCount }; },
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    url,
  };
}

// Parse one SSE chunk (complete blocks separated by a blank line) into
// {event, data} records. Accepts LF, CRLF, or lone-CR line endings; lines
// starting with ':' are comments and are ignored.
export function parseSseChunk(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const out = [];
  for (const block of normalized.split(/\n\n/)) {
    if (!block.trim()) continue;
    let event = 'message';
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
    }
    if (dataLines.length) out.push({ event, data: dataLines.join('\n') });
  }
  return out;
}

// Cache hit rate for a request row: the server-reported hit_rate when
// present, else reused / prompt_tokens when both are available.
export function hitRateOf(r) {
  if (typeof r?.hit_rate === 'number' && isFinite(r.hit_rate)) return r.hit_rate;
  if (typeof r?.reused === 'number' && typeof r?.prompt_tokens === 'number' && r.prompt_tokens > 0) {
    return r.reused / r.prompt_tokens;
  }
  return null;
}

// ---- derived view-model helpers (pure) ------------------------------------

const TIER_LABELS = ['VRAM', 'Over PCIe', 'CPU · RAM'];

export function deriveView(snap) {
  if (!snap) return null;
  const engine = snap.engine || {};
  const live = snap.live || {};
  const requests = Array.isArray(snap.requests) ? snap.requests : [];
  // "Last request" = newest by `time`, regardless of the order the server
  // happens to list requests[] in. Rows without a usable time keep their
  // relative order (stable sort).
  const sortedRequests = [...requests].sort((a, b) => {
    const ta = typeof a?.time === 'number' && isFinite(a.time) ? a.time : null;
    const tb = typeof b?.time === 'number' && isFinite(b.time) ? b.time : null;
    if (ta == null && tb == null) return 0;
    if (ta == null) return 1;
    if (tb == null) return -1;
    return tb - ta;
  });
  const last = sortedRequests[0] || null;
  const slots = Array.isArray(snap.slots) ? snap.slots : [];
  const gpus = Array.isArray(snap.hardware?.gpus) ? snap.hardware.gpus : [];
  const gpuStatic = Array.isArray(snap.hardware_static?.gpus) ? snap.hardware_static.gpus : [];
  // Static GPU metadata (name/bus) matched by index, then bus, then position.
  const staticByIndex = new Map(
    gpuStatic.filter((s) => s && typeof s.index === 'number').map((s) => [s.index, s]),
  );
  const staticByBus = new Map(
    gpuStatic.filter((s) => s && typeof s.bus === 'string').map((s) => [s.bus, s]),
  );
  const staticFor = (g, i) =>
    staticByIndex.get(g?.index) ||
    (typeof g?.bus === 'string' ? staticByBus.get(g.bus) : undefined) ||
    gpuStatic[i] ||
    null;

  // Expert placement: routed-lookup share per tier over the sampled window.
  const em = snap.experts_map || {};
  const tier = Array.isArray(em.tier) ? em.tier : [];
  const routed = Array.isArray(em.routed) ? em.routed : [];
  const tierSums = [0, 0, 0];
  for (let i = 0; i < tier.length; i++) {
    const t = tier[i];
    if (t >= 0 && t <= 2) tierSums[t] += routed[i] || 0;
  }
  const routedTotal = tierSums.reduce((a, b) => a + b, 0);
  const placement = routedTotal > 0
    ? tierSums.map((s) => (100 * s) / routedTotal)
    : [0, 0, 0];

  const slot = slots[0] || null;
  const slotState = slot ? slot.state : (live.state || 'idle');

  // Load state of the shown model: models[] rows carry status.value
  // ("loaded" | "unloaded" | ...) and asleep. Match the engine's model id,
  // else the first loaded row, else the first row.
  const models = Array.isArray(snap.models) ? snap.models : [];
  const shownModel =
    models.find((m) => m && engine.model && m.id === engine.model) ||
    models.find((m) => m && m.status && m.status.value === 'loaded') ||
    models[0] ||
    null;

  // Window peaks over the recent-request window basalt reports (requests[]):
  //   maxTokS  — highest per-request decode throughput (decode_tok_s) in the
  //              window. Window = every entry of the current snapshot's
  //              requests[] (server-defined recent-request history), not just
  //              the 30 rows the table shows. Stateless: recomputed per poll.
  //   peakTokS — highest per-request UNCACHED prefill rate in the same window,
  //              same semantics as prefill.lastTokS: (prompt_tokens - reused)
  //              / (prompt_ms / 1000), reused falling back to
  //              prompt_tokens * (1 - hit_rate). Requests without a usable
  //              prompt_ms are excluded. "Peak" is scoped per request over the
  //              window — distinct from `best`, which is server-scoped since
  //              server start.
  let maxTokS = null;
  let maxTokSId = null;
  let peakTokS = null;
  let peakTokSId = null;
  for (const r of requests) {
    const dec = r.decode_tok_s;
    if (typeof dec === 'number' && isFinite(dec) && (maxTokS == null || dec > maxTokS)) {
      maxTokS = dec;
      maxTokSId = r.id ?? null;
    }
    if (r.prompt_ms && r.prompt_tokens != null) {
      const uncached = r.prompt_tokens - (r.reused ?? r.prompt_tokens * (1 - (r.hit_rate ?? 0)));
      const rate = uncached / (r.prompt_ms / 1000);
      if (isFinite(rate) && (peakTokS == null || rate > peakTokS)) {
        peakTokS = rate;
        peakTokSId = r.id ?? null;
      }
    }
  }

  return {
    server: {
      model: engine.model || null,
      version: engine.version || null,
      quant: engine.quant || null,
      commit: engine.commit || null,
      maxContext: engine.max_context || null,
      startedAt: snap.totals?.since || null,
      // null when the snapshot names no model row (older builds): callers
      // treat null as "unknown", not as "unloaded".
      loaded: shownModel ? shownModel.status?.value === 'loaded' : null,
      asleep: shownModel?.asleep ?? null,
      status: shownModel?.status?.value ?? null,
    },
    connection: live.state || null, // reading | decoding | idle ...
    phase: live.phase || null,
    queueDepth: live.queued ?? live.slots?.queue_depth ?? 0,
    slots: {
      total: live.slots?.total ?? slots.length,
      active: live.slots?.active ?? slots.filter((s) => s.is_processing).length,
      state: slotState,
      tokS: slot?.tok_s ?? null,
      ctxUsed: slot?.ctx_used ?? null,
      nCtx: slot?.n_ctx ?? engine.context ?? null,
    },
    decode: {
      lastTokS: last?.decode_tok_s ?? null,
      bestTokS: snap.best?.decode?.tok_s ?? null,
      bestId: snap.best?.decode?.id ?? null,
    },
    prefill: {
      // basalt UI semantics: tok/s over the UNCACHED part of the prompt
      // (28,361 tok, 85% cached, 1.56 s -> 2,729 tok/s).
      lastTokS: last && last.prompt_ms
        ? ((last.prompt_tokens - (last.reused ?? last.prompt_tokens * (1 - (last.hit_rate ?? 0)))) / (last.prompt_ms / 1000))
        : null,
      bestTokS: snap.best?.prefill?.tok_s ?? null,
      lastPromptTokens: last?.prompt_tokens ?? live.prompt_tokens ?? null,
      lastPromptMs: last?.prompt_ms ?? null,
      lastHitRate: hitRateOf(last),
      liveMeanTokS: live.prefill_tok_s_mean ?? null,
    },
    placement: {
      vramPct: placement[0],
      pciePct: placement[1],
      ramPct: placement[2],
      shown: tier.length,
      total: em.total ?? engine.expert_total ?? null,
      windowS: em.window_s ?? null,
    },
    gpus: gpus.map((g, i) => {
      const st = staticFor(g, i);
      return {
      index: g.index ?? i,
      name: st?.name || `GPU ${g.index ?? i}`,
      bus: st?.bus || g.bus || null,
      tempC: g.temp ?? null,
      utilPct: g.util ?? null,
      powerW: g.power ?? null,
      powerLimitW: g.power_limit ?? null,
      memUsed: g.mem_used ?? null,
      memTotal: g.mem_total ?? null,
      smClock: g.sm_clock ?? null,
      memClock: g.mem_clock ?? null,
      throttle: g.throttle || null,
      pcieRxMb: g.pcie_rx_mb ?? null,
      pcieTxMb: g.pcie_tx_mb ?? null,
      };
    }),
    cpu: snap.hardware?.cpu ?? null,
    ramUsed: snap.hardware?.ram_used ?? null,
    ramTotal: snap.hardware?.ram_total ?? null,
    driver: snap.hardware_static?.driver ?? null,
    cuda: snap.hardware_static?.cuda ?? null,
    requests: sortedRequests.slice(0, 30).map((r) => ({
      id: r.id,
      time: r.time,
      path: r.path,
      durationS: r.duration_s,
      finish: r.finish,
      promptTokens: r.prompt_tokens,
      reused: r.reused,
      outputTokens: r.output_tokens,
      promptMs: r.prompt_ms,
      decodeTokS: r.decode_tok_s,
      hitRate: hitRateOf(r),
      pcieShare: r.pcie_share,
      ttftS: r.ttft_s,
      draftsOffered: r.drafts_offered,
      draftsAccepted: r.drafts_accepted,
    })),
    best: {
      decode: snap.best?.decode || null,
      prefill: snap.best?.prefill || null,
    },
    peaks: {
      // Plugin-computed maxima over the recent-request window (see above).
      windowRequests: requests.length,
      maxTokS,
      maxTokSId,
      peakPrefillTokS: peakTokS,
      peakPrefillId: peakTokSId,
    },
    totals: snap.totals || null,
    conversation: snap.conversation || null,
    history: {
      tokS: snap.history?.tok_s || [],
      gpuUtil: snap.history?.gpus?.[0]?.util || [],
      gpuPower: snap.history?.gpus?.[0]?.power || [],
      gpuTemp: snap.history?.gpus?.[0]?.temp || [],
    },
    expertsMap: {
      total: em.total ?? null,
      tier,
      recent: em.recent || [],
    },
    receivedAt: Date.now(),
  };
}

export { TIER_LABELS };
