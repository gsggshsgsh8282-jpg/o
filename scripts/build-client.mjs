#!/usr/bin/env node
// Lightweight "build" step for deployment: validates the committed library and stamps client asset info.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const required = ['public/index.html', 'public/app.js', 'public/styles.css', 'data/library.json', 'server.mjs'];
const missing = [];
for (const rel of required) {
  try {
    await fs.access(path.join(ROOT, rel));
  } catch {
    missing.push(rel);
  }
}

const library = JSON.parse(await fs.readFile(path.join(ROOT, 'data/library.json'), 'utf8'));
const info = {
  builtAt: new Date().toISOString(),
  series: library.items?.length || 0,
  episodes: library.stats?.totalEpisodes || 0,
  countries: library.stats?.countries || 0,
};
await fs.writeFile(path.join(ROOT, 'public/build-info.json'), JSON.stringify(info, null, 1));
console.log('client build info:', JSON.stringify(info));
if (missing.length) {
  console.error('missing required files:', missing.join(', '));
  process.exit(1);
}
if (info.series < 50) {
  console.error(`library too small (${info.series})`);
  process.exit(1);
}
