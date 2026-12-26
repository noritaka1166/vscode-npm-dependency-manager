import type { RegistryVersions } from './lib/types';

interface RegistryPackage extends RegistryVersions {
  name: string;
  description: string;
  time: Record<string, string>;
  distTags: Record<string, string>;
  readme: string;
  readmeFilename: string;
  homepage: string;
  repository: string;
  license: string;
  author: string;
  publisher: string;
  maintainers: string[];
  keywords: string[];
  createdAt: string;
  modifiedAt: string;
  versionCount: number;
}

import type {
  Dependency,
  DependencyType,
  Filters,
  LockInfo,
  LockPackage,
  Manifest,
  PackageManager,
  Project,
  ProjectFile,
  Ranges,
  RawLockPackage,
  UpdateContext
} from './lib/types';

interface PreviousLoad {
  selection: string | undefined;
  rows: Map<string, Dependency>;
  locks: Map<string, string | undefined>;
}

import { configureL10n, t } from './lib/l10n';
import {
  ALL_PROJECTS,
  createWorkspaceArchive,
  mapLimited,
  projectLock,
  scopedLock
} from './lib/workspace';

import vscode = require('vscode');

import { createHash, randomBytes } from 'node:crypto';
import { DashboardCache, markVersionDifferences } from './lib/dashboard-cache';
import { directVersion, matchesMember, parseLock } from './lib/project-lock';

import timers = require('node:timers');
import path = require('node:path');
import MarkdownIt = require('markdown-it');
import sanitizeHtml = require('sanitize-html');

import { createDependencyReportCsv } from './lib/dependency-report';
import {
  createPackageInstallCommand,
  detectPackageManager,
  PACKAGE_MANAGERS
} from './lib/package-manager';
import { normalizeRepositoryUrl } from './lib/repository';
import { createCycloneDxSbom, createSpdxSbom } from './lib/sbom';
import { SecurityService } from './lib/security';

const { filterDependencyEntries } = require('./media/dependency-search') as {
  filterDependencyEntries: typeof globalThis.filterDependencyEntries;
};

import { canBatchUpdate, DependencyUpdater } from './lib/dependency-update';
import { resolveLockDependency } from './lib/lock-dependency';
import { isCancellation, NetworkClient } from './lib/network';
import { copyPackageInfo, packageCopyItems } from './lib/package-copy';

const VIEW_ID = 'workspaceNpmSidebar.dependenciesView';
const PANEL_TYPE = 'workspaceNpmSidebar.dashboard';
const FILTER_STATE_KEY = 'workspaceNpmSidebar.filters';
const VISIBLE_COLUMNS_STATE_KEY = 'workspaceNpmSidebar.visibleColumns';
const COLUMN_WIDTHS_STATE_KEY = 'workspaceNpmSidebar.columnWidths';
const REGISTRY_BASE_URL = 'https://registry.npmjs.org';
const DOWNLOADS_API_BASE_URL = 'https://api.npmjs.org/downloads/point/last-week';
const markdown = new MarkdownIt({
  html: true,
  linkify: true,
  typographer: false
});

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
  const treeView = vscode.window.createTreeView(VIEW_ID, { treeDataProvider: tree });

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

