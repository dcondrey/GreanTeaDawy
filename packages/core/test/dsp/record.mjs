// Records goldens.json.gz (first recorded from the JavaScript the Rust kernels replaced). Re-record only for a deliberate
// change of results, and note it in CHANGELOG.md.
//   node record.mjs [path/to/core/src/index.js] [--only <regex>]   (--only merges into the existing goldens)
import { readFileSync, writeFileSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeCases } from './cases.js';
import { encode } from './golden.js';

const args = process.argv.slice(2);
const at = args.indexOf('--only');
const only = at >= 0 ? new RegExp(args.splice(at, 2)[1]) : null;
const core = await import(args[0] ? pathToFileURL(resolve(args[0])).href : new URL('../../src/index.js', import.meta.url).href);
const file = new URL('./goldens.json.gz', import.meta.url);
const out = only ? JSON.parse(gunzipSync(readFileSync(file))) : {};
for (const [name, run] of Object.entries(makeCases(core))) {
  if (only && !only.test(name)) continue;
  out[name] = encode(run());
  process.stdout.write('.');
}
writeFileSync(file, gzipSync(JSON.stringify(out), { level: 9 }));
console.log(`\n${Object.keys(out).length} cases`);
