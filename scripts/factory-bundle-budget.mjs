// Locked production budget: total asset payload plus largest individually served JS chunk.
import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const limits = { totalBytes: 85_000_000, largestJsGzipBytes: 3_000_000 };
const result = { totalBytes: 0, largestJsGzipBytes: 0, largest: null };
async function walk(dir) {
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, item.name);
    if (item.isDirectory()) await walk(path);
    else if (item.isFile()) {
      result.totalBytes += (await stat(path)).size;
      if (!/\.(?:m?js)$/.test(item.name)) continue;
      const bytes = gzipSync(await readFile(path)).length;
      if (bytes > result.largestJsGzipBytes) {
        result.largestJsGzipBytes = bytes;
        result.largest = item.name;
      }
    } else throw new Error(`Unexpected non-file artifact: ${path}`);
  }
}
const out = process.argv[2] ?? 'dist';
assert.ok((await stat(join(out, 'index.html'))).isFile(), 'Missing production HTML');
await walk(out);
console.log(JSON.stringify({ ...result, limits }));
assert.ok(result.largest, 'No JavaScript found in production output');
for (const [name, limit] of Object.entries(limits)) {
  assert.ok(result[name] <= limit, `${name}: ${result[name]} > ${limit}`);
}
