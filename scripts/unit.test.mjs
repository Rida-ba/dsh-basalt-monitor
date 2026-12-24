import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createBasaltCollector,
  deriveView,
  hitRateOf,
  parseSseChunk,
} from '../lib/collector.js';
import { readCredentialFromStore } from '../lib/index.js';

function storeFile(contents) {
  const dir = mkdtempSync(join(tmpdir(), 'basalt-cred-'));
  const file = join(dir, '.credentials.yaml');
  writeFileSync(file, contents);
  return file;
}

describe('parseSseChunk', () => {
  test('parses LF blocks', () => {
    assert.deepEqual(
      parseSseChunk('event: state\ndata: {"a":1}\n\ndata: hi\n\n'),
      [
        { event: 'state', data: '{"a":1}' },
        { event: 'message', data: 'hi' },
      ],
    );
  });

  test('parses CRLF blocks', () => {
    assert.deepEqual(
      parseSseChunk('event: state\r\ndata: {"a":1}\r\n\r\nevent: ping\r\ndata: x\r\n\r\n'),
      [
        { event: 'state', data: '{"a":1}' },
        { event: 'ping', data: 'x' },
      ],
    );
  });

  test('parses lone-CR blocks and ignores comment lines', () => {
    assert.deepEqual(
      parseSseChunk(': keep-alive\rdata: one\rdatastuff\rdata: two\r\r'),
      [{ event: 'message', data: 'one\ntwo' }],
    );
  });

  test('joins multi-line data', () => {
    assert.deepEqual(
      parseSseChunk('event: state\ndata: {"a":\ndata: 1}\n\n'),
      [{ event: 'state', data: '{"a":\n1}' }],
    );
  });

  test('empty / blank input yields no events', () => {
    assert.deepEqual(parseSseChunk(''), []);
    assert.deepEqual(parseSseChunk('\n\n\n'), []);
  });
});

describe('hitRateOf', () => {
  test('prefers server hit_rate', () => {
    assert.equal(hitRateOf({ prompt_tokens: 100, reused: 90, hit_rate: 0.5 }), 0.5);
  });
  test('falls back to reused / prompt_tokens', () => {
    assert.equal(hitRateOf({ prompt_tokens: 87513, reused: 81566, hit_rate: null }), 81566 / 87513);
  });
  test('returns null when neither is usable', () => {
    assert.equal(hitRateOf({}), null);
    assert.equal(hitRateOf({ prompt_tokens: 0, reused: 0 }), null);
  });
});

describe('deriveView', () => {
  const snap = {
    engine: { model: 'glimmer', version: '1', quant: 'q4' },
    live: { state: 'idle', queued: 0 },
    requests: [
      { id: 'old', time: 1, decode_tok_s: 10, prompt_tokens: 100, reused: 90, prompt_ms: 1000, output_tokens: 5, duration_s: 1 },
      { id: 'new', time: 2, decode_tok_s: 20, prompt_tokens: 100, reused: 50, prompt_ms: 1000, output_tokens: 9, duration_s: 2 },
    ],
    hardware: { gpus: [{ index: 1, temp: 50, util: 10, power: 100, power_limit: 320, mem_used: 100, mem_total: 200 }] },
    hardware_static: {
      gpus: [
        { index: 0, name: 'WRONG', bus: '0000:00:00.0' },
        { index: 1, name: 'RTX 4080 SUPER', bus: '0000:29:00.0' },
      ],
    },
    experts_map: { tier: [0, 1, 2], routed: [10, 20, 30], total: 3 },
    models: [{ id: 'glimmer', status: { value: 'loaded' }, asleep: false }],
  };

  test('null snapshot -> null view', () => {
    assert.equal(deriveView(null), null);
    assert.equal(deriveView(undefined), null);
  });

  test('last request is newest by time, not array position', () => {
    const v = deriveView(snap);
    assert.equal(v.decode.lastTokS, 20);
    assert.equal(v.requests[0].id, 'new');
    assert.equal(v.requests[1].id, 'old');
    // uncached prefill: (100 - 50) / 1s
    assert.equal(v.prefill.lastTokS, 50);
    assert.equal(v.prefill.lastHitRate, 0.5);
  });

  test('peaks cover the whole window', () => {
    const v = deriveView(snap);
    assert.equal(v.peaks.windowRequests, 2);
    assert.equal(v.peaks.maxTokS, 20);
    assert.equal(v.peaks.maxTokSId, 'new');
    // peak uncached prefill: old (100-90)/1s = 10, new = 50
    assert.equal(v.peaks.peakPrefillTokS, 50);
    assert.equal(v.peaks.peakPrefillId, 'new');
  });

  test('GPU static metadata matched by index, not position', () => {
    const v = deriveView(snap);
    assert.equal(v.gpus[0].name, 'RTX 4080 SUPER');
    assert.equal(v.gpus[0].bus, '0000:29:00.0');
  });

  test('placement percentages sum routed lookups by tier', () => {
    const v = deriveView(snap);
    assert.deepEqual([v.placement.vramPct, v.placement.pciePct, v.placement.ramPct], [100 / 6, 200 / 6, 300 / 6]);
  });
});

describe('readCredentialFromStore', () => {
  test('reads BASALT_API_KEY from the refs: section, unquoting it', () => {
    const file = storeFile('refs:\n  BASALT_API_KEY: "secret-1"\n  other: x\n');
    assert.equal(readCredentialFromStore(file), 'secret-1');
  });

  test('ignores a same-named key outside refs:', () => {
    const file = storeFile('BASALT_API_KEY: top-level\nrefs:\n  OTHER: x\n');
    assert.equal(readCredentialFromStore(file), null);
  });

  test('stops at the next top-level key after refs:', () => {
    const file = storeFile('refs:\n  OTHER: x\nother_section:\n  BASALT_API_KEY: late\n');
    assert.equal(readCredentialFromStore(file), null);
  });

  test('missing file -> null', () => {
    assert.equal(readCredentialFromStore('/nonexistent/.credentials.yaml'), null);
  });
});

describe('createBasaltCollector lifecycle', () => {
  test('stop() before start() resolves', async () => {
    const c = createBasaltCollector({ baseUrl: 'http://127.0.0.1:1' });
    await c.stop();
    assert.equal(c.status().status, 'idle');
  });

  test('stop() during reconnect backoff resolves promptly', async () => {
    const fetchImpl = async () => { throw new Error('down'); };
    const c = createBasaltCollector({ baseUrl: 'http://127.0.0.1:1', fetchImpl, logger: null });
    c.start();
    await new Promise((r) => setTimeout(r, 100));
    const started = Date.now();
    await c.stop();
    assert.ok(Date.now() - started < 1000, 'stop should not wait out the 2s backoff');
  });

  test('collects a CRLF state event from a fake stream', async () => {
    const payload = JSON.stringify({ engine: { model: 'glimmer' }, live: { state: 'idle' }, requests: [] });
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`event: state\r\ndata: ${payload}\r\n\r\n`));
        controller.close();
      },
    });
    const fetchImpl = async () => ({ ok: true, body: stream });
    const c = createBasaltCollector({ baseUrl: 'http://127.0.0.1:1', fetchImpl, logger: null });
    const seen = new Promise((resolve) => {
      const off = c.onUpdate((e) => { if (e.type === 'state') { off(); resolve(); } });
    });
    c.start();
    await seen;
    assert.equal(c.snapshot.engine.model, 'glimmer');
    await c.stop();
  });
});
