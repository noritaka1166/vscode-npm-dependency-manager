interface UpdateHost {
  getContext(name: string, path: string, cache?: UpdateCache): Promise<UpdateContext>;
  getRegistry(name: string): Promise<RegistryVersions>;
  refresh(): Promise<void>;
}

import type * as api from 'vscode';
import { t } from './l10n';
import type {
  Dependency,
  RegistryVersions,
  UpdateCache,
  UpdateContext,
  UpdateResult,
  UpdateSnapshot
} from './types';

import path = require('node:path');

import { randomUUID } from 'node:crypto';

import semver = require('semver');

import { createPackageInstallArguments, createPackageInstallCommand } from './package-manager';

function getUpdateTargets(registry: RegistryVersions, range: string) {
  const versions = Object.keys(registry.versions || {})
    .filter((version) => semver.valid(version))
    .sort(semver.rcompare);
  return {
    versions,
    wanted: semver.validRange(range) ? semver.maxSatisfying(versions, range) : null,
    latest: versions.includes(registry.latestVersion) ? registry.latestVersion : null
  };
}

function isPackageName(name: string) {
  return /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i.test(name);
}

function isRegistryDependency(name: string, range: string) {
  return isPackageName(name) && typeof range === 'string' && Boolean(semver.validRange(range));
}

function canBatchUpdate(entry: Dependency) {
  const current = entry.resolvedVersion || entry.currentVersion;
  return (
    isRegistryDependency(entry.name, entry.currentVersion) &&
    Boolean(semver.valid(current)) &&
    entry.latestVersion !== undefined &&
    Boolean(semver.valid(entry.latestVersion)) &&
    semver.gt(entry.latestVersion, current)
  );
}

function snapshot(context: UpdateContext): UpdateSnapshot {
  return { range: context.range, resolvedVersion: context.resolvedVersion || '' };
}

function describeSnapshot(value?: UpdateSnapshot) {
  if (!value) return t('unavailable');
  return value.resolvedVersion
    ? `${value.resolvedVersion} (package.json: ${value.range})`
    : `package.json: ${value.range} (${t('resolved version unavailable')})`;
}

function taskError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  if (reason && typeof reason === 'object') {
    const message = 'message' in reason && typeof reason.message === 'string' ? reason.message : '';
    return new Error(message || t('Unknown'), { cause: reason });
  }
  return new Error(String(reason));
}

// Register before executeTask: a short-lived process can finish before its promise resolves.
function executeUpdateTask(
  vscode: typeof api,
  task: api.Task,
  pending = new Set<api.Disposable>()
) {
  return new Promise<number | undefined>((resolve, reject) => {
    const listeners: api.Disposable[] = [];
    let settled = false;
    const finish = (error: unknown, exitCode?: number) => {
      if (settled) return;
      settled = true;
      for (const listener of listeners) listener.dispose();
      pending.delete(disposable);
      if (error) reject(taskError(error));
      else resolve(exitCode);
    };
    const disposable = { dispose: () => finish(null) };
    const matches = (event: api.TaskEndEvent) =>
      event.execution.task.definition.updateId === task.definition.updateId;
    pending.add(disposable);
    listeners.push(
      vscode.tasks.onDidEndTaskProcess((event) => {
        if (matches(event)) finish(null, event.exitCode);
      }),
      vscode.tasks.onDidEndTask((event) => {
        // A task that could not start a process has no process-end event.
        if (matches(event)) finish(null);
      })
    );
    try {
      Promise.resolve(vscode.tasks.executeTask(task)).catch((error) => finish(error));
    } catch (error) {
      finish(error);
    }
  });
}

type BatchEntry = Dependency & { packageJsonPath: string };
type Operation = 'update' | 'uninstall';
type Group = {
  context: UpdateContext;
  items: { context: UpdateContext; specifier: string; line: string }[];
};

function batchChanged(uninstall: boolean) {
  return new Error(
    uninstall
      ? t('The dependency or project changed. Select the packages again.')
      : t('package.json or the package manager changed. Choose the update target again.')
  );
}

function setOutcome(result: UpdateResult, exitCode: number | undefined, launchError?: string) {
  result.exitCode = exitCode;
  if (launchError) {
    result.status = 'failed';
    result.message = t('Could not start update: {0}', launchError);
  } else if (exitCode === 0) {
    result.status = 'succeeded';
    result.message = t('Update command succeeded.');
  } else if (exitCode === undefined) {
    result.status = 'unknown';
    result.message = t(
      'Update ended without an exit code. It may have been cancelled or could not start.'
    );
  } else {
    result.status = 'failed';
    result.message = t(
      'Update failed (exit code {0}). See the task terminal for details.',
      exitCode
    );
  }
}

