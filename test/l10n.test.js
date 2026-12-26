const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ja = require('../l10n/bundle.l10n.ja.json');

test('マニフェストの翻訳キーは日本語と英語で一致する', () => {
  const en = require('../package.nls.json');
  const translated = require('../package.nls.ja.json');
  const keys = [...JSON.stringify(require('../package.json')).matchAll(/%([\w.]+)%/g)]
    .map((m) => m[1])
    .sort();
  assert.deepEqual(keys, Object.keys(en).sort());
  assert.deepEqual(keys, Object.keys(translated).sort());
});

test('日本語の翻訳と置換パラメーターが揃っている', () => {
  const params = (text) => (text.match(/\{\d+\}/g) || []).sort();
  for (const [key, value] of Object.entries(ja)) {
    assert.ok(value.trim(), key);
    assert.deepEqual(params(value), params(key), key);
  }
  for (const file of [
    'extension.ts',
    ...fs
      .readdirSync(path.resolve(__dirname, '../lib/extension'))
      .filter((file) => file.endsWith('.ts'))
      .map((file) => path.join('lib/extension', file)),
    'lib/dependency-update.ts',
    'lib/package-copy.ts',
    'media/main.ts'
  ]) {
    const source = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
    for (const [, key] of source.matchAll(/\bt\(\s*'([^']+)'/g))
      assert.ok(Object.hasOwn(ja, key), key);
  }
});
