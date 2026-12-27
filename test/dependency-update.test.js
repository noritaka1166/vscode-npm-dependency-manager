const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DependencyUpdater,
  executeUpdateTask,
  getUpdateTargets
} = require('../out/lib/dependency-update');

const registry = {
  latestVersion: '2.0.0',
  versions: Object.fromEntries(
    ['1.0.0', '1.0.5', '1.1.0', '2.0.0', '3.0.0-beta.1'].map((version) => [version, {}])
  )
};

function eventSource() {
  const listeners = new Set();
  return {
    event(listener) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    fire(value) {
      for (const listener of [...listeners]) listener(value);
    },
    get size() {
      return listeners.size;
    }
  };
}

function harness(options = {}) {
  const processEnd = eventSource();
  const taskEnd = eventSource();
  const calls = { tasks: [], contexts: [], refresh: 0, notices: [], picks: [], states: [] };
  let installed = false;
  const context = {
    name: 'example',
    packageJsonPath: '/project/package.json',
    type: 'devDependencies',
    range: '^1.0.0',
    resolvedVersion: '1.0.0',
    manifestSignature: 'before',
    packageManager: { id: 'npm', label: 'npm' },
    ...options.context
  };
  const vscode = {
    workspace: { isTrusted: true, getWorkspaceFolder: () => ({ uri: '/project' }) },
    Uri: { file: (fsPath) => ({ fsPath }) },
    TaskScope: { Workspace: 1 },
    TaskRevealKind: { Always: 1 },
    TaskPanelKind: { Dedicated: 2 },
    Task: class {
      constructor(definition, scope, name, source, execution) {
        Object.assign(this, { definition, scope, name, source, execution });
      }
    },
    ShellExecution: class {
      constructor(command, args, settings) {
        Object.assign(this, { command, args, settings });
      }
    },
    env: {
      clipboard: {
        async writeText(text) {
          calls.copied = text;
        }
      }
    },
    window: {
      async showQuickPick(items) {
        calls.picks.push(items);
        return options.pick ? options.pick(items, calls.picks.length) : items[0];
      },
      async showWarningMessage(message, _config, ...actions) {
        calls.notices.push({ kind: 'warning', message, detail: _config?.detail });
        return actions.length ? (options.confirm?.() ?? 'Run command') : undefined;
      },
      showInformationMessage: (message) => calls.notices.push({ kind: 'info', message }),
      showErrorMessage: (message) => calls.notices.push({ kind: 'error', message })
    },
    tasks: {
      onDidEndTaskProcess: processEnd.event,
      onDidEndTask: taskEnd.event,
      async executeTask(task) {
        calls.tasks.push(task);
        if (options.launchError) throw new Error('executable unavailable');
        if (options.onExecute) return options.onExecute(task, processEnd, taskEnd);
        const execution = { task };
        const exitCode = Object.hasOwn(options, 'exitCode') ? options.exitCode : 0;
        installed = exitCode === 0;
        // Intentionally emit before executeTask resolves to test the fast-process race.
        processEnd.fire({ execution, exitCode });
        taskEnd.fire({ execution });
        return execution;
      }
    }
  };
  const host = {
    async getContext(_name, packageJsonPath) {
      calls.contexts.push(packageJsonPath);
      if (options.readError && calls.contexts.length > 2) throw new Error('file unreadable');
      return {
        ...context,
        ...(installed ? { range: '^1.1.0', resolvedVersion: options.noLock ? '' : '1.1.0' } : {})
      };
    },
    async getRegistry() {
      return registry;
    },
    async refresh() {
      calls.refresh++;
      if (options.refreshError) throw new Error('network unavailable');
    }
  };
  const updater = new DependencyUpdater(vscode, host, () =>
    calls.states.push(structuredClone(updater.getState(context.packageJsonPath)))
  );
  return { updater, calls, context, vscode, host, processEnd, taskEnd };
}

test('指定範囲内の最新版をSemVerで判定し、latestタグとプレリリースを区別する', () => {
  assert.equal(getUpdateTargets(registry, '^1.0.0').wanted, '1.1.0');
  assert.equal(getUpdateTargets(registry, '~1.0.0').wanted, '1.0.5');
  assert.equal(getUpdateTargets(registry, '1.0.0').wanted, '1.0.0');
  assert.equal(getUpdateTargets(registry, '>=1 <2 || >=3').wanted, '1.1.0');
  assert.equal(getUpdateTargets(registry, '^3.0.0-beta.1').wanted, '3.0.0-beta.1');
  assert.equal(getUpdateTargets(registry, '^9').wanted, null);
  assert.equal(getUpdateTargets(registry, 'workspace:*').wanted, null);
  assert.equal(getUpdateTargets(registry, '*').latest, '2.0.0');
  assert.equal(getUpdateTargets(registry, '*').versions[0], '3.0.0-beta.1');
});

