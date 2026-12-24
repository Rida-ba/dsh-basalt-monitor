import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createBasaltCollector, deriveView } from '../lib/collector.js';

const cred = readFileSync(homedir() + '/.dsh/.credentials.yaml', 'utf8');
const apiKey = cred.match(/^\s*BASALT_API_KEY:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, '');

const c = createBasaltCollector({
  baseUrl: 'http://ridapc.tailc8b243.ts.net:8080',
  apiKey,
  logger: console,
});
c.onUpdate((e) => { if (e.type === 'status') console.log('[status]', e.status, e.lastError || ''); });
c.start();
setTimeout(() => {
  const v = deriveView(c.snapshot);
  console.log('[collector status]', JSON.stringify(c.status()));
  if (!v) { console.log('NO SNAPSHOT'); process.exit(1); }
  console.log(JSON.stringify({
    model: v.server.model, version: v.server.version, quant: v.server.quant,
    state: v.connection, phase: v.phase,
    slots: v.slots,
    decode: v.decode, prefill: v.prefill,
    placement: v.placement,
    gpus: v.gpus,
    cpu: v.cpu, ramPct: v.ramTotal ? +(100 * v.ramUsed / v.ramTotal).toFixed(1) : null,
    lastRequest: v.requests[0] ? { id: v.requests[0].id, out: v.requests[0].outputTokens, tokS: v.requests[0].decodeTokS, dur: v.requests[0].durationS } : null,
    best: v.best,
    peaks: v.peaks,
    totals: { requests: v.totals?.requests, prompt: v.totals?.prompt, reused: v.totals?.reused, written: v.totals?.written },
    historyLens: { tokS: v.history.tokS.length, gpuUtil: v.history.gpuUtil.length, gpuTemp: v.history.gpuTemp.length },
    expertsShown: v.expertsMap.tier.length + '/' + v.expertsMap.total,
  }, null, 1));
  c.stop().then(() => process.exit(0));
}, 4000);
