const test = require('node:test');
const assert = require('node:assert/strict');
const { packageCopyItems, copyPackageInfo } = require('../out/lib/package-copy');

const dependency = {
  name: '@scope/tool',
  currentVersion: '^1.0.0',
  resolvedVersion: '1.2.3',
  type: 'devDependencies',
  dependencyPath: 'root > @scope/tool'
};

function formats(overrides = {}) {
  return Object.fromEntries(
    packageCopyItems({ ...dependency, ...overrides }, { id: 'pnpm' }).map(({ label, detail }) => [
      label,
      detail
    ])
  );
}

test('依存の宣言、解決済みバージョン、ツリー経路と開発用コマンドを区別する', () => {
  assert.deepEqual(formats(), {
    'Package name': '@scope/tool',
    'Dependency path': 'root > @scope/tool',
    'Dependency JSON': '{"@scope/tool":"^1.0.0"}',
    'Resolved package': '@scope/tool@1.2.3',
    'Install command': "pnpm add '@scope/tool' --save-dev",
    'npm URL': 'https://www.npmjs.com/package/@scope/tool',
    'Markdown link': '[@scope/tool](https://www.npmjs.com/package/@scope/tool)'
  });
  const direct = formats({
    dependencyPath: dependency.name,
    resolvedVersion: '',
    referenceVersion: '1.2.3'
  });
  assert.equal(direct['Resolved package'], undefined);
  assert.equal(direct['Dependency path'], undefined);
});

test('ローカル参照・別名・不正な名前からインストールコマンドを作らない', () => {
  for (const currentVersion of [
    'file:../tool',
    'npm:other@1',
    'workspace:*',
    'git+https://example.org/x'
  ]) {
    const items = formats({ currentVersion });
    assert.equal(items['Install command'], undefined);
    assert.equal(items['npm URL'], undefined);
    assert.equal(JSON.parse(items['Dependency JSON'])[dependency.name], currentVersion);
  }
  assert.equal(formats({ name: '--help' })['Install command'], undefined);
});

test('キャンセル時には書き込まず、選択時だけプレビューと同じ値をコピーする', async () => {
  const writes = [];
  const items = packageCopyItems(dependency, { id: 'npm' });
  const vscode = {
    window: { showQuickPick: async () => undefined, setStatusBarMessage() {} },
    env: { clipboard: { writeText: async (text) => writes.push(text) } }
  };
  await copyPackageInfo(vscode, items);
  assert.deepEqual(writes, []);
  vscode.window.showQuickPick = async (choices) =>
    choices.find((item) => item.label === 'Resolved package');
  await copyPackageInfo(vscode, items);
  assert.deepEqual(writes, ['@scope/tool@1.2.3']);
});

test('クリップボードの書き込み失敗を通知する', async () => {
  let message;
  await copyPackageInfo(
    {
      window: {
        showQuickPick: async (items) => items[0],
        showErrorMessage: (value) => {
          message = value;
        }
      },
      env: {
        clipboard: {
          writeText: async () => {
            throw new Error('unavailable');
          }
        }
      }
    },
    packageCopyItems(dependency)
  );
  assert.match(message, /unavailable/);
});
