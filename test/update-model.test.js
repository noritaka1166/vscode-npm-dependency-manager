const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

function createModel(files, storage = new Map()) {
  const filename = path.resolve(__dirname, '../out/lib/extension/workspace-model.js');
  const localRequire = createRequire(filename);
  const documents = [];
  const vscode = {
    TreeItem: class {},
    TreeItemCollapsibleState: { None: 0, Collapsed: 1 },
    ThemeIcon: class {},
    EventEmitter: class {
      event() {}
      fire() {}
      dispose() {}
    },
    Uri: { file: (fsPath) => ({ fsPath: fsPath.replaceAll('\\', '/') }) },
    FileType: { File: 1 },
    workspace: {
      asRelativePath: (value) => value.fsPath || value,
      findFiles: async () =>
        [...files.keys()]
          .filter((file) => file.endsWith('/package.json'))
          .map((fsPath) => ({ fsPath })),
      textDocuments: documents,
      fs: {
        async readFile(uri) {
          if (!files.has(uri.fsPath))
            throw Object.assign(new Error('Missing file'), { code: 'FileNotFound' });
          const value = files.get(uri.fsPath);
          return Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
        },
        async stat(uri) {
          if (!files.has(uri.fsPath))
            throw Object.assign(new Error('Missing file'), { code: 'FileNotFound' });
          return { type: 1 };
        }
      }
    }
  };
  // Keep VS Code and the host modules isolated per workspace fixture.
  const modules = new Map();
  function loadHost(name) {
    if (name === 'vscode') return vscode;
    if (!name.startsWith('./')) return localRequire(name);
    const file = localRequire.resolve(name);
    if (!modules.has(file)) {
      const exports = {};
      modules.set(file, exports);
      vm.runInNewContext(
        fs.readFileSync(file, 'utf8'),
        {
          require: loadHost,
          exports,
          Buffer,
          console
        },
        { filename: file }
      );
    }
    return modules.get(file);
  }
  const { NpmWorkspaceModel } = loadHost('./workspace-model');
  const model = new NpmWorkspaceModel({
    workspaceState: {
      get: (key) => storage.get(key),
      update: async (key, value) => storage.set(key, structuredClone(value))
    }
  });
  model.packageFiles = [...files.keys()]
    .filter((value) => value.endsWith('/package.json'))
    .map((value) => ({ path: value }));
  return {
    model,
    documents,
    vscode,
    renderReadmeHtml: loadHost('./readme').renderReadmeHtml,
    Tree: loadHost('./dependency-tree').DependenciesTreeProvider,
    Panel: loadHost('./dashboard-panel').DashboardPanel
  };
}

test('依存ツリーでも中間階層を優先し、探索できない同名依存を代用しない', () => {
  const { model } = createModel(new Map());
  const intermediate = { path: 'node_modules/root/node_modules/target', version: '2.0.0' };
  const hoisted = { path: 'node_modules/target', version: '9.0.0' };
  model.lockInfo.paths.set(intermediate.path, intermediate);
  model.lockInfo.paths.set(hoisted.path, hoisted);
  model.lockInfo.packages.set('target', hoisted);
  const parent = { lockPath: 'node_modules/root/node_modules/parent/node_modules/child' };
  assert.equal(model.findLockPackageForChild(parent, 'target'), intermediate);
  model.lockInfo.paths.delete(intermediate.path);
  assert.equal(model.findLockPackageForChild(parent, 'target'), hoisted);
  model.lockInfo.paths.delete(hoisted.path);
  assert.equal(model.findLockPackageForChild(parent, 'target'), null);
  assert.equal(model.findLockPackageForChild({}, 'target'), null);
});

function stubRegistryAndSecurity(model, versions = { '1.0.0': {}, '2.0.0': {} }) {
  const auditInputs = [];
  const osvInputs = [];
  model.getRegistryPackage = async () => ({
    latestVersion: '2.0.0',
    versions,
    time: { '1.0.0': '2025-01-01', '2.0.0': '2026-01-01' },
    readme: '# Example package\nRegistry reference documentation.'
  });
  model.getWeeklyDownloads = async () => null;
  model.security.getAuditAdvisories = async (input) => {
    auditInputs.push(input);
    return new Map();
  };
  model.security.getOsvVulnerabilities = async (input) => {
    osvInputs.push(input);
    return new Map();
  };
  model.security.getThreatIntelForCves = async () => ({
    epss: new Map(),
    kev: new Map(),
    ssvc: new Map()
  });
  return { auditInputs, osvInputs };
}