test('成功後に元のファイルを再読込し、再取得と更新結果の表示を行う', async () => {
  const h = harness();
  await h.updater.run('example', '/project/package.json');
  const result = h.updater.getState('/project/package.json').updateResult;
  assert.equal(result.status, 'succeeded');
  assert.equal(result.targetVersion, '1.1.0');
  assert.equal(result.before.resolvedVersion, '1.0.0');
  assert.equal(result.after.resolvedVersion, '1.1.0');
  assert.equal(h.calls.refresh, 1);
  assert.deepEqual(h.calls.contexts, Array(3).fill('/project/package.json'));
  assert.deepEqual(h.calls.tasks[0].execution.args, ['install', 'example@1.1.0', '--save-dev']);
  assert.equal(h.calls.tasks[0].execution.settings.cwd, '/project');
  assert.equal(h.updater.busy, false);
  assert.equal(h.processEnd.size + h.taskEnd.size, 0);
  assert(h.calls.states.some((state) => state.updateResult?.status === 'running'));
  assert(h.calls.states.some((state) => state.updateResult?.refreshing));
});

test('特定バージョンはプレリリースや旧版も選べる', async () => {
  const h = harness({
    pick: (items, index) =>
      index === 1
        ? items.find((item) => item.custom)
        : items.find((item) => item.version === '3.0.0-beta.1')
  });
  await h.updater.run('example', '/project/package.json');
  assert.equal(h.calls.tasks[0].execution.args[1], 'example@3.0.0-beta.1');
});

test('latestを選ぶと範囲内最新版とは別の更新先になる', async () => {
  const h = harness({ pick: (items) => items.find((item) => item.label === 'Latest release') });
  await h.updater.run('example', '/project/package.json');
  assert.equal(h.calls.tasks[0].execution.args[1], 'example@2.0.0');
});

test('更新失敗でもファイルと依存情報を再取得し、成功と表示しない', async () => {
  const h = harness({ exitCode: 1 });
  await h.updater.run('example', '/project/package.json');
  const result = h.updater.getState('/project/package.json').updateResult;
  assert.equal(result.status, 'failed');
  assert.equal(result.after.resolvedVersion, '1.0.0');
  assert.equal(h.calls.refresh, 1);
  assert.equal(h.calls.notices.at(-1).kind, 'error');
});

test('終了コード不明とタスク起動失敗を成功扱いしない', async () => {
  for (const options of [{ exitCode: undefined }, { launchError: true }]) {
    const h = harness(options);
    await h.updater.run('example', '/project/package.json');
    assert.equal(
      h.updater.getState('/project/package.json').updateResult.status,
      options.launchError ? 'failed' : 'unknown'
    );
    assert.equal(h.calls.refresh, 1);
    assert.equal(h.processEnd.size + h.taskEnd.size, 0);
  }
});

test('再取得やファイル読込に失敗しても、コマンドの成功とは分けて記録する', async () => {
  const h = harness({ refreshError: true, readError: true });
  await h.updater.run('example', '/project/package.json');
  const result = h.updater.getState('/project/package.json').updateResult;
  assert.equal(result.status, 'succeeded');
  assert.match(result.refreshError, /network unavailable/);
  assert.match(result.readError, /file unreadable/);
  assert.equal(h.calls.notices.at(-1).kind, 'warning');
});

test('lockfileがない結果に選択バージョンを代入しない', async () => {
  const h = harness({ noLock: true, context: { resolvedVersion: '' } });
  await h.updater.run('example', '/project/package.json');
  const result = h.updater.getState('/project/package.json').updateResult;
  assert.equal(result.after.resolvedVersion, '');
  assert.equal(result.after.range, '^1.1.0');
  assert.match(h.calls.notices.at(-1).message, /resolved version unavailable/);
});

test('選択キャンセルとコマンドコピーでは更新も再取得も行わない', async () => {
  for (const options of [
    { pick: () => undefined },
    { confirm: () => 'Copy command' },
    { confirm: () => 'Cancel' }
  ]) {
    const h = harness(options);
    await h.updater.run('example', '/project/package.json');
    assert.equal(h.calls.tasks.length, 0);
    assert.equal(h.calls.refresh, 0);
    assert.equal(h.updater.busy, false);
    if (options.confirm?.() === 'Copy command')
      assert.equal(h.calls.copied, "npm install 'example@1.1.0' --save-dev");
  }
});

