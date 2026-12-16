// Fails if the four version numbers disagree. Run: node tools/check-versions.mjs
import { readFileSync } from 'node:fs';
const r = p => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const pkg = JSON.parse(r('package.json')).version;
const conf = JSON.parse(r('src-tauri/tauri.conf.json')).version;
const cargo = /^version\s*=\s*"([^"]+)"/m.exec(r('src-tauri/Cargo.toml'))[1];
const integ = /APP_VERSION\s*=\s*'([^']+)'/.exec(r('www/tauri-integration.js'))[1];
const all = { 'package.json': pkg, 'tauri.conf.json': conf, 'Cargo.toml': cargo, 'tauri-integration.js': integ };
console.log(all);
if (new Set(Object.values(all)).size !== 1) { console.error('VERSION MISMATCH'); process.exit(1); }
console.log('versions match:', pkg);
