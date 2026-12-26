const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function dashboard(overrides = {}, compact = false, messages = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../out/media/main.js'), 'utf8');
  const app = {
    dataset: { l10n: encodeURIComponent(JSON.stringify(messages)) },
    addEventListener() {},
    contains() {
      return false;
    }
  };
  const context = {
    acquireVsCodeApi: () => ({ getState: () => ({}), postMessage() {} }),
    document: { getElementById: (id) => (id === 'app' ? app : undefined), addEventListener() {} },
    window: {
      location: { origin: 'https://webview.test' },
      matchMedia: () => ({ matches: compact, addEventListener() {} }),
      addEventListener() {}
    }
  };
  vm.runInNewContext(
    fs.readFileSync(path.join(__dirname, '../out/media/dependency-search.js'), 'utf8'),
    context
  );
  vm.runInNewContext(
    source.replace(
      "  vscode.postMessage({ type: 'ready' });",
      '  globalThis.dashboard = { state, renderOverview, renderDependencyTable, getVisibleDependencies, renderActiveFilters, renderUpdateStatus, renderPackageCard, renderRisk, renderSecurity };'
    ),
    context
  );
  Object.assign(context.dashboard.state, overrides);
  return context.dashboard;
}

const packages = [
  {
    name: 'alpha',
    description: 'HTTP client',
    type: 'dependencies',
    license: 'MIT',
    updateType: 'patch',
    auditStatus: 'ok'
  },
  {
    name: 'beta',
    description: 'HTTP client',
    type: 'devDependencies',
    license: 'ISC',
    updateType: 'major',
    auditStatus: 'vulnerable'
  },
  {
    name: 'gamma',
    description: 'HTTP server',
    type: 'dependencies',
    license: 'MIT',
    updateType: 'major',
    auditStatus: 'unknown'
  },
  {
    name: 'delta',
    description: 'Validation',
    type: 'dependencies',
    license: 'MIT',
    updateType: 'current',
    auditStatus: 'ok'
  }
];

test('OSV失敗を一覧と詳細に表示し、検出なしの成功表示と区別する', () => {
  const ui = dashboard();
  for (const failure of [
    { auditStatus: 'unknown', osvStatus: 'error', osvError: '<img src=x> outage' },
    {
      auditStatus: 'unknown',
      transitiveOsvStatus: 'error',
      transitiveOsvError: 'Tree lookup failed'
    }
  ]) {
    assert.match(ui.renderRisk(failure), /OSV unavailable/);
    const security = ui.renderSecurity(failure);
    assert.match(security, /OSV lookup incomplete/);
    assert(!security.includes('No deprecation or known vulnerability signals'));
    assert(!security.includes('<img'));
    assert(!security.includes('Add or update package-lock.json'));
  }
  assert.match(ui.renderRisk({ auditStatus: 'ok', osvStatus: 'ok' }), /badge ok/);
  assert.match(
    ui.renderSecurity({ auditStatus: 'ok', osvStatus: 'ok' }),
    /No deprecation or known vulnerability signals/
  );
});

test('種別・検索・更新・ライセンス条件を組み合わせて絞り込む', () => {
  const ui = dashboard({
    dependencies: packages,
    filter: 'dependencies',
    searchQuery: 'http',
    updateFilter: 'major',
    licenseFilter: 'MIT'
  });
  assert.equal(
    ui
      .getVisibleDependencies()
      .map((item) => item.name)
      .join(','),
    'gamma'
  );
  ui.state.searchQuery = 'none';
  assert.equal(ui.getVisibleDependencies().length, 0);
});

