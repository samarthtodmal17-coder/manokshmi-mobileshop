// Run: node --experimental-sqlite tools/test-app.mjs
// Real www/index.html in jsdom, fake Tauri runtime, REAL SQLite file with the REAL migration.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import * as H from './harness.mjs';
let pass = 0, fail = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log('  ok   ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e).toString().split('\n').slice(0, 5).join('\n       ')); } };
const KEY = 'MSHOP-AAAA-BBBB-CCCC', LSKEY = 'mobileShopLicense_v1';
const LS = { [LSKEY]: JSON.stringify({ ok: true, licenseKey: KEY, deviceId: 'DEVICE-A', lastCheckedAt: new Date().toISOString() }) };
const BK = 'C:\\Users\\T\\Documents\\Manokshmi MobileShop Backups', EX = 'C:\\Users\\T\\Documents\\Manokshmi MobileShop Exports';
async function newApp(env, extra = {}) { const srv = extra.server || await H.makeLicenceServer(); H.seedLicence(srv); const a = await H.boot(env, { server: srv, localStorageInit: LS, ...extra }); await H.until(() => a.w.__msAppStarted === true, 5000); return a; }
const banner = a => [...a.w.document.body.children].some(e => e.tagName === 'DIV' && e.textContent.includes('Could not save the last change'));
const q = (env, sql) => env.raw().prepare(sql).all();
const idle = a => a.ev('MSQL.idle()');
const COLS = ['items', 'units', 'customers', 'suppliers', 'purchases', 'sales', 'repairs', 'emis', 'ledger', 'expenses', 'audit', 'closings', 'quotes', 'buybacks'];
async function loadSample(a) { a.ev("setTimeout(()=>ACT.sampleData(),0)"); await H.until(() => a.ev('S.sales.length') >= 7, 6000); await H.sleep(400); await idle(a); await H.sleep(200); await idle(a); }

await t('boots on a fresh SQLite DB with no errors; all 15 tables exist', async () => {
  const env = H.makeEnv({}); const a = await newApp(env);
  const tables = q(env, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").map(r => r.name).sort();
  assert.deepEqual(tables, [...COLS, 'kv'].sort()); assert.deepEqual(a.errors, []);
  assert.ok(a.w.document.querySelector('#view').textContent.includes('Dashboard'));
});
await t('records saved to SQLite and survive a restart (all collections via sample data)', async () => {
  const env = H.makeEnv({}); const a = await newApp(env); await loadSample(a);
  const counts = Object.fromEntries(COLS.map(c => [c, a.ev(`S.${c}.length`)]));
  assert.ok(counts.sales >= 7 && counts.units >= 15 && counts.items >= 10 && counts.repairs >= 1);
  for (const c of COLS) assert.equal(q(env, `SELECT COUNT(*) n FROM ${c}`)[0].n, counts[c], c);
  const b = await newApp(env);
  for (const c of COLS) assert.equal(b.ev(`S.${c}.length`), counts[c], 'reload ' + c);
  assert.deepEqual(JSON.parse(JSON.stringify(b.ev('S.sales'))).map(x => x.no).sort(), JSON.parse(JSON.stringify(a.ev('S.sales'))).map(x => x.no).sort());
  assert.deepEqual(b.errors, []);
});
await t('every screen renders with data, no console errors', async () => {
  const env = H.makeEnv({}); const a = await newApp(env); await loadSample(a);
  const routes = a.ev("NAV.map(r=>r[0]).concat(['help'])");
  for (const r of routes) { a.ev(`route='${r}';render()`); assert.ok(a.w.document.querySelector('#view').innerHTML.length > 80, r); }
  assert.deepEqual(a.errors, []);
});
await t('settings + counters persist (invoice numbers continue after restart)', async () => {
  const env = H.makeEnv({}); const a = await newApp(env);
  a.ev("S.settings.shop='Rohit Mobiles';saveSettings();nextNo('inv','INV-');nextNo('inv','INV-')"); await idle(a);
  const b = await newApp(env); assert.equal(b.ev('S.settings.shop'), 'Rohit Mobiles'); assert.equal(b.ev("nextNo('inv','INV-')"), 'INV-0003');
});
await t('delete persists', async () => {
  const env = H.makeEnv({}); const a = await newApp(env);
  a.ev("P('customers',{id:'c1',name:'A',phone:'1'});P('customers',{id:'c2',name:'B',phone:'2'})"); await idle(a); a.ev("D('customers','c1')"); await idle(a);
  assert.deepEqual(q(env, 'SELECT id FROM customers').map(r => r.id), ['c2']); const b = await newApp(env); assert.equal(b.ev('S.customers.length'), 1);
});
await t('update keeps one row (upsert, never duplicate / never replace)', async () => {
  const env = H.makeEnv({}); const a = await newApp(env);
  a.ev("const o=P('items',{id:'i1',name:'A',type:'phone',price:1});o.price=5;P('items',o);o.price=9;P('items',o)"); await idle(a);
  const r = q(env, 'SELECT id,data FROM items'); assert.equal(r.length, 1); assert.equal(JSON.parse(r[0].data).price, 9);
});
await t('IMEI photos (large base64) stored inside SQLite and round-trip intact', async () => {
  const env = H.makeEnv({}); const a = await newApp(env); const big = 'data:image/jpeg;base64,' + 'A'.repeat(600000);
  a.w.__big = big; a.ev("P('buybacks',{id:'b1',imei:'356938035643809',date:today(),photos:{id:window.__big,phone:window.__big}})"); await idle(a);
  const b = await newApp(env); assert.equal(b.ev("S.buybacks[0].photos.id.length"), big.length);
});
await t('database cannot be opened -> blocking error screen, app does NOT run, nothing written', async () => {
  const env = H.makeEnv({ failLoad: true }); const a = await newApp(env);
  assert.ok(a.w.document.getElementById('msFatal')); assert.match(a.w.document.getElementById('msFatal').textContent, /Nothing has been changed/); assert.notEqual(a.w.__msAppStarted, true);
  assert.equal(a.w.document.querySelector('#view').textContent.trim(), ''); assert.equal(existsSync(env.dbFile), false);
});
await t('save failure -> red banner, app keeps data in memory, auto-retry saves it', async () => {
  const env = H.makeEnv({}); const a = await newApp(env); await idle(a);
  env.execFail = 1; a.ev("P('items',{id:'r1',name:'Retry me',type:'acc',price:5})"); await H.until(() => banner(a), 3000);
  assert.ok(banner(a)); assert.equal(a.ev("S.items.length"), 1); assert.equal(q(env, 'SELECT COUNT(*) n FROM items')[0].n, 0);
  assert.ok(await H.until(() => q(env, 'SELECT COUNT(*) n FROM items')[0].n === 1, 8000), 'retry should save'); await H.sleep(100);
  assert.ok(!banner(a));
});
await t('"database is locked" is retried transparently', async () => {
  const env = H.makeEnv({}); const a = await newApp(env); await idle(a);
  env.execFail = 3; env.execFailMsg = 'database is locked'; a.ev("P('items',{id:'l1',name:'Locked',type:'acc',price:5})"); await idle(a); await H.sleep(300);
  assert.equal(q(env, 'SELECT COUNT(*) n FROM items')[0].n, 1); assert.ok(!banner(a));
});
await t('safe close: saves finish, backup written with the data, DB closed, process exits 0', async () => {
  const env = H.makeEnv({}); const a = await newApp(env); a.ev("P('customers',{id:'z1',name:'Last minute',phone:'9'})");
  let prevented = false; await env.closeCb({ preventDefault() { prevented = true; } }); await H.until(() => env.exited !== null, 5000);
  assert.ok(prevented); assert.equal(env.exited, 0); assert.ok(env.dbClosed); assert.equal(q(env, 'SELECT COUNT(*) n FROM customers')[0].n, 1) ;
});
await t('close backup file contains the last change and is valid MobileShop JSON', async () => {
  const env = H.makeEnv({}); const a = await newApp(env); a.ev("P('customers',{id:'z1',name:'Last minute',phone:'9'})");
  await env.closeCb({ preventDefault() {} }); await H.until(() => env.exited !== null, 5000);
  const f = [...env.files.keys()].find(k => /backup-\d{4}-\d{2}-\d{2}\.json$/.test(k)); const j = JSON.parse(env.files.get(f));
  assert.equal(j.app, 'manokshmi-mobileshop'); assert.equal(j.customers.length, 1); assert.equal(j.customers[0].name, 'Last minute'); assert.ok(![...env.files.keys()].some(k => k.endsWith('.tmp')));
});
await t('double close click does not run close twice', async () => {
  const env = H.makeEnv({}); const a = await newApp(env); let n = 0; const p = () => { n++; };
  env.closeCb({ preventDefault: p }); env.closeCb({ preventDefault: p }); await H.until(() => env.exited !== null, 5000); assert.equal(n, 2); assert.equal(env.exited, 0);
});
await t('backups rotate: keeps newest 14, never deletes debug.log', async () => {
  const init = {}; for (let i = 1; i <= 20; i++) init[`${BK}\\backup-2026-11-${String(i).padStart(2, '0')}.json`] = '{}'; init[`${BK}\\debug.log`] = 'old log\n';
  const env = H.makeEnv({ fsInit: init }); const a = await newApp(env); await H.until(() => [...env.files.keys()].some(k => k.includes('backup-2026-12')), 3000); await H.sleep(300);
  const names = [...env.files.keys()].filter(k => /backup-\d{4}/.test(k)); assert.equal(names.length, 14); assert.ok(env.files.has(`${BK}\\debug.log`));
  assert.ok(!env.files.has(`${BK}\\backup-2026-11-01.json`)); assert.ok(env.files.has(`${BK}\\backup-2026-11-20.json`));
});
await t('backup folder write failure -> user is told, app still works', async () => {
  const env = H.makeEnv({ hooks: { fsFail: p => /backup-/.test(p) } }); const a = await newApp(env); await H.sleep(500);
  assert.ok(a.w.document.getElementById('toasts').textContent.includes("automatic backup didn't complete")); assert.equal(a.ev("S.items.length"), 0);
});
await t('Back up now button writes today\'s backup', async () => {
  const env = H.makeEnv({}); const a = await newApp(env); a.ev("P('items',{id:'bn',name:'X',type:'acc',price:1})"); await idle(a);
  await a.ev("msBackupNow()"); const f = [...env.files.keys()].find(k => /backup-\d{4}-\d{2}-\d{2}\.json$/.test(k)); assert.equal(JSON.parse(env.files.get(f)).items.length, 1);
});
await t('files saved to Documents\\...\\Exports; duplicate names get (2)', async () => {
  const env = H.makeEnv({}); const a = await newApp(env);
  await a.ev("msSaveFile(new Blob(['a,b']),'sales.csv')"); await a.ev("msSaveFile(new Blob(['a,b']),'sales.csv')"); await a.ev("msSaveFile(new Blob(['x']),'bad:na*me.csv')");
  const ks = [...env.files.keys()].filter(k => k.startsWith(EX)).map(k => k.slice(EX.length + 1)).sort(); assert.deepEqual(ks, ['bad_na_me.csv', 'sales (2).csv', 'sales.csv']);
});
await t('dl() (bill image / CSV / manual backup) goes through the file saver, not a browser download', async () => {
  const env = H.makeEnv({}); const a = await newApp(env); a.ev("dl(new Blob(['hello']),'bill-1.png')"); await H.until(() => env.files.has(`${EX}\\bill-1.png`), 2000); assert.ok(env.files.has(`${EX}\\bill-1.png`));
  a.ev("setTimeout(()=>ACT.backup(),0)"); await H.until(() => [...env.files.keys()].some(k => /MobileShop-backup-/.test(k)), 2000); assert.ok([...env.files.keys()].some(k => /MobileShop-backup-/.test(k)));
});
await t('WhatsApp / Sanchar Saathi links open through the safe external opener (no window.open)', async () => {
  const env = H.makeEnv({}); const a = await newApp(env); let wo = 0; a.w.open = () => { wo++; };
  a.ev("wa('98765 43210','Hello & bye')"); a.ev("ACT.bbPortal()"); await H.sleep(100);
  assert.equal(env.external[0], 'https://wa.me/919876543210?text=Hello%20%26%20bye'); assert.equal(env.external[1], 'https://sancharsaathi.gov.in/'); assert.equal(wo, 0);
});
await t('IMEI SMS helper no longer navigates the page (copies text instead)', async () => {
  const env = H.makeEnv({}); const a = await newApp(env); let nav = 0; a.ev("document.querySelector('#modalRoot').innerHTML='<input name=imei value=356938035643809>'"); a.ev("ACT.bbSms()"); await H.sleep(50); assert.match(a.w.location.href, /^https:\/\/tauri\.localhost\/(#.*)?$/); assert.ok(a.w.document.getElementById('toasts').textContent.includes('14422'));
});
await t('printing: A4 and 80 mm set the right @page and call print()', async () => {
  const env = H.makeEnv({}); const a = await newApp(env); a.ev("printDoc('<p>x</p>','80mm')"); await H.sleep(200);
  assert.match(a.w.document.getElementById('pgstyle').textContent, /80mm auto/); a.ev("printDoc('<p>y</p>','a4')"); await H.sleep(200); assert.match(a.w.document.getElementById('pgstyle').textContent, /A4/); assert.equal(env.printed, 2);
});
await t('updater: new version prompts, "Update now" downloads and relaunches', async () => {
  let installed = false; const env = H.makeEnv({ hooks: { update: { version: '0.2.0', async downloadAndInstall() { installed = true; } } } }); const a = await newApp(env);
  await H.until(() => a.w.document.getElementById('dlgRoot').textContent.includes('0.2.0'), 8000); assert.ok(a.w.document.getElementById('dlgRoot').textContent.includes('0.2.0'));
  const btn = [...a.w.document.querySelectorAll('#dlgRoot button')].find(b => /Update now/.test(b.textContent)); btn.click(); await H.until(() => env.relaunched, 3000); assert.ok(installed && env.relaunched);
});
await t('erase-all empties every table (and counters), app still usable after', async () => {
  const env = H.makeEnv({}); const a = await newApp(env); await loadSample(a);
  a.ev("setTimeout(async()=>{await wipeAll();S.settings={...DEF};saveSettings();render()},0)"); await H.sleep(600); await idle(a);
  for (const c of COLS) assert.equal(q(env, `SELECT COUNT(*) n FROM ${c}`)[0].n, 0, c);
  a.ev("P('items',{id:'n1',name:'After',type:'acc',price:1})"); await idle(a); assert.equal(q(env, 'SELECT COUNT(*) n FROM items')[0].n, 1);
});

/* ---------- restore / import ---------- */
async function doRestore(a, json) {
  a.ev("route='settings';render();ACT.setSec({dataset:{k:'data'}})");
  const inp = a.w.document.getElementById('rfile'); const file = { name: 'b.json', text: async () => typeof json === 'string' ? json : JSON.stringify(json) };
  Object.defineProperty(inp, 'files', { value: [file], configurable: true }); inp.dispatchEvent(new a.w.Event('change', { bubbles: true, cancelable: true }));
  await H.sleep(150); const btn = [...a.w.document.querySelectorAll('#dlgRoot button')].find(b => /^Restore$/.test(b.textContent.trim())); if (btn) btn.click(); await H.sleep(500);
  await idle(a); return !!btn;
}
await t('restore from a real backup file replaces data; survives restart', async () => {
  const env1 = H.makeEnv({}); const a1 = await newApp(env1); await loadSample(a1); const backup = a1.ev('JSON.stringify(backupData())'); const n1 = a1.ev('S.sales.length');
  const env2 = H.makeEnv({}); const a2 = await newApp(env2); a2.ev("P('items',{id:'junk',name:'Junk',type:'acc',price:1})"); await idle(a2);
  assert.ok(await doRestore(a2, backup)); assert.equal(a2.ev('S.sales.length'), n1); assert.equal(q(env2, 'SELECT COUNT(*) n FROM sales')[0].n, n1); assert.equal(q(env2, "SELECT COUNT(*) n FROM items WHERE id='junk'")[0].n, 0);
  const b = await newApp(env2); assert.equal(b.ev('S.sales.length'), n1); assert.deepEqual(a2.errors, []);
});
await t('UPGRADE/IMPORT: backup made by the old browser version (v1.5 HTML) imports completely', async () => {
  const envO = H.makeEnv({}); const srvO = await H.makeLicenceServer();
  const old = await H.boot(envO, { server: srvO, tauri: false, html: new URL('./fixtures/mobileshop-v1.5-browser.html', import.meta.url).href });
  await H.sleep(500); old.ev("setTimeout(()=>ACT.sampleData(),0)"); await H.until(() => old.ev('S.sales.length') >= 7, 6000); await H.sleep(300);
  const backup = old.ev('JSON.stringify(backupData())'); const want = Object.fromEntries(COLS.map(c => [c, old.ev(`S.${c}.length`)]));
  const env = H.makeEnv({}); const a = await newApp(env); assert.ok(await doRestore(a, backup));
  want.audit += 1; // the restore itself is written to the audit log
  for (const c of COLS) assert.equal(q(env, `SELECT COUNT(*) n FROM ${c}`)[0].n, want[c], c);
  const b = await newApp(env); for (const c of COLS) assert.equal(b.ev(`S.${c}.length`), want[c], 'reload ' + c);
  assert.equal(b.ev('S.units.filter(u=>/^\\d{15}$/.test(u.imei)).length'), want.units);
});
await t('damaged / wrong files are refused and change NOTHING', async () => {
  const env = H.makeEnv({}); const a = await newApp(env); await loadSample(a); const before = q(env, 'SELECT COUNT(*) n FROM sales')[0].n;
  await doRestore(a, '{not json'); await doRestore(a, { app: 'something-else', sales: [] }); await doRestore(a, { app: 'manokshmi-mobileshop', sales: 'oops' }); await doRestore(a, '[]');
  assert.equal(q(env, 'SELECT COUNT(*) n FROM sales')[0].n, before); assert.equal(a.ev('S.sales.length'), before);
});
await t('CRASH during restore never loses old data (kill after each of N statements)', async () => {
  const envS = H.makeEnv({}); const aS = await newApp(envS); await loadSample(aS); const backup = JSON.parse(aS.ev('JSON.stringify(backupData())'));
  const total = Object.values(backup).reduce((n, v) => n + (Array.isArray(v) ? v.length : 0), 0); const points = [1, 3, 10, 25, Math.floor(total / 2), total - 1, total, total + 4];
  for (const k of points) {
    const env = H.makeEnv({}); const a = await newApp(env); a.ev("P('sales',{id:'old1',no:'OLD-1',date:today(),total:1,lines:[]});P('items',{id:'oldI',name:'Old item',type:'acc',price:1})"); await idle(a);
    let seen = 0, armed = false; env.hooks = null; const orig = env.T.sql.load;
    a.ev("window.__arm=()=>{}"); armed = true;
    // arm a fault: after k more statements every statement fails (simulated power cut)
    const start = env.stmts; env.execFail = 0; const real = env.dbHandle.prepare.bind(env.dbHandle); let n = 0; env.dbHandle.prepare = (sql) => { const p = real(sql); const run = p.run.bind(p); p.run = (...x) => { if (++n > k) throw new Error('POWER CUT'); return run(...x); }; return p; };
    await doRestore(a, backup); await H.sleep(200);
    env.dbHandle.prepare = real;
    // every stored row still parses; the shop never ends up with an empty items table; and the app starts again cleanly
    for (const c of COLS) for (const r of q(env, `SELECT data FROM ${c}`)) JSON.parse(r.data);
    assert.ok(q(env, 'SELECT COUNT(*) n FROM items')[0].n >= 1, 'k=' + k + ' items table emptied');
    const again = await newApp(env); assert.ok(!again.w.document.getElementById('msFatal'), 'k=' + k + ' app failed to restart'); assert.deepEqual(again.errors, [], 'k=' + k);
    q(env, 'SELECT COUNT(*) n FROM kv'); // DB still readable
  }
});

console.log(`\napp tests: ${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
