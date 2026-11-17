// Extract review stills from a video: node kit/frames.mjs <video> <outdir> [everySec=2]
import fs from 'node:fs';
import path from 'node:path';
import { runFfmpeg } from './kit.mjs';

const [, , video, outDir, every = '2'] = process.argv;
if (!video || !outDir) {
  console.error('usage: node frames.mjs <video> <outdir> [everySec=2]');
  process.exit(2);
}
fs.mkdirSync(outDir, { recursive: true });
const base = path.basename(video).replace(/\.\w+$/, '').replace(/[^\w-]+/g, '_');
await runFfmpeg(['-i', video, '-vf', `fps=1/${Number(every)}`, path.join(outDir, `${base}_%03d.png`)]);
const files = fs.readdirSync(outDir).filter((f) => f.startsWith(base)).sort();
console.log(`${files.length} frames -> ${outDir}`);
for (const f of files) console.log(path.join(outDir, f));
