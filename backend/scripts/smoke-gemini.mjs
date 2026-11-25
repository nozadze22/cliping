import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenerativeAI } from '@google/generative-ai';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const env = readFileSync(join(root, '.env'), 'utf8');
const m = env.match(/^GEMINI_MODEL=(\S+)/m);
const model =
  m?.[1] ?? env.match(/^GEMINI_MODEL="([^"]+)"/m)?.[1] ?? 'gemini-3.8-flash';
const km = env.match(/^GEMINI_API_KEY=(?:"([^"]+)"|(\S+))/m);
const key = km?.[1] ?? km?.[2];
const gen = new GoogleGenerativeAI(key);
const candidates = [
  model,
  'gemini-3.8-flash',
  'gemini-3.7-flash',
  'gemini-3.6-flash',
].filter((v, i, a) => v && a.indexOf(v) === i);

for (const m of candidates) {
  try {
    const res = await gen
      .getGenerativeModel({ model: m })
      .generateContent('Reply with: ok');
    console.log(`OK model=${m} -> ${res.response.text().trim()}`);
    process.exit(0);
  } catch (err) {
    const detail = err.message?.split('\n')[0] ?? String(err);
    console.log(`FAIL ${m}: ${detail}`);
  }
}
process.exit(1);