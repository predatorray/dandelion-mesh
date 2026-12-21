import test from 'ava';

import {
  ChunkAssembler,
  DEFAULT_CHUNK_SIZE,
  isMessageChunk,
  splitMessage,
} from './chunking';

const big = (n: number) => ({
  channel: 'raft',
  payload: {
    entries: Array.from({ length: n }, (_, i) => ({ i, d: 'é'.repeat(40) })),
  },
});

test('small messages pass through unchanged', (t) => {
  const msg = { channel: 'control', payload: { x: 1 } };
  t.deepEqual(splitMessage(msg, 100, 1), [msg]);
  t.deepEqual(splitMessage(undefined, 100, 1), [undefined]);
  t.true(DEFAULT_CHUNK_SIZE < 16300 / 3);
});

test('large messages are split and reassembled', (t) => {
  const msg = big(200);
  const parts = splitMessage(msg, 1000, 7);
  t.true(parts.length > 5);
  t.true(parts.every(isMessageChunk));
  // envelope included, every chunk stays within chunkSize + a small constant
  t.true(parts.every((p) => JSON.stringify(p).length <= 1000 + 80));
  const a = new ChunkAssembler();
  for (const p of parts.slice(0, -1))
    t.deepEqual(a.accept(p), { complete: false });
  t.is(a.pending, 1);
  t.deepEqual(a.accept(parts[parts.length - 1]), { complete: true, data: msg });
  t.is(a.pending, 0);
});

test('chunks of different messages, out of order and duplicated, are reassembled', (t) => {
  const m1 = big(60);
  const m2 = big(80);
  const p1 = splitMessage(m1, 500, 1);
  const p2 = splitMessage(m2, 500, 2);
  const a = new ChunkAssembler();
  const done: unknown[] = [];
  const feed = (p: unknown) => {
    const r = a.accept(p);
    if (r.complete) done.push(r.data);
  };
  feed(p2[0]);
  feed(p2[0]); // duplicate
  for (const p of [...p1].reverse()) feed(p);
  for (const p of p2.slice(1)) feed(p);
  feed({ plain: true });
  t.deepEqual(done, [m1, m2, { plain: true }]);
});

test('non-chunk objects are not mistaken for chunks', (t) => {
  t.false(isMessageChunk(null));
  t.false(isMessageChunk('x'));
  t.false(isMessageChunk({ __dandelionChunk: 2, d: 'x' }));
  t.false(isMessageChunk({ __dandelionChunk: 1, d: 5 }));
});

test('quotes, escapes and surrogate pairs never push a chunk over the limit', (t) => {
  const msg = {
    s: '"\\'.repeat(500),
    e: '😀'.repeat(300),
    c: '\u0001'.repeat(50),
    lone: '\ud800x',
  };
  const parts = splitMessage(msg, 64, 3);
  for (const p of parts) {
    t.true(JSON.stringify((p as { d: string }).d).length - 2 <= 64);
  }
  const a = new ChunkAssembler();
  let out: unknown;
  for (const p of parts) {
    const r = a.accept(p);
    if (r.complete) out = r.data;
  }
  t.deepEqual(out, msg);
});