async function openExternalUrl(value) {
  const url = String(value || '').trim();
  if (!/^(https?:|mailto:)/i.test(url)) {
    throw new Error(t('Only external http, https, and mailto links can be opened.'));
  }

  await vscode.env.openExternal(vscode.Uri.parse(url));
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
  const schedule = (uri) => {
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

function dependencyKey(row: Dependency) {
  return JSON.stringify([
    row.projectPath,
    row.type,
    row.name,
    row.currentVersion,
    row.resolvedVersion,
    row.lockPath
  ]);
}

class NpmWorkspaceModel {
  allDependencies: Dependency[];
  context: vscode.ExtensionContext;
  dashboardCache: DashboardCache;
  dependencies: Dependency[];
  dependencyCache: Map<string, Dependency[]>;
  dependencyCounts: { dependencies: number; devDependencies: number };
  differenceCount: number;
  downloadCache: Map<string, number | null>;
  emitter: vscode.EventEmitter<string>;
  filter: string;
  isLoading: boolean;
  licenseFilter: string;
  loadId = 0;
  loadingStopped = false;
  lockInfo: LockInfo;
  log?: (line: string) => void;
  message: string;
  network: NetworkClient;
  offline: boolean;
  onDidChange: vscode.Event<string>;
  packageFiles: ProjectFile[];
  packageJson?: Manifest;
  packageManager: PackageManager;
  projects: Project[];
  readmeFallbackCache: Map<string, string>;
  registryCache: Map<string, RegistryPackage>;
  registryProgress?: { completed: number; at: number };
  riskFilter: string;
  searchQuery: string;
  security: SecurityService;
  selectedPackageJson?: string;
  stopReason = '';
  updateFilter: string;
  viewRevision: number;
  constructor(context: vscode.ExtensionContext, log?: (line: string) => void) {
    this.log = log;
    this.offline = context?.workspaceState.get('npm.offline') === true;
    this.dashboardCache = new DashboardCache(
      context?.workspaceState,
      () => this.selectedPackageJson
    );
    this.differenceCount = 0;
    this.context = context;
    const filters = normalizeFilterState(context?.workspaceState.get(FILTER_STATE_KEY));
    this.projects = [];
    this.packageFiles = [];
    this.selectedPackageJson = context?.workspaceState.get('npm.selectedProject');
    this.packageJson = undefined;
    this.filter = filters.filter;
    this.riskFilter = filters.riskFilter;
    this.updateFilter = filters.updateFilter;
    this.licenseFilter = filters.licenseFilter;
    this.searchQuery = filters.searchQuery;
    this.dependencies = [];
    this.allDependencies = [];
    this.dependencyCounts = {
      dependencies: 0,
      devDependencies: 0
    };
    this.isLoading = false;
    this.viewRevision = 0;
    this.message = '';
    this.lockInfo = createMissingLockInfo('');
    this.packageManager = this.lockInfo.packageManager;
    this.registryCache = new Map();
    this.dependencyCache = new Map();
    this.network = new NetworkClient({ log: this.log });
    this.security = new SecurityService(this.network);
    this.readmeFallbackCache = new Map();
    this.downloadCache = new Map();
    this.emitter = new vscode.EventEmitter();
    this.onDidChange = this.emitter.event;
  }

  async setOffline(enabled: boolean) {
    if (this.offline === enabled) return;
    this.offline = enabled;
    this.clearCaches();
    const saved = this.context.workspaceState.update('npm.offline', enabled);
    await Promise.all([saved, this.loadDependencies()]);
  }

  async refreshChanged() {
    const reuse =
      !this.isLoading && !this.offline && !this.loadingStopped
        ? {
            selection: this.selectedPackageJson,
            rows: new Map(
              this.allDependencies
                .filter((row) => row.latestVersion && !row.registryError)
                .map((row) => [dependencyKey(row), row])
            ),
            locks: new Map(
              this.projects.map((project) => [project.packageJsonPath, project.lockInfo.signature])
            )
          }
        : undefined;
    this.clearCaches();
    await this.refresh(reuse);
  }

  async refresh(reuse?: PreviousLoad) {
    const network = this.network;
    this.differenceCount = 0;
    this.loadingStopped = false;
    this.isLoading = true;
    this.message = t('Finding package.json files...');
    this.emit();

    let packageFiles: ProjectFile[];
    try {
      packageFiles = await findPackageJsonFiles();
      network.throwIfCancelled();
    } catch (error) {
      if (network !== this.network) return;
      this.isLoading = false;
      this.message = getErrorMessage(error);
      this.emit();
      throw error;
    }
    this.packageFiles = packageFiles;

    if (!this.packageFiles.length) {
      this.projects = [];
      this.selectedPackageJson = undefined;
      this.packageJson = undefined;
      this.dependencies = [];
      this.allDependencies = [];
      this.isLoading = false;
      this.message = t('No package.json files found in this workspace.');
      this.emit();
      return;
    }

    if (
      !this.selectedPackageJson ||
      (!(this.allProjects && this.packageFiles.length > 1) &&
        !this.packageFiles.some((file) => file.path === this.selectedPackageJson))
    ) {
      this.selectedPackageJson = this.packageFiles[0].path;
    }

    await this.loadDependencies(reuse?.selection === this.selectedPackageJson ? reuse : undefined);
  }

  async refreshFromNetwork() {
    this.clearCaches();
    await this.refresh();
  }

  checkLoad(revision) {
    if (!this.isLoading || revision !== this.viewRevision) return false;
    // A registry request times out after 15s. Only stop if no worker has
    // completed for longer than that, regardless of the size of the project.
    if (this.registryProgress && Date.now() - this.registryProgress.at > 20000) {
      this.stopLoading(
        t(
          'Registry lookup stalled for over 20 seconds. Results may be incomplete. Select Refresh to retry.'
        )
      );
      return false;
    }
    return true;
  }

  stopLoading(
    reason = t('Loading stopped. Results may be incomplete. Select Refresh to try again.')
  ) {
    if (!this.isLoading) return;
    this.clearCaches();
    this.isLoading = false;
    this.loadingStopped = this.hasData;
    this.stopReason = reason;
    this.message = this.hasData ? '' : t('Loading stopped. Select Refresh to try again.');
    this.emit();
  }

  clearCaches() {
    this.registryProgress = undefined;
    this.loadId = (this.loadId || 0) + 1;
    this.network.cancel();
    this.network = new NetworkClient({ log: this.log });
    this.security = new SecurityService(this.network);
    this.registryCache.clear();
    this.dependencyCache.clear();
    this.readmeFallbackCache.clear();
    this.downloadCache.clear();
  }

  clearPackageCaches(name) {
    this.registryCache.delete(name);
    this.readmeFallbackCache.delete(name);
    this.downloadCache.delete(name);
    this.security.clearPackage();
    [...this.dependencyCache.keys()].forEach((key) => {
      if (key.startsWith(`${name}@`)) {
        this.dependencyCache.delete(key);
      }
    });
  }

  async refreshPackage(name) {
    const network = this.network;
    const security = this.security;
    const lockInfo = this.lockInfo;
    this.clearPackageCaches(name);
    const index = this.allDependencies.findIndex((dependency) => dependency.name === name);
    if (index === -1) {
      this.applyDependencyView(false);
      this.emit('detailRefresh');
      return undefined;
    }

    const current = this.allDependencies[index];
    const refreshed = await this.enrichDependency(
      {
        name: current.name,
        currentVersion: current.currentVersion,
        type: current.type
      },
      resolveLockDependency('', name, lockInfo),
      lockInfo,
      network
    );
    network.throwIfCancelled();
    await security.enrichDependencies([refreshed], lockInfo);
    network.throwIfCancelled();
    refreshed.batchEligible = canBatchUpdate(refreshed);
    this.allDependencies[index] = refreshed;
    this.dashboardCache.save([refreshed]).catch((error) => reportOptionalFailure('Cache', error));
    this.applyDependencyView(false);
    this.emit('detailRefresh');
    return refreshed;
  }

  get allProjects() {
    return this.selectedPackageJson === ALL_PROJECTS;
  }

  get hasData() {
    return this.allProjects ? this.projects.length > 0 : Boolean(this.packageJson);
  }

  async selectPackageJson(path: string) {
    if (
      !(path === ALL_PROJECTS && this.packageFiles.length > 1) &&
      !this.packageFiles.some((file) => file.path === path)
    )
      throw new Error(t('The selected project changed. Choose the dependency again.'));
    this.clearCaches();
    this.selectedPackageJson = path;
    await Promise.all([
      this.context.workspaceState.update('npm.selectedProject', path),
      this.loadDependencies()
    ]);
  }

  async setFilter(filter) {
    this.filter = normalizeDependencyFilter(filter);
    await this.saveFilterState();
    this.applyDependencyView();
  }

  async setFilters(filters: Filters) {
    Object.assign(this, normalizeFilterState(filters));
    this.applyDependencyView(true, 'search');
    await this.saveFilterState();
  }

  async setSearchQuery(query) {
    this.searchQuery = String(query || '');
    await this.saveFilterState();
    this.applyDependencyView(true, 'search');
  }

  async setRiskFilter(filter) {
    this.riskFilter = normalizeRiskFilter(filter);
    await this.saveFilterState();
    this.applyDependencyView(true, 'risk');
  }

  async setUpdateFilter(filter) {
    this.updateFilter = normalizeUpdateFilter(filter);
    await this.saveFilterState();
    this.applyDependencyView(true, 'update');
  }

  async setLicenseFilter(filter) {
    this.licenseFilter = normalizeLicenseFilter(filter);
    await this.saveFilterState();
    this.applyDependencyView(true, 'license');
  }

  async saveFilterState() {
    if (!this.context) {
      return;
    }

    await this.context.workspaceState.update(FILTER_STATE_KEY, {
      filter: this.filter,
      riskFilter: this.riskFilter,
      updateFilter: this.updateFilter,
      licenseFilter: this.licenseFilter,
      searchQuery: this.searchQuery
    });
  }

  async loadDependencies(reuse?: PreviousLoad) {
    if (!this.selectedPackageJson) {
      await this.refresh();
      return;
    }

    const loadId = (this.loadId || 0) + 1;
    this.loadId = loadId;
    const packageJsonPath = this.selectedPackageJson;
    const network = this.network;
    const security = this.security;
    this.loadingStopped = false;
    this.isLoading = true;
    this.differenceCount = 0;
    this.projects = [];
    this.packageJson = undefined;
    this.allDependencies = [];
    this.dependencies = [];
    this.message = t('Reading package.json and lockfile...');
    this.emit();

    try {
      const files = this.allProjects
        ? this.packageFiles
        : [
            this.packageFiles.find((f) => f.path === packageJsonPath) || {
              path: packageJsonPath,
              label: packageJsonPath
            }
          ];
      const lockCache = new Map();
      const projects = await mapLimited(files, 8, async (file) => {
        network.throwIfCancelled();
        try {
          const packageJson = await readPackageJson(file.path);
          const lockInfo = await readProjectLock(
            file.path,
            packageJson,
            this.packageFiles,
            lockCache
          );
          return {
            packageJson,
            packageJsonPath: file.path,
            label: file.label || file.path,
            lockInfo
          };
        } catch (error) {
          throw new Error(`${file.label || file.path}: ${getErrorMessage(error)}`);
        }
      });
      if (loadId !== this.loadId) return;
      this.projects = projects;
      this.packageJson = this.allProjects ? undefined : projects[0].packageJson;
      this.lockInfo = this.allProjects ? createMissingLockInfo('') : projects[0].lockInfo;
      this.packageManager = this.lockInfo.packageManager;
      this.dependencyCounts = { dependencies: 0, devDependencies: 0 };
      const locks: LockInfo[] = [];
      const batches: { lockInfo: LockInfo; start: number; end: number }[] = [];
      this.allDependencies = projects.flatMap(
        ({ packageJson, lockInfo, label, packageJsonPath: projectPath }) => {
          const counts = getDependencyCounts(packageJson);
          this.dependencyCounts.dependencies += counts.dependencies;
          this.dependencyCounts.devDependencies += counts.devDependencies;
          const entries = collectDependencyEntries(packageJson, 'all');
          batches.push({ lockInfo, start: locks.length, end: locks.length + entries.length });
          return entries.map((entry) => {
            locks.push(lockInfo);
            const lock = resolveLockDependency('', entry.name, lockInfo);
            return {
              ...entry,
              ...(this.allProjects
                ? { projectLabel: label, projectPath, projectManager: lockInfo.packageManager }
                : {}),
              ...getLockPackageDetailFields(lock, lockInfo),
              resolvedVersion: lock?.version || '',
              auditStatus: 'unknown',
              updateType: 'unknown'
            };
          });
        }
      );
      this.differenceCount = markVersionDifferences(this.allDependencies);
      if (this.offline) {
        this.allDependencies = this.allDependencies.map((entry) =>
          this.dashboardCache.preview(entry)
        );
        this.isLoading = false;
        this.message = '';
        this.applyDependencyView();
        return;
      }
      const previous = this.allDependencies.map((entry) => reuse?.rows.get(dependencyKey(entry)));
      const keepChecks = previous.map(
        (old, i) =>
          old !== undefined &&
          reuse?.locks.get(old.projectPath || packageJsonPath) === locks[i].signature
      );
      const progress = { completed: 0, at: Date.now() };
      this.registryProgress = progress;
      // Security checks use the lockfile, so they can start before the registry replies.
      let packages = this.allDependencies;
      const checks = packages.map(({ name, resolvedVersion, lockPath }) => ({
        name,
        resolvedVersion,
        lockPath,
        auditStatus: 'unknown'
      }));
      let waiting = ['npm audit', 'OSV'];
      let refreshTimer: NodeJS.Timeout | undefined;
      const snapshot = () =>
        packages.map((entry, index) => {
          const row = entry.latestVersion ? entry : this.dashboardCache.preview(entry);
          return keepChecks[index] ? row : { ...row, ...checks[index] };
        });
      const publish = () => {
        refreshTimer = undefined;
        if (loadId !== this.loadId) return;
        const sources = this.registryProgress ? ['npm registry', ...waiting] : waiting;
        this.message = t('Waiting for {0}…', sources.join(', '));
        this.allDependencies = snapshot();
        this.applyDependencyView();
      };
      const schedule = (sources) => {
        waiting = sources;
        // Coalesce fast replies to avoid rebuilding the entire dashboard for each service.
        if (!refreshTimer && loadId === this.loadId && this.isLoading) {
          refreshTimer = timers.setTimeout(publish, 150);
        }
      };
      publish();
      const requests = new Map();
      try {
        await Promise.all([
          mapWithConcurrency(packages, 8, async (entry, index) => {
            const lockInfo = locks[index];
            network.throwIfCancelled();
            try {
              if (previous[index]) {
                const old = previous[index];
                if (keepChecks[index])
                  return {
                    ...old,
                    ...entry,
                    auditStatus: old.auditStatus,
                    updateType: old.updateType,
                    versionDifference: entry.versionDifference,
                    differentDeclarations: entry.differentDeclarations
                  };
                return {
                  ...entry,
                  latestVersion: old.latestVersion,
                  description: old.description,
                  license: old.license,
                  resolvedPublishedAt: old.resolvedPublishedAt,
                  latestPublishedAt: old.latestPublishedAt,
                  status: old.status,
                  updateType: old.updateType,
                  updateLabel: old.updateLabel,
                  deprecated: old.deprecated,
                  deprecatedMessage: old.deprecatedMessage,
                  referenceVersion: old.referenceVersion,
                  npmUrl: old.npmUrl,
                  batchEligible: old.batchEligible
                };
              }
              const enriched = await this.enrichDependency(
                entry,
                resolveLockDependency('', entry.name, lockInfo),
                lockInfo,
                network,
                requests
              );
              enriched.batchEligible = canBatchUpdate(enriched);
              return enriched;
            } finally {
              progress.completed++;
              progress.at = Date.now();
            }
          }).then((result) => {
            if (loadId !== this.loadId) return;
            this.registryProgress = undefined;
            packages = result;
            schedule(waiting);
          }),
          mapLimited(batches, 3, async ({ lockInfo, start, end }) => {
            network.throwIfCancelled();
            const changed = checks.slice(start, end).filter((_, i) => !keepChecks[start + i]);
            if (!changed.length) return;
            const partial = changed.length < end - start;
            const auditLock = lockInfo.directOnly
              ? { ...lockInfo, exists: false }
              : partial
                ? scopedLock(lockInfo, lockInfo.workspacePath, {
                    dependencies: Object.fromEntries(
                      changed.map((row) => [row.name, row.resolvedVersion || ''])
                    )
                  })
                : lockInfo;
            await security.enrichDependencies(
              changed,
              auditLock,
              batches.length === 1 ? schedule : undefined
            );
          }).then(() => schedule([]))
        ]);
      } finally {
        timers.clearTimeout(refreshTimer);
      }
      if (loadId !== this.loadId) return;
      this.allDependencies = snapshot();
      this.dashboardCache
        .save(this.allDependencies.filter((_, i) => !previous[i]))
        .catch((error) => reportOptionalFailure('Cache', error));
      this.isLoading = false;
      this.message = '';
      this.applyDependencyView(false);
      this.emit();
    } catch (error) {
      if (loadId !== this.loadId) return;
      this.isLoading = false;
      this.message = getErrorMessage(error);
      this.emit();
      throw error;
    }
  }

  createWorkspaceArchive(format) {
    if (!this.allProjects || !this.hasData)
      throw new Error(t('Select a package.json before exporting an SBOM.'));
    return createWorkspaceArchive(
      this.projects,
      format,
      this.context?.extension?.packageJSON?.version || ''
    );
  }

  createSbom(format = 'cyclonedx') {
    if (!this.selectedPackageJson || !this.packageJson) {
      throw new Error(t('Select a package.json before exporting an SBOM.'));
    }

    const input = {
      packageJson: this.packageJson,
      packageJsonPath: this.selectedPackageJson,
      lockInfo: this.lockInfo,
      toolVersion: this.context?.extension?.packageJSON?.version || ''
    };

    if (format === 'spdx') {
      return createSpdxSbom(input);
    }
    return createCycloneDxSbom(input);
  }

  createDependencyReportCsv(scope = 'all') {
    if (!this.selectedPackageJson || !this.hasData) {
      throw new Error(t('Select a package.json before exporting a dependency report.'));
    }
    return createDependencyReportCsv(
      scope === 'filtered' ? this.dependencies : this.allDependencies,
      this.allProjects
    );
  }

  applyDependencyView(emit = true, reason = 'state') {
    this.dependencies = filterDependencyEntries(
      filterDependencyLicense(
        filterDependencyUpdate(
          filterDependencyRisk(
            filterDependencyType(this.allDependencies, this.filter),
            this.riskFilter
          ),
          this.updateFilter
        ),
        this.licenseFilter
      ),
      this.searchQuery
    );

    if (emit) {
      this.emit(reason);
    }
  }

  async enrichDependency(
    entry,
    lockPackage,
    lockInfo = this.lockInfo,
    network = this.network,
    requests = new Map()
  ) {
    if (!requests.has(entry.name))
      requests.set(entry.name, this.getRegistryPackage(entry.name, network));
    const registry = await requests.get(entry.name);
    const resolvedVersion = lockPackage?.version ? lockPackage.version : '';
    const versionInfo = resolveVersionInfo(registry, resolvedVersion || entry.currentVersion);
    const updateInfo = getUpdateInfo(resolvedVersion, registry.latestVersion);

    return {
      ...entry,
      resolvedVersion,
      referenceVersion: versionInfo.version || '',
      latestVersion: registry.latestVersion,
      resolvedPublishedAt: getPublishedAt(registry.time, resolvedVersion),
      latestPublishedAt: getPublishedAt(registry.time, registry.latestVersion),
      lockStatus: getDependencyLockStatus(lockPackage, lockInfo),
      lockPath: lockPackage?.path ? lockPackage.path : '',
      lockResolved: lockPackage?.resolved ? lockPackage.resolved : '',
      lockIntegrity: lockPackage?.integrity ? lockPackage.integrity : '',
      lockDev: Boolean(lockPackage?.dev),
      lockOptional: Boolean(lockPackage?.optional),
      lockPeer: Boolean(lockPackage?.peer),
      description: registry.description,
      license: normalizeLicenseValue(
        versionInfo.manifest?.license ? versionInfo.manifest.license : registry.license
      ),
      npmUrl: `https://www.npmjs.com/package/${entry.name}`,
      status: getVersionStatus(entry.currentVersion, registry.latestVersion),
      updateType: updateInfo.type,
      updateLabel: updateInfo.label,
      deprecated: Boolean(versionInfo.manifest?.deprecated),
      deprecatedMessage: versionInfo.manifest?.deprecated ? versionInfo.manifest.deprecated : ''
    };
  }

  async attachAuditInfo(dependencies) {
    await this.security.enrichDependencies(dependencies, this.lockInfo);
  }

  async getDetail(name: string, dependencyHint?: Dependency) {
    const network = this.network;
    const dependency = dependencyHint || this.findKnownDependency(name);
    const lockPackage = dependency?.lockStatus
      ? dependency
      : resolveLockDependency('', name, this.lockInfo);
    if (this.offline || dependency?.registryError) {
      return {
        ...dependency,
        name,
        localOnly: true,
        latestVersion: '',
        auditStatus: dependency?.auditStatus || 'unknown',
        packageManager: this.packageManager,
        lockInfo: getDetailLockInfo(this.lockInfo, this.packageManager),
        npmUrl: `https://www.npmjs.com/package/${name}`,
        readmeHtml: '',
        weeklyDownloads: null
      };
    }
    const detailData = await this.loadDetailData(name, dependency, lockPackage);
    network.throwIfCancelled();

    return this.buildDetail(name, dependency, lockPackage, detailData);
  }

  async loadDetailData(name, dependency, lockPackage) {
    const network = this.network;
    const securityService = this.security;
    const lockInfo = this.lockInfo;
    const initialResolvedVersion = dependency?.resolvedVersion || lockPackage?.version || '';
    const registryPromise = this.getRegistryPackage(name, network);
    const weeklyDownloadsPromise = this.getWeeklyDownloads(name, network);
    const earlySecurityPromise = initialResolvedVersion
      ? securityService.getPackageSecurity({
          name,
          resolvedVersion: initialResolvedVersion,
          dependency,
          lockPackage,
          lockInfo
        })
      : null;

    const [registry, weeklyDownloads, earlySecurity] = await Promise.all([
      registryPromise,
      weeklyDownloadsPromise,
      earlySecurityPromise
    ]);
    network.throwIfCancelled();
    const versionInfo = resolveVersionInfo(
      registry,
      initialResolvedVersion || dependency?.currentVersion
    );
    const useRegistryReadme = isUsefulReadme(registry.readme);
    const resolvedVersion = initialResolvedVersion;
    const updateInfo = getUpdateInfo(resolvedVersion, registry.latestVersion);
    const securityPromise = earlySecurity
      ? Promise.resolve(earlySecurity)
      : securityService.getPackageSecurity({
          name,
          resolvedVersion,
          dependency,
          lockPackage,
          lockInfo
        });
    const [fallbackReadme, security] = await Promise.all([
      useRegistryReadme ? Promise.resolve('') : this.getFallbackReadme(name, registry, network),
      securityPromise
    ]);
    network.throwIfCancelled();
    const readme = resolveDetailReadme(registry.readme, fallbackReadme, useRegistryReadme);

    return {
      registry,
      versionInfo,
      resolvedVersion,
      updateInfo,
      security,
      weeklyDownloads,
      readme
    };
  }

  buildDetail(name, dependency, lockPackage, detailData) {
    const {
      registry,
      versionInfo,
      resolvedVersion,
      updateInfo,
      security,
      weeklyDownloads,
      readme
    } = detailData;

    return {
      name,
      description: registry.description,
      ...getDependencyDetailFields(dependency),
      latestVersion: registry.latestVersion,
      resolvedVersion,
      referenceVersion: versionInfo.version || '',
      resolvedPublishedAt: getPublishedAt(registry.time, resolvedVersion),
      latestPublishedAt: getPublishedAt(registry.time, registry.latestVersion),
      updateType: updateInfo.type,
      updateLabel: updateInfo.label,
      ...getLockPackageDetailFields(lockPackage, this.lockInfo),
      lockInfo: getDetailLockInfo(this.lockInfo, this.packageManager),
      packageManager: this.packageManager,
      installCommand: createPackageInstallCommand(
        this.packageManager,
        name,
        getDependencyType(dependency)
      ),
      npmUrl: `https://www.npmjs.com/package/${name}`,
      ...getRegistryDetailFields(registry, versionInfo),
      ...security,
      weeklyDownloads,
      cacheStats: this.getCacheStats(),
      readme,
      readmeHtml: renderReadmeHtml(readme)
    };
  }

  async getWeeklyDownloads(name, network = this.network) {
    network.throwIfCancelled();
    if (this.downloadCache.has(name)) {
      return this.downloadCache.get(name);
    }

    try {
      const data = await network.json(`${DOWNLOADS_API_BASE_URL}/${encodeURIComponent(name)}`, {
        headers: { accept: 'application/json' }
      });
      network.throwIfCancelled();
      const downloads = Number.isFinite(data.downloads) ? data.downloads : null;
      this.downloadCache.set(name, downloads);
      return downloads;
    } catch (error) {
      if (isCancellation(error)) throw error;
      reportOptionalFailure(`npm download count lookup failed for ${name}`, error);
      this.downloadCache.set(name, null);
      return null;
    }
  }

  async getFallbackReadme(name, registry, network = this.network) {
    network.throwIfCancelled();
    if (this.readmeFallbackCache.has(name)) {
      return this.readmeFallbackCache.get(name);
    }

    const deadline = Date.now() + 15000;
    for (const url of getGitHubReadmeCandidates(name, registry)) {
      if (Date.now() >= deadline) return '';
      try {
        const text = await network.text(url, { headers: { accept: 'text/plain' } });
        if (isUsefulReadme(text)) {
          const readme = await resolveReadmeAssetUrls(text, url, network);
          network.throwIfCancelled();
          this.readmeFallbackCache.set(name, readme);
          return readme;
        }
      } catch (error) {
        if (isCancellation(error)) throw error;
        // Only a missing file warrants trying another path on the same host.
        if (getErrorMessage(error) !== 'HTTP 404') return '';
        reportOptionalFailure(`README fallback lookup failed for ${url}`, error);
      }
    }

    this.readmeFallbackCache.set(name, '');
    return '';
  }

  findKnownDependency(name) {
    return this.allDependencies.find((dependency) => dependency.name === name);
  }

  async getPackageDependencies(dependency) {
    if (this.offline || dependency.registryError) {
      const parent = this.lockInfo.paths.get(dependency.lockPath);
      return Object.entries(parent?.dependencies || {}).map(([name, currentVersion]) => {
        const lock = resolveLockDependency(dependency.lockPath, name, this.lockInfo);
        return this.dashboardCache.preview({
          name,
          currentVersion,
          parentName: dependency.name,
          type: 'dependencies',
          resolvedVersion: lock?.version || '',
          ...getLockPackageDetailFields(lock, this.lockInfo),
          auditStatus: 'unknown',
          updateType: 'unknown'
        });
      });
    }
    const network = this.network;
    const security = this.security;
    const lockInfo = this.lockInfo;
    const cacheKey = `${dependency.name}@${dependency.resolvedVersion || dependency.currentVersion || 'latest'}`;
    const cached = this.dependencyCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const registry = await this.getRegistryPackage(dependency.name, network);
    const versionInfo = resolveVersionInfo(
      registry,
      dependency.resolvedVersion || dependency.currentVersion
    );
    const dependencies = versionInfo.manifest?.dependencies
      ? versionInfo.manifest.dependencies
      : {};
    const entries = Object.entries(dependencies)
      .map(([name, currentVersion]) => ({
        name,
        currentVersion,
        type: 'dependencies',
        parentName: dependency.name,
        parentVersion: dependency.resolvedVersion || '',
        parentRange: dependency.currentVersion,
        resolvedFromVersion: versionInfo.version
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const result = await mapWithConcurrency(entries, 8, async (entry) => {
      network.throwIfCancelled();
      const lockPackage = dependency.lockPath
        ? resolveLockDependency(dependency.lockPath, entry.name, lockInfo)
        : null;
      return this.enrichDependency(entry, lockPackage, lockInfo, network);
    });

    network.throwIfCancelled();
    await security.enrichDependencies(result, lockInfo);
    network.throwIfCancelled();

    this.dependencyCache.set(cacheKey, result);
    return result;
  }

  findLockPackageForChild(parentDependency, childName) {
    const parentLockPath = parentDependency?.lockPath ? parentDependency.lockPath : '';
    return parentLockPath ? resolveLockDependency(parentLockPath, childName, this.lockInfo) : null;
  }

  async getRegistryPackage(name: string, network = this.network): Promise<RegistryPackage> {
    network.throwIfCancelled();
    const cached = this.registryCache.get(name);
    if (cached) {
      return cached;
    }

    const url = `${REGISTRY_BASE_URL}/${encodeURIComponent(name)}`;
    const data = await network.json(url, { headers: { accept: 'application/json' } });
    network.throwIfCancelled();
    const normalized = {
      name,
      description: data.description || '',
      latestVersion: data['dist-tags']?.latest ? data['dist-tags'].latest : '',
      distTags: data['dist-tags'] || {},
      time: data.time || {},
      versions: data.versions || {},
      readme: data.readme || '',
      readmeFilename: data.readmeFilename || '',
      homepage: data.homepage || '',
      repository: normalizeRepositoryUrl(data.repository),
      license: data.license || '',
      author: normalizePerson(data.author),
      publisher: normalizePerson(data._npmUser),
      maintainers: Array.isArray(data.maintainers)
        ? data.maintainers.map(normalizePerson).filter(Boolean)
        : [],
      keywords: Array.isArray(data.keywords) ? data.keywords.filter(Boolean) : [],
      createdAt: data.time?.created ? data.time.created : '',
      modifiedAt: data.time?.modified ? data.time.modified : '',
      versionCount: data.versions ? Object.keys(data.versions).length : 0
    };

    this.registryCache.set(name, normalized);
    return normalized;
  }

  getSelectedLabel() {
    if (this.allProjects) return t('All projects ({0})', this.packageFiles.length);
    const packageFile = this.packageFiles.find((file) => file.path === this.selectedPackageJson);
    return packageFile ? packageFile.label : this.selectedPackageJson;
  }

  getState() {
    return {
      type: 'state',
      allProjects: this.allProjects,
      offline: this.offline,
      differenceCount: this.differenceCount,
      projectCount: this.packageFiles.length,
      packageFiles:
        this.packageFiles.length > 1
          ? [
              { path: ALL_PROJECTS, label: t('All projects ({0})', this.packageFiles.length) },
              ...this.packageFiles
            ]
          : this.packageFiles,
      selectedPackageJson: this.selectedPackageJson,
      selectedLabel: this.getSelectedLabel(),
      filter: this.filter,
      riskFilter: this.riskFilter,
      updateFilter: this.updateFilter,
      licenseFilter: this.licenseFilter,
      licenseOptions: getLicenseOptions(this.allDependencies),
      searchQuery: this.searchQuery,
      dependencyCounts: this.dependencyCounts,
      isLoading: this.isLoading,
      viewRevision: this.viewRevision,
      loadingStopped: this.loadingStopped,
      stopReason: this.loadingStopped ? this.stopReason : undefined,
      cacheStats: this.getCacheStats(),
      packageManager: this.packageManager,
      lockInfo: {
        exists: this.lockInfo.exists,
        path: this.lockInfo.path,
        label: this.lockInfo.path ? vscode.workspace.asRelativePath(this.lockInfo.path, false) : '',
        lockfileVersion: this.lockInfo.lockfileVersion,
        packageCount: this.lockInfo.packageCount,
        error: this.lockInfo.error,
        packageManager: this.packageManager
      },
      dependencies: this.allDependencies,
      message: this.message
    };
  }

  async getUpdateContext(
    name: string,
    packageJsonPath: string,
    cache: import('./lib/types').UpdateCache = new Map()
  ): Promise<UpdateContext> {
    if (!this.packageFiles.some((file) => file.path === packageJsonPath)) {
      throw new Error(t('Select a package.json before running an update.'));
    }
    if (
      vscode.workspace.textDocuments.some(
        (document) => document.uri.fsPath === packageJsonPath && document.isDirty
      )
    ) {
      throw new Error(t('Save package.json before running an update or reading its result.'));
    }
    if (!cache.has(packageJsonPath)) {
      const packageJson = await readPackageJson(packageJsonPath);
      const lockInfo = await readProjectLock(packageJsonPath, packageJson, this.packageFiles);
      const byName = new Map<string, Dependency[]>();
      for (const entry of collectDependencyEntries(packageJson, 'all')) {
        const items = byName.get(entry.name) ?? [];
        items.push(entry);
        byName.set(entry.name, items);
      }
      cache.set(packageJsonPath, {
        byName,
        lockInfo,
        manifestSignature: JSON.stringify(packageJson)
      });
    }
    const snapshot = cache.get(packageJsonPath);
    if (!snapshot) throw new Error(t('Select a package.json before running an update.'));
    const { byName, lockInfo, manifestSignature } = snapshot;
    const entries = byName.get(name) || [];
    if (entries.length !== 1)
      throw new Error(t('{0} must belong to exactly one direct dependency group.', name));
    const dependency = entries[0];
    return {
      name,
      packageJsonPath,
      range: dependency.currentVersion,
      type: dependency.type,
      resolvedVersion: resolveLockDependency('', name, lockInfo)?.version || '',
      packageManager: lockInfo.packageManager,
      manifestSignature
    };
  }

  emit(reason = 'state') {
    if (reason === 'state') this.viewRevision++;
    this.emitter.fire(reason);
  }

  dispose() {
    this.loadId = (this.loadId || 0) + 1;
    this.network.cancel();
    this.emitter.dispose();
  }

  getCacheStats() {
    return {
      registry: this.registryCache.size,
      dependencies: this.dependencyCache.size,
      ...this.security.getCacheStats(),
      readme: this.readmeFallbackCache.size,
      downloads: this.downloadCache.size
    };
  }
}

class DependenciesTreeProvider {
  emitter: vscode.EventEmitter<void>;
  model: NpmWorkspaceModel;
  onDidChangeTreeData: vscode.Event<void>;
  constructor(model) {
    this.model = model;
    this.emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.emitter.event;
  }

  refresh() {
    this.emitter.fire();
  }

  getTreeItem(item) {
    return item;
  }

  async getChildren(item) {
    if (item?.dependency) {
      if (item.ancestry.includes(item.dependency.name)) {
        return [
          new MessageTreeItem(
            t('Circular dependency: {0}', [...item.ancestry, item.dependency.name].join(' > '))
          )
        ];
      }

      try {
        const dependencies = filterDependencyEntries(
          await this.model.getPackageDependencies(item.dependency),
          this.model.searchQuery
        );
        if (!dependencies.length) {
          return [
            new MessageTreeItem(
              t(
                'No dependencies for {0}@{1}',
                item.dependency.name,
                item.dependency.resolvedVersion || item.dependency.currentVersion || 'latest'
              )
            )
          ];
        }

        const ancestry = [...item.ancestry, item.dependency.name];
        return dependencies.map((dependency) => new DependencyTreeItem(dependency, ancestry));
      } catch (error) {
        if (isCancellation(error)) return [];
        return [new MessageTreeItem(getErrorMessage(error))];
      }
    }

    if (
      this.model.message &&
      !(this.model.isLoading && this.model.hasData && this.model.dependencies.length)
    ) {
      return [new MessageTreeItem(this.model.message)];
    }

    if (!this.model.selectedPackageJson) {
      return [new MessageTreeItem(t('No package.json selected'))];
    }

    if (!this.model.dependencies.length) {
      return [
        new MessageTreeItem(
          this.model.searchQuery ? t('No packages match search') : t('No dependencies found')
        )
      ];
    }

    return this.model.dependencies.map((dependency) => new DependencyTreeItem(dependency, []));
  }
}

class DependencyTreeItem extends vscode.TreeItem {
  ancestry: string[];
  dependency: Dependency & { dependencyPath: string };
  constructor(dependency, ancestry) {
    super(
      dependency.name,
      dependency.projectPath
        ? vscode.TreeItemCollapsibleState.None
        : vscode.TreeItemCollapsibleState.Collapsed
    );
    this.dependency = {
      ...dependency,
      dependencyPath: [...ancestry, dependency.name].join(' > '),
      dependencyDepth: ancestry.length
    };
    this.ancestry = ancestry;
    this.description = [
      dependency.versionDifference ? '⚠' : '',
      dependency.projectLabel,
      getTreeDescription(this.dependency, ancestry)
    ]
      .filter(Boolean)
      .join(' · ');
    this.tooltip = getTreeTooltip(this.dependency, ancestry);
    this.contextValue = ancestry.length ? 'transitiveDependency' : 'dependency';
    this.command = {
      command: 'workspaceNpmSidebar.openPackage',
      title: t('Open Package'),
      arguments: [this.dependency]
    };
    this.iconPath = getDependencyIcon(this.dependency);
  }
}

class MessageTreeItem extends vscode.TreeItem {
  constructor(message) {
    super(message, vscode.TreeItemCollapsibleState.None);
    this.tooltip = message;
  }
}

class DashboardPanel {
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

    this.panel.webview.onDidReceiveMessage(
      async (message: import('./lib/types').DashboardCommand) => {
        try {
          switch (message.type) {
            case 'setOffline':
              if (!this.updater.busy && typeof message.enabled === 'boolean')
                await this.model.setOffline(message.enabled);
              break;
            case 'checkLoad':
              if (this.detailRequest) {
                this.post(this.detailRequest.message);
                break;
              }
              if (this.model.checkLoad(message.revision)) {
                this.post({
                  type: 'loadProgress',
                  revision: message.revision,
                  completed: this.model.registryProgress?.completed
                });
              } else {
                this.update();
              }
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
              if (this.detailCopy && this.detailCopy.name === message.name) {
                await copyPackageInfo(vscode, this.detailCopy.items);
              }
              break;
            case 'openPackage':
              if (message.projectPath) {
                if (!this.model.allProjects) break;
                const entry = this.model.allDependencies.find(
                  (item) =>
                    item.name === message.name &&
                    item.projectPath === message.projectPath &&
                    item.type === message.dependencyType
                );
                if (entry) await this.showPackage(entry.name, entry);
              } else await this.showPackage(message.name);
              break;
            case 'runBatch': {
              const model = this.model;
              const indices = message.indices;
              const selected = model.selectedPackageJson;
              if (
                !selected ||
                model.offline ||
                model.isLoading ||
                model.viewRevision !== message.viewRevision ||
                message.packageJsonPath !== model.selectedPackageJson ||
                !Array.isArray(indices) ||
                !indices.length ||
                indices.length > model.allDependencies.length ||
                new Set(indices).size !== indices.length ||
                !indices.every(
                  (i) => Number.isSafeInteger(i) && model.allDependencies[i]?.batchEligible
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
                })
              );
              break;
            }
            case 'runUpdate':
              if (
                this.model.offline ||
                this.model.allProjects ||
                message.packageJsonPath !== this.model.selectedPackageJson
              ) {
                throw new Error(t('The selected project changed. Choose the dependency again.'));
              }
              await this.updater.run(message.name, message.packageJsonPath);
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
      }
    );

    this.update();
  }

  async showPackage(name: string, dependency?: Dependency, refresh = false) {
    if (this.model.allProjects) {
      if (!dependency?.projectPath) return;
      this.model.searchQuery = '';
      await this.model.selectPackageJson(dependency.projectPath);
      if (this.model.selectedPackageJson !== dependency.projectPath) return;
      const group = dependency.type;
      dependency = this.model.allDependencies.find(
        (item) => item.name === name && item.type === group
      );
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

async function findPackageJsonFiles() {
  const files = await vscode.workspace.findFiles(
    '**/package.json',
    '{**/node_modules/**,**/.git/**,**/dist/**,**/out/**,**/build/**}',
    500
  );

  return files
    .map((uri) => ({
      path: uri.fsPath,
      label: vscode.workspace.asRelativePath(
        uri,
        (vscode.workspace.workspaceFolders?.length || 0) > 1
      ),
      isWorkspaceRootPackageJson: isWorkspaceRootPackageJson(uri)
    }))
    .sort((a, b) => {
      if (a.isWorkspaceRootPackageJson !== b.isWorkspaceRootPackageJson) {
        return a.isWorkspaceRootPackageJson ? -1 : 1;
      }
      return a.label.localeCompare(b.label);
    });
}

function isWorkspaceRootPackageJson(uri) {
  return (vscode.workspace.workspaceFolders || []).some((folder) => {
    return (
      path.dirname(uri.fsPath) === folder.uri.fsPath && path.basename(uri.fsPath) === 'package.json'
    );
  });
}

async function readPackageJson(fsPath: string): Promise<Manifest> {
  const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(fsPath));
  return JSON.parse(Buffer.from(bytes).toString('utf8'));
}

async function readProjectLock(packageJsonPath, packageJson, files, cache = new Map()) {
  const directory = path.dirname(packageJsonPath);
  const local = await readLockInfo(directory, packageJson, cache);
  if (local.exists || local.error) return local;
  const parents = files
    .filter((file) =>
      path.resolve(directory).startsWith(path.resolve(path.dirname(file.path)) + path.sep)
    )
    .sort((a, b) => b.path.length - a.path.length);
  for (const parent of parents) {
    const rootDir = path.dirname(parent.path);
    const member = path.relative(rootDir, directory).split(path.sep).join('/');
    if (!cache.has(parent.path))
      cache.set(
        parent.path,
        readPackageJson(parent.path).catch(() => ({}))
      );
    const root = await cache.get(parent.path);
    const shared = await readLockInfo(rootDir, root, cache, member, packageJson);
    if (!shared.exists) continue;
    if (
      local.packageManager.source === 'packageManager' &&
      local.packageManager.id !== shared.packageManager.id
    )
      return local;
    if (shared.packageManager.id !== 'npm') return shared.memberMatched ? shared : local;
    return projectLock({ lockInfo: local, packageJson, packageJsonPath }, [
      { lockInfo: shared, packageJsonPath: parent.path }
    ]);
  }
  return local;
}

async function readLockInfo(directory, root, cache, member = '.', manifest = root) {
  if (!cache.has(directory)) cache.set(directory, findLockfiles(directory));
  const manager = detectPackageManager(root, await cache.get(directory));
  const lockPath = path.join(
    directory,
    manager.lockfile || PACKAGE_MANAGERS[manager.id].lockfiles[0]
  );
  const info = createMissingLockInfo(lockPath, manager);
  if (!manager.hasLockfile) return info;
  if (manager.id === 'npm') {
    if (!cache.has(lockPath)) cache.set(lockPath, readNpmPackageLock(lockPath, manager));
    return cache.get(lockPath);
  }
  info.exists = true;
  info.directOnly = true;
  if (manager.lockfile === 'bun.lockb') return info;
  try {
    if (!cache.has(lockPath))
      cache.set(
        lockPath,
        vscode.workspace.fs
          .readFile(vscode.Uri.file(lockPath))
          .then((bytes) => parseLock(manager.id, Buffer.from(bytes).toString('utf8')))
      );
    const data = await cache.get(lockPath);
    info.memberMatched = matchesMember(manager.id, data, member, root);
    if (!info.memberMatched) return info;
    info.lockfileVersion = data?.lockfileVersion || data?.get?.('__metadata')?.version || '';
    for (const { name, currentVersion, type } of collectDependencyEntries(manifest, 'all')) {
      const version = directVersion(manager.id, data, member, name, currentVersion, type);
      if (!version) continue;
      setLockPackage(
        info.packages,
        normalizeLockPackage(
          name,
          { version, dev: type === 'devDependencies' },
          `node_modules/${name}`
        )
      );
    }
    info.packageCount = info.packages.size;
  } catch (error) {
    info.error = getErrorMessage(error);
  }
  return info;
}

async function findLockfiles(directory) {
  const lockfiles = [
    ...new Set(Object.values(PACKAGE_MANAGERS).flatMap((manager) => manager.lockfiles))
  ];
  const results = await Promise.all(
    lockfiles.map(async (lockfile) => {
      try {
        const stat = await vscode.workspace.fs.stat(
          vscode.Uri.file(path.join(directory, lockfile))
        );
        return isFileType(stat.type) ? lockfile : '';
      } catch {
        return '';
      }
    })
  );

  return results.filter(Boolean);
}

function isFileType(type) {
  return (
    type === vscode.FileType.File || type === vscode.FileType.File + vscode.FileType.SymbolicLink
  );
}

async function readNpmPackageLock(lockPath, packageManager) {
  const lockInfo = createMissingLockInfo(lockPath, packageManager);

  try {
    const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(lockPath));
    lockInfo.signature = createHash('sha256').update(bytes).digest('hex');
    const lock = JSON.parse(Buffer.from(bytes).toString('utf8'));
    lockInfo.exists = true;
    lockInfo.lockfileVersion = lock.lockfileVersion || '';

    if (lock.packages) {
      const members = new Set<string>();
      lockInfo.members = members;
      Object.entries<RawLockPackage>(lock.packages).forEach(([packagePath, info]) => {
        if (!packagePath.split('/').includes('node_modules')) {
          if (packagePath) members.add(packagePath);
          return;
        }
        if (!info?.version) {
          return;
        }

        const name = packagePath.split('node_modules/').at(-1) || '';
        setLockPackage(lockInfo.packages, normalizeLockPackage(name, info, packagePath));
      });
      lockInfo.packageCount = lockInfo.packages.size;
      return lockInfo;
    }

    if (lock.dependencies) {
      collectLockDependencyInfo(lock.dependencies, lockInfo.packages);
    }
  } catch (error) {
    lockInfo.error =
      error && typeof error === 'object' && 'code' in error && error.code === 'FileNotFound'
        ? ''
        : getErrorMessage(error);
    return lockInfo;
  }

  lockInfo.packageCount = lockInfo.packages.size;
  return lockInfo;
}

function createMissingLockInfo(
  lockPath: string,
  packageManager = detectPackageManager({}, [])
): LockInfo {
  const paths = new Map<string, LockPackage>();
  const packages = Object.assign(new Map<string, LockPackage>(), { paths });

  return {
    exists: false,
    path: lockPath,
    lockfileVersion: '',
    packageCount: 0,
    packages,
    paths,
    error: '',
    packageManager
  };
}

function normalizeLockPackage(name: string, info, packagePath: string): LockPackage {
  return {
    name,
    path: packagePath || '',
    version: info.version || '',
    resolved: info.resolved || '',
    integrity: info.integrity || '',
    dev: Boolean(info.dev),
    optional: Boolean(info.optional),
    peer: Boolean(info.peer),
    dependencies: info.dependencies || {},
    optionalDependencies: info.optionalDependencies || {},
    peerDependencies: info.peerDependencies || {},
    depth: getLockPackageDepth(packagePath)
  };
}

function getDependencyLockStatus(lockPackage, lockInfo) {
  if (lockPackage?.version) {
    return 'locked';
  }
  if (lockInfo?.exists && lockInfo.packageManager?.id !== 'npm') {
    return 'notParsed';
  }
  return 'unlocked';
}

function getLockPackageDepth(packagePath) {
  return String(packagePath || '').split('node_modules/').length - 1;
}

function collectLockDependencyInfo(
  dependencies: Record<string, RawLockPackage>,
  packages: Map<string, LockPackage>,
  parentPath = 'node_modules'
) {
  Object.entries(dependencies || {}).forEach(([name, info]) => {
    if (info?.version) {
      const packagePath = `${parentPath}/${name}`;
      setLockPackage(packages, normalizeLockPackage(name, info, packagePath));
    }
    if (info?.dependencies) {
      collectLockDependencyInfo(info.dependencies, packages, `${parentPath}/${name}/node_modules`);
    }
  });
}

function setLockPackage(packages, packageInfo) {
  if (packages.paths) {
    packages.paths.set(packageInfo.path, packageInfo);
  }

  const existing = packages.get(packageInfo.name);
  if (!existing || packageInfo.depth < existing.depth) {
    packages.set(packageInfo.name, packageInfo);
  }
}

function collectDependencyEntries(packageJson: Manifest, filter: string): Dependency[] {
  const groups: [DependencyType, Ranges][] = [
    ['dependencies', packageJson.dependencies || {}],
    ['devDependencies', packageJson.devDependencies || {}]
  ];

  return groups
    .filter(([type]) => filter === 'all' || filter === type)
    .flatMap(([type, deps]) =>
      Object.entries(deps).map(([name, currentVersion]) => ({
        name,
        currentVersion,
        type
      }))
    )
    .sort((a, b) => a.name.localeCompare(b.name));
}

function filterDependencyType(entries, filter) {
  if (filter === 'all') {
    return entries;
  }
  return entries.filter((entry) => entry.type === filter);
}

function filterDependencyRisk(entries, filter) {
  if (filter === 'all') {
    return entries;
  }

  return entries.filter((entry) => {
    if (filter === 'vulnerable') {
      return (
        entry.auditStatus === 'vulnerable' ||
        entry.transitiveVulnerabilityCount > 0 ||
        (entry.osvVulnerabilities || []).length ||
        (entry.transitiveOsvVulnerabilities || []).length ||
        entry.securitySignals?.kev?.length
      );
    }
    if (filter === 'deprecated') {
      return entry.deprecated;
    }
    if (filter === 'notChecked') {
      return entry.auditStatus === 'unknown';
    }
    if (filter === 'ok') {
      return (
        !entry.deprecated &&
        entry.auditStatus !== 'vulnerable' &&
        entry.auditStatus !== 'unknown' &&
        !entry.transitiveVulnerabilityCount &&
        !(entry.osvVulnerabilities || []).length &&
        !(entry.transitiveOsvVulnerabilities || []).length &&
        !entry.securitySignals?.kev?.length
      );
    }
    return true;
  });
}

function filterDependencyUpdate(entries, filter) {
  if (!filter || filter === 'all') {
    return entries;
  }

  return entries.filter((entry) => {
    if (filter === 'update') {
      return ['major', 'minor', 'patch'].includes(entry.updateType);
    }
    return entry.updateType === filter;
  });
}

function filterDependencyLicense(entries, filter) {
  if (!filter || filter === 'all') {
    return entries;
  }

  return entries.filter((entry) => getLicenseFilterValue(entry.license) === filter);
}

function normalizeFilterState(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    filter: normalizeDependencyFilter(source.filter),
    riskFilter: normalizeRiskFilter(source.riskFilter),
    updateFilter: normalizeUpdateFilter(source.updateFilter),
    licenseFilter: normalizeLicenseFilter(source.licenseFilter),
    searchQuery: String(source.searchQuery || '')
  };
}

function normalizeDependencyFilter(value) {
  return ['all', 'dependencies', 'devDependencies'].includes(value) ? value : 'all';
}

function normalizeRiskFilter(value) {
  return ['all', 'vulnerable', 'deprecated', 'notChecked', 'ok'].includes(value) ? value : 'all';
}

function normalizeUpdateFilter(value) {
  return ['all', 'update', 'major', 'minor', 'patch', 'current'].includes(value) ? value : 'all';
}

function normalizeLicenseFilter(value) {
  const normalized = String(value || 'all').trim();
  return normalized || 'all';
}

function getLicenseOptions(entries) {
  const counts = new Map();
  entries.forEach((entry) => {
    const value = getLicenseFilterValue(entry.license);
    counts.set(value, (counts.get(value) || 0) + 1);
  });

  return [...counts.entries()]
    .map(([value, count]) => ({
      value,
      label: value === '__unknown__' ? t('Unknown') : value,
      count
    }))
    .sort((a, b) => {
      if (a.value === '__unknown__') {
        return 1;
      }
      if (b.value === '__unknown__') {
        return -1;
      }
      return a.label.localeCompare(b.label);
    });
}

function getLicenseFilterValue(license) {
  const value = normalizeLicenseValue(license);
  return value || '__unknown__';
}

function normalizeLicenseValue(license) {
  if (Array.isArray(license)) {
    return license.map(normalizeLicenseValue).filter(Boolean).join(', ');
  }

  if (license && typeof license === 'object') {
    return normalizeLicenseValue(license.type || license.name || '');
  }

  return String(license || '').trim();
}

function getDependencyCounts(packageJson) {
  return {
    dependencies: Object.keys(packageJson.dependencies || {}).length,
    devDependencies: Object.keys(packageJson.devDependencies || {}).length
  };
}

function getVersionStatus(currentRange, latestVersion) {
  const current = String(currentRange || '').replace(/^[~^<>=\s]+/, '');
  if (!latestVersion) {
    return 'unknown';
  }
  if (current === latestVersion) {
    return 'current';
  }
  return 'update';
}

function getUpdateInfo(currentRange, latestVersion) {
  const current = parseSemver(currentRange);
  const latest = parseSemver(latestVersion);

  if (!current || !latest) {
    return { type: 'unknown', label: latestVersion ? 'update' : 'unknown' };
  }
  if (
    current.major === latest.major &&
    current.minor === latest.minor &&
    current.patch === latest.patch
  ) {
    return { type: 'current', label: 'current' };
  }
  if (latest.major > current.major) {
    return { type: 'major', label: 'major' };
  }
  if (latest.major === current.major && latest.minor > current.minor) {
    return { type: 'minor', label: 'minor' };
  }
  if (
    latest.major === current.major &&
    latest.minor === current.minor &&
    latest.patch > current.patch
  ) {
    return { type: 'patch', label: 'patch' };
  }
  return { type: 'current', label: 'current' };
}

function parseSemver(value) {
  const normalized = String(value || '').replace(/^[~^<>=\s]+/, '');
  const semverPattern = /^(\d{1,10})\.(\d{1,10})\.(\d{1,10})(?:\D|$)/;
  const match = semverPattern.exec(normalized);
  if (!match) {
    return null;
  }
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10)
  };
}

function getPublishedAt(timeMap, version) {
  if (!timeMap || !version || !timeMap[version]) {
    return '';
  }
  return timeMap[version];
}

function resolveDetailReadme(registryReadme, fallbackReadme, useRegistryReadme) {
  if (useRegistryReadme) {
    return registryReadme;
  }
  return fallbackReadme || t('This package does not publish README content to the npm registry.');
}

function getDependencyDetailFields(dependency) {
  const source = dependency || {};
  return {
    type: source.type || '',
    currentVersion: source.currentVersion || '',
    dependencyPath: source.dependencyPath || '',
    dependencyDepth: Number.isFinite(source.dependencyDepth) ? source.dependencyDepth : 0,
    parentName: source.parentName || '',
    parentVersion: source.parentVersion || '',
    parentRange: source.parentRange || '',
    resolvedFromVersion: source.resolvedFromVersion || ''
  };
}

function getDependencyType(dependency) {
  return dependency?.type || 'dependencies';
}

function getLockPackageDetailFields(lockPackage, lockInfo) {
  return {
    lockStatus: lockPackage?.lockStatus || getDependencyLockStatus(lockPackage, lockInfo),
    lockPath: getPreferredLockValue(lockPackage, 'lockPath', 'path'),
    lockResolved: getPreferredLockValue(lockPackage, 'lockResolved', 'resolved'),
    lockIntegrity: getPreferredLockValue(lockPackage, 'lockIntegrity', 'integrity'),
    lockDev: Boolean(lockPackage?.lockDev || lockPackage?.dev),
    lockOptional: Boolean(lockPackage?.lockOptional || lockPackage?.optional),
    lockPeer: Boolean(lockPackage?.lockPeer || lockPackage?.peer)
  };
}

function getPreferredLockValue(lockPackage, preferredKey, fallbackKey) {
  return lockPackage?.[preferredKey] || lockPackage?.[fallbackKey] || '';
}

function getDetailLockInfo(lockInfo, packageManager) {
  return {
    exists: lockInfo.exists,
    path: lockInfo.path,
    label: lockInfo.path ? vscode.workspace.asRelativePath(lockInfo.path, false) : '',
    lockfileVersion: lockInfo.lockfileVersion,
    packageCount: lockInfo.packageCount,
    error: lockInfo.error,
    packageManager
  };
}

function getRegistryDetailFields(registry, versionInfo) {
  const deprecatedMessage = versionInfo.manifest?.deprecated || '';
  return {
    homepage: registry.homepage,
    repository: registry.repository,
    license: registry.license,
    author: registry.author,
    publisher: registry.publisher,
    maintainers: registry.maintainers,
    keywords: registry.keywords,
    distTags: registry.distTags,
    createdAt: registry.createdAt,
    modifiedAt: registry.modifiedAt,
    versionCount: registry.versionCount,
    deprecated: Boolean(deprecatedMessage),
    deprecatedMessage
  };
}

function renderReadmeHtml(readme) {
  return sanitizeReadmeHtml(markdown.render(String(readme || '')));
}

async function resolveReadmeAssetUrls(readme, readmeUrl, network) {
  const baseUrl = getReadmeBaseUrl(readmeUrl);
  if (!baseUrl) {
    return readme;
  }
  const assetUrlMap = await getReadmeAssetUrlMap(readme, readmeUrl, baseUrl, network);

  return String(readme || '')
    .replace(/(!?\[[^\]\r\n]{0,1000}]\()([^)\s]{1,2048})(\))/g, (_match, prefix, url, suffix) => {
      return `${prefix}${resolveReadmeUrl(url, baseUrl, assetUrlMap)}${suffix}`;
    })
    .replace(/^([ \t]{0,32}\[[^\]\r\n]{1,1000}]:[ \t]*)(\S{1,2048})/gm, (_match, prefix, url) => {
      return `${prefix}${resolveReadmeUrl(url, baseUrl, assetUrlMap)}`;
    })
    .replace(/\s(src|href)\s*=\s*(['"])([^'"]+)\2/gi, (_match, attr, quote, url) => {
      return ` ${attr}=${quote}${resolveReadmeUrl(url, baseUrl, assetUrlMap)}${quote}`;
    })
    .replace(/\ssrcset\s*=\s*(['"])([^'"]+)\1/gi, (_match, quote, value) => {
      const resolved = value
        .split(',')
        .map((part) => {
          const pieces = part.trim().split(/\s+/);
          if (!pieces[0]) {
            return '';
          }
          return [resolveReadmeUrl(pieces[0], baseUrl, assetUrlMap), ...pieces.slice(1)].join(' ');
        })
        .filter(Boolean)
        .join(', ');
      return ` srcset=${quote}${resolved}${quote}`;
    });
}

async function getReadmeAssetUrlMap(readme, readmeUrl, baseUrl, network) {
  const rootBaseUrl = getGitHubRawRootBaseUrl(readmeUrl);
  if (!rootBaseUrl || rootBaseUrl === baseUrl) {
    return new Map();
  }

  const urls = getReadmeRelativeAssetUrls(readme);
  const entries = await Promise.all(
    urls.map(async (url): Promise<[string, string]> => {
      const primary = resolveReadmeUrl(url, baseUrl);
      const fallback = resolveReadmeUrl(url, rootBaseUrl);
      if (primary === fallback || (await canFetchAsset(primary, network))) {
        return [url, primary];
      }
      if (await canFetchAsset(fallback, network)) {
        return [url, fallback];
      }
      return [url, primary];
    })
  );
  return new Map(entries);
}

function getReadmeRelativeAssetUrls(readme) {
  const urls = new Set<string>();
  const patterns = [
    /!\[[^\]]*]\(([^)\s]+)\)/g,
    /\s(?:src|href)\s*=\s*['"]([^'"]+)['"]/gi,
    /\ssrcset\s*=\s*['"]([^'"]+)['"]/gi
  ];

  patterns.forEach((pattern) => {
    for (const match of String(readme || '').matchAll(pattern)) {
      String(match[1] || '')
        .split(',')
        .forEach((part) => {
          const url = part.trim().split(/\s+/)[0];
          if (isRelativeAssetUrl(url)) {
            urls.add(url);
          }
        });
    }
  });
  return [...urls];
}