class DependencyUpdater {
  busy = false;
  disposed = false;
  host: UpdateHost;
  onChange: () => void;
  pending: Set<api.Disposable>;
  results: Map<string, UpdateResult>;
  vscode: typeof api;
  constructor(vscode: typeof api, host: UpdateHost, onChange: () => void) {
    this.vscode = vscode;
    this.host = host;
    this.onChange = onChange;
    this.results = new Map();
    this.pending = new Set();
  }

  dispose() {
    this.disposed = true;
    for (const disposable of this.pending) disposable.dispose();
  }

  getState(packageJsonPath?: string) {
    return { updateBusy: this.busy, updateResult: this.results.get(packageJsonPath || '') || null };
  }

  publish(result?: UpdateResult) {
    if (this.disposed) return;
    if (result) this.results.set(result.packageJsonPath, result);
    this.onChange();
  }

  async chooseVersion(context: UpdateContext, registry: RegistryVersions) {
    const { vscode } = this;
    const targets = getUpdateTargets(registry, context.range);
    const choices: (api.QuickPickItem & { version?: string; custom?: boolean })[] = [];
    if (targets.wanted)
      choices.push({
        label: t('Latest within declared range'),
        description: targets.wanted,
        detail: t('Satisfies {0}; compatibility is not guaranteed.', context.range),
        version: targets.wanted
      });
    if (targets.latest)
      choices.push({
        label: t('Latest release'),
        description: targets.latest,
        detail: t('Uses the registry latest tag; may cross major versions.'),
        version: targets.latest
      });
    if (!targets.versions.length)
      throw new Error(t('No published versions are available for {0}.', context.name));
    choices.push({
      label: t('Choose a specific version…'),
      detail: t('Search all published versions, including prereleases.'),
      custom: true
    });
    const choice = await vscode.window.showQuickPick(choices, {
      title: t('Update {0}', context.name),
      placeHolder: t('Current: {0}', describeSnapshot(snapshot(context))),
      ignoreFocusOut: true
    });
    if (!choice) return undefined;
    let version = choice.version;
    if (choice.custom) {
      const selected = await vscode.window.showQuickPick(
        targets.versions.map((value) => ({
          label: value,
          description: semver.prerelease(value) ? t('Prerelease') : '',
          version: value
        })),
        {
          title: t('Choose a version of {0}', context.name),
          placeHolder: t('Type a version to filter'),
          ignoreFocusOut: true
        }
      );
      version = selected?.version;
    }
    if (!version) return undefined;
    if (!targets.versions.includes(version))
      throw new Error(t('Select a published package version.'));
    return version;
  }

  async run(name: string, packageJsonPath: string) {
    const { vscode } = this;
    if (this.busy) {
      vscode.window.showInformationMessage(t('A dependency update is already in progress.'));
      return;
    }
    this.busy = true;
    this.publish();
    try {
      if (!vscode.workspace.isTrusted)
        throw new Error(t('Trust this workspace before running dependency updates.'));
      const context = await this.host.getContext(name, packageJsonPath);
      if (!isRegistryDependency(name, context.range)) {
        throw new Error(
          t(
            'Version selection supports registry dependencies with a semantic version range. File, Git, workspace and alias dependencies are not supported.'
          )
        );
      }
      const registry = await this.host.getRegistry(name);
      const version = await this.chooseVersion(context, registry);
      if (!version || this.disposed) return;
      const specifier = `${name}@${version}`;
      const command = createPackageInstallCommand(context.packageManager, specifier, context.type);
      const manifest = registry.versions[version];
      const detail = [
        t('Project: {0}', packageJsonPath),
        t('Before: {0}', describeSnapshot(snapshot(context))),
        t('Target: {0}', version),
        manifest.engines?.node ? t('Required Node.js: {0}', manifest.engines.node) : '',
        manifest.deprecated ? t('Deprecated: {0}', manifest.deprecated) : ''
      ]
        .filter(Boolean)
        .join('\n');
      const selection = await vscode.window.showWarningMessage(
        t('Run {0}?', command),
        { modal: true, detail },
        t('Run command'),
        t('Copy command')
      );
      if (selection === t('Copy command')) {
        await vscode.env.clipboard.writeText(command);
        vscode.window.showInformationMessage(t('Copied: {0}', command));
        return;
      }
      if (selection !== t('Run command') || this.disposed) return;
      // Re-read the original project even if the dashboard selection changed during the picker.
      const before = await this.host.getContext(name, packageJsonPath);
      if (
        before.manifestSignature !== context.manifestSignature ||
        before.packageManager.id !== context.packageManager.id ||
        before.packageManager.version !== context.packageManager.version
      ) {
        throw new Error(
          t('package.json or the package manager changed. Choose the update target again.')
        );
      }
      const result: UpdateResult = {
        name,
        packageJsonPath,
        targetVersion: version,
        before: snapshot(before),
        status: 'running',
        message: t('Updating dependency…')
      };
      this.publish(result);
      await this.execute(context, specifier, result);
    } catch (error) {
      if (!this.disposed)
        vscode.window.showErrorMessage(
          t('Dependency update: {0}', error instanceof Error ? error.message : String(error))
        );
    } finally {
      this.busy = false;
      this.publish();
    }
  }