test('プロジェクト切り替えで古いregistry通信を中断し、遅れて返る結果をキャッシュしない', async (t) => {
  const originalFetch = global.fetch;
  t.after(() => {
    global.fetch = originalFetch;
  });
  let firstStarted;
  const started = new Promise((resolve) => {
    firstStarted = resolve;
  });
  let releaseFirst;
  let firstSignal;
  let requests = 0;
  global.fetch = async (_, options) => {
    requests++;
    if (requests === 1) {
      firstSignal = options.signal;
      firstStarted();
      return new Promise((resolve) => {
        releaseFirst = resolve;
      });
    }
    return {
      ok: true,
      json: async () => ({ 'dist-tags': { latest: '2.0.0' }, versions: { '2.0.0': {} } })
    };
  };
  const { model } = createModel(
    new Map([
      ['/a/package.json', { dependencies: { example: '^1.0.0' } }],
      ['/b/package.json', { dependencies: { example: '^2.0.0' } }]
    ])
  );
  model.selectedPackageJson = '/a/package.json';
  const first = model.loadDependencies();
  await started;
  await model.selectPackageJson('/b/package.json');
  assert(firstSignal.aborted);
  await first;
  releaseFirst({ ok: true, json: async () => ({ 'dist-tags': { latest: '1.0.0' } }) });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(model.registryCache.get('example').latestVersion, '2.0.0');
  assert.equal(model.allDependencies[0].currentVersion, '^2.0.0');
  assert.equal(model.isLoading, false);
  assert.equal(model.message, '');
  assert.equal(requests, 2);
});

test('拡張機能終了で詳細画面のregistryとdownloads通信を両方中断する', async (t) => {
  const originalFetch = global.fetch;
  t.after(() => {
    global.fetch = originalFetch;
  });
  const signals = [];
  global.fetch = async (_, options) => {
    signals.push(options.signal);
    return new Promise(() => {});
  };
  const { model } = createModel(new Map());
  const detail = model.getDetail('example');
  const check = assert.rejects(detail, { name: 'AbortError' });
  model.dispose();
  await check;
  assert.equal(signals.length, 2);
  assert(signals.every((signal) => signal.aborted));
  assert.equal(model.registryCache.size, 0);
  assert.equal(model.downloadCache.size, 0);
});

