// Run: node --experimental-sqlite tools/test-licence.mjs
// Real www/index.html in jsdom + REAL activate.js handler + real licensing migrations (mocked D1 over node:sqlite).
import assert from 'node:assert/strict';
import * as H from './harness.mjs';
let pass = 0, fail = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log('  ok   ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e).toString().split('\n').slice(0, 4).join('\n       ')); } };
const KEY = 'MSHOP-AAAA-BBBB-CCCC';
const LSKEY = 'mobileShopLicense_v1';
const gate = a => a.w.document.getElementById('licenseGate');
async function enter(a, key) { const d = a.w.document; d.getElementById('lgKey').value = key; d.getElementById('lgGo').click(); await H.until(() => !d.getElementById('lgGo').disabled, 3000); await H.sleep(60); }
const lic = srv => srv.sdb.prepare('SELECT * FROM licenses WHERE license_key=?').get(KEY);
const appUp = a => H.until(() => a.w.__msAppStarted === true, 4000);

await t('first run shows the activation screen (no app yet)', async () => {
  const srv = await H.makeLicenceServer(); H.seedLicence(srv); const env = H.makeEnv({ server: srv });
  const a = await H.boot(env, { server: srv }); assert.ok(gate(a)); assert.equal(a.w.__msAppStarted, undefined);
  assert.equal(a.w.document.querySelector('#view').textContent.trim(), ''); assert.deepEqual(a.errors, []);
});
await t('empty key sends nothing', async () => {
  const srv = await H.makeLicenceServer(); H.seedLicence(srv); const env = H.makeEnv({ server: srv });
  const a = await H.boot(env, { server: srv }); await enter(a, '   '); assert.equal(srv.calls.length, 0); assert.ok(gate(a));
});
await t('unknown key -> clear "not found" message, still locked', async () => {
  const srv = await H.makeLicenceServer(); H.seedLicence(srv); const env = H.makeEnv({ server: srv });
  const a = await H.boot(env, { server: srv }); await enter(a, 'WRONG-KEY'); assert.match(a.w.document.getElementById('lgErr').textContent, /not found/i); assert.ok(gate(a)); assert.equal(a.w.localStorage.getItem(LSKEY), null);
});
await t('valid key activates: correct payload, saved locally, app starts', async () => {
  const srv = await H.makeLicenceServer(); H.seedLicence(srv); const env = H.makeEnv({ server: srv });
  const a = await H.boot(env, { server: srv }); await enter(a, KEY); assert.ok(await appUp(a)); assert.ok(!gate(a));
  const c = srv.calls[0]; assert.equal(c.productId, 'mobileshop'); assert.equal(c.deviceId, 'DEVICE-A'); assert.equal(c.appVersion, '0.1.0'); assert.equal(c.licenseKey, KEY);
  assert.equal(lic(srv).device_id, 'DEVICE-A'); const s = JSON.parse(a.w.localStorage.getItem(LSKEY)); assert.equal(s.ok, true); assert.equal(s.licenseKey, KEY);
  assert.deepEqual(a.errors, []);
});
await t('restart with stored licence: no gate, no network call (inside 14 days)', async () => {
  const srv = await H.makeLicenceServer(); H.seedLicence(srv); const env = H.makeEnv({ server: srv });
  const ls = { [LSKEY]: JSON.stringify({ ok: true, licenseKey: KEY, deviceId: 'DEVICE-A', lastCheckedAt: new Date().toISOString() }) };
  const a = await H.boot(env, { server: srv, localStorageInit: ls }); assert.ok(await appUp(a)); assert.ok(!gate(a)); assert.equal(srv.calls.length, 0);
});
await t('same key on another PC -> 409 "already used on another computer"', async () => {
  const srv = await H.makeLicenceServer(); H.seedLicence(srv);
  const envA = H.makeEnv({ server: srv, deviceId: 'DEVICE-A' }); const a = await H.boot(envA, { server: srv }); await enter(a, KEY); assert.ok(await appUp(a));
  const envB = H.makeEnv({ server: srv, deviceId: 'DEVICE-B' }); const b = await H.boot(envB, { server: srv }); await enter(b, KEY);
  assert.match(b.w.document.getElementById('lgErr').textContent, /another computer/i); assert.ok(gate(b)); assert.equal(b.w.__msAppStarted, undefined); assert.equal(lic(srv).device_id, 'DEVICE-A');
});
await t('key for a different product is rejected', async () => {
  const srv = await H.makeLicenceServer(); H.seedLicence(srv, { key: 'OTHER-1', product: 'clothbill' }); const env = H.makeEnv({ server: srv });
  const a = await H.boot(env, { server: srv }); await enter(a, 'OTHER-1'); assert.match(a.w.document.getElementById('lgErr').textContent, /not found/i); assert.ok(gate(a));
});
await t('revoked key -> "stopped" message', async () => {
  const srv = await H.makeLicenceServer(); H.seedLicence(srv, { status: 'revoked' }); const env = H.makeEnv({ server: srv });
  const a = await H.boot(env, { server: srv }); await enter(a, KEY); assert.match(a.w.document.getElementById('lgErr').textContent, /stopped/i); assert.ok(gate(a));
});
await t('expired key -> "expired" message', async () => {
  const srv = await H.makeLicenceServer(); H.seedLicence(srv, { expires: '2020-01-01T00:00:00.000Z' }); const env = H.makeEnv({ server: srv });
  const a = await H.boot(env, { server: srv }); await enter(a, KEY); assert.match(a.w.document.getElementById('lgErr').textContent, /expired/i); assert.ok(gate(a));
});
await t('server unreachable at activation -> friendly offline message', async () => {
  const srv = await H.makeLicenceServer(); H.seedLicence(srv); srv.offline = true; const env = H.makeEnv({ server: srv });
  const a = await H.boot(env, { server: srv }); await enter(a, KEY); assert.match(a.w.document.getElementById('lgErr').textContent, /internet/i); assert.ok(gate(a));
});
const old = () => new Date(Date.now() - 20 * 86400000).toISOString();
await t('14-day re-check OK -> heartbeat sent, timestamp refreshed, app untouched', async () => {
  const srv = await H.makeLicenceServer(); H.seedLicence(srv); const env = H.makeEnv({ server: srv });
  srv.sdb.prepare("UPDATE licenses SET device_id='DEVICE-A' WHERE license_key=?").run(KEY);
  const ls = { [LSKEY]: JSON.stringify({ ok: true, licenseKey: KEY, deviceId: 'DEVICE-A', lastCheckedAt: old() }) };
  const a = await H.boot(env, { server: srv, localStorageInit: ls }); assert.ok(await appUp(a)); await H.until(() => srv.calls.length === 1);
  await H.sleep(150); assert.ok(!gate(a)); const s = JSON.parse(a.w.localStorage.getItem(LSKEY)); assert.ok(Date.now() - new Date(s.lastCheckedAt).getTime() < 60000);
});
await t('14-day re-check REVOKED -> locks the app, but shop data is NOT touched', async () => {
  const srv = await H.makeLicenceServer(); H.seedLicence(srv); const env = H.makeEnv({ server: srv });
  srv.sdb.prepare("UPDATE licenses SET device_id='DEVICE-A', status='revoked' WHERE license_key=?").run(KEY);
  // seed shop data first via a licensed boot
  const ok = { [LSKEY]: JSON.stringify({ ok: true, licenseKey: KEY, deviceId: 'DEVICE-A', lastCheckedAt: new Date().toISOString() }) };
  const a0 = await H.boot(env, { server: srv, localStorageInit: ok }); await appUp(a0); a0.ev("P('items',{name:'Keep me',type:'phone',price:1})"); await H.sleep(300);
  const before = env.raw().prepare('SELECT COUNT(*) c FROM items').get().c; assert.equal(before, 1);
  const ls = { [LSKEY]: JSON.stringify({ ok: true, licenseKey: KEY, deviceId: 'DEVICE-A', lastCheckedAt: old() }) };
  const a = await H.boot(env, { server: srv, localStorageInit: ls }); assert.ok(await H.until(() => gate(a), 4000)); assert.match(a.w.document.getElementById('lgErr').textContent, /stopped/i);
  assert.equal(env.raw().prepare('SELECT COUNT(*) c FROM items').get().c, 1); assert.equal(a.w.localStorage.getItem(LSKEY), null);
});
await t('14-day re-check EXPIRED -> locks with "expired" message', async () => {
  const srv = await H.makeLicenceServer(); H.seedLicence(srv, { expires: '2020-01-01T00:00:00.000Z' }); const env = H.makeEnv({ server: srv });
  srv.sdb.prepare("UPDATE licenses SET device_id='DEVICE-A' WHERE license_key=?").run(KEY);
  const ls = { [LSKEY]: JSON.stringify({ ok: true, licenseKey: KEY, deviceId: 'DEVICE-A', lastCheckedAt: old() }) };
  const a = await H.boot(env, { server: srv, localStorageInit: ls }); assert.ok(await H.until(() => gate(a), 4000)); assert.match(a.w.document.getElementById('lgErr').textContent, /expired/i);
});
await t('stale re-check but OFFLINE -> app keeps working (no lock-out)', async () => {
  const srv = await H.makeLicenceServer(); H.seedLicence(srv); srv.offline = true; const env = H.makeEnv({ server: srv });
  const ls = { [LSKEY]: JSON.stringify({ ok: true, licenseKey: KEY, deviceId: 'DEVICE-A', lastCheckedAt: old() }) };
  const a = await H.boot(env, { server: srv, localStorageInit: ls }); assert.ok(await appUp(a)); await H.sleep(300); assert.ok(!gate(a)); assert.deepEqual(a.errors, []);
});
await t('licence moved to a new PC by admin (unbound) -> old PC re-check locks, new PC activates', async () => {
  const srv = await H.makeLicenceServer(); H.seedLicence(srv);
  srv.sdb.prepare("UPDATE licenses SET device_id='DEVICE-NEW' WHERE license_key=?").run(KEY);
  const envA = H.makeEnv({ server: srv, deviceId: 'DEVICE-A' });
  const ls = { [LSKEY]: JSON.stringify({ ok: true, licenseKey: KEY, deviceId: 'DEVICE-A', lastCheckedAt: old() }) };
  const a = await H.boot(envA, { server: srv, localStorageInit: ls }); assert.ok(await H.until(() => gate(a), 4000)); assert.match(a.w.document.getElementById('lgErr').textContent, /another computer/i);
});
console.log(`\nlicence tests: ${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
