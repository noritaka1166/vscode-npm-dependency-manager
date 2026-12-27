import type { NpmWorkspaceModel } from './workspace-model';

import vscode = require('vscode');
import path = require('node:path');

import { randomBytes } from 'node:crypto';
import { DependencyUpdater } from '../dependency-update';
import { t } from '../l10n';
import { isCancellation } from '../network';
import { copyPackageInfo, packageCopyItems } from '../package-copy';
import type { DashboardCommand, Dependency } from '../types';
import { getErrorMessage } from './errors';
import { findUnused } from './unused-dependencies';

const PANEL_TYPE = 'workspaceNpmSidebar.dashboard';
const VISIBLE_COLUMNS_STATE_KEY = 'workspaceNpmSidebar.visibleColumns';
const COLUMN_WIDTHS_STATE_KEY = 'workspaceNpmSidebar.columnWidths';
async function openExternalUrl(value) {
  const url = String(value || '').trim();
  if (!/^(https?:|mailto:)/i.test(url)) {
    throw new Error(t('Only external http, https, and mailto links can be opened.'));
  }

  await vscode.env.openExternal(vscode.Uri.parse(url));
}
export class DashboardPanel {
  context: vscode.ExtensionContext;
  detailCopy?: { name: string; items: ReturnType<typeof packageCopyItems> };
  detailRequest;
  extensionUri: vscode.Uri;
  model: NpmWorkspaceModel;
  panel?: vscode.WebviewPanel;
  updater: DependencyUpdater;
  constructor(context: vscode.ExtensionContext, model: NpmWorkspaceModel) {
    this.context = context;
    this.extensionUri = context.extensionUri;
    this.model = model;
    this.panel = undefined;
    this.updater = new DependencyUpdater(
      vscode,
      {
        getContext: (name, packageJsonPath, cache) =>
          model.getUpdateContext(name, packageJsonPath, cache),
        getRegistry: (name) => model.getRegistryPackage(name),
        refresh: () => model.refreshChanged()
      },
      () => this.post({ type: 'updateState', ...this.updater.getState(model.selectedPackageJson) })
    );
    context.subscriptions.push(this.updater);
  }