test('registryのタイムアウト後に一覧のローディングが終了し再試行できる', async (t) => {
  const originalFetch = global.fetch;
  t.after(() => {
    global.fetch = originalFetch;
  });
  global.fetch = async () => new Promise(() => {});
  const { NetworkClient } = require('../out/lib/network');
  const { model } = createModel(
    new Map([['/a/package.json', { dependencies: { example: '^1.0.0' } }]])
  );
  model.network = new NetworkClient({ timeoutMs: 5 });
  model.selectedPackageJson = '/a/package.json';
  await model.loadDependencies();
  assert.equal(model.isLoading, false);
  assert.match(model.allDependencies[0].description, /timed out/);
  assert.equal(model.registryCache.size, 0);
  global.fetch = async () => ({
    ok: true,
    json: async () => ({ 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': {} } })
  });
  await model.loadDependencies();
  assert.equal(model.allDependencies[0].latestVersion, '1.0.0');
});

test('lockfileなし・未対応lockfileでは一覧と詳細に推測した解決済み値を入れず監査しない', async () => {
  for (const [packageManager, lockfile] of [
    ['npm', ''],
    ['pnpm', 'pnpm-lock.yaml'],
    ['yarn', 'yarn.lock'],
    ['bun', 'bun.lock']
  ]) {
    const files = new Map([
      ['/a/package.json', { packageManager, dependencies: { example: '^1.0.0' } }]
    ]);
    if (lockfile) files.set(`/a/${lockfile}`, {});
    const { model } = createModel(files);
    const { auditInputs, osvInputs } = stubRegistryAndSecurity(model, { '2.0.0': {} });
    model.selectedPackageJson = '/a/package.json';
    await model.loadDependencies();
    const dependency = model.allDependencies[0];
    const detail = await model.getDetail('example');
    for (const value of [dependency, detail]) {
      assert.equal(value.currentVersion, '^1.0.0');
      assert.equal(value.resolvedVersion, '');
      assert.equal(value.resolvedPublishedAt, '');
      assert.equal(value.referenceVersion, '2.0.0');
      assert.equal(value.latestVersion, '2.0.0');
      assert.equal(value.updateType, 'unknown');
      assert.equal(value.auditStatus, 'unknown');
    }
    assert(auditInputs.every((input) => Object.keys(input).length === 0));
    assert(osvInputs.every((input) => input.length === 0));
    assert.match(model.createDependencyReportCsv(), /unknown/);
  }
});

test('lockfileで確認した直接依存のバージョンだけを一覧・詳細・監査に使う', async () => {
  const { model } = createModel(
    new Map([
      ['/a/package.json', { dependencies: { example: '^1.0.0' } }],
      [
        '/a/package-lock.json',
        {
          lockfileVersion: 3,
          packages: {
            'node_modules/example': { version: '1.0.0' }
          }
        }
      ]
    ])
  );
  const { auditInputs, osvInputs } = stubRegistryAndSecurity(model);
  model.selectedPackageJson = '/a/package.json';
  await model.loadDependencies();
  for (const value of [model.allDependencies[0], await model.getDetail('example')]) {
    assert.equal(value.resolvedVersion, '1.0.0');
    assert.equal(value.resolvedPublishedAt, '2025-01-01');
    assert.equal(value.updateType, 'major');
    assert.equal(value.auditStatus, 'ok');
  }
  assert.deepEqual(auditInputs[0].example, ['1.0.0']);
  assert.equal(
    JSON.stringify(osvInputs[0]),
    JSON.stringify([{ name: 'example', version: '1.0.0' }])
  );
});

test('直接依存のlockエントリがない場合は同名の間接依存を解決済み値に代用しない', async () => {
  const { model } = createModel(
    new Map([
      ['/a/package.json', { dependencies: { example: '^1.0.0' } }],
      [
        '/a/package-lock.json',
        {
          lockfileVersion: 3,
          packages: {
            'node_modules/parent/node_modules/example': { version: '9.0.0' }
          }
        }
      ]
    ])
  );
  stubRegistryAndSecurity(model);
  model.selectedPackageJson = '/a/package.json';
  await model.loadDependencies();
  await model.refreshPackage('example');
  assert.equal(model.allDependencies[0].resolvedVersion, '');
  assert.equal((await model.getDetail('example')).resolvedVersion, '');
  assert.equal((await model.loadDetailData('example')).security.auditStatus, 'unknown');
});

test('更新前後のバージョンはregistryの推測値ではなく直接依存のlockfileから読む', async () => {
  const files = new Map([
    ['/a/package.json', { dependencies: { example: '^1.0.0' } }],
    [
      '/a/package-lock.json',
      {
        lockfileVersion: 3,
        packages: {
          'node_modules/example': { version: '1.0.0' },
          'node_modules/parent/node_modules/example': { version: '9.0.0' }
        }
      }
    ]
  ]);
  const { model } = createModel(files);
  assert.equal(
    (await model.getUpdateContext('example', '/a/package.json')).resolvedVersion,
    '1.0.0'
  );
  files.get('/a/package-lock.json').packages['node_modules/example'].version = '1.1.0';
  assert.equal(
    (await model.getUpdateContext('example', '/a/package.json')).resolvedVersion,
    '1.1.0'
  );
  delete files.get('/a/package-lock.json').packages['node_modules/example'];
  assert.equal((await model.getUpdateContext('example', '/a/package.json')).resolvedVersion, '');
});

test('lockfile未解析のマネージャーとlockfileなしでは指定値と解決済み値を区別する', async () => {
  for (const packageManager of ['npm', 'pnpm', 'yarn', 'bun']) {
    const { model } = createModel(
      new Map([['/a/package.json', { packageManager, dependencies: { example: '^1.0.0' } }]])
    );
    const context = await model.getUpdateContext('example', '/a/package.json');
    assert.equal(context.range, '^1.0.0');
    assert.equal(context.resolvedVersion, '');
    assert.equal(context.packageManager.id, packageManager);
  }
});

test('未保存のpackage.json、別プロジェクト、重複した依存グループを拒否する', async () => {
  const files = new Map([['/a/package.json', { dependencies: { example: '^1.0.0' } }]]);
  const { model, documents } = createModel(files);
  await assert.rejects(
    model.getUpdateContext('example', '/b/package.json'),
    /Select a package.json/
  );
  documents.push({ uri: { fsPath: '/a/package.json' }, isDirty: true });
  await assert.rejects(model.getUpdateContext('example', '/a/package.json'), /Save package.json/);
  documents.length = 0;
  files.get('/a/package.json').devDependencies = { example: '^1.0.0' };
  await assert.rejects(model.getUpdateContext('example', '/a/package.json'), /exactly one/);
});

test('再取得中にプロジェクトを切り替えても古い応答で上書きしない', async () => {
  const { model } = createModel(
    new Map([
      ['/a/package.json', { dependencies: { first: '^1.0.0' } }],
      ['/b/package.json', { dependencies: { second: '^2.0.0' } }]
    ])
  );
  let releaseFirst;
  let firstStarted;
  const started = new Promise((resolve) => {
    firstStarted = resolve;
  });
  model.getRegistryPackage = async (name) => {
    if (name === 'first') {
      firstStarted();
      await new Promise((resolve) => {
        releaseFirst = resolve;
      });
    }
    const version = name === 'first' ? '1.0.0' : '2.0.0';
    return { latestVersion: version, versions: { [version]: {} } };
  };
  model.security.enrichDependencies = async () => {};
  model.selectedPackageJson = '/a/package.json';
  const first = model.loadDependencies();
  await started;
  await model.selectPackageJson('/b/package.json');
  releaseFirst();
  await first;
  assert.equal(model.allDependencies[0].name, 'second');
  assert.equal(model.packageJson.dependencies.second, '^2.0.0');
  assert.equal(model.selectedPackageJson, '/b/package.json');
  assert.equal(model.isLoading, false);
});

test('更新後の読込エラーでローディング表示が残らない', async () => {
  const { model } = createModel(new Map());
  model.selectedPackageJson = '/a/package.json';
  await assert.rejects(model.loadDependencies(), /Missing file/);
  assert.equal(model.isLoading, false);
  assert.match(model.message, /Missing file/);
});

test('検索と複数フィルタを一括適用し、直後のCSV対象にも同じ結果を使う', async () => {
  const { model } = createModel(new Map());
  model.allDependencies = [
    {
      name: 'alpha',
      description: 'HTTP client',
      type: 'dependencies',
      updateType: 'major',
      license: 'MIT'
    },
    {
      name: 'beta',
      description: 'HTTP server',
      type: 'devDependencies',
      updateType: 'major',
      license: 'MIT'
    },
    {
      name: 'gamma',
      description: 'HTTP client',
      type: 'dependencies',
      updateType: 'patch',
      license: 'MIT'
    }
  ];
  const saving = model.setFilters({
    filter: 'dependencies',
    searchQuery: 'HTTP',
    updateFilter: 'major',
    licenseFilter: 'MIT'
  });
  assert.equal(model.dependencies.length, 1);
  assert.equal(model.dependencies[0].name, 'alpha');
  await saving;
  await model.setFilters({});
  assert.equal(model.dependencies.length, 3);
});

test('サイドバーと絞り込みCSVは検索語とCVEの両方が一致した依存だけを含む', () => {
  const { model } = createModel(new Map());
  model.selectedPackageJson = '/app/package.json';
  model.packageJson = {};
  model.allDependencies = [
    { name: 'alpha', description: 'HTTP client', securitySignals: { cves: ['CVE-2026-1234'] } },
    { name: 'beta', description: 'HTTP client' },
    { name: 'gamma', securitySignals: { cves: ['CVE-2026-1234'] } }
  ];
  model.searchQuery = 'cve-2026-1234 http';
  model.applyDependencyView(false);
  assert.equal(model.dependencies.map((entry) => entry.name).join(','), 'alpha');
  const csv = model.createDependencyReportCsv('filtered');
  assert.match(csv, /alpha/);
  assert.doesNotMatch(csv, /beta|gamma/);
  assert.match(model.createDependencyReportCsv('all'), /gamma/);
});

test('起動時のファイル検索失敗を表示し、再検索できる', async () => {
  const { model, vscode } = createModel(new Map());
  vscode.workspace.findFiles = async () => {
    throw new Error('Search failed');
  };
  await assert.rejects(model.refresh(), /Search failed/);
  assert.equal(model.isLoading, false);
  assert.equal(model.message, 'Search failed');
  vscode.workspace.findFiles = async () => [];
  await model.refresh();
  assert.equal(model.isLoading, false);
  assert.match(model.message, /No package.json/);
});

test('registryを待たずにローカル情報を表示し、停止後は遅い応答を反映しない', async () => {
  const { model } = createModel(
    new Map([
      ['/a/package.json', { dependencies: { example: '^1.0.0' } }],
      ['/a/package-lock.json', { packages: { 'node_modules/example': { version: '1.2.3' } } }]
    ])
  );
  model.selectedPackageJson = '/a/package.json';
  stubRegistryAndSecurity(model);
  let release;
  model.getRegistryPackage = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const pending = model.loadDependencies();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(model.isLoading, true);
  assert.equal(model.dependencies[0].resolvedVersion, '1.2.3');
  assert.equal(model.dependencies[0].auditStatus, 'unknown');
  model.stopLoading();
  assert.equal(model.isLoading, false);
  assert.equal(model.getState().loadingStopped, true);
  release({ latestVersion: '3.0.0', versions: {} });
  await pending;
  assert.equal(model.dependencies[0].latestVersion, undefined);
  stubRegistryAndSecurity(model);
  await model.loadDependencies();
  assert.equal(model.getState().loadingStopped, false);
  assert.equal(model.dependencies[0].latestVersion, '2.0.0');
});

test('README取得がタイムアウトしたら同じホストの別候補を繰り返し待たない', async () => {
  const { model } = createModel(new Map());
  let requests = 0;
  model.network.text = async () => {
    requests++;
    throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
  };
  const registry = { homepage: 'https://github.com/example/example' };
  assert.equal(await model.getFallbackReadme('example', registry), '');
  assert.equal(requests, 1);
});

test('サイドバーからの詳細取得失敗でエラーを表示し、一覧に戻った後の応答は無視する', async () => {
  const { model, Panel } = createModel(new Map());
  const panel = new Panel({ subscriptions: [] }, model);
  const messages = [];
  panel.show = () => {};
  panel.panel = { webview: { postMessage: (message) => messages.push(message.type) } };
  model.getDetail = async () => {
    throw new Error('offline');
  };
  await panel.showPackage('example');
  assert.deepEqual(messages, ['loading', 'error']);
  let release;
  model.getDetail = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const pending = panel.showPackage('example');
  panel.context.globalState = { get: () => undefined };
  panel.update();
  release({ name: 'example' });
  await pending;
  assert.deepEqual(messages, ['loading', 'error', 'loading', 'state']);
});

test('レジストリの進捗が止まった場合だけ、現在の読み込みを停止する', async () => {
  const { model } = createModel(
    new Map([['/a/package.json', { devDependencies: { eslint: '9.39.0' } }]])
  );
  model.selectedPackageJson = '/a/package.json';
  let resolve;
  model.getRegistryPackage = () =>
    new Promise((finish) => {
      resolve = finish;
    });
  const load = model.loadDependencies();
  await new Promise((finish) => setImmediate(finish));
  const { viewRevision } = model.getState();
  assert(model.checkLoad(viewRevision));
  model.registryProgress.at -= 21000;
  assert.equal(model.checkLoad(viewRevision - 1), false);
  assert.equal(model.isLoading, true);
  assert.equal(model.checkLoad(viewRevision), false);
  assert.equal(model.isLoading, false);
  assert.match(model.getState().stopReason, /Registry lookup stalled/);
  assert.equal(model.dependencies[0].auditStatus, 'unknown');
  resolve({ latestVersion: '10.0.0', versions: {} });
  await load;
  assert.equal(model.dependencies[0].latestVersion, undefined);
});

test('README のコメントや不完全なコメントを除去し、コード例はテキストとして保持する', () => {
  const { renderReadmeHtml } = createModel(new Map());
  const html = renderReadmeHtml('<div>before<!-- hidden <!-- nested -->after<!-- unfinished');
  assert.doesNotMatch(html, /<!--|hidden|unfinished/);
  assert.match(html, /beforeafter/);
  assert.match(renderReadmeHtml('`<!-- example -->`'), /&lt;!-- example --&gt;/);
});

test('README で許可しないスキームをリンク・画像・画像候補から除去する', () => {
  const { renderReadmeHtml } = createModel(new Map());
  for (const scheme of ['javascript', 'VBScript', 'data', 'command', 'file', 'java&#115;cript']) {
    const html = renderReadmeHtml(
      `<div><a href="${scheme}:example">label</a><img src="${scheme}:example" srcset="${scheme}:example 1x"><picture><source srcset="${scheme}:example 2x"></picture></div>`
    );
    assert.match(html, /label/);
    assert.doesNotMatch(html, /(?:href|src|srcset)=/i);
  }
});

test('README の書式・外部リンク・HTTPS 画像を残し、操作用属性を除去する', () => {
  const { renderReadmeHtml } = createModel(new Map());
  const html = renderReadmeHtml(
    '# Example\n\n[Docs](https://example.org)\n\n<details><summary>Info</summary><a href="mailto:me@example.org">Mail</a><img src="https://example.org/icon.png" srcset="https://example.org/icon.png 1x" onload="ignored" data-update-package="other"><button>ignored</button></details>'
  );
  assert.match(html, /<h1>Example<\/h1>/);
  assert.match(html, /href="https:\/\/example.org/);
  assert.match(html, /href="mailto:me@example.org"/);
  assert.match(html, /<summary>Info<\/summary>/);
  assert.match(html, /src="https:\/\/example.org\/icon.png"/);
  assert.match(html, /srcset="https:\/\/example.org\/icon.png 1x"/);
  assert.doesNotMatch(html, /onload|data-update-package|ignored|<button/);
});

test('全体表示で共有ロックと個別バージョンを区別し、CSV と ZIP に出力する', async () => {
  const { model } = createModel(
    new Map([
      ['/repo/package.json', { name: 'root', workspaces: ['packages/*'] }],
      ['/repo/packages/a/package.json', { name: 'a', dependencies: { shared: '1.0.0' } }],
      ['/repo/packages/b/package.json', { name: 'b', dependencies: { shared: '2.0.0' } }],
      [
        '/repo/package-lock.json',
        {
          lockfileVersion: 3,
          packages: {
            'packages/a': {},
            'packages/b': {},
            'node_modules/shared': { version: '1.0.0' },
            'packages/b/node_modules/shared': { version: '2.0.0' }
          }
        }
      ]
    ])
  );
  for (const file of model.packageFiles) file.label = file.path.slice(6);
  stubRegistryAndSecurity(model);
  model.selectedPackageJson = model.getState().packageFiles[0].path;
  await model.loadDependencies();
  assert.equal(model.allProjects, true);
  assert.deepEqual(
    Array.from(model.allDependencies, (d) => d.resolvedVersion),
    ['1.0.0', '2.0.0']
  );
  assert.match(model.createDependencyReportCsv(), /packages\/a\/package.json/);
  await model.setSearchQuery('packages/b');
  const csv = model.createDependencyReportCsv('filtered');
  assert.doesNotMatch(csv, /packages\/a/);
  assert.match(csv, /packages\/b/);
  for (const format of ['spdx', 'cyclonedx']) {
    const zip = await require('jszip').loadAsync(await model.createWorkspaceArchive(format));
    const index = JSON.parse(await zip.file('index.json').async('string'));
    assert.equal(index.length, 3);
    assert.equal(index[2].project, 'packages/b/package.json');
    const doc = JSON.parse(await zip.file(index[2].file).async('string'));
    const shared = (doc.packages || doc.components).filter((item) => item.name === 'shared');
    assert.deepEqual(
      shared.map((item) => item.versionInfo || item.version),
      ['2.0.0']
    );
  }
});

test('再読み込みに失敗したら前回のバージョンを参考値としてのみ残す', async () => {
  const { model } = createModel(
    new Map([['/a/package.json', { dependencies: { example: '^1.0.0' } }]])
  );
  model.selectedPackageJson = '/a/package.json';
  stubRegistryAndSecurity(model);
  await model.loadDependencies();
  model.clearCaches();
  stubRegistryAndSecurity(model);
  model.getRegistryPackage = async () => {
    throw new Error('offline');
  };
  await model.loadDependencies();
  const [entry] = model.allDependencies;
  assert.equal(entry.previousVersion, '2.0.0');
  assert.equal(entry.registryError, 'offline');
  assert.equal(entry.updateType, 'unknown');
  assert(!entry.latestVersion);
  assert.equal(model.registryCache.size, 0);
});

test('pnpm・Yarn Classic/Berry・Bun で宣言に対応する直接依存だけを解決する', async () => {
  const variants = [
    [
      'pnpm-lock.yaml',
      `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      '@org/example':
        specifier: ^1.0.0
        version: 1.2.3(react@19.0.0)`
    ],
    [
      'pnpm-lock.yaml',
      {
        lockfileVersion: 5.4,
        specifiers: { '@org/example': '^1.0.0' },
        dependencies: { '@org/example': '1.2.3_peer@1' }
      }
    ],
    [
      'yarn.lock',
      `# yarn lockfile v1
"@org/example@^1.0.0", "@org/example@~1.2.0":
  version "1.2.3"
"@org/example@^2.0.0":
  version "2.5.0"
`
    ],
    [
      'yarn.lock',
      `__metadata:
  version: 8
"@org/example@npm:^1.0.0, @org/example@npm:~1.2.0":
  version: 1.2.3
  resolution: "@org/example@npm:1.2.3"
`
    ],
    [
      'bun.lock',
      `{ // bun lockfile
 "lockfileVersion": 1,
 "workspaces":{"":{"dependencies":{"@org/example":"^1.0.0"}}},
 "packages":{"@org/example":["@org/example@1.2.3","",{},"hash"],},
 }`
    ]
  ];
  for (const [file, lock] of variants) {
    const { model } = createModel(
      new Map([
        ['/app/package.json', { dependencies: { '@org/example': '^1.0.0', local: 'workspace:*' } }],
        [`/app/${file}`, lock]
      ])
    );
    model.selectedPackageJson = '/app/package.json';
    const { osvInputs } = stubRegistryAndSecurity(model);
    await model.loadDependencies();
    assert.equal(model.lockInfo.error, '', file);
    assert.equal(model.findKnownDependency('@org/example').resolvedVersion, '1.2.3', file);
    assert.equal(model.findKnownDependency('local').resolvedVersion, '');
    assert.equal(
      (await model.getUpdateContext('@org/example', model.selectedPackageJson)).resolvedVersion,
      '1.2.3'
    );
    assert.match(model.createDependencyReportCsv(), /1\.2\.3/);
    assert.equal(osvInputs[0][0].version, '1.2.3');
  }
});

test('共有ロックでモノレポのバージョン差を区別し、解消すれば警告が消える', async () => {
  const files = new Map([
    ['/r/package.json', { workspaces: ['apps/*'] }],
    ['/r/apps/a/package.json', { dependencies: { pkg: '^1' } }],
    ['/r/apps/b/package.json', { dependencies: { pkg: '^1' } }]
  ]);
  for (const [file, lock] of [
    [
      'pnpm-lock.yaml',
      {
        importers: {
          'apps/a': { dependencies: { pkg: { specifier: '^1', version: '1.0.0' } } },
          'apps/b': { dependencies: { pkg: { specifier: '^1', version: '1.1.0' } } }
        }
      }
    ],
    [
      'bun.lock',
      {
        workspaces: {
          'apps/a': { name: 'a', dependencies: { pkg: '^1' } },
          'apps/b': { name: 'b', dependencies: { pkg: '^1' } }
        },
        packages: { pkg: ['pkg@1.0.0'], 'b/pkg': ['pkg@1.1.0'] }
      }
    ]
  ]) {
    files.set(`/r/${file}`, lock);
    const { model } = createModel(files);
    model.selectedPackageJson = 'workspace:all';
    stubRegistryAndSecurity(model);
    await model.loadDependencies();
    assert.equal(model.getState().differenceCount, 1);
    assert.deepEqual(
      Array.from(model.allDependencies, (d) => d.resolvedVersion),
      ['1.0.0', '1.1.0']
    );
    assert.equal(model.allDependencies[0].versionDifference, '1.0.0, 1.1.0');
    files.delete(`/r/${file}`);
    files.set('/r/yarn.lock', 'pkg@^1:\n  version "1.0.0"\n');
    await model.loadDependencies();
    assert.equal(model.getState().differenceCount, 0);
    assert.equal(model.allDependencies[1].resolvedVersion, '1.0.0');
    files.delete('/r/yarn.lock');
  }
});

test('保存時の差分更新で変更と追加だけを取得し、削除と重複イベントを処理する', async () => {
  const files = new Map([
    ['/app/package.json', { dependencies: { one: '1', two: '2', removed: '1' } }]
  ]);
  const { model } = createModel(files);
  const fetched = [];
  const audited = [];
  function setup() {
    stubRegistryAndSecurity(model);
    const get = model.getRegistryPackage;
    model.getRegistryPackage = async (name) => {
      fetched.push(name);
      return get(name);
    };
    model.security.enrichDependencies = async (rows) => {
      audited.push(...rows.map((row) => row.name));
    };
  }
  setup();
  const clear = model.clearCaches.bind(model);
  model.clearCaches = () => {
    clear();
    setup();
  };
  await model.refresh();
  fetched.length = 0;
  audited.length = 0;
  files.set('/app/package.json', { dependencies: { one: '1', two: '3', added: '1' } });
  await model.refreshChanged();
  await model.refreshChanged();
  assert.deepEqual(fetched.sort(), ['added', 'two']);
  assert.deepEqual(audited.sort(), ['added', 'two']);
  assert(!model.findKnownDependency('removed'));
  assert.equal(model.findKnownDependency('one').latestVersion, '2.0.0');
});

test('再起動後は通信前に前回値を表示し、オフラインの一覧・詳細・ツリーは通信しない', async (t) => {
  const files = new Map([
    ['/app/package.json', { dependencies: { one: '^1' } }],
    [
      '/app/package-lock.json',
      {
        packages: {
          'node_modules/one': { version: '1.0.0', dependencies: { child: '^1' } },
          'node_modules/child': { version: '1.1.0' }
        }
      }
    ]
  ]);
  const storage = new Map();
  const first = createModel(files, storage).model;
  stubRegistryAndSecurity(first);
  await first.refresh();
  first.dispose();
  const second = createModel(files, storage).model;
  stubRegistryAndSecurity(second);
  let preview;
  second.getRegistryPackage = async () => {
    preview = second.findKnownDependency('one');
    throw new Error('offline');
  };
  await second.refresh();
  assert.equal(preview.previousVersion, '2.0.0');
  assert.equal(preview.auditStatus, 'unknown');
  assert.equal(second.allDependencies[0].previousVersion, '2.0.0');
  await second.setOffline(true);
  const third = createModel(files, storage).model;
  const original = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls++;
    throw new Error('unexpected network');
  };
  t.after(() => {
    global.fetch = original;
  });
  await third.refresh();
  assert(third.offline);
  assert.equal(third.allDependencies[0].previousVersion, '2.0.0');
  assert(!third.allDependencies[0].batchEligible);
  assert((await third.getDetail('one')).localOnly);
  assert.equal(
    (await third.getPackageDependencies(third.allDependencies[0]))[0].resolvedVersion,
    '1.1.0'
  );
  files.get('/app/package-lock.json').packages['node_modules/one'].version = '1.2.0';
  await third.refreshChanged();
  assert(!third.allDependencies[0].previousVersion);
  assert.equal(calls, 0);
});

test('前回の脆弱性はプロジェクト別に分離し、期限切れの結果は使わない', async () => {
  const { DashboardCache, markVersionDifferences } = require('../out/lib/dashboard-cache');
  const data = new Map();
  const storage = {
    get: (key) => data.get(key),
    update: async (key, value) => data.set(key, value)
  };
  const a = { projectPath: '/a/package.json', name: 'same', currentVersion: '^1' };
  const b = { ...a, projectPath: '/b/package.json', currentVersion: '~1' };
  assert.equal(markVersionDifferences([a, b]), 1);
  assert(a.differentDeclarations);
  const cache = new DashboardCache(storage, () => a.projectPath);
  await cache.save([{ ...a, latestVersion: '2.0.0', auditStatus: 'vulnerable' }]);
  assert(cache.preview(a).previousRisk);
  assert(!cache.preview({ ...a, projectPath: b.projectPath }).previousRisk);
  const saved = [...data.values()][0];
  saved[0][1].cachedAt = 0;
  const restored = new DashboardCache(storage, () => a.projectPath);
  assert(!restored.preview(a).previousVersion);
});

test('サイドバーの展開時に間接依存を表示し検索で絞り込める', async () => {
  const { model, Tree } = createModel(new Map());
  model.getPackageDependencies = async () => [{ name: 'first' }, { name: 'second' }];
  const tree = new Tree(model);
  const parent = { dependency: { name: 'root' }, ancestry: [] };
  const children = await tree.getChildren(parent);
  assert.equal(children.length, 2);
  assert.equal(children[0].contextValue, 'transitiveDependency');
  model.searchQuery = 'second';
  const filtered = await tree.getChildren(parent);
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].dependency.name, 'second');
});