  private async updateItem(entry: BatchEntry, context: UpdateContext) {
    const { name, latestVersion } = entry;
    if (!latestVersion || !canBatchUpdate(entry)) throw batchChanged(false);
    const registry = await this.host.getRegistry(name);
    const manifest = registry.versions?.[latestVersion];
    if (registry.latestVersion !== latestVersion || !manifest) throw batchChanged(false);
    const warnings = [
      manifest.engines?.node ? t('Required Node.js: {0}', manifest.engines.node) : '',
      manifest.deprecated ? t('Deprecated: {0}', manifest.deprecated) : ''
    ].filter(Boolean);
    const from = context.resolvedVersion || context.range;
    const major = semver.major(latestVersion) > semver.major(from) ? t('Major update') : '';
    return {
      context,
      specifier: `${name}@${latestVersion}`,
      line: [`${name}: ${from} → ${latestVersion}`, major, ...warnings].filter(Boolean).join(' · ')
    };
  }

  private async prepareBatch(entries: BatchEntry[], uninstall: boolean) {
    const groups = new Map<string, Group>();
    const seen = new Set();
    const cache = new Map();
    for (const entry of entries) {
      const { name, packageJsonPath, type } = entry;
      const id = JSON.stringify([packageJsonPath, name]);
      if (seen.has(id) || !isPackageName(name)) throw batchChanged(uninstall);
      seen.add(id);
      const context = await this.host.getContext(name, packageJsonPath, cache);
      if (
        context.type !== type ||
        context.range !== entry.currentVersion ||
        (!uninstall && context.resolvedVersion !== entry.resolvedVersion)
      )
        throw batchChanged(uninstall);
      const key = JSON.stringify([packageJsonPath, uninstall ? null : type]);
      const group: Group = groups.get(key) ?? { context, items: [] };
      groups.set(key, group);

      group.items.push(
        uninstall ? { context, specifier: name, line: name } : await this.updateItem(entry, context)
      );
    }
    return groups;
  }

  private async confirmBatch(groups: Map<string, Group>, count: number, uninstall: boolean) {
    const { vscode } = this;
    const detail = Array.from(groups.values(), ({ context, items }) =>
      [
        t('Project: {0}', context.packageJsonPath),
        uninstall ? context.packageManager.id : `${context.packageManager.id} · ${context.type}`,
        ...items.map((item) => item.line)
      ].join('\n')
    ).join('\n\n');
    if (this.disposed) return;
    const action = uninstall ? t('Uninstall') : t('Run updates');
    const choice = await vscode.window.showWarningMessage(
      uninstall
        ? t('Uninstall {0} packages?', count)
        : t('Update {0} dependencies to latest?', count),
      { modal: true, detail },
      action
    );

    return choice === action;
  }

  private async validateGroup(items: Group['items'], modified: Set<string>, uninstall: boolean) {
    const fresh = new Map();
    for (const item of items) {
      const before = item.context;
      const now = await this.host.getContext(before.name, before.packageJsonPath, fresh);
      if (
        (!modified.has(before.packageJsonPath) &&
          now.manifestSignature !== before.manifestSignature) ||
        now.range !== before.range ||
        now.type !== before.type ||
        now.resolvedVersion !== before.resolvedVersion ||
        now.packageManager.id !== before.packageManager.id ||
        now.packageManager.version !== before.packageManager.version
      )
        throw batchChanged(uninstall);
    }
  }

