import vscode = require('vscode');
import timers = require('node:timers');

import { DashboardCache, markVersionDifferences } from '../dashboard-cache';
import { createDependencyReportCsv } from '../dependency-report';
import { canBatchUpdate } from '../dependency-update';
import { t } from '../l10n';
import { resolveLockDependency } from '../lock-dependency';
import { isCancellation, NetworkClient } from '../network';
import { createPackageInstallCommand } from '../package-manager';
import { normalizeRepositoryUrl } from '../repository';
import { createCycloneDxSbom, createSpdxSbom } from '../sbom';
import { SecurityService } from '../security';
import type {
  Dependency,
  Filters,
  LockInfo,
  Manifest,
  PackageManager,
  Project,
  ProjectFile,
  UpdateContext
} from '../types';
import { ALL_PROJECTS, createWorkspaceArchive, mapLimited, scopedLock } from '../workspace';
import {
  collectDependencyEntries,
  filterDependencyLicense,
  filterDependencyRisk,
  filterDependencyType,
  filterDependencyUpdate,
  getDependencyCounts,
  getLicenseOptions,
  normalizeDependencyFilter,
  normalizeFilterState,
  normalizeLicenseFilter,
  normalizeLicenseValue,
  normalizeRiskFilter,
  normalizeUpdateFilter
} from './dependency-filters';
import { getErrorMessage, reportOptionalFailure } from './errors';
import {
  getDependencyDetailFields,
  getDependencyType,
  getDetailLockInfo,
  getLockPackageDetailFields,
  getRegistryDetailFields,
  normalizePerson,
  resolveDetailReadme
} from './package-detail';
import type { RegistryPackage } from './package-versions';
import {
  getPublishedAt,
  getUpdateInfo,
  getVersionStatus,
  resolveVersionInfo
} from './package-versions';
import {
  createMissingLockInfo,
  findPackageJsonFiles,
  getDependencyLockStatus,
  readPackageJson,
  readProjectLock
} from './project-files';
import {
  getGitHubReadmeCandidates,
  isUsefulReadme,
  renderReadmeHtml,
  resolveReadmeAssetUrls
} from './readme';

interface PreviousLoad {
  selection: string | undefined;
  rows: Map<string, Dependency>;
  locks: Map<string, string | undefined>;
}
const { filterDependencyEntries } = require('../../media/dependency-search') as {
  filterDependencyEntries: typeof globalThis.filterDependencyEntries;
};
const FILTER_STATE_KEY = 'workspaceNpmSidebar.filters';
const REGISTRY_BASE_URL = 'https://registry.npmjs.org';
const DOWNLOADS_API_BASE_URL = 'https://api.npmjs.org/downloads/point/last-week';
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

export class NpmWorkspaceModel {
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
    cache: import('../types').UpdateCache = new Map()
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