function unusedFixture() {
  const files = new Map([
    [
      '/a/package.json',
      { scripts: { build: 'tsc && vite build' }, dependencies: { unused: '1', vite: '1' } }
    ],
    ['/a/main.ts', `import '@scope/lib/sub'; require("helper"); import('lazy');`],
    ['/a/config.json', '{"plugins":["plugin"]}'],
    ['/b/package.json', {}],
    ['/b/main.ts', "import 'unused'"]
  ]);
  const { model, Panel, vscode } = createModel(files);
  vscode.RelativePattern = class {
    constructor(root) {
      this.root = root;
    }
  };
  vscode.workspace.findFiles = async ({ root }) =>
    [...files.keys()].filter((file) => file.startsWith(`${root}/`)).map((fsPath) => ({ fsPath }));
  vscode.ProgressLocation = { Notification: 1 };
  vscode.window = {
    withProgress: (_options, run) => run({ report() {} }, { isCancellationRequested: false }),
    showErrorMessage: assert.fail
  };
  model.selectedPackageJson = 'all';
  model.isLoading = false;
  model.allDependencies = [
    '@scope/lib',
    'helper',
    'lazy',
    'plugin',
    'vite',
    'typescript',
    '@types/node',
    'unused',
    'another',
    'local'
  ].map((name) => ({
    name,
    projectPath: '/a/package.json',
    type: 'dependencies',
    currentVersion: name === 'local' ? 'workspace:*' : '1'
  }));
  model.allDependencies.push({
    name: 'unused',
    projectPath: '/b/package.json',
    type: 'dependencies',
    currentVersion: '1'
  });
  const panel = new Panel({ subscriptions: [] }, model);
  const calls = [];
  panel.updater.runBatch = async (...args) => calls.push(args);
  return { panel, model, vscode, calls };
}