test('更新とリスクの並べ替えで元のデータ順を変更しない', () => {
  const ui = dashboard({ dependencies: packages, sortBy: 'updates' });
  assert.equal(
    ui
      .getVisibleDependencies()
      .map((item) => item.name)
      .join(','),
    'beta,gamma,alpha,delta'
  );
  ui.state.sortBy = 'risk';
  assert.equal(
    ui
      .getVisibleDependencies()
      .map((item) => item.name)
      .join(','),
    'beta,gamma,alpha,delta'
  );
  ui.state.sortBy = 'name';
  assert.equal(
    ui
      .getVisibleDependencies()
      .map((item) => item.name)
      .join(','),
    'alpha,beta,delta,gamma'
  );
  assert.equal(packages.map((item) => item.name).join(','), 'alpha,beta,gamma,delta');
});

test('初期表示は主要列に絞り、保存した列設定は維持する', () => {
  const ui = dashboard();
  assert.equal(ui.state.visibleColumns.join(','), 'current,latest,update,risk,action');
  const saved = ['license', 'currentPublished'];
  Object.assign(ui.state, { visibleColumns: saved });
  ui.getVisibleDependencies();
  assert.deepEqual(ui.state.visibleColumns, saved);
});

test('検索条件とカード内のパッケージ情報をHTMLとして解釈しない', () => {
  const ui = dashboard({ searchQuery: '<img src=x onerror=alert(1)>' });
  assert(!ui.renderActiveFilters().includes('<img'));
  const card = ui.renderPackageCard({
    ...packages[0],
    name: '<script>x</script>',
    description: '<img src=x>',
    currentVersion: '1.0.0'
  });
  assert(!card.includes('<script>'));
  assert(!card.includes('<img'));
});

test('成功結果は詳細を折りたたみ、失敗の説明は最初から表示する', () => {
  const ui = dashboard({
    updateResult: {
      status: 'succeeded',
      name: 'alpha',
      targetVersion: '2.0.0',
      before: { range: '^1.0.0' },
      after: { range: '^2.0.0' }
    }
  });
  assert(!ui.renderUpdateStatus().includes('<details open'));
  ui.state.updateResult.status = 'failed';
  assert(ui.renderUpdateStatus().includes('<details open'));
  assert(ui.renderUpdateStatus().includes('Resolved version unavailable'));
});

test('複数語は名前と説明をまたいで順不同で検索し、空白だけなら全件表示する', () => {
  const ui = dashboard({ dependencies: packages, searchQuery: ' CLIENT　 alpha  http ' });
  assert.equal(
    ui
      .getVisibleDependencies()
      .map((entry) => entry.name)
      .join(','),
    'alpha'
  );
  ui.state.searchQuery = '  ';
  assert.equal(ui.getVisibleDependencies().length, packages.length);
});

test('CVE・GHSAは説明文や番号の部分一致を除き、直接・推移的な検出結果から探す', () => {
  const ui = dashboard({
    dependencies: [
      {
        ...packages[0],
        vulnerabilities: [{ id: 42, url: 'https://github.com/advisories/GHSA-abcd-1234-5678' }]
      },
      {
        ...packages[1],
        transitiveOsvVulnerabilities: [{ aliases: ['CVE-2026-1234'], id: 'GHSA-abcd-1234-5678' }]
      },
      {
        ...packages[2],
        description: 'CVE-2026-1234',
        transitiveVulnerabilities: [{ cves: ['CVE-2026-12345'] }]
      },
      { ...packages[3], osvVulnerabilities: [{ id: 'CVE-2026-1234' }] }
    ]
  });
  const search = (searchQuery) => {
    ui.state.searchQuery = searchQuery;
    return ui
      .getVisibleDependencies()
      .map((entry) => entry.name)
      .join(',');
  };
  assert.equal(search('ghsa-abcd-1234-5678'), 'alpha,beta');
  assert.equal(search('CVE-2026-1234'), 'beta,delta');
  assert.equal(search('http cve-2026-1234 GHSA-abcd-1234-5678'), 'beta');
  assert.equal(search('CVE-2026-12345'), 'gamma');
});

