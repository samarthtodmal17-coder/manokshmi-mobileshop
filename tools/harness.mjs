// Test harness: runs the REAL www/index.html in jsdom with a fake Tauri runtime.
// SQL = node:sqlite with the REAL migration files. Licence server = the REAL activate.js over a mocked D1.
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { readFileSync, readdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const here = new URL('.', import.meta.url);
export const WWW = new URL('../www/', import.meta.url);
export const MIG = readFileSync(new URL('../src-tauri/migrations/0001_init.sql', import.meta.url), 'utf8');

/* ---- licensing server: real activate.js + real licensing migrations on node:sqlite ---- */
export async function makeLicenceServer() {
  const sdb = new DatabaseSync(':memory:');
  sdb.exec('PRAGMA foreign_keys = ON;');
  for (const f of readdirSync(new URL('./fixtures/migrations/', import.meta.url)).sort())
    sdb.exec(readFileSync(new URL('./fixtures/migrations/' + f, import.meta.url), 'utf8'));
  const D1 = { prepare(sql) { return { _sql: sql, _a: [], bind(...a) { this._a = a; return this; },
    async first() { const r = sdb.prepare(this._sql).get(...this._a); return r === undefined ? null : r; },
    async run() { const i = sdb.prepare(this._sql).run(...this._a); return { success: true, meta: { changes: i.changes } }; },
    async all() { return { results: sdb.prepare(this._sql).all(...this._a), success: true }; } }; } };
  const act = await import(new URL('./fixtures/activate.js', import.meta.url));
  const calls = [];
  async function fetchImpl(url, opts) {
    assertUrl(url);
    const body = JSON.parse(opts.body); calls.push(body);
    const res = await act.onRequestPost({ env: { DB: D1 }, request: { json: async () => body } });
    const j = await res.json();
    return { status: res.status, ok: res.status < 400, json: async () => j };
  }
  function assertUrl(u) { if (u !== 'https://licensing-platform.pages.dev/api/activate') throw new Error('unexpected url ' + u); }
  return { sdb, calls, fetchImpl, offline: false };
}
export function seedLicence(srv, { key = 'MSHOP-AAAA-BBBB-CCCC', product = 'mobileshop', status = 'active', expires = null } = {}) {
  const s = srv.sdb, now = new Date().toISOString();
  if (!s.prepare('SELECT 1 FROM products WHERE id=?').get(product))
    s.prepare('INSERT INTO products (id,name,created_at) VALUES (?,?,?)').run(product, 'Manokshmi MobileShop', now);
  if (!s.prepare('SELECT 1 FROM customers WHERE id=?').get('cust1'))
    s.prepare('INSERT INTO customers (id,name,phone,created_at) VALUES (?,?,?,?)').run('cust1', 'Test Shop', '9999999999', now);
  s.prepare('INSERT INTO licenses (id,license_key,customer_id,product_id,tier,status,issued_at,expires_at) VALUES (?,?,?,?,?,?,?,?)')
    .run('lic-' + key, key, 'cust1', product, 'standard', status, now, expires);
}

/* ---- fake Tauri runtime ---- */
export function makeEnv({ dbFile, server, fsInit = {}, deviceId = 'DEVICE-A', failLoad = false, hooks = {} } = {}) {
  dbFile = dbFile || join(mkdtempSync(join(tmpdir(), 'ms-')), 'mobileshop.db');
  const files = new Map(Object.entries(fsInit));   // path -> string|Uint8Array
  const dirs = new Set();
  const env = { dbFile, files, dirs, logs: [], exited: null, closeCb: null, opened: [], dbClosed: false, execFail: 0, execFailMsg: 'disk I/O error', external: [], stmts: 0 };
  const doc = 'C:\\Users\\T\\Documents';
  const raw = () => { const d = new DatabaseSync(dbFile); return d; };
  env.raw = raw;
  const Database = { async load(url) {
    if (failLoad) throw new Error('unable to open database file');
    const d = raw(); d.exec(MIG); env.dbHandle = d;
    return {
      async execute(sql, p) { env.stmts++; if (hooks.beforeExec) hooks.beforeExec(sql, env); if (env.execFail > 0) { env.execFail--; throw new Error(env.execFailMsg); }
        const r = d.prepare(sql.replace(/\$(\d+)/g, '?$1')).run(...(p || [])); return { rowsAffected: Number(r.changes) }; },
      async select(sql, p) { if (/PRAGMA quick_check/i.test(sql)) return [{ quick_check: 'ok' }]; return d.prepare(sql.replace(/\$(\d+)/g, '?$1')).all(...(p || [])).map(r => ({ ...r })); },
      async close() { env.dbClosed = true; try { d.close(); } catch (e) {} }
    };
  } };
  const T = {
    core: { async invoke(cmd, a) { if (cmd === 'get_device_fingerprint') return deviceId; if (cmd === 'open_external') { env.external.push(a.url); return; } throw new Error('no cmd ' + cmd); } },
    sql: Database,
    path: { async documentDir() { return doc; }, async join(...p) { return p.join('\\'); } },
    fs: {
      async mkdir(p) { dirs.add(p); },
      async exists(p) { return files.has(p) || dirs.has(p); },
      async writeTextFile(p, t, o) { if (hooks.fsFail && hooks.fsFail(p)) throw new Error('fs denied'); files.set(p, o && o.append ? (files.get(p) || '') + t : t); },
      async writeFile(p, b) { files.set(p, b); },
      async rename(a, b) { files.set(b, files.get(a)); files.delete(a); },
      async remove(p) { files.delete(p); },
      async readDir(p) { return [...files.keys()].filter(k => k.startsWith(p + '\\') && !k.slice(p.length + 1).includes('\\')).map(k => ({ name: k.slice(p.length + 1) })); }
    },
    window: { getCurrentWindow() { return { onCloseRequested(cb) { env.closeCb = cb; return Promise.resolve(() => {}); }, async destroy() { env.exited = 'destroy'; } }; } },
    process: { async exit(c) { env.exited = c; }, async relaunch() { env.relaunched = true; } },
    updater: { async check() { return hooks.update || null; } }
  };
  env.T = T;
  return env;
}

export async function boot(env, { server, html = 'index.html', localStorageInit = {}, tauri = true, autoLicence = true } = {}) {
  const src = readFileSync(new URL(html, html.includes('/') ? undefined : WWW), 'utf8');
  const inl = n => readFileSync(new URL(n, WWW), 'utf8').replace(/<\/script/g, '<\\/script');
  const src2 = src.replace(/<script src="([^"]+)"><\/script>/g, (m, n) => '<script>' + inl(n) + '</script>');
  const errors = [];
  const dom = new JSDOM(src2, {
    url: 'https://tauri.localhost/', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(w) {
      if (tauri) w.__TAURI__ = env.T;
      w.fetch = (u, o) => { if (server && server.offline) return Promise.reject(new TypeError('Failed to fetch')); return server.fetchImpl(u, o); };
      w.matchMedia = w.matchMedia || (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
      w.scrollTo = () => {}; w.HTMLElement.prototype.scrollIntoView = () => {};
      w.print = () => { env.printed = (env.printed || 0) + 1; };
      w.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: (t, k) => k === 'measureText' ? () => ({ width: 10 }) : (typeof k === 'string' ? () => {} : undefined), set: () => true });
      w.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/png;base64,AAAA';
      w.HTMLCanvasElement.prototype.toBlob = (cb) => cb(new w.Blob(['x'], { type: 'image/png' }));
      if (!w.crypto.randomUUID) w.crypto.randomUUID = () => 'uuid-' + Math.random().toString(16).slice(2);
      if (!w.crypto.subtle) w.crypto.subtle = require('node:crypto').webcrypto.subtle;
      w.TextEncoder = w.TextEncoder || TextEncoder;
      w.URL.createObjectURL = () => 'blob:x'; w.URL.revokeObjectURL = () => {};
      w.addEventListener('error', e => errors.push('error: ' + (e.error && e.error.stack || e.message)));
      w.addEventListener('unhandledrejection', e => errors.push('unhandled: ' + (e.reason && e.reason.stack || e.reason)));
      for (const [k, v] of Object.entries(localStorageInit)) w.localStorage.setItem(k, v);
      const ce = w.console.error; w.console.error = (...a) => { errors.push('console.error: ' + a.join(' ')); };
    }
  });
  const w = dom.window;
  await new Promise(r => { if (w.document.readyState === 'complete') r(); else w.addEventListener('load', () => r()); });
  return { dom, w, errors, ev: code => w.eval(code) };
}
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export async function until(fn, ms = 6000, step = 25) { const t = Date.now(); while (Date.now() - t < ms) { try { const v = await fn(); if (v) return v; } catch (e) {} await sleep(step); } return false; }