test('未使用候補はプロジェクト別に絞り込み、選択分だけアンインストール確認に渡す', async () => {
  const { panel, vscode, calls } = unusedFixture();
  let labels;
  vscode.window.showQuickPick = async (items, options) => {
    labels = Array.from(items, (i) => i.label);
    assert.equal(options.canPickMany, true);
    return [items[0]];
  };
  await panel.findUnusedPackages();
  assert.deepEqual(labels, ['unused', 'another']);
  assert.equal(calls.length, 1);
  const [[entries, operation]] = calls;
  assert.equal(operation, 'uninstall');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, 'unused');
  assert.equal(entries[0].packageJsonPath, '/a/package.json');
});

test('未使用検出のキャンセルやプロジェクトの変更では削除に進まない', async () => {
  for (const mode of ['scan', 'pick', 'changed']) {
    const { panel, vscode, model, calls } = unusedFixture();
    let error;
    vscode.window.showErrorMessage = (message) => {
      error = message;
    };
    if (mode === 'scan')
      vscode.window.withProgress = (_, run) =>
        run({ report() {} }, { isCancellationRequested: true });
    vscode.window.showQuickPick = async (items) => {
      if (mode === 'pick') return;
      model.selectedPackageJson = 'other';
      return items;
    };
    await panel.findUnusedPackages();
    assert.equal(calls.length, 0);
    assert.equal(Boolean(error), mode === 'changed');
  }
});

test('npm lockfile v1 の requires にあるルート配置の間接依存も詳細のOSV照会に含める', async () => {
  const { model } = createModel(
    new Map([
      ['/a/package.json', { dependencies: { example: '^1.0.0' } }],
      [
        '/a/package-lock.json',
        {
          lockfileVersion: 1,
          dependencies: {
            example: { version: '1.0.0', requires: { child: '^2.0.0' } },
            child: { version: '2.0.0' }
          }
        }
      ]
    ])
  );
  const { osvInputs } = stubRegistryAndSecurity(model);
  model.selectedPackageJson = '/a/package.json';
  await model.loadDependencies();
  osvInputs.length = 0;
  await model.getDetail('example');
  assert.deepEqual(
    osvInputs.flat().map((item) => item.name),
    ['example', 'child']
  );
});
