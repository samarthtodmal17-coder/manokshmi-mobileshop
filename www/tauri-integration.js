/* Manokshmi MobileShop - desktop (Tauri) integration layer.
 * Loaded BEFORE the app script. In a plain browser tab this file only
 * provides openExternal(); everything else is desktop-only.
 * Provides: SQLite storage glue (window.MSQL), licence gate, automatic
 * rotating backups, file saving, external links, safe close, auto-update.
 */
(function(){
  'use strict';
  var T = window.__TAURI__;
  var IS_TAURI = !!(T && T.core);
  window.IS_TAURI = IS_TAURI;

  var APP_VERSION = '0.1.0';
  var PRODUCT_ID = 'mobileshop';
  var LICENSE_API_BASE = 'https://licensing-platform.pages.dev';
  var LICENSE_STORAGE_KEY = 'mobileShopLicense_v1';
  var DEVICE_ID_STORAGE_KEY = 'mobileShopDeviceId_v1';
  var LICENSE_RECHECK_DAYS = 14;
  var DB_URL = 'sqlite:mobileshop.db';
  var BACKUP_FOLDER = 'Manokshmi MobileShop Backups';
  var EXPORT_FOLDER = 'Manokshmi MobileShop Exports';
  var BACKUP_KEEP = 14;
  var SUPPORT = '7030600711';
  window.MS_VER = APP_VERSION;

  function msg(text, type){ try{ if(typeof toast === 'function') toast(text, type || ''); else console.log(text); }catch(e){} }
  function sleep(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
  function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }

  /* ---------- external links (WhatsApp / website) ---------- */
  window.msOpenExternal = function(url){
    if(!IS_TAURI){ window.open(url, '_blank'); return null; }
    T.core.invoke('open_external', {url: url}).catch(function(e){ plog('open_external failed: ' + e); msg('Could not open the link', 'bad'); });
    return null;
  };

  if(!IS_TAURI) return; // everything below is desktop-only

  /* ---------- folders + debug log (Documents\...) ---------- */
  function docFolder(name){ return T.path.documentDir().then(function(d){ return T.path.join(d, name); }); }
  function plog(text){
    console.log('[mobileshop]', text);
    try{
      docFolder(BACKUP_FOLDER).then(function(fp){
        return T.fs.mkdir(fp, {recursive:true}).then(function(){ return T.path.join(fp, 'debug.log'); });
      }).then(function(file){
        return T.fs.writeTextFile(file, '[' + new Date().toISOString() + '] ' + text + '\n', {append:true});
      }).catch(function(){});
    }catch(e){}
  }
  window.msLog = plog;

  /* ---------- fatal screens (never run without saving) ---------- */
  function overlay(id, html){
    var old = document.getElementById(id); if(old) old.remove();
    var ov = document.createElement('div'); ov.id = id;
    ov.style.cssText = 'position:fixed;inset:0;z-index:99999;background:#0f1b33;display:flex;align-items:center;justify-content:center;font-family:Segoe UI,Arial,sans-serif;padding:16px;';
    ov.innerHTML = html; document.body.appendChild(ov); return ov;
  }
  window.msFatal = function(e){
    var m = (e && e.message) || String(e);
    plog('FATAL storage error: ' + m);
    docFolder(BACKUP_FOLDER).then(function(fp){
      overlay('msFatal', '<div style="background:#fff;border-radius:14px;padding:28px;max-width:520px;width:100%;box-shadow:0 8px 40px rgba(0,0,0,.4)">' +
        '<h2 style="margin:0 0 8px;color:#b91c1c">Could not open the shop database</h2>' +
        '<p style="margin:0 0 10px;font-size:14px;line-height:1.5">Nothing has been changed or deleted. The app has stopped so that no work is lost.</p>' +
        '<p style="margin:0 0 10px;font-size:13px;color:#444;background:#f6f6f6;padding:8px;border-radius:6px;word-break:break-word">' + esc(m) + '</p>' +
        '<p style="margin:0 0 14px;font-size:13px;line-height:1.5">Your automatic backups are in:<br><b>' + esc(fp) + '</b></p>' +
        '<p style="margin:0 0 14px;font-size:13px">Call support: <b>' + SUPPORT + '</b></p>' +
        '<button onclick="location.reload()" style="padding:10px 18px;border:0;border-radius:8px;background:#0f1b33;color:#fff;font-weight:700;cursor:pointer">Try again</button></div>');
    });
  };
  var banner = null;
  function showSaveBanner(on){
    if(!on){ if(banner){ banner.remove(); banner = null; } return; }
    if(banner) return;
    banner = document.createElement('div');
    banner.style.cssText = 'position:fixed;left:0;right:0;top:0;z-index:99998;background:#b91c1c;color:#fff;padding:10px 16px;font:600 14px Segoe UI,Arial,sans-serif;text-align:center';
    banner.textContent = 'Could not save the last change. Do NOT close the app - it is retrying. If this stays, call ' + SUPPORT + '.';
    document.body.appendChild(banner);
  }

  /* ---------- SQLite glue used by the app's storage layer ---------- */
  var adapter = null, retryOps = [], retrying = false;
  function dedupe(ops){
    var last = {}, out = [];
    for(var i = ops.length - 1; i >= 0; i--){
      var k = ops[i][0] + '\u0001' + (ops[i][1] === 'put' ? ops[i][2].id : ops[i][2]);
      if(last[k]) continue; last[k] = 1; out.unshift(ops[i]);
    }
    return out;
  }
  async function applyWithRetry(ops){
    try{ await adapter.apply(ops); showSaveBanner(false); retryOps = retryOps.filter(function(o){ return ops.indexOf(o) < 0; }); return true; }
    catch(e){ plog('save failed: ' + ((e && e.message) || JSON.stringify(e))); return false; }
  }
  window.MSQL = {
    open: async function(){
      var Database = T.sql;
      var d = await Database.load(DB_URL);
      adapter = window.MSAdapter.create({
        execute: function(s, p){ return d.execute(s, p); },
        select: function(s, p){ return d.select(s, p); },
        close: function(){ return d.close(); }
      });
      try{
        var r = await d.select('PRAGMA quick_check');
        var v = r && r[0] && (r[0].quick_check || Object.values(r[0])[0]);
        if(v && v !== 'ok') throw new Error('Database integrity check failed: ' + v);
      }catch(e){ if(/integrity/i.test(e.message)) throw e; plog('quick_check skipped: ' + e); }
      return {sql: true};
    },
    all: function(c){ return adapter.getAll(c); },
    kvGet: function(k){ return adapter.kvGet(k).catch(function(){ return undefined; }); },
    kvPut: function(k, v){ var p = adapter.kvPut(k, JSON.parse(JSON.stringify(v))); p.catch(function(e){ plog('kvPut ' + k + ' failed: ' + e); showSaveBanner(true); }); return p; },
    apply: function(ops){
      ops = dedupe(ops);
      retryOps = retryOps.concat(ops);
      applyWithRetry(ops).then(function(ok){
        if(ok){ if(window.msBackupSoon) window.msBackupSoon(); return; }
        showSaveBanner(true);
        if(retrying) return; retrying = true;
        (async function(){
          for(var i = 0; i < 40 && retryOps.length; i++){
            await sleep(3000);
            var batch = retryOps.slice();
            if(await applyWithRetry(batch)){ plog('save recovered after retry'); break; }
          }
          retrying = false;
        })();
      });
    },
    wipe: async function(){
      await adapter.idle();
      var cols = window.COLS.concat(['kv']);
      for(var i = 0; i < cols.length; i++) await adapter.clear(cols[i]);
    },
    // Safe restore: upsert first, prune leftovers after. Collections + settings + meta.
    restore: async function(d, cols){
      await adapter.idle();
      for(var i = 0; i < cols.length; i++) await adapter.replaceAll(cols[i], d[cols[i]] || []);
      await adapter.kvPut('settings', d.settings || {});
      if(d.meta) await adapter.kvPut('meta', d.meta);
    },
    idle: function(){ return adapter ? adapter.idle() : Promise.resolve(); },
    close: function(){ return adapter ? adapter.flushAndClose() : Promise.resolve(); }
  };

  /* ---------- file saving (replaces blob downloads) ---------- */
  function uniqueName(fs, path, dir, name){
    var dot = name.lastIndexOf('.'), base = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : '';
    return (async function(){
      var n = name, i = 1;
      while(await fs.exists(await path.join(dir, n))){ i++; n = base + ' (' + i + ')' + ext; if(i > 500) break; }
      return n;
    })();
  }
  window.msSaveFile = async function(blob, name){
    try{
      var fs = T.fs, path = T.path, dir = await docFolder(EXPORT_FOLDER);
      await fs.mkdir(dir, {recursive:true});
      name = String(name || 'file').replace(/[\\/:*?"<>|]/g, '_');
      var final = await uniqueName(fs, path, dir, name);
      var full = await path.join(dir, final);
      await fs.writeFile(full, new Uint8Array(await blob.arrayBuffer()));
      msg('Saved: Documents\\' + EXPORT_FOLDER + '\\' + final, 'ok');
      plog('saved file ' + full);
      return full;
    }catch(e){
      plog('save file FAILED: ' + ((e && e.message) || JSON.stringify(e)));
      msg('Could not save the file', 'bad');
    }
  };

  /* ---------- licence ---------- */
  function getDeviceId(){
    function fallback(){
      var id = localStorage.getItem(DEVICE_ID_STORAGE_KEY);
      if(!id){ id = (crypto && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now()) + Math.random(); localStorage.setItem(DEVICE_ID_STORAGE_KEY, id); }
      return id;
    }
    return T.core.invoke('get_device_fingerprint').then(function(id){ return id || fallback(); }).catch(function(){ return fallback(); });
  }
  function getLicense(){ try{ var r = localStorage.getItem(LICENSE_STORAGE_KEY); return r ? JSON.parse(r) : null; }catch(e){ return null; } }
  function setLicense(rec){ try{ localStorage.setItem(LICENSE_STORAGE_KEY, JSON.stringify(rec)); }catch(e){} }
  function callActivate(key, deviceId){
    return fetch(LICENSE_API_BASE + '/api/activate', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({licenseKey: key, deviceId: deviceId, productId: PRODUCT_ID, appVersion: APP_VERSION, dbVersion: '1'})
    }).then(function(r){ return r.json().then(function(j){ j.httpStatus = r.status; return j; }); });
  }
  function friendly(res){
    if(res.expired) return 'This licence has expired. Call ' + SUPPORT + ' to renew. Your shop data is safe.';
    if(res.revoked) return 'This licence has been stopped. Call ' + SUPPORT + '. Your shop data is safe.';
    if(res.httpStatus === 409) return 'This key is already used on another computer. Call ' + SUPPORT + ' to move it to this PC.';
    if(res.httpStatus === 404) return "This key was not found for MobileShop. Check it and try again.";
    return res.error || 'Invalid licence key.';
  }
  window.msFriendlyLicenseError = friendly; // for tests

  function showGate(initialError){
    return new Promise(function(resolve){
      var ov = overlay('licenseGate',
        '<div style="background:#fff;border-radius:16px;box-shadow:0 8px 40px rgba(0,0,0,.35);padding:32px;width:400px;max-width:94vw;text-align:center">' +
        '<div style="width:56px;height:56px;margin:0 auto 10px;border-radius:12px;background:#0f1b33;color:#d4a937;display:grid;place-items:center;font:800 22px Georgia,serif;letter-spacing:1px">MR</div>' +
        '<h2 style="margin:0 0 4px;color:#0f1b33">Manokshmi MobileShop</h2>' +
        '<p style="margin:0 0 18px;color:#666;font-size:13px;line-height:1.5">Enter your licence key to activate this computer.<br>Internet is needed only for this first step.</p>' +
        '<input id="lgKey" placeholder="XXXX-XXXX-XXXX-XXXX" autocomplete="off" style="width:100%;box-sizing:border-box;padding:11px;font-size:15px;text-align:center;letter-spacing:1px;border:1px solid #ccc;border-radius:8px">' +
        '<button id="lgGo" style="margin-top:12px;width:100%;padding:11px;font-size:15px;font-weight:700;border:0;border-radius:8px;background:#0f1b33;color:#d4a937;cursor:pointer">Activate</button>' +
        '<div id="lgErr" style="margin-top:10px;color:#c0392b;font-size:13px;min-height:16px;line-height:1.4"></div>' +
        '<div style="margin-top:14px;color:#999;font-size:11px">Product of Manokshmi Technologies &middot; v' + APP_VERSION + '</div></div>');
      var key = ov.querySelector('#lgKey'), go = ov.querySelector('#lgGo'), err = ov.querySelector('#lgErr');
      if(initialError) err.textContent = initialError;
      key.focus();
      key.addEventListener('keydown', function(e){ if(e.key === 'Enter') go.click(); });
      go.addEventListener('click', function(){
        var entered = key.value.trim();
        if(!entered) return;
        err.textContent = ''; go.disabled = true; go.textContent = 'Checking...';
        var deviceId;
        getDeviceId().then(function(d){ deviceId = d; return callActivate(entered, d); }).then(function(res){
          go.disabled = false; go.textContent = 'Activate';
          if(res.ok){
            setLicense({ok:true, licenseKey:entered, deviceId:deviceId, customerName:res.customerName, tier:res.tier, activatedAt:res.activatedAt, lastCheckedAt:new Date().toISOString()});
            plog('licence activated');
            ov.remove(); resolve();
          } else err.textContent = friendly(res);
        }).catch(function(){
          go.disabled = false; go.textContent = 'Activate';
          err.textContent = "Couldn't reach the activation server. Check the internet connection and try again.";
        });
      });
    });
  }
  window.ensureLicensed = async function(){
    var rec = getLicense();
    if(!(rec && rec.ok)) await showGate();
    maybeRecheck();
  };
  function maybeRecheck(){
    var rec = getLicense();
    if(!rec || !rec.ok || !navigator.onLine) return;
    var last = rec.lastCheckedAt ? new Date(rec.lastCheckedAt).getTime() : 0;
    if((Date.now() - last) / 86400000 < LICENSE_RECHECK_DAYS) return;
    callActivate(rec.licenseKey, rec.deviceId).then(function(res){
      if(res.ok){ rec.lastCheckedAt = new Date().toISOString(); rec.customerName = res.customerName; rec.tier = res.tier; setLicense(rec); plog('licence re-check ok'); }
      else if(res.httpStatus === 403 || res.httpStatus === 404 || res.httpStatus === 409){
        // Revoked / expired / moved: lock access only. Shop data is never touched.
        plog('licence re-check refused: ' + (res.error || res.httpStatus));
        localStorage.removeItem(LICENSE_STORAGE_KEY);
        showGate(friendly(res));
      }
    }).catch(function(){ /* offline or server hiccup: try again next start */ });
  }

  /* ---------- backups (Documents folder, independent of the AppData database) ---------- */
  var backupChain = Promise.resolve(), abTimer = null;
  function enqueueBackup(fn){ var p = backupChain.catch(function(){}).then(fn); backupChain = p.catch(function(){}); return p; }
  function backupName(){ return 'backup-' + window.today() + '.json'; }
  async function writeBackup(onlyIfMissing){
    var fs = T.fs, path = T.path, fp = await docFolder(BACKUP_FOLDER);
    await fs.mkdir(fp, {recursive:true});
    var file = await path.join(fp, backupName());
    if(onlyIfMissing && await fs.exists(file)) return;
    var text = JSON.stringify(window.backupData());
    var tmp = file + '.tmp';
    await fs.writeTextFile(tmp, text);
    try{ await fs.rename(tmp, file); }
    catch(e){ await fs.writeTextFile(file, text); try{ await fs.remove(tmp); }catch(_){} }
    var entries = await fs.readDir(fp);
    var names = entries.map(function(e){ return e.name; }).filter(function(n){ return n && /^backup-\d{4}-\d{2}-\d{2}\.json$/.test(n); }).sort();
    var drop = names.slice(0, Math.max(0, names.length - BACKUP_KEEP));
    for(var i = 0; i < drop.length; i++){ try{ await fs.remove(await path.join(fp, drop[i])); }catch(e){} }
    try{ window.S.settings.lastAuto = window.nowL(); window.saveSettings(); }catch(e){}
  }
  window.msBackupSoon = function(){
    clearTimeout(abTimer);
    abTimer = setTimeout(function(){ enqueueBackup(function(){ return writeBackup(false); }).catch(function(e){ plog('timed backup FAILED: ' + (e && e.message || JSON.stringify(e))); }); }, 30000);
  };

  var started = false;
  function startServices(){
    if(started) return; started = true; window.__msAppStarted = true;
    enqueueBackup(function(){ return writeBackup(true); }).catch(function(e){
      plog('startup backup FAILED: ' + (e && e.message || JSON.stringify(e)));
      msg("Today's automatic backup didn't complete. Your data is fine, but please take a manual backup from Settings.", 'bad');
    });
    setTimeout(checkForUpdate, 5000);
  }
  window.msAppReady = startServices;
  window.msBackupNow = function(){ return enqueueBackup(function(){ return writeBackup(false); }); };

  /* ---------- safe close: finish saves -> backup -> close DB -> exit ---------- */
  var closing = false;
  T.window.getCurrentWindow().onCloseRequested(function(event){
    if(!window.__msAppStarted) return; // still on licence/lock screen
    if(closing){ event.preventDefault(); return; }
    closing = true; event.preventDefault(); plog('close-requested');
    var work = Promise.race([
      window.MSQL.idle().then(function(){ return enqueueBackup(function(){ return writeBackup(false); }); })
        .then(function(){ plog('end-of-day backup ok'); })
        .catch(function(e){ plog('end-of-day backup FAILED: ' + (e && e.message || JSON.stringify(e))); }),
      sleep(8000).then(function(){ plog('save/backup timed out at 8s'); })
    ]);
    work.then(function(){
      return Promise.race([
        window.MSQL.close().then(function(){ plog('db closed'); }).catch(function(e){ plog('db close FAILED: ' + (e && e.message || e)); }),
        sleep(2500)
      ]);
    }).then(function(){ return T.process.exit(0); })
      .catch(function(e){ plog('process.exit failed, using destroy(): ' + (e && e.message || e)); return T.window.getCurrentWindow().destroy(); });
  }).catch(function(e){ console.error('could not register close handler', e); });

  /* ---------- automatic updates ---------- */
  function checkForUpdate(){
    if(!(T.updater && T.process)) return;
    T.updater.check().then(function(update){
      if(!update) return;
      return window.ask('A new version (' + update.version + ') is available.\nUpdate now? The app will download it and restart.', 'Update now').then(function(yes){
        if(!yes){ msg('Update postponed.'); return; }
        msg('Downloading update ' + update.version + '...');
        return update.downloadAndInstall().then(function(){ msg('Update installed. Restarting...'); return T.process.relaunch(); });
      });
    }).catch(function(e){ console.error('Update check failed', e); });
  }
})();