test('選択中にpackage.jsonが変更されたら実行しない', async () => {
  const h = harness({
    confirm: () => {
      h.context.manifestSignature = 'changed';
      return 'Run command';
    }
  });
  await h.updater.run('example', '/project/package.json');
  assert.equal(h.calls.tasks.length, 0);
  assert.match(h.calls.notices.at(-1).message, /changed/);
});

test('未信頼ワークスペースと非対応の依存指定を実行しない', async () => {
  for (const range of [
    'file:../local',
    'workspace:*',
    'npm:other@^1',
    'git+https://example.com/repo'
  ]) {
    const h = harness({ context: { range } });
    await h.updater.run('example', '/project/package.json');
    assert.equal(h.calls.tasks.length, 0);
    assert.equal(h.calls.picks.length, 0);
  }
  const h = harness();
  h.vscode.workspace.isTrusted = false;
  await h.updater.run('example', '/project/package.json');
  assert.equal(h.calls.tasks.length, 0);
  assert.equal(h.calls.contexts.length, 0);
});

test('別タスクの終了を無視し、プロセスを起動できず終わった場合も待機を解除する', async () => {
  const h = harness({
    onExecute: async (task, processEnd, taskEnd) => {
      processEnd.fire({ execution: { task: { definition: { updateId: 'other' } } }, exitCode: 0 });
      taskEnd.fire({ execution: { task } });
      return { task };
    }
  });
  const result = await executeUpdateTask(h.vscode, { definition: { updateId: 'test' } });
  assert.equal(result, undefined);
  assert.equal(h.processEnd.size + h.taskEnd.size, 0);
});

test('二重起動を防ぎ、他プロジェクトに結果を混ぜない', async () => {
  let execution;
  const h = harness({
    onExecute: async (task) => {
      execution = { task };
      return execution;
    }
  });
  const first = h.updater.run('example', '/project/package.json');
  await new Promise((resolve) => setImmediate(resolve));
  await h.updater.run('example', '/other/package.json');
  assert.equal(h.calls.tasks.length, 1);
  assert.equal(h.updater.getState('/other/package.json').updateResult, null);
  h.processEnd.fire({ execution, exitCode: 0 });
  await first;
  assert.equal(h.updater.busy, false);
});

test('拡張機能の終了時はイベント購読を破棄し結果通知を止める', async () => {
  const h = harness({ onExecute: async (task) => ({ task }) });
  const run = h.updater.run('example', '/project/package.json');
  await new Promise((resolve) => setImmediate(resolve));
  h.updater.dispose();
  await run;
  assert.equal(h.processEnd.size + h.taskEnd.size, 0);
  assert.equal(h.calls.refresh, 0);
});

test('日本語のコピー選択では更新タスクを起動しない', async (ctx) => {
  const { configureL10n } = require('../out/lib/l10n');
  const ja = require('../l10n/bundle.l10n.ja.json');
  configureL10n({ t: (key) => ja[key] ?? key });
  ctx.after(() => configureL10n(undefined));
  const h = harness({ confirm: () => 'コマンドをコピー' });
  await h.updater.run('example', '/project/package.json');
  assert.match(h.calls.copied, /npm install/);
  assert.equal(h.calls.tasks.length, 0);
  assert.equal(h.calls.picks[0][0].label, '指定範囲内の最新版');
});

function batchHarness(options = {}) {
  const h = harness({ confirm: () => 'Run updates', ...options });
  const rows = [
    ['a', 'one', 'dependencies'],
    ['a', 'two', 'dependencies'],
    ['a', 'three', 'devDependencies'],
    ['b', 'one', 'dependencies']
  ].map(([folder, name, type]) => ({
    name,
    type,
    packageJsonPath: `/${folder}/package.json`,
    currentVersion: '^1.0.0',
    resolvedVersion: '1.0.0',
    latestVersion: '2.0.0'
  }));
  h.host.getContext = async (name, packageJsonPath) => {
    const row = rows.find((item) => item.name === name && item.packageJsonPath === packageJsonPath);
    return { ...h.context, name, packageJsonPath, type: row.type };
  };
  return { ...h, rows };
}