test('表示更新が届かなければ状態を再確認し、応答なしなら待機を終了する', () => {
  const source = fs.readFileSync(path.join(__dirname, '../out/media/main.js'), 'utf8');
  const timers = new Map();
  const sent = [];
  const origin = 'https://webview.test';
  const app = { addEventListener() {} };
  let receive;
  const context = {
    acquireVsCodeApi: () => ({
      getState: () => ({}),
      postMessage: (message) => sent.push(message)
    }),
    document: { getElementById: () => app, addEventListener() {}, querySelector: () => null },
    window: {
      location: { origin },
      addEventListener(name, fn) {
        if (name === 'message') receive = (data) => fn({ origin, data });
      }
    },
    setTimeout(fn, ms) {
      timers.set(ms, fn);
      return ms;
    },
    clearTimeout(ms) {
      timers.delete(ms);
    }
  };
  vm.runInNewContext(
    source.replace(
      'function renderList() {',
      'function renderList() { globalThis.view = renderDependencyContent([]); return;'
    ),
    context
  );
  const tick = (ms) => {
    const callback = timers.get(ms);
    timers.delete(ms);
    callback();
  };
  receive({ type: 'state', isLoading: true, viewRevision: 5 });
  tick(4000);
  assert.equal(sent.at(-1).type, 'checkLoad');
  assert.equal(sent.at(-1).revision, 5);
  receive({ type: 'loadProgress', revision: 5, completed: 0 });
  assert(!timers.has(8000));
  tick(4000);
  tick(8000);
  assert.match(context.view, /host did not respond/);
  assert.doesNotMatch(context.view, /spinner/);
  receive({ type: 'state', isLoading: false, loadingStopped: false, viewRevision: 6 });
  assert.doesNotMatch(context.view, /host did not respond|spinner/);
  assert.equal(timers.size, 0);
});

test('画面幅に合わせて表とカードの片方だけを生成する', () => {
  const table = dashboard().renderDependencyTable(packages);
  assert.match(table, /tableScroller/);
  assert.doesNotMatch(table, /packageCards/);
  const cards = dashboard({}, true).renderDependencyTable(packages);
  assert.match(cards, /packageCards/);
  assert.doesNotMatch(cards, /tableScroller/);
});

test('非表示列のために日付を変換しない', () => {
  const item = {
    ...packages[0],
    get resolvedPublishedAt() {
      throw new Error('hidden column');
    }
  };
  assert.match(dashboard().renderDependencyTable([item]), /alpha/);
});

test('日本語の一覧でもパッケージ名と検索条件を維持する', () => {
  const messages = require('../l10n/bundle.l10n.ja.json');
  const ui = dashboard({ dependencies: packages, filter: 'devDependencies' }, false, messages);
  const table = ui.renderDependencyTable(ui.getVisibleDependencies());
  assert.match(table, /パッケージ/);
  assert.match(table, /メジャー/);
  assert.match(table, /beta/);
  assert.doesNotMatch(table, /alpha/);
  assert.match(ui.renderRisk({ auditStatus: 'unknown' }), /未確認/);
});

test('全体表示のカードで依存元を安全に表示し直接更新を無効にする', () => {
  const ui = dashboard({ allProjects: true });
  const card = ui.renderPackageCard({
    ...packages[0],
    latestVersion: '3.0.0',
    projectLabel: '<app>/package.json',
    projectPath: '/app/package.json'
  });
  assert.match(card, /&lt;app&gt;\/package.json/);
  assert.doesNotMatch(card, /data-update-package/);
});

test('取得失敗時に未確認の件数をゼロと表示せず前回値では更新できない', () => {
  const entry = {
    ...packages[0],
    latestVersion: '',
    previousVersion: '1.0.0',
    registryError: 'timeout',
    auditStatus: 'unknown'
  };
  const ui = dashboard({ dependencies: [entry], isLoading: false });
  assert.doesNotMatch(ui.renderOverview(), /<strong>0<\/strong>/);
  assert.match(ui.renderOverview(), /1 unchecked/);
  const card = ui.renderPackageCard(entry);
  assert.match(card, /1.0.0 \(previous\)/);
  assert.doesNotMatch(card, /data-update-package/);
});
