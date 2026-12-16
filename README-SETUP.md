# Manokshmi MobileShop (Tauri desktop, SQLite)

Product id for licensing: `mobileshop`  ·  Bundle id: `in.manokshmitechnologies.mobileshop`  ·  Version: 0.1.0

## Where things are
- `www/index.html` – the whole app (offline, no CDN). `www/ms-adapter.js` – SQLite storage. `www/tauri-integration.js` – licence, backups, safe close, updater.
- `src-tauri/migrations/0001_init.sql` – database tables (generated). NEVER edit after release; add `0002_*.sql` and register it in `src-tauri/src/main.rs`.
- Data: `%APPDATA%\in.manokshmitechnologies.mobileshop\mobileshop.db` (survives reinstall).
- Backups: `Documents\Manokshmi MobileShop Backups\backup-YYYY-MM-DD.json` (14 kept) + `debug.log`. Saved files: `Documents\Manokshmi MobileShop Exports`.

## Version bump (all 4 must match)
package.json, src-tauri/Cargo.toml, src-tauri/tauri.conf.json, `APP_VERSION` in www/tauri-integration.js. Check: `node tools/check-versions.mjs`

## Tests (need Node 22+)
```
npm install
npm test
node --experimental-sqlite tools/test-app.mjs
```
(`npm test` = adapter + licence + versions; test-app is the big one.)
