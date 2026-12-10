/** Import the two approved ImageGen artworks or rebuild exports from the checked-in masters. */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
let sharp;
try { sharp = require('sharp'); }
catch { sharp = require(path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/sharp')); }
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const avatar = 'docs/brand/logo-mint-master.png';
const mask = 'docs/brand/whistle-mask.png';
const manifest = 'docs/brand/logo-manifest.json';
const brand = [0, 195, 117];
const sha = data => crypto.createHash('sha256').update(data).digest('hex');
const png = { compressionLevel: 9 };
const file = name => path.join(root, name);

function coverage(value, low, high) {
  return Math.min(255, Math.max(0, Math.round((value - low) * 255 / (high - low))));
}

async function importAvatar(source) {
  const { data, info } = await sharp(source).removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  for (let i = 0; i < data.length; i += 3) {
    const white = coverage(data[i], 9, 247);
    for (let c = 0; c < 3; c++) data[i + c] = brand[c] + Math.round((255 - brand[c]) * white / 255);
  }
  await sharp(data, { raw: info }).png(png).toFile(file(avatar));
}

async function importMask(source) {
  const sourceImage = sharp(source);
  const meta = await sourceImage.metadata();
  if (!meta.hasAlpha) throw Error('The heading mark needs a transparent source.');
  const { data, info } = await sourceImage.extractChannel('alpha').raw().toBuffer({ resolveWithObject: true });
  let left = info.width, right = -1, top = info.height, bottom = -1;
  for (let i = 0; i < data.length; i++) {
    data[i] = coverage(data[i], 24, 246);
    if (data[i] < 128) continue;
    const x = i % info.width, y = Math.floor(i / info.width);
    left = Math.min(left, x); right = Math.max(right, x);
    top = Math.min(top, y); bottom = Math.max(bottom, y);
  }
  if (right < left) throw Error('The heading mark contains no visible pixels.');
  const side = Math.min(info.width, info.height, Math.ceil(Math.max(right - left + 1, bottom - top + 1) / 0.88));
  const crop = {
    left: Math.max(0, Math.min(info.width - side, Math.round((left + right + 1 - side) / 2))),
    top: Math.max(0, Math.min(info.height - side, Math.round((top + bottom + 1 - side) / 2))),
    width: side, height: side,
  };
  await sharp(data, { raw: info }).extract(crop).resize(512, 512).toColourspace('b-w').png(png).toFile(file(mask));
}

async function tintMark(target, color) {
  const alpha = await sharp(file(mask)).resize(81, 81).toColourspace('b-w').raw().toBuffer();
  const data = Buffer.alloc(alpha.length * 4);
  for (let i = 0; i < alpha.length; i++) {
    for (let c = 0; c < 3; c++) data[4 * i + c] = color[c];
    // 33 opacity levels keep the 81px PNG compact and preserve antialiased edges.
    data[4 * i + 3] = Math.min(255, Math.round(alpha[i] / 8) * 8);
  }
  await sharp(data, { raw: { width: 81, height: 81, channels: 4 } }).png(png).toFile(file(target));
}

const args = process.argv.slice(2);
if (args.length !== 0 && args.length !== 2) throw Error('Pass both approved PNGs (avatar then transparent mark), or neither to rebuild.');
let sources;
if (args.length === 2) {
  await importAvatar(args[0]);
  await importMask(args[1]);
  sources = args.map((source, i) => ({
    use: ['avatar', 'heading'][i], name: path.basename(source), sha256: sha(fs.readFileSync(source)),
  }));
} else {
  sources = JSON.parse(fs.readFileSync(file(manifest), 'utf8')).sources;
}

const platform = 'docs/brand/logo-mint-512.png';
const share = 'miniprogram/images/brand/logo-mint-144.png';
const marks = {
  'miniprogram/images/brand/whistle-green.png': brand,
  'miniprogram/images/tab/follow.png': [108, 129, 121],
  'miniprogram/images/tab/follow-active.png': [0, 143, 89],
};
await sharp(file(avatar)).resize(512, 512).png(png).toFile(file(platform));
await sharp(file(avatar)).resize(144, 144).png(png).toFile(file(share));
for (const [target, color] of Object.entries(marks)) await tintMark(target, color);

const files = [];
for (const name of [avatar, mask, platform, share, ...Object.keys(marks)]) {
  const bytes = fs.readFileSync(file(name));
  const { width, height, hasAlpha } = await sharp(bytes).metadata();
  files.push({ path: name, width, height, hasAlpha, bytes: bytes.length, sha256: sha(bytes) });
}
fs.writeFileSync(file(manifest), JSON.stringify({ generator: 'ImageGen', sources, files }, null, 2) + '\n');
console.log(files.map(item => item.path + '  ' + item.bytes + ' B  ' + item.sha256.slice(0, 12)).join('\n'));
