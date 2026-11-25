/**
 * Lists flash models available for GEMINI_API_KEY in .env
 * Usage: node scripts/list-gemini-models.mjs
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const env = readFileSync(join(root, '.env'), 'utf8');
const m = env.match(/^GEMINI_API_KEY=(?:"([^"]+)"|(\S+))/m);
const key = m?.[1] ?? m?.[2];
if (!key) {
  console.error('GEMINI_API_KEY not found in .env');
  process.exit(1);
}

const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${key}`;
const res = await fetch(url);
const body = await res.text();
if (!res.ok) {
  console.error(res.status, body.slice(0, 400));
  process.exit(1);
}
const { models = [] } = JSON.parse(body);
const flash = models
  .map((x) => x.name?.replace('models/', '') ?? '')
  .filter((name) => /flash/i.test(name))
  .sort();
console.log('Flash models for your key:\n' + flash.join('\n'));