test('一括更新はプロジェクトと種類ごとにまとめ、確認と再読み込みは1回だけ行う', async () => {
  const { updater, rows, calls } = batchHarness();
  await updater.runBatch(rows);
  assert.deepEqual(
    calls.tasks.map((task) => task.execution.args),
    [
      ['install', 'one@2.0.0', 'two@2.0.0', '--save'],
      ['install', 'three@2.0.0', '--save-dev'],
      ['install', 'one@2.0.0', '--save']
    ]
  );
  assert.equal(calls.tasks[2].execution.settings.cwd, '/b');
  assert.equal(calls.refresh, 1);
  assert.equal(calls.notices.filter((n) => n.kind === 'warning').length, 1);
  assert.match(calls.notices[0].detail, /Major update/);
  assert.match(calls.notices[0].detail, /\/b\/package.json/);
  assert(calls.notices[0].detail.includes('\n'));
  assert(!updater.busy);
});

test('一括更新で失敗または中止したら後続グループを実行しない', async () => {
  for (const exitCode of [1, undefined]) {
    const { updater, rows, calls } = batchHarness({ exitCode });
    await updater.runBatch(rows);
    assert.equal(calls.tasks.length, 1);
    assert.equal(calls.refresh, 1);
    assert.equal(calls.notices.at(-1).kind, 'error');
  }
});

test('一括更新で確認をキャンセル、未信頼、重複、対象変更の場合は実行しない', async () => {
  for (const scenario of ['cancel', 'untrusted', 'duplicate', 'stale', 'workspace', 'downgrade']) {
    const { updater, rows, calls, vscode, context } = batchHarness({
      confirm: () => {
        if (scenario === 'stale') context.manifestSignature = 'changed';
        return scenario === 'cancel' ? 'Cancel' : 'Run updates';
      }
    });
    if (scenario === 'untrusted') vscode.workspace.isTrusted = false;
    if (scenario === 'duplicate') rows.push(rows[0]);
    if (scenario === 'workspace') rows[0].currentVersion = 'workspace:*';
    if (scenario === 'downgrade') rows[0].resolvedVersion = '3.0.0';
    await updater.runBatch(rows);
    assert.equal(calls.tasks.length, 0, scenario);
    assert.equal(calls.refresh, 0);
  }
});

test('アンインストールは更新の有無を問わずプロジェクト単位でまとめる', async () => {
  for (const id of ['npm', 'pnpm', 'yarn', 'bun']) {
    const { updater, rows, calls, host } = batchHarness({
      confirm: () => 'Uninstall',
      context: { packageManager: { id } }
    });
    host.getRegistry = () => assert.fail('不要なレジストリ照会');
    rows[0].latestVersion = undefined;
    rows[1].name = '@scope/two';
    await updater.runBatch(rows, 'uninstall');
    const command = id === 'npm' ? 'uninstall' : 'remove';
    assert.deepEqual(
      calls.tasks.map(({ execution: e }) => [e.command, e.settings.cwd, ...e.args]),
      [
        [id, '/a', command, 'one', '@scope/two', 'three'],
        [id, '/b', command, 'one']
      ]
    );
    assert.match(calls.notices[0].detail, /@scope\/two/);
    assert.equal(calls.refresh, 1);
  }
});

test('アンインストールはキャンセル、未信頼、不正な名前、確認後の変更で実行しない', async () => {
  for (const scenario of ['cancel', 'trust', 'name', 'changed']) {
    const { updater, rows, calls, vscode, context } = batchHarness({
      confirm: () => {
        if (scenario === 'changed') context.manifestSignature = 'changed';
        return scenario === 'cancel' ? 'Cancel' : 'Uninstall';
      }
    });
    if (scenario === 'trust') vscode.workspace.isTrusted = false;
    if (scenario === 'name') rows[0].name = '--global';
    await updater.runBatch([rows[0]], 'uninstall');
    assert.equal(calls.tasks.length, 0);
    assert.equal(calls.refresh, 0);
  }
});

test('削除失敗時も一覧を更新し後続プロジェクトを処理しない', async () => {
  const { updater, rows, calls } = batchHarness({ confirm: () => 'Uninstall', exitCode: 1 });
  await updater.runBatch(rows, 'uninstall');
  assert.equal(calls.tasks.length, 1);
  assert.equal(calls.refresh, 1);
  assert.equal(calls.notices.at(-1).kind, 'error');
});

test('タスク起動時のエラーオブジェクトはメッセージを優先し、欠落時は不明と表示する', async () => {
  for (const [reason, message] of [
    [{ message: 'Task unavailable' }, 'Task unavailable'],
    [{ code: 'ENOENT' }, 'Unknown']
  ]) {
    const { vscode } = harness({ onExecute: () => Promise.reject(reason) });
    await assert.rejects(executeUpdateTask(vscode, { definition: { updateId: 'test' } }), {
      name: 'Error',
      message,
      cause: reason
    });
  }
});
