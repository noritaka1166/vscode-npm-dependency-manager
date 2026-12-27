import type { RegistryVersions, UpdateCache } from './types';

interface UpdateHost {
  getContext(name: string, path: string, cache?: UpdateCache): Promise<UpdateContext>;
  getRegistry(name: string): Promise<RegistryVersions>;
  refresh(): Promise<void>;
}

import type * as api from 'vscode';
import { t } from './l10n';
import type { Dependency, UpdateContext, UpdateResult, UpdateSnapshot } from './types';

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
      if (error) reject(error);
      else resolve(exitCode);
    };
    const disposable = { dispose: () => finish(null, undefined) };
    const matches = (event: api.TaskEndEvent) =>
      event.execution.task.definition.updateId === task.definition.updateId;
    pending.add(disposable);
    listeners.push(
      vscode.tasks.onDidEndTaskProcess((event) => {
        if (matches(event)) finish(null, event.exitCode);
      })
    );
    listeners.push(
      vscode.tasks.onDidEndTask((event) => {
        // A task that could not start a process has no process-end event.
        if (matches(event)) finish(null, undefined);
      })
    );
    try {
      Promise.resolve(vscode.tasks.executeTask(task)).catch((error) => finish(error));
    } catch (error) {
      finish(error);
    }
  });
}

class DependencyUpdater {
  busy: boolean;
  disposed: boolean;
  host: UpdateHost;
  onChange: () => void;
  pending: Set<api.Disposable>;
  results: Map<string, UpdateResult>;
  vscode: typeof api;
  constructor(vscode: typeof api, host: UpdateHost, onChange: () => void) {
    this.vscode = vscode;
    this.host = host;
    this.onChange = onChange;
    this.busy = false;
    this.results = new Map();
    this.pending = new Set();
    this.disposed = false;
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

  async runBatch(
    entries: (Dependency & { packageJsonPath: string })[],
    operation: 'update' | 'uninstall' = 'update'
  ) {
    const uninstall = operation === 'uninstall';
    const { vscode } = this;
    if (this.busy || this.disposed || !entries.length) return;
    this.busy = true;
    this.publish();
    let started = false;
    let completed = 0;
    try {
      if (!vscode.workspace.isTrusted)
        throw new Error(t('Trust this workspace before running dependency updates.'));
      const changed = () =>
        new Error(
          uninstall
            ? t('The dependency or project changed. Select the packages again.')
            : t('package.json or the package manager changed. Choose the update target again.')
        );
      type Group = {
        context: UpdateContext;
        items: { context: UpdateContext; specifier: string; line: string }[];
      };
      const groups = new Map<string, Group>();
      const seen = new Set();
      const cache = new Map();
      for (const entry of entries) {
        const { name, packageJsonPath, type, latestVersion } = entry;
        const id = JSON.stringify([packageJsonPath, name]);
        if (seen.has(id) || !isPackageName(name)) throw changed();
        seen.add(id);
        const context = await this.host.getContext(name, packageJsonPath, cache);
        if (
          context.type !== type ||
          context.range !== entry.currentVersion ||
          (!uninstall && context.resolvedVersion !== entry.resolvedVersion)
        )
          throw changed();
        const key = JSON.stringify([packageJsonPath, uninstall ? null : type]);
        const group: Group = groups.get(key) ?? { context, items: [] };
        groups.set(key, group);
        if (uninstall) {
          group.items.push({ context, specifier: name, line: name });
          continue;
        }
        if (!latestVersion || !canBatchUpdate(entry)) throw changed();
        const registry = await this.host.getRegistry(name);
        const manifest = registry.versions?.[latestVersion];
        if (registry.latestVersion !== latestVersion || !manifest) throw changed();
        const warnings = [
          manifest.engines?.node ? t('Required Node.js: {0}', manifest.engines.node) : '',
          manifest.deprecated ? t('Deprecated: {0}', manifest.deprecated) : ''
        ].filter(Boolean);
        const from = context.resolvedVersion || context.range;
        const major = semver.major(latestVersion) > semver.major(from) ? t('Major update') : '';
        group.items.push({
          context,
          specifier: `${name}@${latestVersion}`,
          line: [`${name}: ${from} → ${latestVersion}`, major, ...warnings]
            .filter(Boolean)
            .join(' · ')
        });
      }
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
          ? t('Uninstall {0} packages?', entries.length)
          : t('Update {0} dependencies to latest?', entries.length),
        { modal: true, detail },
        action
      );
      if (choice !== action) return;
      const modified = new Set();
      for (const { context, items } of groups.values()) {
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
            throw changed();
        }
        if (this.disposed) return;
        if (!vscode.workspace.isTrusted)
          throw new Error(t('Trust this workspace before running dependency updates.'));
        started = true;
        const code = await this.launch(
          context,
          items.map((item) => item.specifier),
          operation
        );
        if (code !== 0)
          throw new Error(
            t(
              'Stopped at {0} ({1}). Check the task terminal.',
              context.packageJsonPath,
              context.type
            )
          );
        modified.add(context.packageJsonPath);
        completed += items.length;
      }
      if (!this.disposed)
        vscode.window.showInformationMessage(
          uninstall
            ? t('Uninstalled {0} packages.', completed)
            : t('Update commands succeeded for {0} dependencies.', completed)
        );
    } catch (error) {
      if (!this.disposed)
        vscode.window.showErrorMessage(
          uninstall
            ? t(
                'Uninstall stopped. Completed {0} of {1}. {2}',
                completed,
                entries.length,
                error instanceof Error ? error.message : String(error)
              )
            : t(
                'Batch update stopped. Completed {0} of {1}. {2}',
                completed,
                entries.length,
                error instanceof Error ? error.message : String(error)
              )
        );
    } finally {
      if (started && !this.disposed) {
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
      this.busy = false;
      this.publish();
    }
  }

  async launch(
    context: UpdateContext,
    specifiers: string[],
    operation: 'update' | 'uninstall' = 'update'
  ) {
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
    result.exitCode = exitCode;
    result.status =
      launchError || (exitCode !== undefined && exitCode !== 0)
        ? 'failed'
        : exitCode === 0
          ? 'succeeded'
          : 'unknown';
    result.message = launchError
      ? t('Could not start update: {0}', launchError)
      : exitCode === 0
        ? t('Update command succeeded.')
        : exitCode === undefined
          ? t('Update ended without an exit code. It may have been cancelled or could not start.')
          : t('Update failed (exit code {0}). See the task terminal for details.', exitCode);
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
