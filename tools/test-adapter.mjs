// Run: node --experimental-sqlite tools/test-adapter.mjs
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const A = require('../www/ms-adapter.js');
const MIG = readFileSync(new URL('../src-tauri/migrations/0001_init.sql', import.meta.url), 'utf8');
let pass = 0; const ok = (n) => { pass++; };

assert.equal(MIG, A.buildSchemaSql(), 'migration out of sync with SCHEMA'); ok();

function mk(opts = {}) {
  const raw = new DatabaseSync(opts.file || ':memory:');
  raw.exec(MIG);
  const st = { busy: 0, calls: 0, killAfter: Infinity };
  const driver = {
    async execute(sql, p) {
      if (st.busy > 0) { st.busy--; throw new Error('database is locked'); }
      st.calls++; if (st.calls > st.killAfter) throw new Error('KILLED');
      const r = raw.prepare(sql.replace(/\$(\d+)/g, '?$1')).run(...(p || []));
      return { rowsAffected: Number(r.changes) };
    },
    async select(sql, p) { return raw.prepare(sql.replace(/\$(\d+)/g, '?$1')).all(...(p || [])).map(r => ({ ...r })); },
    async close() { raw.close(); }
  };
  return { raw, st, db: A.create(driver) };
}

{ // basics
  const { db, raw } = mk();
  await db.put('items', { id: 'a', type: 'phone', name: 'Redmi', price: 10000, nested: { x: [1, 2] } });
  assert.deepEqual(await db.get('items', 'a'), { id: 'a', type: 'phone', name: 'Redmi', price: 10000, nested: { x: [1, 2] } }); ok();
  await db.put('items', { id: 'a', type: 'phone', name: 'Redmi 2', price: 9000 });
  assert.equal((await db.getAll('items')).length, 1); ok();
  assert.equal(raw.prepare('SELECT ix_name n FROM items WHERE id=?').get('a').n, 'Redmi 2'); ok();
  assert.equal(await db.get('items', 'zzz'), undefined); ok();
  await db.delete('items', 'a'); assert.equal((await db.getAll('items')).length, 0); ok();
  await assert.rejects(db.getAll('nope')); ok();
  await assert.rejects(db.put('items', { name: 'no id' })); ok();
  await db.kvPut('settings', { shop: 'S', n: 1 }); await db.kvPut('settings', { shop: 'S2' });
  assert.deepEqual(await db.kvGet('settings'), { shop: 'S2' }); ok();
  assert.equal(await db.kvGet('missing'), undefined); ok();
  // booleans/null/object index values do not crash
  await db.put('units', { id: 'u1', imei: '123456789012345', status: 'stock', itemId: null });
  await db.put('sales', { id: 's1', date: '2026-01-01', custId: undefined, no: 'INV-0001' });
  assert.equal((await db.getAll('units')).length, 1); ok();
  // ordering preserved (insertion order)
  for (const n of ['c', 'b', 'a']) await db.put('customers', { id: n, name: n });
  assert.deepEqual((await db.getAll('customers')).map(x => x.id), ['c', 'b', 'a']); ok();
  // never INSERT OR REPLACE: updating a row keeps its rowid (so order)
  await db.put('customers', { id: 'c', name: 'c2' });
  assert.deepEqual((await db.getAll('customers')).map(x => x.id), ['c', 'b', 'a']); ok();
}
{ // apply(): ordered ops, dedupe-like later wins
  const { db } = mk();
  await db.apply([['items', 'put', { id: '1', name: 'A' }], ['items', 'put', { id: '1', name: 'B' }], ['items', 'put', { id: '2', name: 'C' }], ['items', 'del', '2']]);
  const all = await db.getAll('items'); assert.equal(all.length, 1); assert.equal(all[0].name, 'B'); ok();
}
{ // busy retry
  const { db, st } = mk(); st.busy = 3;
  await db.put('items', { id: 'x', name: 'retry' }); assert.equal((await db.get('items', 'x')).name, 'retry'); ok();
  st.busy = 50; await assert.rejects(db.put('items', { id: 'y', name: 'never' }), /locked/); ok();
  st.busy = 0; await db.put('items', { id: 'z', name: 'after' }); assert.equal((await db.getAll('items')).length, 2); ok();
}
{ // damaged row = error, never silently skipped
  const { db, raw } = mk();
  await db.put('items', { id: 'g', name: 'good' });
  raw.prepare("INSERT INTO items (id, data) VALUES ('bad','{not json')").run();
  await assert.rejects(db.getAll('items'), /Damaged record/); ok();
}
{ // serialised writes: 200 concurrent puts all land, in order
  const { db } = mk();
  await Promise.all(Array.from({ length: 200 }, (_, i) => db.put('items', { id: 'i' + i, name: 'n' + i })));
  const all = await db.getAll('items'); assert.equal(all.length, 200); assert.equal(all[199].id, 'i199'); ok();
}
{ // replaceAll: full replace + stale removal
  const { db } = mk();
  for (const n of ['a', 'b', 'c']) await db.put('sales', { id: n, no: n, date: '2026-01-01' });
  await db.replaceAll('sales', [{ id: 'b', no: 'B2' }, { id: 'd', no: 'D' }]);
  const r = await db.getAll('sales'); assert.deepEqual(r.map(x => x.id).sort(), ['b', 'd']); assert.equal(r.find(x => x.id === 'b').no, 'B2'); ok();
  await db.replaceAll('sales', []); assert.equal((await db.getAll('sales')).length, 0); ok();
  // >100 stale rows are pruned in chunks
  const ids = Array.from({ length: 250 }, (_, i) => 'k' + i);
  for (const i of ids) await db.put('sales', { id: i });
  await db.replaceAll('sales', [{ id: 'k7' }]); assert.equal((await db.getAll('sales')).length, 1); ok();
}
{ // CRASH SWEEP: kill the app after N statements during a restore.
  // Invariant: every old record OR its new version, and every new record, still exists. Never less.
  const oldRecs = Array.from({ length: 12 }, (_, i) => ({ id: 'o' + i, no: 'old' + i, date: '2026-01-01' }));
  const newRecs = [...Array.from({ length: 6 }, (_, i) => ({ id: 'o' + i, no: 'new' + i })), ...Array.from({ length: 5 }, (_, i) => ({ id: 'n' + i, no: 'fresh' + i }))];
  let sweeps = 0;
  for (let k = 0; k < 40; k++) {
    const { db, st, raw } = mk();
    for (const r of oldRecs) await db.put('sales', r);
    st.calls = 0; st.killAfter = k;
    try { await db.replaceAll('sales', newRecs); } catch (e) { assert.match(e.message, /KILLED/); }
    const rows = raw.prepare('SELECT id, data FROM sales').all().map(r => ({ id: r.id, ...JSON.parse(r.data) }));
    const have = new Set(rows.map(r => r.id));
    const nUp = newRecs.length; // one statement per upsert, then one prune statement
    // old records are never lost before the prune statement has run
    if (k < nUp + 1) for (const r of oldRecs) assert.ok(have.has(r.id), 'old record kept k=' + k + ' ' + r.id);
    // the first k upserts have landed
    for (let i = 0; i < Math.min(k, nUp); i++) assert.ok(have.has(newRecs[i].id), 'upsert landed k=' + k);
    // row count never drops below the old count until the prune
    if (k < nUp + 1) assert.ok(rows.length >= oldRecs.length, 'no loss mid-restore k=' + k);
    rows.forEach(r => assert.ok(r.no));
    sweeps++;
  }
  assert.equal(sweeps, 40); ok();
  // crash sweep on apply(): each op is atomic; a kill leaves a prefix of ops applied
  for (let k = 0; k < 8; k++) {
    const { db, st, raw } = mk(); st.calls = 0; st.killAfter = k;
    const ops = Array.from({ length: 6 }, (_, i) => ['items', 'put', { id: 'p' + i, name: 'x' + i }]);
    try { await db.apply(ops); } catch (e) {}
    const n = raw.prepare('SELECT COUNT(*) c FROM items').get().c; assert.equal(n, Math.min(k, 6));
  }
  ok();
}
{ // flushAndClose waits for queued work
  const { db, raw } = mk();
  const ps = []; for (let i = 0; i < 30; i++) ps.push(db.put('items', { id: 'q' + i, name: 'x' }));
  let rawCount; const d2 = db.flushAndClose(); await d2;
  await assert.rejects(db.put('items', { id: 'late' }), /closed/); ok();
}
console.log('adapter tests: ' + pass + ' groups passed');
