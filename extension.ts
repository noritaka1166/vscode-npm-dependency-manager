import vscode = require('vscode');
import timers = require('node:timers');
import path = require('node:path');

import { DashboardPanel } from './lib/extension/dashboard-panel';
import { DependenciesTreeProvider } from './lib/extension/dependency-tree';
import { getErrorMessage } from './lib/extension/errors';
import { NpmWorkspaceModel } from './lib/extension/workspace-model';
import { configureL10n, t } from './lib/l10n';
import { isCancellation } from './lib/network';
import { copyPackageInfo, packageCopyItems } from './lib/package-copy';

const VIEW_ID = 'workspaceNpmSidebar.dependenciesView';

function activate(context: vscode.ExtensionContext) {
  configureL10n(vscode.l10n);
  const output = vscode.window.createOutputChannel('npm Packages');
  context.subscriptions.push(output);
  const http = vscode.workspace.getConfiguration('http');
  output.appendLine(
    `http.systemCertificates=${http.get('systemCertificates')} http.systemCertificatesNode=${http.get('systemCertificatesNode')}`
  );
  const model = new NpmWorkspaceModel(context, (line) =>
    output.appendLine(`${new Date().toISOString()} ${line}`)
  );
  const panel = new DashboardPanel(context, model);
  watchProjectFiles(context, model, panel);
  const tree = new DependenciesTreeProvider(model);
  const treeView = vscode.window.createTreeView(VIEW_ID, {
    treeDataProvider: tree,
    canSelectMany: true
  });

  context.subscriptions.push(
    model,
    treeView,
    treeView.onDidChangeVisibility((event) => {
      if (event.visible) {
        panel.show();
      }
    }),
    model.onDidChange((reason) => {
      tree.refresh();
      if (
        reason !== 'search' &&
        reason !== 'detailRefresh' &&
        panel.detailRequest?.network !== model.network
      ) {
        panel.update();
      }
    }),
    vscode.commands.registerCommand('workspaceNpmSidebar.show', () => panel.show()),
    vscode.commands.registerCommand('workspaceNpmSidebar.refresh', async () => {
      await model.refreshFromNetwork();
      panel.show();
    }),
    vscode.commands.registerCommand('workspaceNpmSidebar.exportSbom', async () => {
      await panel.exportSbom();
    }),
    vscode.commands.registerCommand('workspaceNpmSidebar.exportCsv', async () => {
      await panel.exportCsv();
    }),
    vscode.commands.registerCommand('workspaceNpmSidebar.findUnused', () =>
      panel.findUnusedPackages()
    ),
    vscode.commands.registerCommand('workspaceNpmSidebar.uninstall', async (item, selection) => {
      const items = Array.isArray(selection) && selection.includes(item) ? selection : [item];
      if (items.some((node) => node?.contextValue !== 'dependency')) {
        vscode.window.showWarningMessage(t('Select direct dependencies only.'));
        return;
      }
      await panel.updater.runBatch(
        items.map(({ dependency, packageJsonPath }) => ({
          ...dependency,
          packageJsonPath
        })),
        'uninstall'
      );
    }),
    vscode.commands.registerCommand('workspaceNpmSidebar.copyPackageInfo', async (item) => {
      const manager = model.packageManager;
      const dependency = item?.dependency || (await pickPackage(model, t('Copy Package Info')));
      if (dependency)
        await copyPackageInfo(
          vscode,
          packageCopyItems(dependency, dependency.projectManager || manager)
        );
    }),
    vscode.commands.registerCommand('workspaceNpmSidebar.openPackage', async (dependency) => {
      dependency ??= await pickPackage(model, t('Open Package'));
      if (dependency?.name) {
        await panel.showPackage(dependency.name, dependency);
      }
    })
  );

  model.refresh().catch((error) => {
    if (!isCancellation(error)) vscode.window.showErrorMessage(getErrorMessage(error));
  });
}

async function pickPackage(model: NpmWorkspaceModel, title: string) {
  if (!model.allDependencies.length) {
    vscode.window.showInformationMessage(
      model.isLoading
        ? t('Loading packages. Try again shortly.')
        : t('Select a package.json with dependencies first.')
    );
    return;
  }
  const project = model.selectedPackageJson;
  const choice = await vscode.window.showQuickPick(
    model.allDependencies.map((dependency) => ({
      label: dependency.name,
      description: `${dependency.projectLabel || ''} ${dependency.type} · ${dependency.currentVersion}`,
      dependency
    })),
    { title, placeHolder: t('Choose a direct dependency') }
  );
  if (choice && project !== model.selectedPackageJson) {
    vscode.window.showInformationMessage(
      t('The selected project changed. Choose the dependency again.')
    );
    return;
  }
  return choice?.dependency;
}

function deactivate() {
  // VS Code disposes the model and cancels outstanding requests through subscriptions.
}
function watchProjectFiles(
  context: vscode.ExtensionContext,
  model: NpmWorkspaceModel,
  panel: DashboardPanel
) {
  const watcher = vscode.workspace.createFileSystemWatcher(
    '**/{package.json,package-lock.json,pnpm-lock.yaml,yarn.lock,bun.lock,bun.lockb}'
  );
  let timer: NodeJS.Timeout;
  const reload = () => {
    if (panel.updater.busy) {
      timer = timers.setTimeout(reload, 500);
      return;
    }
    model.refreshChanged().catch((error) => {
      if (!isCancellation(error)) vscode.window.showErrorMessage(getErrorMessage(error));
    });
  };
  const schedule = (uri: vscode.Uri) => {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    const relative = folder ? path.relative(folder.uri.fsPath, uri.fsPath) : uri.fsPath;
    if (
      relative
        .split(path.sep)
        .some((part) => ['node_modules', '.git', 'dist', 'out', 'build'].includes(part))
    )
      return;
    timers.clearTimeout(timer);
    timer = timers.setTimeout(reload, 350);
  };
  context.subscriptions.push(
    watcher,
    watcher.onDidCreate(schedule),
    watcher.onDidChange(schedule),
    watcher.onDidDelete(schedule),
    { dispose: () => timers.clearTimeout(timer) }
  );
}

export { activate, deactivate };
