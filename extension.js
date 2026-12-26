const { configureL10n, t } = require('./lib/l10n');
const vscode = require('vscode');
const { randomBytes } = require('node:crypto');
const timers = require('node:timers');
const path = require('node:path');
const MarkdownIt = require('markdown-it');
const { SecurityService } = require('./lib/security');
const { normalizeRepositoryUrl } = require('./lib/repository');
const {
  PACKAGE_MANAGERS,
  createPackageInstallCommand,
  detectPackageManager
} = require('./lib/package-manager');
const { createCycloneDxSbom, createSpdxSbom } = require('./lib/sbom');
const { createDependencyReportCsv } = require('./lib/dependency-report');
const { filterDependencyEntries } = require('./media/dependency-search');
const { packageCopyItems, copyPackageInfo } = require('./lib/package-copy');
const { DependencyUpdater } = require('./lib/dependency-update');
const { resolveLockDependency } = require('./lib/lock-dependency');
const { NetworkClient, isCancellation } = require('./lib/network');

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

function activate(context) {
  configureL10n(vscode.l10n);
  const model = new NpmWorkspaceModel(context);
  const panel = new DashboardPanel(context, model);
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
      if (dependency) await copyPackageInfo(vscode, packageCopyItems(dependency, manager));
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

async function pickPackage(model, title) {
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
      description: `${dependency.type} · ${dependency.currentVersion}`,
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

class NpmWorkspaceModel {
  constructor(context) {
    this.context = context;
    const filters = normalizeFilterState(context?.workspaceState.get(FILTER_STATE_KEY));
    this.packageFiles = [];
    this.selectedPackageJson = undefined;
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
    this.network = new NetworkClient();
    this.security = new SecurityService(this.network);
    this.readmeFallbackCache = new Map();
    this.downloadCache = new Map();
    this.emitter = new vscode.EventEmitter();
    this.onDidChange = this.emitter.event;
  }

  async refresh() {
    const network = this.network;
    this.loadingStopped = false;
    this.isLoading = true;
    this.message = t('Finding package.json files...');
    this.emit();

    let packageFiles;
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
      !this.packageFiles.some((file) => file.path === this.selectedPackageJson)
    ) {
      this.selectedPackageJson = this.packageFiles[0].path;
    }

    await this.loadDependencies();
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
    this.loadingStopped = Boolean(this.packageJson);
    this.stopReason = reason;
    this.message = this.packageJson ? '' : t('Loading stopped. Select Refresh to try again.');
    this.emit();
  }

  clearCaches() {
    this.registryProgress = undefined;
    this.loadId = (this.loadId || 0) + 1;
    this.network.cancel();
    this.network = new NetworkClient();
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
    this.security.clearPackage(name);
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
      lockInfo.paths.get(`node_modules/${name}`),
      lockInfo,
      network
    );
    network.throwIfCancelled();
    await security.enrichDependencies([refreshed], lockInfo);
    network.throwIfCancelled();
    this.allDependencies[index] = refreshed;
    this.applyDependencyView(false);
    this.emit('detailRefresh');
    return refreshed;
  }

  async selectPackageJson(path) {
    this.clearCaches();
    this.selectedPackageJson = path;
    await this.loadDependencies();
  }

  async setFilter(filter) {
    this.filter = normalizeDependencyFilter(filter);
    await this.saveFilterState();
    this.applyDependencyView();
  }

  async setFilters(filters) {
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

  async loadDependencies() {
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
    this.packageJson = undefined;
    this.allDependencies = [];
    this.dependencies = [];
    this.message = t('Reading package.json and lockfile...');
    this.emit();

    try {
      const packageJson = await readPackageJson(packageJsonPath);
      const lockInfo = await readLockInfo(packageJsonPath, packageJson);
      if (loadId !== this.loadId) return;
      const entries = collectDependencyEntries(packageJson, 'all');

      this.packageJson = packageJson;
      this.lockInfo = lockInfo;
      this.packageManager = lockInfo.packageManager;
      this.dependencyCounts = getDependencyCounts(packageJson);
      // Keep the visible snapshot separate from in-flight security mutations.
      this.allDependencies = entries.map((entry) => {
        const lock = lockInfo.paths.get(`node_modules/${entry.name}`);
        return {
          ...entry,
          ...getLockPackageDetailFields(lock, lockInfo),
          resolvedVersion: lock?.version || '',
          auditStatus: 'unknown',
          updateType: 'unknown'
        };
      });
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
      let refreshTimer;
      const snapshot = () => packages.map((entry, index) => ({ ...entry, ...checks[index] }));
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
      try {
        await Promise.all([
          mapWithConcurrency(packages, 8, async (entry) => {
            network.throwIfCancelled();
            try {
              return await this.enrichDependency(
                entry,
                lockInfo.paths.get(`node_modules/${entry.name}`),
                lockInfo,
                network
              );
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
          security.enrichDependencies(checks, lockInfo, schedule).then(() => schedule([]))
        ]);
      } finally {
        timers.clearTimeout(refreshTimer);
      }
      if (loadId !== this.loadId) return;
      this.allDependencies = snapshot();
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
    if (!this.selectedPackageJson || !this.packageJson) {
      throw new Error(t('Select a package.json before exporting a dependency report.'));
    }
    return createDependencyReportCsv(
      scope === 'filtered' ? this.dependencies : this.allDependencies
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

  async enrichDependency(entry, lockPackage, lockInfo = this.lockInfo, network = this.network) {
    const registry = await this.getRegistryPackage(entry.name, network);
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

  async getDetail(name, dependencyHint) {
    const network = this.network;
    const dependency = dependencyHint || this.findKnownDependency(name);
    const lockPackage = dependency?.lockStatus
      ? dependency
      : this.lockInfo.paths.get(`node_modules/${name}`);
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
        if (error.message !== 'HTTP 404') return '';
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

  async getRegistryPackage(name, network = this.network) {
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
    const packageFile = this.packageFiles.find((file) => file.path === this.selectedPackageJson);
    return packageFile ? packageFile.label : this.selectedPackageJson;
  }

  getState() {
    return {
      type: 'state',
      packageFiles: this.packageFiles,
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

  async getUpdateContext(name, packageJsonPath) {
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
    const packageJson = await readPackageJson(packageJsonPath);
    const entries = collectDependencyEntries(packageJson, 'all').filter(
      (entry) => entry.name === name
    );
    if (entries.length !== 1)
      throw new Error(t('{0} must belong to exactly one direct dependency group.', name));
    const dependency = entries[0];
    const lockInfo = await readLockInfo(packageJsonPath, packageJson);
    return {
      name,
      packageJsonPath,
      range: dependency.currentVersion,
      type: dependency.type,
      resolvedVersion: lockInfo.paths.get(`node_modules/${name}`)?.version || '',
      packageManager: lockInfo.packageManager,
      manifestSignature: JSON.stringify(packageJson)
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
      !(this.model.isLoading && this.model.packageJson && this.model.dependencies.length)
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
  constructor(dependency, ancestry) {
    super(dependency.name, vscode.TreeItemCollapsibleState.Collapsed);
    this.dependency = {
      ...dependency,
      dependencyPath: [...ancestry, dependency.name].join(' > '),
      dependencyDepth: ancestry.length
    };
    this.ancestry = ancestry;
    this.description = getTreeDescription(this.dependency, ancestry);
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
  constructor(context, model) {
    this.context = context;
    this.extensionUri = context.extensionUri;
    this.model = model;
    this.panel = undefined;
    this.updater = new DependencyUpdater(
      vscode,
      {
        getContext: (name, packageJsonPath) => model.getUpdateContext(name, packageJsonPath),
        getRegistry: (name) => model.getRegistryPackage(name),
        refresh: () => model.refreshFromNetwork()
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
          vscode.Uri.joinPath(this.extensionUri, 'node_modules', 'dompurify', 'dist')
        ]
      }
    );

    this.panel.webview.html = this.getHtml(this.panel.webview);
    this.panel.onDidDispose(() => {
      this.detailRequest = undefined;
      this.panel = undefined;
    });

    this.panel.webview.onDidReceiveMessage(async (message) => {
      try {
        switch (message.type) {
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
            await this.showPackage(message.name, undefined, true);
            break;
          case 'copyPackageInfo':
            if (this.detailCopy && this.detailCopy.name === message.name) {
              await copyPackageInfo(vscode, this.detailCopy.items);
            }
            break;
          case 'openPackage':
            await this.showPackage(message.name);
            break;
          case 'runUpdate':
            if (message.packageJsonPath !== this.model.selectedPackageJson) {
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
    });

    this.update();
  }

  async showPackage(name, dependency, refresh = false) {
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

    const sbom = this.model.createSbom(selectedFormat.format);
    const defaultUri = vscode.Uri.file(
      path.join(path.dirname(this.model.selectedPackageJson), selectedFormat.fileName)
    );
    const targetUri = await vscode.window.showSaveDialog({
      title: t('Export {0} SBOM', selectedFormat.label),
      defaultUri,
      filters: { [selectedFormat.label]: ['json'] }
    });

    if (!targetUri) {
      return;
    }

    const contents = Buffer.from(`${JSON.stringify(sbom, null, 2)}\n`, 'utf8');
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

    const csv = this.model.createDependencyReportCsv(selectedScope.scope);
    const defaultUri = vscode.Uri.file(
      path.join(path.dirname(this.model.selectedPackageJson), 'dependency-report.csv')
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

  getHtml(webview) {
    const nonce = getNonce();
    const domPurifyScriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'node_modules', 'dompurify', 'dist', 'purify.min.js')
    );
    const searchUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'media', 'dependency-search.js')
    );
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'media', 'main.js')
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
      label: vscode.workspace.asRelativePath(uri, false),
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

async function readPackageJson(fsPath) {
  const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(fsPath));
  return JSON.parse(Buffer.from(bytes).toString('utf8'));
}

async function readLockInfo(packageJsonPath, packageJson) {
  const directory = path.dirname(packageJsonPath);
  const lockfiles = await findLockfiles(directory);
  const packageManager = detectPackageManager(packageJson, lockfiles);
  const fallbackLockfile = PACKAGE_MANAGERS[packageManager.id].lockfiles[0];
  const lockPath = path.join(directory, packageManager.lockfile || fallbackLockfile);

  if (packageManager.id !== 'npm') {
    const lockInfo = createMissingLockInfo(lockPath, packageManager);
    lockInfo.exists = packageManager.hasLockfile;
    return lockInfo;
  }

  return readNpmPackageLock(lockPath, packageManager);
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
    const lock = JSON.parse(Buffer.from(bytes).toString('utf8'));
    lockInfo.exists = true;
    lockInfo.lockfileVersion = lock.lockfileVersion || '';

    if (lock.packages) {
      Object.entries(lock.packages).forEach(([packagePath, info]) => {
        if (!packagePath.startsWith('node_modules/') || !info?.version) {
          return;
        }

        const name = packagePath.split('node_modules/').at(-1);
        setLockPackage(lockInfo.packages, normalizeLockPackage(name, info, packagePath));
      });
      lockInfo.packageCount = lockInfo.packages.size;
      return lockInfo;
    }

    if (lock.dependencies) {
      collectLockDependencyInfo(lock.dependencies, lockInfo.packages);
    }
  } catch (error) {
    lockInfo.error = error?.code === 'FileNotFound' ? '' : getErrorMessage(error);
    return lockInfo;
  }

  lockInfo.packageCount = lockInfo.packages.size;
  return lockInfo;
}

function createMissingLockInfo(lockPath, packageManager = detectPackageManager({}, [])) {
  const packages = new Map();
  const paths = new Map();
  packages.paths = paths;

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

function normalizeLockPackage(name, info, packagePath) {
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

function collectLockDependencyInfo(dependencies, packages, parentPath = 'node_modules') {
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

function collectDependencyEntries(packageJson, filter) {
  const groups = [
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
    urls.map(async (url) => {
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
  const urls = new Set();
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

function sanitizeReadmeHtml(html) {
  const blockedTags = [
    'script',
    'style',
    'iframe',
    'object',
    'embed',
    'form',
    'input',
    'button',
    'textarea',
    'select',
    'meta',
    'link'
  ];
  const pairedTags = [
    'script',
    'style',
    'iframe',
    'object',
    'form',
    'button',
    'textarea',
    'select'
  ];
  let sanitized = String(html || '');
  pairedTags.forEach((tagName) => {
    sanitized = removeHtmlElementBlocks(sanitized, tagName);
  });

  const withoutBlockedTags = removeHtmlTags(sanitized, blockedTags);
  return sanitizeHtmlTagAttributes(withoutBlockedTags).replace(/<!--[\s\S]*?-->/g, '');
}

function sanitizeHtmlTagAttributes(html) {
  const chunks = [];
  let cursor = 0;

  while (cursor < html.length) {
    const start = html.indexOf('<', cursor);
    if (start === -1) {
      chunks.push(html.slice(cursor));
      break;
    }

    const end = html.indexOf('>', start + 1);
    if (end === -1) {
      chunks.push(html.slice(cursor));
      break;
    }

    chunks.push(html.slice(cursor, start), sanitizeHtmlTag(html.slice(start, end + 1)));
    cursor = end + 1;
  }

  return chunks.join('');
}

function sanitizeHtmlTag(tag) {
  const prefixEnd = findHtmlTagNameEnd(tag);
  if (prefixEnd === -1) {
    return tag;
  }

  const chunks = [tag.slice(0, prefixEnd)];
  let cursor = prefixEnd;
  while (cursor < tag.length - 1) {
    const attribute = readHtmlAttribute(tag, cursor);
    if (!attribute) {
      break;
    }
    if (!isUnsafeHtmlAttribute(attribute)) {
      chunks.push(tag.slice(cursor, attribute.end));
    }
    cursor = attribute.end;
  }
  chunks.push(tag.slice(cursor));
  return chunks.join('');
}

function findHtmlTagNameEnd(tag) {
  let cursor = 1;
  while (isHtmlWhitespace(tag[cursor])) {
    cursor += 1;
  }
  if (!tag[cursor] || '/!?'.includes(tag[cursor])) {
    return -1;
  }
  while (cursor < tag.length && !isHtmlAttributeBoundary(tag[cursor])) {
    cursor += 1;
  }
  return cursor;
}

function readHtmlAttribute(tag, fromIndex) {
  let cursor = fromIndex;
  while (isHtmlWhitespace(tag[cursor])) {
    cursor += 1;
  }
  if (!tag[cursor] || tag[cursor] === '/' || tag[cursor] === '>') {
    return null;
  }

  const nameStart = cursor;
  while (cursor < tag.length && !isHtmlAttributeBoundary(tag[cursor]) && tag[cursor] !== '=') {
    cursor += 1;
  }
  const name = tag.slice(nameStart, cursor).toLowerCase();
  while (isHtmlWhitespace(tag[cursor])) {
    cursor += 1;
  }

  let value = '';
  if (tag[cursor] === '=') {
    const parsedValue = readHtmlAttributeValue(tag, cursor + 1);
    value = parsedValue.value;
    cursor = parsedValue.end;
  }
  return { name, value, end: cursor };
}

function readHtmlAttributeValue(tag, fromIndex) {
  let cursor = fromIndex;
  while (isHtmlWhitespace(tag[cursor])) {
    cursor += 1;
  }

  const quote = tag[cursor];
  if (quote === '"' || quote === "'") {
    const endQuote = tag.indexOf(quote, cursor + 1);
    const end = endQuote === -1 ? tag.length - 1 : endQuote + 1;
    return { value: tag.slice(cursor + 1, endQuote === -1 ? end : endQuote), end };
  }

  const valueStart = cursor;
  while (cursor < tag.length && !isHtmlAttributeBoundary(tag[cursor])) {
    cursor += 1;
  }
  return { value: tag.slice(valueStart, cursor), end: cursor };
}

function isUnsafeHtmlAttribute(attribute) {
  if (attribute.name.startsWith('on')) {
    return true;
  }
  const urlAttributes = new Set(['href', 'src', 'srcset']);
  return (
    urlAttributes.has(attribute.name) &&
    attribute.value.trimStart().toLowerCase().startsWith('javascript:')
  );
}

function isHtmlWhitespace(character) {
  return (
    character === ' ' ||
    character === '\n' ||
    character === '\r' ||
    character === '\t' ||
    character === '\f'
  );
}

function isHtmlAttributeBoundary(character) {
  return !character || isHtmlWhitespace(character) || character === '/' || character === '>';
}

function removeHtmlTags(html, blockedTagNames) {
  const blockedTags = new Set(blockedTagNames);
  const chunks = [];
  let cursor = 0;

  while (cursor < html.length) {
    const start = html.indexOf('<', cursor);
    if (start === -1) {
      chunks.push(html.slice(cursor));
      break;
    }

    const end = html.indexOf('>', start + 1);
    if (end === -1) {
      chunks.push(html.slice(cursor));
      break;
    }

    const tagName = getHtmlTagName(html.slice(start + 1, end));
    if (blockedTags.has(tagName)) {
      chunks.push(html.slice(cursor, start));
    } else {
      chunks.push(html.slice(cursor, end + 1));
    }
    cursor = end + 1;
  }

  return chunks.join('');
}

function getHtmlTagName(tagContent) {
  let normalized = tagContent.trimStart().toLowerCase();
  if (normalized.startsWith('/')) {
    normalized = normalized.slice(1).trimStart();
  }

  let end = 0;
  while (end < normalized.length && /[a-z0-9]/.test(normalized[end])) {
    end += 1;
  }
  return normalized.slice(0, end);
}

function removeHtmlElementBlocks(html, tagName) {
  const lowerHtml = html.toLowerCase();
  const openTag = `<${tagName}`;
  const closeTag = `</${tagName}>`;
  const chunks = [];
  let cursor = 0;

  while (cursor < html.length) {
    const start = findHtmlTagStart(lowerHtml, openTag, cursor);
    if (start === -1) {
      chunks.push(html.slice(cursor));
      break;
    }

    chunks.push(html.slice(cursor, start));
    const end = lowerHtml.indexOf(closeTag, start + openTag.length);
    if (end === -1) {
      break;
    }
    cursor = end + closeTag.length;
  }

  return chunks.join('');
}

function findHtmlTagStart(lowerHtml, openTag, fromIndex) {
  let index = lowerHtml.indexOf(openTag, fromIndex);
  while (index !== -1) {
    const boundary = lowerHtml[index + openTag.length];
    if (!boundary || boundary === '>' || /\s/.test(boundary)) {
      return index;
    }
    index = lowerHtml.indexOf(openTag, index + openTag.length);
  }
  return -1;
}

function getTreeDescription(dependency, ancestry = []) {
  const flags = [];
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

function resolveVersionInfo(registry, requestedRange) {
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

function normalizePerson(person) {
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

function getErrorMessage(error) {
  return error?.message ? error.message : String(error);
}

function reportOptionalFailure(context, error) {
  console.warn(`[npm-dependency-manager] ${context}: ${getErrorMessage(error)}`);
}

function getNonce() {
  return randomBytes(24).toString('base64url');
}

module.exports = { activate, deactivate };
