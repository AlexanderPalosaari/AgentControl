#!/usr/bin/env node
// Diffs a UI comparison's screenshots: every <name>.old.png against its <name>.new.png under the folder.
// Writes <name>.diff.png next to each pair and diff.json in the folder, and prints a short summary.
// Usage: node scripts/ui-diff.js <comparison folder>
import { diffImages } from '../lib/compare.js';

const dir = process.argv[2];
if (!dir) {
  process.stderr.write('Usage: node ui-diff.js <comparison folder>\n');
  process.exit(2);
}
const { pairs, missing } = await diffImages(dir);
const changed = pairs.filter((p) => p.diffPixels > 0).sort((a, b) => b.diffRatio - a.diffRatio);
console.log(`${pairs.length} pairs compared, ${changed.length} differ, ${missing.length} with one side only. Details: diff.json`);
for (const p of changed) console.log(`  ${(p.diffRatio * 100).toFixed(2).padStart(6)} %  ${p.id}${p.sizeOld.join('x') !== p.sizeNew.join('x') ? `  (size ${p.sizeOld.join('x')} -> ${p.sizeNew.join('x')})` : ''}`);
for (const m of missing) console.log(`  only ${m.has.toUpperCase()}: ${m.id}`);