  show() {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.One);
      this.update();
      return;
    }

    this.panel = vscode.window.createWebviewPanel(
      PANEL_TYPE,
      'npm Packages',
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(this.extensionUri, 'media'),
          vscode.Uri.joinPath(this.extensionUri, 'out', 'media'),
          vscode.Uri.joinPath(this.extensionUri, 'node_modules', 'dompurify', 'dist')
        ]
      }
    );

    this.panel.webview.html = this.getHtml(this.panel.webview);
    this.panel.onDidDispose(() => {
      this.detailRequest = undefined;
      this.panel = undefined;
    });

    this.panel.webview.onDidReceiveMessage(async (message: import('../types').DashboardCommand) => {
      try {
        switch (message.type) {
          case 'setOffline':
            if (!this.updater.busy && typeof message.enabled === 'boolean')
              await this.model.setOffline(message.enabled);
            break;
          case 'checkLoad':
            this.checkLoad(message.revision);
            break;
          case 'ready':
            if (this.detailRequest) this.post(this.detailRequest.message);
            else this.update();
            break;
          case 'selectPackageJson':
            await this.model.selectPackageJson(message.path);
            break;
          case 'setFilter':
            await this.model.setFilter(message.filter);
            break;
          case 'setFilters':
            await this.model.setFilters(message.filters);
            break;
          case 'setSearchQuery':
            await this.model.setSearchQuery(message.query);
            break;
          case 'setRiskFilter':
            await this.model.setRiskFilter(message.filter);
            break;
          case 'setUpdateFilter':
            await this.model.setUpdateFilter(message.filter);
            break;
          case 'setLicenseFilter':
            await this.model.setLicenseFilter(message.filter);
            break;
          case 'setVisibleColumns':
            await this.setVisibleColumns(message.columns);
            break;
          case 'setColumnWidths':
            await this.setColumnWidths(message.widths);
            break;
          case 'stopLoading':
            this.model.stopLoading();
            break;
          case 'findUnused':
            await this.findUnusedPackages();
            break;
          case 'refreshAll':
            await this.model.refreshFromNetwork();
            break;
          case 'exportSbom':
            await this.exportSbom();
            break;
          case 'exportCsv':
            await this.exportCsv();
            break;
          case 'refreshPackage':
            if (this.model.offline) break;
            await this.showPackage(message.name, undefined, true);
            break;
          case 'copyPackageInfo':
            if (this.detailCopy?.name === message.name) {
              await copyPackageInfo(vscode, this.detailCopy.items);
            }
            break;
          case 'openPackage':
            await this.openEntry(message);
            break;
          case 'runBatch':
          case 'uninstall':
            await this.runSelection(message);
            break;
          case 'runUpdate':
            await this.runUpdate(message);
            break;
          case 'backToList':
            this.update();
            break;
          case 'openExternal':
            await openExternalUrl(message.url);
            break;
        }
      } catch (error) {
        if (isCancellation(error)) return;
        this.post({ type: 'error', message: getErrorMessage(error) });
      }
    });

    this.update();
  }

  private async runUpdate(message: Extract<DashboardCommand, { type: 'runUpdate' }>) {
    if (
      this.model.offline ||
      this.model.allProjects ||
      message.packageJsonPath !== this.model.selectedPackageJson
    ) {
      throw new Error(t('The selected project changed. Choose the dependency again.'));
    }
    await this.updater.run(message.name, message.packageJsonPath);
  }

  private checkLoad(revision: number | undefined) {
    if (this.detailRequest) {
      this.post(this.detailRequest.message);
      return;
    }
    if (this.model.checkLoad(revision)) {
      this.post({
        type: 'loadProgress',
        revision: revision,
        completed: this.model.registryProgress?.completed
      });
    } else {
      this.update();
    }
  }

  private async openEntry(message: Extract<DashboardCommand, { type: 'openPackage' }>) {
    if (message.projectPath) {
      if (!this.model.allProjects) return;
      const entry = this.model.allDependencies.find(
        (item) =>
          item.name === message.name &&
          item.projectPath === message.projectPath &&
          item.type === message.dependencyType
      );
      if (entry) await this.showPackage(entry.name, entry);
    } else await this.showPackage(message.name);
  }

  private async runSelection(
    message: Extract<DashboardCommand, { type: 'runBatch' | 'uninstall' }>
  ) {
    const uninstall = message.type === 'uninstall';
    const model = this.model;
    const indices = message.indices;
    const selected = model.selectedPackageJson;
    if (
      !selected ||
      (model.offline && !uninstall) ||
      model.isLoading ||
      model.viewRevision !== message.viewRevision ||
      message.packageJsonPath !== model.selectedPackageJson ||
      !Array.isArray(indices) ||
      !indices.length ||
      indices.length > model.allDependencies.length ||
      new Set(indices).size !== indices.length ||
      !indices.every(
        (i) =>
          Number.isSafeInteger(i) &&
          model.allDependencies[i] &&
          (uninstall || model.allDependencies[i].batchEligible)
      )
    ) {
      throw new Error(t('The selected project changed. Choose the dependency again.'));
    }
    await this.updater.runBatch(
      indices.map((i) => {
        const entry = model.allDependencies[i];
        return {
          ...entry,
          packageJsonPath: entry.projectPath || selected
        };
      }),
      uninstall ? 'uninstall' : 'update'
    );
  }

  private async selectProjectDependency(name: string, dependency?: Dependency) {
    if (!dependency?.projectPath) return;
    this.model.searchQuery = '';
    await this.model.selectPackageJson(dependency.projectPath);
    if (this.model.selectedPackageJson !== dependency.projectPath) return;
    const group = dependency.type;
    return this.model.allDependencies.find((item) => item.name === name && item.type === group);
  }

  async showPackage(name: string, dependency?: Dependency, refresh = false) {
    if (this.model.allProjects) {
      dependency = await this.selectProjectDependency(name, dependency);
      if (!dependency) return;
    }
    this.show();
    const request = { network: this.model.network };
    this.detailRequest = request;
    this.post({
      type: 'loading',
      message: refresh ? t('Refreshing {0}...', name) : t('Loading {0}...', name)
    });
    try {
      if (refresh) dependency = await this.model.refreshPackage(name);
      if (request !== this.detailRequest) return;
      const detail = await this.model.getDetail(name, dependency);
      if (request === this.detailRequest) this.showDetail(detail);
    } catch (error) {
      if (request !== this.detailRequest) return;
      if (isCancellation(error)) this.update();
      else this.post({ type: 'error', message: getErrorMessage(error) });
    }
  }

  showDetail(detail) {
    this.detailCopy = { name: detail.name, items: packageCopyItems(detail, detail.packageManager) };
    this.post({ type: 'detail', detail });
  }

  async exportSbom() {
    const selectedFormat = await vscode.window.showQuickPick(
      [
        { label: 'CycloneDX 1.5 JSON', format: 'cyclonedx', fileName: 'bom.json' },
        { label: 'SPDX 2.3 JSON', format: 'spdx', fileName: 'sbom.spdx.json' }
      ],
      {
        title: t('Export SBOM'),
        placeHolder: t('Choose an SBOM format')
      }
    );

    if (!selectedFormat) {
      return;
    }

    if (!this.model.selectedPackageJson)
      throw new Error(t('Select a package.json before exporting an SBOM.'));
    const batch = this.model.allProjects;
    const sbom = batch ? undefined : this.model.createSbom(selectedFormat.format);
    const projects = this.model.projects;
    const defaultUri = vscode.Uri.file(
      batch
        ? path.join(
            path.dirname(this.model.packageFiles[0].path),
            `workspace-${selectedFormat.format}.zip`
          )
        : path.join(path.dirname(this.model.selectedPackageJson), selectedFormat.fileName)
    );
    const targetUri = await vscode.window.showSaveDialog({
      title: t('Export {0} SBOM', selectedFormat.label),
      defaultUri,
      filters: batch ? { ZIP: ['zip'] } : { [selectedFormat.label]: ['json'] }
    });

    if (!targetUri) {
      return;
    }

    if (batch && projects !== this.model.projects)
      throw new Error(t('The selected project changed. Choose the dependency again.'));
    const contents = batch
      ? await this.model.createWorkspaceArchive(selectedFormat.format)
      : Buffer.from(`${JSON.stringify(sbom, null, 2)}\n`, 'utf8');
    await vscode.workspace.fs.writeFile(targetUri, contents);
    vscode.window.showInformationMessage(
      t(
        '{0} SBOM exported to {1}.',
        selectedFormat.label,
        vscode.workspace.asRelativePath(targetUri, false)
      )
    );
  }

  private scanning = false;

  async findUnusedPackages() {
    if (this.scanning || this.updater.busy) return;
    const { model } = this;
    const selected = model.selectedPackageJson;
    const revision = model.viewRevision;
    if (!selected || model.isLoading || !model.allDependencies.length) {
      vscode.window.showInformationMessage(
        model.isLoading
          ? t('Loading packages. Try again shortly.')
          : t('Select a package.json with dependencies first.')
      );
      return;
    }
    const groups = new Map<string, Dependency[]>();
    for (const entry of model.allDependencies) {
      const file = entry.projectPath || selected;
      const group = groups.get(file) ?? [];
      group.push(entry);
      groups.set(file, group);
    }
    const stale = () =>
      model.viewRevision !== revision || model.selectedPackageJson !== selected || model.isLoading;
    this.scanning = true;
    try {
      const candidates = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: t('Scanning for unused packages…'),
          cancellable: true
        },
        async (progress, token) => {
          const results: (Dependency & { packageJsonPath: string })[] = [];
          for (const [file, entries] of groups) {
            progress.report({ message: vscode.workspace.asRelativePath(vscode.Uri.file(file)) });
            const unused = await findUnused(file, entries, token);
            if (token.isCancellationRequested) return;
            if (stale()) break;
            for (const entry of unused) results.push({ ...entry, packageJsonPath: file });
          }
          return results;
        }
      );
      if (!candidates) return;
      if (stale()) throw new Error(t('The selected project changed. Choose the dependency again.'));
      if (!candidates.length) {
        vscode.window.showInformationMessage(t('No unused candidates found in the scanned files.'));
        return;
      }
      const picks = await vscode.window.showQuickPick(
        candidates.map((entry) => ({
          label: entry.name,
          description: entry.type,
          detail: entry.projectLabel || entry.packageJsonPath,
          entry
        })),
        {
          canPickMany: true,
          matchOnDetail: true,
          title: t('Possibly unused packages ({0})', candidates.length),
          placeHolder: t(
            'Select packages to uninstall. Check dynamic imports and implicit tool usage first.'
          )
        }
      );
      if (!picks?.length) return;
      if (stale()) throw new Error(t('The selected project changed. Choose the dependency again.'));
      await this.updater.runBatch(
        picks.map((item) => item.entry),
        'uninstall'
      );
    } catch (error) {
      if (!isCancellation(error))
        vscode.window.showErrorMessage(
          t('Unused package scan failed: {0}', getErrorMessage(error))
        );
    } finally {
      this.scanning = false;
    }
  }

  async exportCsv() {
    const selectedScope = await vscode.window.showQuickPick(
      [
        { label: t('All direct dependencies'), scope: 'all' },
        { label: t('Current search and filters'), scope: 'filtered' }
      ],
      {
        title: t('Export Dependency Report CSV'),
        placeHolder: t('Choose the dependencies to include')
      }
    );

    if (!selectedScope) {
      return;
    }

    if (!this.model.selectedPackageJson)
      throw new Error(t('Select a package.json before exporting a dependency report.'));
    const csv = this.model.createDependencyReportCsv(selectedScope.scope);
    const defaultUri = vscode.Uri.file(
      path.join(
        path.dirname(
          this.model.allProjects ? this.model.packageFiles[0].path : this.model.selectedPackageJson
        ),
        this.model.allProjects ? 'workspace-dependencies.csv' : 'dependency-report.csv'
      )
    );
    const targetUri = await vscode.window.showSaveDialog({
      title: t('Export Dependency Report CSV'),
      defaultUri,
      filters: { CSV: ['csv'] }
    });

    if (!targetUri) {
      return;
    }

    await vscode.workspace.fs.writeFile(targetUri, Buffer.from(csv, 'utf8'));
    vscode.window.showInformationMessage(
      t('Dependency report exported to {0}.', vscode.workspace.asRelativePath(targetUri, false))
    );
  }

  update() {
    this.detailRequest = undefined;
    this.detailCopy = undefined;
    this.post({
      ...this.model.getState(),
      ...this.updater.getState(this.model.selectedPackageJson),
      visibleColumns: this.getVisibleColumns(),
      columnWidths: this.getColumnWidths()
    });
  }

  async setVisibleColumns(columns) {
    const visibleColumns = Array.isArray(columns)
      ? columns.filter((column) => typeof column === 'string')
      : [];
    await this.context.globalState.update(VISIBLE_COLUMNS_STATE_KEY, visibleColumns);
  }

  getVisibleColumns() {
    const columns = this.context.globalState.get(VISIBLE_COLUMNS_STATE_KEY);
    return Array.isArray(columns) ? columns : undefined;
  }

  async setColumnWidths(widths) {
    const normalized = {};
    Object.entries(widths && typeof widths === 'object' ? widths : {}).forEach(([key, value]) => {
      const width = Number(value);
      if (key && Number.isFinite(width)) {
        normalized[key] = width;
      }
    });
    await this.context.globalState.update(COLUMN_WIDTHS_STATE_KEY, normalized);
  }

  getColumnWidths() {
    const widths = this.context.globalState.get(COLUMN_WIDTHS_STATE_KEY);
    return widths && typeof widths === 'object' && !Array.isArray(widths) ? widths : undefined;
  }

  post(message) {
    if (this.panel) {
      if (this.detailRequest && ['loading', 'detail', 'error'].includes(message.type)) {
        this.detailRequest.message = message;
      }
      this.panel.webview.postMessage(message);
    }
  }

  getHtml(webview: vscode.Webview) {
    const nonce = getNonce();
    const domPurifyScriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'node_modules', 'dompurify', 'dist', 'purify.min.js')
    );
    const searchUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'out', 'media', 'dependency-search.js')
    );
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'out', 'media', 'main.js')
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'media', 'styles.css')
    );

    return `<!DOCTYPE html>
<html lang="${vscode.env.language.startsWith('ja') ? 'ja' : 'en'}">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} https: data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${styleUri}">
  <title>npm Packages</title>
</head>
<body>
  <main id="app" data-l10n="${encodeURIComponent(JSON.stringify(vscode.l10n.bundle || {}))}"></main>
  <script nonce="${nonce}" src="${domPurifyScriptUri}"></script>
  <script nonce="${nonce}" src="${searchUri}"></script>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

function getNonce() {
  return randomBytes(24).toString('base64url');
}
