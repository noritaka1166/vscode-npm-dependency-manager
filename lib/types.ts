export type ManagerId = 'npm' | 'pnpm' | 'yarn' | 'bun';
export interface PackageManager {
  id: ManagerId;
  version: string;
  label: string;
  source: 'default' | 'lockfile' | 'packageManager';
  lockfile: string;
  hasLockfile: boolean;
}
export type DependencyType = 'dependencies' | 'devDependencies';
export type Ranges = Record<string, string>;
export interface Manifest {
  name?: string;
  version?: string;
  license?: string;
  packageManager?: string;
  workspaces?: string[] | { packages: string[] };
  dependencies?: Ranges;
  devDependencies?: Ranges;
  optionalDependencies?: Ranges;
  peerDependencies?: Ranges;
}
export interface LockPackage extends Manifest {
  name: string;
  version: string;
  path: string;
  integrity: string;
  resolved: string;
  dev: boolean;
  optional: boolean;
  peer: boolean;
  depth: number;
}
export interface RawLockPackage {
  requires?: Ranges;
  version?: string;
  dependencies?: Record<string, RawLockPackage>;
}
export interface LockInfo {
  exists: boolean;
  path: string;
  lockfileVersion: string | number;
  packageCount: number;
  packages: Map<string, LockPackage>;
  paths: Map<string, LockPackage>;
  error: string;
  packageManager: PackageManager;
  directOnly?: boolean;
  memberMatched?: boolean;
  signature?: string;
  members?: Set<string>;
  workspacePath?: string;
}
export interface Project {
  packageJson: Manifest;
  packageJsonPath: string;
  label: string;
  lockInfo: LockInfo;
}
export interface Advisory {
  id?: string | number;
  aliases?: string[];
  cves?: string[];
  url?: string;
  title?: string;
  severity?: string;
}
export interface Dependency {
  name: string;
  type: DependencyType;
  currentVersion: string;
  resolvedVersion?: string;
  previousVersion?: string;
  previousRisk?: boolean;
  cachedAt?: number;
  latestVersion?: string;
  description?: string;
  license?: string;
  projectPath?: string;
  projectLabel?: string;
  projectManager?: PackageManager;
  versionDifference?: string;
  differentDeclarations?: boolean;
  lockPath?: string;
  lockResolved?: string;
  lockStatus?: string;
  resolvedPublishedAt?: string;
  latestPublishedAt?: string;
  referenceVersion?: string;
  npmUrl?: string;
  status?: string;
  updateType?: string;
  updateLabel?: string;
  deprecated?: boolean;
  deprecatedMessage?: string;
  registryError?: string;
  batchEligible?: boolean;
  dependencyPath?: string;
  parentName?: string;
  dependencyDepth?: number;
  auditStatus?: string;
  osvStatus?: string;
  transitiveOsvStatus?: string;
  transitiveVulnerabilityCount?: number;
  maxSeverity?: string;
  securitySignals?: {
    cves?: string[];
    kev?: Record<string, unknown>[];
    ssvc?: Record<string, unknown>[];
  };
  vulnerabilities?: Advisory[];
  transitiveVulnerabilities?: Advisory[];
  osvVulnerabilities?: Advisory[];
  transitiveOsvVulnerabilities?: Advisory[];
}
export interface UpdateContext {
  name: string;
  packageJsonPath: string;
  range: string;
  type: DependencyType;
  resolvedVersion: string;
  packageManager: PackageManager;
  manifestSignature: string;
}
export interface UpdateSnapshot {
  range: string;
  resolvedVersion: string;
}
export interface UpdateResult {
  name: string;
  packageJsonPath: string;
  targetVersion: string;
  status: 'running' | 'succeeded' | 'failed' | 'unknown';
  message: string;
  before: UpdateSnapshot;
  after?: UpdateSnapshot;
  exitCode?: number;
  readError?: string;
  refreshError?: string;
  refreshing?: boolean;
}
export interface ProjectFile {
  path: string;
  label: string;
  isWorkspaceRootPackageJson?: boolean;
}
export interface Filters {
  filter: string;
  riskFilter: string;
  updateFilter: string;
  licenseFilter: string;
  searchQuery: string;
}
export interface DashboardState extends Filters {
  dependencies: Dependency[];
  selectedPackageJson: string;
  packageFiles: ProjectFile[];
  licenseOptions: { value: string; label: string; count: number }[];
  filtersOpen: boolean;
  sortBy: string;
  visibleColumns: string[];
  columnWidths: Record<string, number>;
  isLoading?: boolean;
  viewRevision?: number;
  updateBusy?: boolean;
  offline?: boolean;
  allProjects?: boolean;
  differenceCount?: number;
  loadingStopped?: boolean;
  stopReason?: string;
  hostUnavailable?: boolean;
  message?: string;
  updateResult?: UpdateResult;
  packageManager?: PackageManager;
  dependencyCounts: { dependencies: number; devDependencies: number };
  lockInfo: Pick<LockInfo, 'exists' | 'lockfileVersion' | 'packageCount' | 'error'> & {
    label: string;
  };
  cacheStats: Record<string, number>;
}

export interface VersionManifest extends Manifest {
  deprecated?: string;
  engines?: { node?: string };
}
export interface RegistryVersions {
  latestVersion: string;
  versions: Record<string, VersionManifest>;
}
export interface ManifestSnapshot {
  byName: Map<string, Dependency[]>;
  lockInfo: LockInfo;
  manifestSignature: string;
}
export type UpdateCache = Map<string, ManifestSnapshot>;

export type DashboardCommand =
  | {
      type:
        | 'ready'
        | 'stopLoading'
        | 'findUnused'
        | 'refreshAll'
        | 'exportCsv'
        | 'exportSbom'
        | 'backToList';
    }
  | { type: 'checkLoad'; revision: number | undefined }
  | { type: 'selectPackageJson'; path: string }
  | { type: 'setOffline'; enabled: boolean }
  | { type: 'setFilter' | 'setRiskFilter' | 'setUpdateFilter' | 'setLicenseFilter'; filter: string }
  | { type: 'setSearchQuery'; query: string }
  | { type: 'setFilters'; filters: Filters }
  | { type: 'setVisibleColumns'; columns: string[] }
  | { type: 'setColumnWidths'; widths: Record<string, number> }
  | {
      type: 'runBatch' | 'uninstall';
      indices: number[];
      viewRevision: number | undefined;
      packageJsonPath: string;
    }
  | { type: 'runUpdate'; name: string; packageJsonPath: string }
  | { type: 'openPackage'; name: string; projectPath?: string; dependencyType?: string }
  | { type: 'refreshPackage' | 'copyPackageInfo'; name: string }
  | { type: 'openExternal'; url: string };
