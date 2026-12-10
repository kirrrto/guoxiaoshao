import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';

const root = new URL('../', import.meta.url);
const manifest = JSON.parse(fs.readFileSync(new URL('docs/brand/logo-manifest.json', root)));
const files = new Map(manifest.files.map(file => [file.path, file]));

test('generated brand exports match the recorded pixels and fit the WeChat package', () => {
  for (const [name, file] of files) {
    const bytes = fs.readFileSync(new URL(name, root));
    assert.equal(bytes.toString('ascii', 12, 16), 'IHDR', name);
    assert.equal(bytes.readUInt32BE(16), file.width, name);
    assert.equal(bytes.readUInt32BE(20), file.height, name);
    assert.equal(bytes.length, file.bytes, name);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256, name);
    if (name.startsWith('miniprogram/')) assert.ok(bytes.length < 10 * 1024, name);
  }
  for (const [name, size, hasAlpha] of [
    ['docs/brand/logo-mint-512.png', 512, false],
    ['miniprogram/images/brand/logo-mint-144.png', 144, false],
    ['miniprogram/images/brand/whistle-green.png', 81, true],
    ['miniprogram/images/tab/follow.png', 81, true],
    ['miniprogram/images/tab/follow-active.png', 81, true],
  ]) {
    assert.equal(files.get(name)?.width, size, name);
    assert.equal(files.get(name)?.height, size, name);
    assert.equal(files.get(name)?.hasAlpha, hasAlpha, name);
    const colorType = fs.readFileSync(new URL(name, root))[25];
    assert.equal(colorType, hasAlpha ? 6 : 2, name);
  }
});
