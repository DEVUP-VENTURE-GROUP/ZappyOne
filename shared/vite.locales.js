import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Service Pro text as one JSON file per language: the built-in table
// (shared/src/i18n/translations.js) plus our entries (shared/src/i18n/locales/<code>.json).
// Only the servicepro app uses it; every other app gets a function that returns ''.
const I18N_DIR = fileURLToPath(new URL('./src/i18n', import.meta.url));
const CODES = ['hi', 'te', 'ta', 'mr', 'bn'];
const VIRTUAL = 'virtual:zappy-locales';
const RESOLVED = '\0' + VIRTUAL;

// translations.js is shared with the mobile apps, so it stays a plain .js file that Node
// would read as CommonJS. Load its text as an in-memory ES module instead.
async function readTable() {
  const text = fs.readFileSync(path.join(I18N_DIR, 'translations.js'), 'utf8');
  const mod = await import('data:text/javascript;base64,' + Buffer.from(text).toString('base64'));
  return mod.translations;
}

async function buildFiles() {
  const table = await readTable();
  const json = {};
  for (const code of CODES) {
    const own = JSON.parse(fs.readFileSync(path.join(I18N_DIR, 'locales', `${code}.json`), 'utf8'));
    json[code] = JSON.stringify({ ...(table[code] || {}), ...own });
  }
  const all = crypto.createHash('sha256');
  for (const code of CODES) all.update(json[code]);
  return { json, hash: all.digest('hex').slice(0, 8) };
}

export function zappyLocales({ surface = '' } = {}) {
  const active = surface === 'servicepro';
  let base = '/';
  let built = null;
  return {
    name: 'zappy-locales',
    configResolved(config) { base = config.base || '/'; },
    resolveId(id) { return id === VIRTUAL ? RESOLVED : null; },
    async load(id) {
      if (id !== RESOLVED) return null;
      if (!active) return "export default () => '';";
      built = await buildFiles();
      return `export default (c) => ${JSON.stringify(base + 'locales/')} + c + ${JSON.stringify('.' + built.hash + '.json')};`;
    },
    configureServer(server) {
      if (!active) return;
      server.middlewares.use((req, res, next) => {
        const m = /^\/locales\/([a-z]+)\.[0-9a-f]{8}\.json/.exec(req.url || '');
        if (!m || !built || !built.json[m[1]]) return next();
        res.setHeader('Content-Type', 'application/json');
        res.end(built.json[m[1]]);
      });
    },
    generateBundle() {
      if (!active || !built) return;
      for (const code of CODES) this.emitFile({ type: 'asset', fileName: `locales/${code}.${built.hash}.json`, source: built.json[code] });
    },
  };
}