  private async executeBatch(
    groups: Map<string, Group>,
    operation: Operation,
    progress: { started: boolean; completed: number }
  ) {
    const { vscode } = this;
    const uninstall = operation === 'uninstall';
    const modified = new Set<string>();
    for (const { context, items } of groups.values()) {
      await this.validateGroup(items, modified, uninstall);
      if (this.disposed) return;
      if (!vscode.workspace.isTrusted)
        throw new Error(t('Trust this workspace before running dependency updates.'));
      progress.started = true;
      const code = await this.launch(
        context,
        items.map((item) => item.specifier),
        operation
      );
      if (code !== 0)
        throw new Error(
          t('Stopped at {0} ({1}). Check the task terminal.', context.packageJsonPath, context.type)
        );
      modified.add(context.packageJsonPath);
      progress.completed += items.length;
    }
    if (!this.disposed)
      vscode.window.showInformationMessage(
        uninstall
          ? t('Uninstalled {0} packages.', progress.completed)
          : t('Update commands succeeded for {0} dependencies.', progress.completed)
      );
  }

  private async refreshBatch() {
    const { vscode } = this;
    try {
      await this.host.refresh();
    } catch (error) {
      vscode.window.showWarningMessage(
        t(
          'Dependency information could not be refreshed: {0}',
          error instanceof Error ? error.message : String(error)
        )
      );
    }
  }

  async runBatch(entries: BatchEntry[], operation: Operation = 'update') {
    const uninstall = operation === 'uninstall';
    const { vscode } = this;
    if (this.busy || this.disposed || !entries.length) return;
    this.busy = true;
    this.publish();

    const progress = { started: false, completed: 0 };
    try {
      if (!vscode.workspace.isTrusted)
        throw new Error(t('Trust this workspace before running dependency updates.'));

      const groups = await this.prepareBatch(entries, uninstall);
      if (!(await this.confirmBatch(groups, entries.length, uninstall))) return;
      await this.executeBatch(groups, operation, progress);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const { completed } = progress;
      if (!this.disposed)
        vscode.window.showErrorMessage(
          uninstall
            ? t('Uninstall stopped. Completed {0} of {1}. {2}', completed, entries.length, reason)
            : t(
                'Batch update stopped. Completed {0} of {1}. {2}',
                completed,
                entries.length,
                reason
              )
        );
    } finally {
      if (progress.started && !this.disposed) await this.refreshBatch();
      this.busy = false;
      this.publish();
    }
  }

  async launch(context: UpdateContext, specifiers: string[], operation: Operation = 'update') {
    const { vscode } = this;
    const { id } = context.packageManager;
    const { executable, args } =
      operation === 'uninstall'
        ? { executable: id, args: [id === 'npm' ? 'uninstall' : 'remove', ...specifiers] }
        : createPackageInstallArguments(context.packageManager, specifiers, context.type);
    const task = new vscode.Task(
      { type: 'npm-dependency-manager', updateId: randomUUID() },
      vscode.workspace.getWorkspaceFolder(vscode.Uri.file(context.packageJsonPath)) ||
        vscode.TaskScope.Workspace,
      operation === 'uninstall'
        ? t('Uninstall {0}', specifiers.join(', '))
        : t('Update {0}', specifiers.join(', ')),
      'npm Packages',
      new vscode.ShellExecution(executable, args, { cwd: path.dirname(context.packageJsonPath) }),
      []
    );
    task.presentationOptions = {
      reveal: vscode.TaskRevealKind.Always,
      panel: vscode.TaskPanelKind.Dedicated,
      clear: true
    };
    return executeUpdateTask(vscode, task, this.pending);
  }

  async execute(context: UpdateContext, specifier: string, result: UpdateResult) {
    const { vscode } = this;
    let exitCode: number | undefined;
    let launchError: string | undefined;
    try {
      exitCode = await this.launch(context, [specifier]);
    } catch (error) {
      launchError = error instanceof Error ? error.message : String(error);
    }
    if (this.disposed) return;
    setOutcome(result, exitCode, launchError);
    try {
      result.after = snapshot(await this.host.getContext(result.name, result.packageJsonPath));
    } catch (error) {
      result.readError = t(
        'Could not read updated files: {0}',
        error instanceof Error ? error.message : String(error)
      );
    }
    this.publish({ ...result, refreshing: true });
    try {
      await this.host.refresh();
    } catch (error) {
      result.refreshError = t(
        'Dependency information could not be refreshed: {0}',
        error instanceof Error ? error.message : String(error)
      );
    }
    if (this.disposed) return;
    this.publish(result);
    const message = `${result.name}: ${result.message} ${describeSnapshot(result.before)} → ${describeSnapshot(result.after)}`;
    if (result.status === 'failed') vscode.window.showErrorMessage(message);
    else if (result.status === 'unknown' || result.readError || result.refreshError)
      vscode.window.showWarningMessage(message);
    else vscode.window.showInformationMessage(message);
  }
}

export { canBatchUpdate, DependencyUpdater, executeUpdateTask, getUpdateTargets };