function isRelativeAssetUrl(url) {
  return (
    Boolean(url) &&
    !url.startsWith('#') &&
    !/^(https?:|mailto:|data:)/i.test(url) &&
    /\.(svg|png|jpe?g|gif|webp|avif)(?:[?#].*)?$/i.test(url)
  );
}

function getGitHubRawRootBaseUrl(readmeUrl) {
  const rawRootPattern = /^(https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[^/]+\/)/i;
  const match = rawRootPattern.exec(String(readmeUrl || ''));
  return match ? match[1] : '';
}

async function canFetchAsset(url, network) {
  try {
    if (await network.request(url, { method: 'HEAD' }, (response) => response.ok)) {
      return true;
    }
  } catch (error) {
    if (isCancellation(error)) throw error;
    reportOptionalFailure(`Asset HEAD request failed for ${url}; retrying with GET`, error);
  }

  try {
    return await network.request(url, {}, async (response) => {
      await response.body?.cancel();
      return response.ok;
    });
  } catch (error) {
    if (isCancellation(error)) throw error;
    reportOptionalFailure(`Asset GET request failed for ${url}`, error);
    return false;
  }
}

function getReadmeBaseUrl(readmeUrl) {
  try {
    return new URL('.', readmeUrl).href;
  } catch (error) {
    reportOptionalFailure(`Invalid README base URL: ${readmeUrl}`, error);
    return '';
  }
}

function resolveReadmeUrl(value, baseUrl, assetUrlMap = new Map()) {
  const url = String(value || '').trim();
  if (assetUrlMap.has(url)) {
    return assetUrlMap.get(url);
  }
  if (!url || url.startsWith('#') || /^(https?:|mailto:|data:)/i.test(url)) {
    return value;
  }
  try {
    return new URL(url, baseUrl).href;
  } catch (error) {
    reportOptionalFailure(`Invalid relative README URL: ${url}`, error);
    return value;
  }
}

function isUsefulReadme(readme) {
  const text = String(readme || '').trim();
  if (text.length < 80) {
    return false;
  }
  if (isReadmePath(text)) {
    return false;
  }
  return !/does not publish readme content|no readme/i.test(text);
}

function isReadmePath(value) {
  const text = String(value || '').trim();
  return /^[./\w@-][\w@./-]*readme\.(md|markdown|mdx|txt)$/i.test(text);
}

// Parse untrusted README markup before sending it to the webview. Keep the
// browser-side DOMPurify pass as an independent boundary.
function sanitizeReadmeHtml(html) {
  return sanitizeHtml(html, {
    allowedTags: [
      ...sanitizeHtml.defaults.allowedTags,
      'img',
      'picture',
      'source',
      'details',
      'summary',
      'del'
    ],
    allowedAttributes: {
      a: ['href', 'title'],
      img: ['src', 'srcset', 'alt', 'title', 'width', 'height'],
      source: ['srcset', 'media', 'type'],
      ol: ['start'],
      td: ['align', 'colspan', 'rowspan'],
      th: ['align', 'colspan', 'rowspan']
    },
    allowedSchemes: ['https'],
    allowedSchemesByTag: { a: ['http', 'https', 'mailto'] },
    allowProtocolRelative: false,
    nonTextTags: [
      'script',
      'style',
      'textarea',
      'option',
      'iframe',
      'object',
      'form',
      'button',
      'select'
    ]
  });
}

function getTreeDescription(dependency, ancestry = []) {
  const flags: string[] = [];
  if (
    dependency.updateType &&
    dependency.updateType !== 'current' &&
    dependency.updateType !== 'unknown'
  ) {
    flags.push(t(dependency.updateType));
  }
  if (dependency.lockStatus === 'unlocked') {
    flags.push(t('unlocked'));
  }
  if (dependency.deprecated) {
    flags.push(t('deprecated'));
  }
  if (dependency.auditStatus === 'vulnerable') {
    flags.push(dependency.maxSeverity ? t(dependency.maxSeverity) : t('Vulnerable'));
  }
  if (dependency.transitiveVulnerabilityCount) {
    flags.push(t('{0} transitive', dependency.transitiveVulnerabilityCount));
  }

  const versionText = getTreeVersionText(dependency);
  const parentText = dependency.parentName
    ? `via ${dependency.parentName}@${dependency.parentVersion || dependency.resolvedFromVersion || 'unknown'}`
    : '';
  const depthText = ancestry.length ? t('depth {0}', ancestry.length) : t('direct');
  return [versionText, parentText || depthText, flags.join(', ')].filter(Boolean).join('  ');
}

function getTreeTooltip(dependency, ancestry = []) {
  const dependencyPath = [...ancestry, dependency.name];
  const lines = [
    dependency.name,
    `${t('Type')}: ${ancestry.length ? t('transitive dependency') : t('direct dependency')}`,
    `${t('Path')}: ${dependencyPath.join(' > ')}`,
    `${t('Depth')}: ${ancestry.length}`,
    `${t('Required')}: ${dependency.currentVersion}`,
    `${t('Resolved')}: ${dependency.resolvedVersion || '-'}`,
    `${t('Latest')}: ${dependency.latestVersion || '-'}`,
    `${t('Update')}: ${t(dependency.updateLabel || '-')}`,
    `${t('Lock')}: ${t(dependency.lockStatus || 'unknown')}`
  ];

  if (dependency.parentName) {
    lines.push(`${t('Required by')}: ${dependency.parentName}@${dependency.parentVersion || '-'}`);
  }
  if (dependency.resolvedFromVersion) {
    lines.push(`${t('Parent manifest version')}: ${dependency.resolvedFromVersion}`);
  }

  if (dependency.lockPath) {
    lines.push(`${t('Lock path')}: ${dependency.lockPath}`);
  }
  if (dependency.lockResolved) {
    lines.push(`${t('Tarball')}: ${dependency.lockResolved}`);
  }

  if (dependency.deprecated) {
    lines.push(t('Deprecated: {0}', dependency.deprecatedMessage || 'yes'));
  }
  if (dependency.auditStatus === 'vulnerable') {
    lines.push(`${t('Vulnerabilities')}: ${dependency.vulnerabilities.length}`);
  }
  if (dependency.transitiveVulnerabilityCount) {
    lines.push(`${t('Transitive vulnerabilities')}: ${dependency.transitiveVulnerabilityCount}`);
  }
  if (dependency.auditStatus === 'unknown') {
    lines.push(t('Vulnerabilities: not checked'));
  }

  return lines.join('\n');
}

function getTreeVersionText(dependency) {
  if (
    dependency.currentVersion &&
    dependency.resolvedVersion &&
    dependency.resolvedVersion !== normalizeVersionRange(dependency.currentVersion)
  ) {
    return `${dependency.currentVersion} -> ${dependency.resolvedVersion}`;
  }
  return dependency.currentVersion || dependency.resolvedVersion || '-';
}

function normalizeVersionRange(value) {
  return String(value || '')
    .replace(/^[~^<>=\s]+/, '')
    .trim();
}

function getDependencyIcon(dependency) {
  if (dependency.auditStatus === 'vulnerable') {
    return new vscode.ThemeIcon('warning', new vscode.ThemeColor('testing.iconFailed'));
  }
  if (dependency.deprecated) {
    return new vscode.ThemeIcon('warning', new vscode.ThemeColor('testing.iconQueued'));
  }
  return new vscode.ThemeIcon(dependency.type === 'dependencies' ? 'package' : 'tools');
}

function resolveVersionInfo(registry: RegistryPackage, requestedRange?: string) {
  const versions = registry.versions || {};
  const requestedVersion = String(requestedRange || '')
    .replace(/^[~^<>=\s]+/, '')
    .trim();

  if (requestedVersion && versions[requestedVersion]) {
    return { version: requestedVersion, manifest: versions[requestedVersion] };
  }

  if (registry.latestVersion && versions[registry.latestVersion]) {
    return { version: registry.latestVersion, manifest: versions[registry.latestVersion] };
  }

  const fallbackVersion = Object.keys(versions).at(-1);
  return {
    version: fallbackVersion || '',
    manifest: fallbackVersion ? versions[fallbackVersion] : {}
  };
}

function normalizePerson(person?: string | { name?: string; username?: string; email?: string }) {
  if (!person) {
    return '';
  }
  if (typeof person === 'string') {
    return person;
  }

  const name = person.name || person.username || person.email || '';
  const email = person.email && person.email !== name ? ` <${person.email}>` : '';
  return `${name}${email}`.trim();
}

function getGitHubReadmeCandidates(packageName, registry) {
  const github = getGitHubRepoInfo(registry.homepage) || getGitHubRepoInfo(registry.repository);
  if (!github) {
    return [];
  }

  const unscopedName = packageName.split('/').at(-1);
  const packagePath = packageName.replace(/^@/, '');
  const explicitReadmePath = getExplicitReadmePath(registry);
  const paths = [
    explicitReadmePath ? explicitReadmePath.replace(/\/?readme\.(md|markdown|mdx|txt)$/i, '') : '',
    github.path,
    '',
    `packages/${unscopedName}`,
    `packages/${packagePath}`,
    unscopedName,
    packagePath
  ].filter((value, index, list) => value !== undefined && list.indexOf(value) === index);

  const refs = [github.ref, 'canary', 'main', 'master'].filter(
    (value, index, list) => value && list.indexOf(value) === index
  );
  return refs
    .flatMap((ref) =>
      paths.flatMap((readmePath) => {
        const prefix = readmePath ? `${readmePath.replace(/\/$/, '')}/` : '';
        const candidates = [
          `https://raw.githubusercontent.com/${github.owner}/${github.repo}/${ref}/${prefix}README.md`,
          `https://raw.githubusercontent.com/${github.owner}/${github.repo}/${ref}/${prefix}readme.md`
        ];
        if (explicitReadmePath) {
          candidates.unshift(
            `https://raw.githubusercontent.com/${github.owner}/${github.repo}/${ref}/${explicitReadmePath.replace(/^\//, '')}`
          );
        }
        return candidates;
      })
    )
    .filter((url, index, list) => list.indexOf(url) === index);
}

function getExplicitReadmePath(registry) {
  const candidates = [registry.readmeFilename, registry.readme];
  return candidates.find(isReadmePath) || '';
}

function getGitHubRepoInfo(value) {
  if (!value) {
    return null;
  }

  const normalized = String(value)
    .replace(/^git\+/, '')
    .replace(/^git:\/\//, 'https://')
    .replace(/\.git(#.*)?$/, '$1');

  const repositoryPattern =
    /^https:\/\/github\.com\/([^/]+)\/([^/#]+)(?:\/(?:tree|blob)\/([^/#]+)(?:\/([^#]+))?)?(?:#.*)?$/i;
  const match = repositoryPattern.exec(normalized);
  if (!match) {
    return null;
  }

  return {
    owner: match[1],
    repo: match[2].replace(/\.git$/, ''),
    ref: match[3] || 'main',
    path: match[4] || ''
  };
}

async function mapWithConcurrency(items, limit, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = await mapper(items[index], index);
      } catch (error) {
        if (isCancellation(error)) throw error;
        results[index] = {
          ...items[index],
          latestVersion: '',
          resolvedPublishedAt: '',
          latestPublishedAt: '',
          registryError: getErrorMessage(error),
          description: getErrorMessage(error),
          npmUrl: `https://www.npmjs.com/package/${items[index].name}`,
          status: 'unknown'
        };
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function getErrorMessage(error: unknown) {
  return error && typeof error === 'object' && 'message' in error && error.message
    ? String(error.message)
    : String(error);
}

function reportOptionalFailure(context, error) {
  console.warn(`[npm-dependency-manager] ${context}: ${getErrorMessage(error)}`);
}

function getNonce() {
  return randomBytes(24).toString('base64url');
}

export { activate, deactivate };
