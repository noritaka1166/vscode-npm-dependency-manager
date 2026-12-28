import { resolveLockDependency } from './lock-dependency';
import { isCancellation, NetworkClient } from './network';
import type { LockInfo } from './types';

const REGISTRY_BASE_URL = 'https://registry.npmjs.org';
const AUDIT_BULK_URL = `${REGISTRY_BASE_URL}/-/npm/v1/security/advisories/bulk`;
const OSV_QUERY_BATCH_URL = 'https://api.osv.dev/v1/querybatch';
const OSV_VULN_URL = 'https://api.osv.dev/v1/vulns';
const EPSS_API_URL = 'https://api.first.org/data/v1/epss';
const CISA_KEV_URL =
  'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json';
const CISA_VULNRICHMENT_BASE_URL = 'https://raw.githubusercontent.com/cisagov/vulnrichment/develop';

class SecurityService {
  auditCache;
  epssCache;
  kevCatalogCache;
  network: NetworkClient;
  osvCache;
  osvDetailCache;
  ssvcCache;
  constructor(network = new NetworkClient()) {
    this.network = network;
    this.auditCache = new Map();
    this.osvCache = new Map();
    this.osvDetailCache = new Map();
    this.epssCache = new Map();
    this.kevCatalogCache = undefined;
    this.ssvcCache = new Map();
  }

  clear() {
    this.auditCache.clear();
    this.osvCache.clear();
    this.osvDetailCache.clear();
    this.epssCache.clear();
    this.kevCatalogCache = undefined;
    this.ssvcCache.clear();
  }

  clearPackage() {
    this.clear();
  }

  getCacheStats() {
    return {
      audit: this.auditCache.size,
      osv: this.osvCache.size,
      epss: this.epssCache.size,
      kev: this.kevCatalogCache ? this.kevCatalogCache.size : 0,
      ssvc: this.ssvcCache.size
    };
  }

  async enrichDependencies(
    dependencies,
    lockInfo: LockInfo,
    onProgress?: (sources: string[]) => void
  ) {
    const auditInput = Object.create(null);
    dependencies.forEach((dependency) => {
      if (!dependency.resolvedVersion) {
        applyUnknownSecurityState(dependency);
        return;
      }

      if (!auditInput[dependency.name]) {
        auditInput[dependency.name] = [];
      }
      auditInput[dependency.name].push(dependency.resolvedVersion);
    });

    const pending = new Set(['npm audit', 'OSV']);
    if (lockInfo.exists) pending.add('npm audit (lockfile)');
    const resolved = dependencies.filter((entry) => entry.resolvedVersion);
    for (const entry of resolved) {
      entry.auditStatus = 'unknown';
      entry.transitiveVulnerabilities = [];
      entry.transitiveMaxSeverity = 'info';
    }
    const complete = (source) => {
      pending.delete(source);
      if (pending.size) onProgress?.([...pending]);
    };
    const [auditResult, , osvResult] = await Promise.all([
      this.getAuditAdvisories(auditInput).then((result) => {
        for (const entry of resolved) {
          const direct = normalizeDirectSecurityState(result.get(entry.name) || [], []);
          entry.vulnerabilities = direct.vulnerabilities;
          entry.auditError = direct.auditError;
          if (entry.vulnerabilities.length) entry.auditStatus = 'vulnerable';
        }
        complete('npm audit');
        return result;
      }),
      lockInfo.exists &&
        this.getAuditAdvisories(getLockAuditInput(lockInfo)).then((result) => {
          for (const entry of resolved) {
            entry.transitiveVulnerabilities = getTransitiveVulnerabilities(lockInfo, entry, result);
            entry.transitiveVulnerabilityCount = entry.transitiveVulnerabilities.length;
            entry.transitiveMaxSeverity = getMaxSeverity(entry.transitiveVulnerabilities);
          }
          complete('npm audit (lockfile)');
        }),
      this.getOsvVulnerabilitiesForDependencies(dependencies).then((result) => {
        for (const entry of resolved) {
          entry.osvVulnerabilities =
            result.get(getPackageVersionKey(entry.name, entry.resolvedVersion)) || [];
          const state = getOsvResultState(result, entry.name, entry.resolvedVersion);
          entry.osvStatus = state.status;
          entry.osvError = state.error;
          if (entry.osvVulnerabilities.length) entry.auditStatus = 'vulnerable';
        }
        complete('OSV');
        return result;
      })
    ]);

    for (const entry of resolved) {
      entry.transitiveOsvVulnerabilities = [];
      entry.transitiveVulnerabilityCount = entry.transitiveVulnerabilities.length;
      entry.maxSeverity = getMaxSeverity([...entry.vulnerabilities, ...entry.osvVulnerabilities]);
    }
    const cves = collectCvesFromSecurityResults(auditResult, osvResult);
    if (cves.length) onProgress?.(['EPSS', 'CISA KEV', 'CISA SSVC']);
    const threatIntel = await this.getThreatIntelForCves(cves, onProgress);
    for (const entry of resolved) {
      const { auditStatus: status } = normalizeDirectSecurityState(
        auditResult.get(entry.name) || [],
        entry.osvVulnerabilities
      );
      entry.auditStatus = resolveAuditStatus(
        status,
        entry.resolvedVersion,
        entry.osvVulnerabilities,
        entry.osvStatus
      );
      entry.securitySignals = buildSecuritySignals(
        [...entry.vulnerabilities, ...entry.osvVulnerabilities, ...entry.transitiveVulnerabilities],
        threatIntel
      );
    }
  }

  async getPackageSecurity({ name, resolvedVersion, dependency, lockPackage, lockInfo }) {
    const cachedSecurity = getCachedSecurityState(dependency);
    const lockPath = getLockPath(lockPackage);
    const [directSecurity, transitiveVulnerabilities, { osv, transitiveOsv }] = await Promise.all([
      this.refreshDirectAuditSecurity(name, resolvedVersion, cachedSecurity),
      this.refreshTransitiveAuditSecurity(
        lockInfo,
        lockPath,
        cachedSecurity.transitiveVulnerabilities
      ),
      this.getDetailOsv(name, resolvedVersion, lockInfo, lockPath)
    ]);
    const osvVulnerabilities = osv.vulnerabilities;
    const transitiveOsvVulnerabilities = transitiveOsv.vulnerabilities;
    const auditStatus = resolveAuditStatus(
      directSecurity.auditStatus,
      resolvedVersion,
      osvVulnerabilities,
      osv.status === 'error' || transitiveOsv.status === 'error' ? 'error' : osv.status
    );

    const advisories = [
      ...directSecurity.vulnerabilities,
      ...osvVulnerabilities,
      ...transitiveVulnerabilities,
      ...transitiveOsvVulnerabilities
    ];
    const threatIntel = await this.getThreatIntelForCves(collectCvesFromAdvisories(advisories));

    return {
      vulnerabilities: directSecurity.vulnerabilities,
      osvVulnerabilities,
      osvStatus: osv.status,
      osvError: osv.error,
      transitiveOsvStatus: transitiveOsv.status,
      transitiveOsvError: transitiveOsv.error,
      transitiveVulnerabilities,
      transitiveOsvVulnerabilities,
      transitiveVulnerabilityCount:
        transitiveVulnerabilities.length + transitiveOsvVulnerabilities.length,
      transitiveMaxSeverity: getMaxSeverity([
        ...transitiveVulnerabilities,
        ...transitiveOsvVulnerabilities
      ]),
      auditStatus,
      auditError: directSecurity.auditError,
      maxSeverity: getMaxSeverity([...directSecurity.vulnerabilities, ...osvVulnerabilities]),
      securitySignals: buildSecuritySignals(advisories, threatIntel)
    };
  }

  async refreshDirectAuditSecurity(name, resolvedVersion, cachedSecurity) {
    if (!shouldRefreshDirectAudit(cachedSecurity, resolvedVersion)) {
      return cachedSecurity;
    }

    const auditResult = await this.getAuditAdvisories({ [name]: [resolvedVersion] });
    return normalizeDirectSecurityState(
      auditResult.get(name) || [],
      cachedSecurity.osvVulnerabilities
    );
  }

  async getDetailOsv(name, version, lockInfo, lockPath) {
    const root = lockPath && lockInfo?.exists && lockInfo.paths?.get(lockPath);
    const packages = root ? collectLockTreePackages(root, lockInfo) : [];
    // The lock tree already includes its root. Batch the direct and nested lookups together.
    if (version && (root?.name !== name || root?.version !== version))
      packages.unshift({ name, version });
    const result = await this.getOsvVulnerabilities(packages);
    const key = getPackageVersionKey(name, version);
    const unchecked = { vulnerabilities: [], status: 'notChecked', error: '' };
    const osv = version
      ? {
          vulnerabilities: result.get(key) || [],
          ...getOsvResultState(result, name, version)
        }
      : unchecked;
    if (!root) return { osv, transitiveOsv: unchecked };

    const errors = new Set();
    for (const [packageKey, state] of result.statuses || []) {
      if (packageKey !== key && state.status === 'error') errors.add(state.error);
    }
    return {
      osv,
      transitiveOsv: {
        vulnerabilities: getTransitiveOsvVulnerabilities(lockInfo, { lockPath }, result),
        status: errors.size ? 'error' : 'ok',
        error: [...errors].join('; ')
      }
    };
  }

  async refreshTransitiveAuditSecurity(lockInfo, lockPath, cachedVulnerabilities) {
    if (cachedVulnerabilities.length || !lockPath || !lockInfo.exists) {
      return cachedVulnerabilities;
    }

    const lockAuditResult = await this.getAuditAdvisories(getLockAuditInput(lockInfo));
    return getTransitiveVulnerabilities(lockInfo, { lockPath }, lockAuditResult);
  }

  async getAuditAdvisories(packageVersions: Record<string, string[]>) {
    const normalized = {};
    Object.entries(packageVersions).forEach(([name, versions]) => {
      const uniqueVersions = [...new Set(versions.filter(Boolean))];
      if (uniqueVersions.length) {
        normalized[name] = uniqueVersions;
      }
    });

    const cacheKey = JSON.stringify(normalized);
    if (this.auditCache.has(cacheKey)) {
      return this.auditCache.get(cacheKey);
    }

    const result = new Map();
    if (!Object.keys(normalized).length) {
      this.auditCache.set(cacheKey, result);
      return result;
    }

    try {
      const data = await this.network.json(AUDIT_BULK_URL, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json'
        },
        body: JSON.stringify(normalized)
      });

      Object.entries(data || {}).forEach(([name, advisories]) => {
        result.set(name, Array.isArray(advisories) ? advisories.map(normalizeAdvisory) : []);
      });
    } catch (error) {
      if (isCancellation(error)) throw error;
      // npm audit is best-effort; retain dependency metadata when the endpoint is unavailable.
      Object.keys(normalized).forEach((name) => {
        result.set(name, [
          {
            title: getErrorMessage(error),
            severity: 'unknown',
            url: '',
            vulnerableVersions: '',
            auditError: true
          }
        ]);
      });
    }

    this.auditCache.set(cacheKey, result);
    return result;
  }

  async getOsvVulnerabilitiesForDependencies(dependencies) {
    return this.getOsvVulnerabilities(
      dependencies
        .filter((dependency) => dependency.name && dependency.resolvedVersion)
        .map((dependency) => ({ name: dependency.name, version: dependency.resolvedVersion }))
    );
  }

  async getOsvVulnerabilitiesForLock(lockInfo) {
    if (!lockInfo?.paths) {
      return new Map();
    }

    const packages: { name: string; version: string }[] = [];
    lockInfo.paths.forEach((packageInfo) => {
      if (packageInfo.name && packageInfo.version) {
        packages.push({ name: packageInfo.name, version: packageInfo.version });
      }
    });

    return this.getOsvVulnerabilities(packages);
  }

  async getOsvVulnerabilities(packages: { name: string; version: string }[]) {
    const uniquePackages = [
      ...new Map(
        (packages || [])
          .filter((packageInfo) => packageInfo.name && packageInfo.version)
          .map((packageInfo) => [
            getPackageVersionKey(packageInfo.name, packageInfo.version),
            packageInfo
          ])
      ).values()
    ];
    const result = Object.assign(
      new Map<string, ReturnType<typeof normalizeOsvVulnerability>[]>(),
      { statuses: new Map<string, { status: string; error: string }>() }
    );
    // Keep lookup status local to this request; only successful results enter the cache.

    const missing: { name: string; version: string }[] = [];

    uniquePackages.forEach((packageInfo) => {
      const key = getPackageVersionKey(packageInfo.name, packageInfo.version);
      if (this.osvCache.has(key)) {
        result.set(key, this.osvCache.get(key));
        result.statuses.set(key, { status: 'ok', error: '' });
      } else {
        missing.push(packageInfo);
      }
    });

    for (const chunk of chunkArray(missing, 100)) {
      let data: { results: { vulns?: { id: string }[] }[] };
      try {
        data = await this.network.json(OSV_QUERY_BATCH_URL, {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            queries: chunk.map((packageInfo) => ({
              package: {
                ecosystem: 'npm',
                name: packageInfo.name
              },
              version: packageInfo.version
            }))
          })
        });

        if (!Array.isArray(data?.results) || data.results.length !== chunk.length) {
          throw new Error('OSV returned an incomplete batch response');
        }
      } catch (error) {
        if (isCancellation(error)) throw error;
        reportOptionalSecurityFailure('OSV batch lookup failed', error);
        chunk.forEach((packageInfo) => {
          const key = getPackageVersionKey(packageInfo.name, packageInfo.version);
          result.set(key, []);
          result.statuses.set(key, { status: 'error', error: getErrorMessage(error) });
        });
        continue;
      }

      const pendingDetails = new Map();
      await Promise.all(
        chunk.map(async (packageInfo, index) => {
          const key = getPackageVersionKey(packageInfo.name, packageInfo.version);
          const resultEntry = data?.results?.[index];
          if (
            !resultEntry ||
            typeof resultEntry !== 'object' ||
            Array.isArray(resultEntry) ||
            (resultEntry.vulns !== undefined && !Array.isArray(resultEntry.vulns))
          ) {
            result.set(key, []);
            result.statuses.set(key, {
              status: 'error',
              error: 'OSV returned an invalid package result'
            });
            return;
          }
          const vulns = Array.isArray(resultEntry?.vulns) ? resultEntry.vulns : [];
          const detailed = await this.getOsvVulnerabilityDetails(
            vulns.map((vuln) => vuln?.id).filter((id) => typeof id === 'string' && id),
            pendingDetails
          );
          const normalized = detailed.details
            .map((vuln) => normalizeOsvVulnerability(vuln, packageInfo))
            .filter(Boolean);
          if (vulns.some((vuln) => typeof vuln?.id !== 'string' || !vuln.id))
            detailed.errors.push('OSV returned a vulnerability without an ID');
          const error = detailed.errors.join('; ');
          if (!error) this.osvCache.set(key, normalized);
          result.set(key, normalized);
          result.statuses.set(key, { status: error ? 'error' : 'ok', error });
        })
      );
    }

    return result;
  }

  async getOsvVulnerabilityDetails(ids, pendingDetails = new Map()) {
    const uniqueIds = [...new Set<string>(ids || [])];
    const details: { id: string }[] = [];
    const errors: string[] = [];

    await Promise.all(
      uniqueIds.map(async (id) => {
        if (this.osvDetailCache.has(id)) {
          details.push(this.osvDetailCache.get(id));
          return;
        }

        try {
          if (!pendingDetails.has(id)) {
            pendingDetails.set(
              id,
              this.network.json(`${OSV_VULN_URL}/${encodeURIComponent(id)}`, {
                headers: { accept: 'application/json' }
              })
            );
          }
          const detail = await pendingDetails.get(id);
          if (detail?.id !== id) throw new Error(`OSV returned an invalid detail for ${id}`);
          this.osvDetailCache.set(id, detail);
          details.push(detail);
        } catch (error) {
          if (isCancellation(error)) throw error;
          reportOptionalSecurityFailure(`OSV detail lookup failed for ${id}`, error);
          errors.push(getErrorMessage(error));
        }
      })
    );

    return { details, errors };
  }

  async getThreatIntelForCves(cves: string[], onProgress?: (pending: string[]) => void) {
    const uniqueCves = [...new Set((cves || []).filter(isCveId))];
    if (!uniqueCves.length) {
      return {
        epss: new Map(),
        kev: new Map(),
        ssvc: new Map()
      };
    }

    const pending = new Set(['EPSS', 'CISA KEV', 'CISA SSVC']);
    const track = async (source, request) => {
      const data = await request;
      pending.delete(source);
      if (pending.size) onProgress?.([...pending]);
      return data;
    };
    const [epss, kev, ssvc] = await Promise.all([
      track('EPSS', this.getEpssScores(uniqueCves)),
      track('CISA KEV', this.getKevCatalog()),
      track('CISA SSVC', this.getSsvcDecisionPoints(uniqueCves))
    ]);

    return {
      epss,
      kev,
      ssvc
    };
  }

  async getEpssScores(cves) {
    const result = new Map();
    const missing: string[] = [];
    (cves || []).forEach((cve) => {
      if (this.epssCache.has(cve)) {
        result.set(cve, this.epssCache.get(cve));
      } else {
        missing.push(cve);
      }
    });

    for (const chunk of chunkArray(missing, 100)) {
      try {
        const url = `${EPSS_API_URL}?cve=${encodeURIComponent(chunk.join(','))}`;
        const data = await this.network.json(url, { headers: { accept: 'application/json' } });
        const rows = Array.isArray(data.data) ? data.data : [];
        const byCve = new Map(rows.map((row) => [row.cve, normalizeEpss(row)]));
        chunk.forEach((cve) => {
          const score = byCve.get(cve) || null;
          this.epssCache.set(cve, score);
          result.set(cve, score);
        });
      } catch (error) {
        if (isCancellation(error)) throw error;
        reportOptionalSecurityFailure('EPSS lookup failed', error);
        chunk.forEach((cve) => {
          this.epssCache.set(cve, null);
          result.set(cve, null);
        });
      }
    }

    return result;
  }

  async getKevCatalog() {
    if (this.kevCatalogCache) {
      return this.kevCatalogCache;
    }

    const catalog = new Map();
    try {
      const data = await this.network.json(CISA_KEV_URL, {
        headers: { accept: 'application/json' }
      });
      (Array.isArray(data.vulnerabilities) ? data.vulnerabilities : []).forEach((entry) => {
        if (entry.cveID) {
          catalog.set(entry.cveID, normalizeKevEntry(entry));
        }
      });
    } catch (error) {
      if (isCancellation(error)) throw error;
      reportOptionalSecurityFailure('CISA KEV lookup failed', error);
    }

    this.kevCatalogCache = catalog;
    return catalog;
  }

  async getSsvcDecisionPoints(cves) {
    const result = new Map();
    const missing: string[] = [];
    (cves || []).forEach((cve) => {
      if (this.ssvcCache.has(cve)) {
        result.set(cve, this.ssvcCache.get(cve));
      } else {
        missing.push(cve);
      }
    });

    for (const chunk of chunkArray(missing, 10)) {
      await Promise.all(
        chunk.map(async (cve) => {
          const entry = await this.getSsvcDecisionPointsForCve(cve);
          this.ssvcCache.set(cve, entry);
          result.set(cve, entry);
        })
      );
    }

    return result;
  }

  async getSsvcDecisionPointsForCve(cve) {
    const url = getCisaVulnrichmentUrl(cve);
    if (!url) {
      return null;
    }

    try {
      const data = await this.network.request(
        url,
        { headers: { accept: 'application/json' } },
        (response) => {
          if (response.status === 404) return null;
          if (!response.ok) throw new Error(`CISA Vulnrichment returned ${response.status}`);
          return response.json();
        }
      );
      return data ? getSsvcFromCveRecord(data, cve) : null;
    } catch (error) {
      if (isCancellation(error)) throw error;
      reportOptionalSecurityFailure(`CISA SSVC lookup failed for ${cve}`, error);
      return null;
    }
  }
}

function getCachedSecurityState(dependency) {
  return {
    vulnerabilities: dependency?.vulnerabilities || [],
    auditStatus: dependency?.auditStatus || '',
    auditError: dependency?.auditError || '',
    transitiveVulnerabilities: dependency?.transitiveVulnerabilities || [],
    osvVulnerabilities: dependency?.osvVulnerabilities || [],
    transitiveOsvVulnerabilities: dependency?.transitiveOsvVulnerabilities || []
  };
}

function shouldRefreshDirectAudit(cachedSecurity, resolvedVersion) {
  return (
    Boolean(resolvedVersion) &&
    (!cachedSecurity.auditStatus ||
      (cachedSecurity.auditStatus === 'unknown' &&
        !cachedSecurity.auditError &&
        !cachedSecurity.vulnerabilities.length))
  );
}

function getOsvResultState(result, name, version) {
  return result.statuses?.get(getPackageVersionKey(name, version)) || { status: 'ok', error: '' };
}

function resolveAuditStatus(auditStatus, resolvedVersion, osvVulnerabilities, osvStatus = 'ok') {
  const initialStatus = auditStatus || (resolvedVersion ? 'ok' : 'unknown');
  if (initialStatus === 'vulnerable' || osvVulnerabilities.length) return 'vulnerable';
  return osvStatus === 'error' ? 'unknown' : initialStatus;
}

function applyUnknownSecurityState(dependency) {
  dependency.auditStatus = 'unknown';
  dependency.vulnerabilities = [];
  dependency.osvVulnerabilities = [];
  dependency.osvStatus = 'notChecked';
  dependency.osvError = '';
  dependency.transitiveVulnerabilities = [];
  dependency.transitiveOsvVulnerabilities = [];
  dependency.transitiveVulnerabilityCount = 0;
  dependency.securitySignals = { cves: [], kev: [], epss: [], ssvc: [], maxEpss: null };
}

function normalizeDirectSecurityState(vulnerabilities, osvVulnerabilities) {
  const auditUnknown =
    vulnerabilities.length && vulnerabilities.every((advisory) => advisory.auditError);
  const auditError = auditUnknown ? vulnerabilities[0]?.title : '';
  const normalizedVulnerabilities = auditUnknown ? [] : vulnerabilities;

  return {
    vulnerabilities: normalizedVulnerabilities,
    osvVulnerabilities,
    auditStatus: getDirectAuditStatus(auditUnknown, normalizedVulnerabilities, osvVulnerabilities),
    auditError
  };
}

function getDirectAuditStatus(auditUnknown, vulnerabilities, osvVulnerabilities) {
  if (auditUnknown && !osvVulnerabilities.length) {
    return 'unknown';
  }
  return vulnerabilities.length || osvVulnerabilities.length ? 'vulnerable' : 'ok';
}

function getLockAuditInput(lockInfo) {
  const input = Object.create(null);
  if (!lockInfo?.paths) {
    return input;
  }

  lockInfo.paths.forEach((packageInfo) => {
    if (!packageInfo.name || !packageInfo.version) {
      return;
    }
    if (!input[packageInfo.name]) {
      input[packageInfo.name] = [];
    }
    input[packageInfo.name].push(packageInfo.version);
  });
  return input;
}

function getTransitiveVulnerabilities(lockInfo, dependency, auditResult) {
  return collectTransitiveAdvisories(
    lockInfo,
    dependency,
    auditResult,
    (child) => auditResult.get(child.name) || [],
    (child, advisory) =>
      `${child.path}:${advisory.title}:${advisory.severity}:${advisory.vulnerableVersions}`,
    (advisory) => !advisory.auditError
  );
}

function getTransitiveOsvVulnerabilities(lockInfo, dependency, osvResult) {
  return collectTransitiveAdvisories(
    lockInfo,
    dependency,
    osvResult,
    (child) => osvResult.get(getPackageVersionKey(child.name, child.version)) || [],
    (child, advisory) => `${child.path}:${advisory.id || advisory.title}`
  );
}

function collectLockTreePackages(root, lockInfo) {
  const packages: { name: string; version: string }[] = [];
  const seenPaths = new Set();
  collectLockTreePackage(root, lockInfo, packages, seenPaths);
  return packages;
}

function collectLockTreePackage(packageInfo, lockInfo, packages, seenPaths) {
  if (!packageInfo || seenPaths.has(packageInfo.path)) {
    return;
  }
  seenPaths.add(packageInfo.path);

  if (packageInfo.name && packageInfo.version) {
    packages.push({ name: packageInfo.name, version: packageInfo.version });
  }

  const dependencies = {
    ...packageInfo.dependencies,
    ...packageInfo.optionalDependencies
  };

  Object.keys(dependencies).forEach((dependencyName) => {
    collectLockTreePackage(
      resolveLockDependency(packageInfo.path, dependencyName, lockInfo),
      lockInfo,
      packages,
      seenPaths
    );
  });
}

function collectTransitiveAdvisories(
  lockInfo,
  dependency,
  source,
  getAdvisories,
  getAdvisoryKey,
  includeAdvisory: (
    advisory: ReturnType<typeof normalizeAdvisory> & { auditError?: string }
  ) => boolean = () => true
) {
  if (!dependency.lockPath || !lockInfo?.paths || !source) {
    return [];
  }

  const root = lockInfo.paths.get(dependency.lockPath);
  if (!root) {
    return [];
  }

  const vulnerabilities: ReturnType<typeof normalizeAdvisory>[] = [];
  const seenPaths = new Set();
  const seenAdvisories = new Set();
  const visit = (packageInfo) => {
    if (!packageInfo || seenPaths.has(packageInfo.path)) {
      return;
    }
    seenPaths.add(packageInfo.path);

    const dependencies = {
      ...packageInfo.dependencies,
      ...packageInfo.optionalDependencies
    };
    Object.keys(dependencies).forEach((dependencyName) => {
      const child = resolveLockDependency(packageInfo.path, dependencyName, lockInfo);
      if (!child || seenPaths.has(child.path)) {
        return;
      }

      getAdvisories(child).forEach((advisory) => {
        const key = getAdvisoryKey(child, advisory);
        if (!includeAdvisory(advisory) || seenAdvisories.has(key)) {
          return;
        }
        seenAdvisories.add(key);
        vulnerabilities.push({
          ...advisory,
          packageName: child.name,
          packageVersion: child.version,
          packagePath: child.path
        });
      });

      visit(child);
    });
  };

  visit(root);
  return vulnerabilities;
}

function getLockPath(lockPackage) {
  return lockPackage?.lockPath || lockPackage?.path || '';
}

function getPackageVersionKey(name, version) {
  return `${name}@${version}`;
}

function normalizeAdvisory(advisory) {
  return {
    id: advisory.id || advisory.source || '',
    source: 'npm audit',
    title: advisory.title || advisory.name || 'Security advisory',
    severity: advisory.severity || 'unknown',
    url: advisory.url || advisory.source || '',
    vulnerableVersions:
      advisory.vulnerable_versions || advisory.vulnerableVersions || advisory.range || '',
    patchedVersions: advisory.patched_versions || advisory.patchedVersions || '',
    cves: normalizeCves(advisory.cves || advisory.cve || advisory.cwe || [])
  };
}

function normalizeOsvVulnerability(vulnerability, packageInfo) {
  if (!vulnerability?.id) {
    return null;
  }

  const cves = normalizeCves([...(vulnerability.aliases || []), vulnerability.id]);
  const affected = Array.isArray(vulnerability.affected) ? vulnerability.affected : [];
  const packageAffected =
    affected.find((entry) => {
      return entry?.package?.ecosystem === 'npm' && entry.package.name === packageInfo.name;
    }) ||
    affected[0] ||
    {};

  return {
    id: vulnerability.id,
    source: 'OSV',
    title: vulnerability.summary || vulnerability.id,
    severity: normalizeOsvSeverity(vulnerability),
    url: `https://osv.dev/vulnerability/${encodeURIComponent(vulnerability.id)}`,
    vulnerableVersions: getOsvAffectedRanges(packageAffected),
    patchedVersions: getOsvFixedVersions(packageAffected),
    aliases: vulnerability.aliases || [],
    cves,
    modified: vulnerability.modified || '',
    published: vulnerability.published || ''
  };
}

function normalizeOsvSeverity(vulnerability) {
  if (vulnerability.database_specific?.severity) {
    return String(vulnerability.database_specific.severity).toLowerCase();
  }

  const severity = Array.isArray(vulnerability.severity) ? vulnerability.severity[0] : undefined;
  if (severity?.score) {
    const score = Number.parseFloat(String(severity.score).split('/').at(-1) || '');
    if (Number.isFinite(score)) {
      if (score >= 9) {
        return 'critical';
      }
      if (score >= 7) {
        return 'high';
      }
      if (score >= 4) {
        return 'moderate';
      }
      return 'low';
    }
  }

  return 'unknown';
}

function getOsvAffectedRanges(affected) {
  const ranges = Array.isArray(affected.ranges) ? affected.ranges : [];
  return ranges
    .map((range) => {
      const events = Array.isArray(range.events) ? range.events : [];
      return events
        .map((event) => {
          if (event.introduced) {
            return `>=${event.introduced}`;
          }
          if (event.fixed) {
            return `<${event.fixed}`;
          }
          if (event.last_affected) {
            return `<=${event.last_affected}`;
          }
          return '';
        })
        .filter(Boolean)
        .join(' ');
    })
    .filter(Boolean)
    .join(', ');
}

function getOsvFixedVersions(affected) {
  const ranges = Array.isArray(affected.ranges) ? affected.ranges : [];
  const fixed: string[] = [];
  ranges.forEach((range) => {
    (Array.isArray(range.events) ? range.events : []).forEach((event) => {
      if (event.fixed) {
        fixed.push(event.fixed);
      }
    });
  });
  return [...new Set(fixed)].join(', ');
}

function normalizeCves(values) {
  return [
    ...new Set(
      [values]
        .flat(Infinity)
        .map((value) =>
          String(value || '')
            .toUpperCase()
            .trim()
        )
        .filter(isCveId)
    )
  ];
}

function isCveId(value) {
  return /^CVE-\d{4}-\d{4,}$/i.test(String(value || ''));
}

function normalizeEpss(row) {
  const score = Number.parseFloat(row.epss);
  const percentile = Number.parseFloat(row.percentile);
  return {
    cve: row.cve,
    epss: Number.isFinite(score) ? score : null,
    percentile: Number.isFinite(percentile) ? percentile : null,
    date: row.date || ''
  };
}

function normalizeKevEntry(entry) {
  return {
    cve: entry.cveID,
    vendorProject: entry.vendorProject || '',
    product: entry.product || '',
    vulnerabilityName: entry.vulnerabilityName || '',
    dateAdded: entry.dateAdded || '',
    dueDate: entry.dueDate || '',
    knownRansomwareCampaignUse: entry.knownRansomwareCampaignUse || '',
    requiredAction: entry.requiredAction || '',
    notes: entry.notes || ''
  };
}

function getCisaVulnrichmentUrl(cve) {
  const match = /^CVE-(\d{4})-(\d+)$/i.exec(String(cve || ''));
  if (!match) {
    return '';
  }

  const [, year, sequence] = match;
  const bucket = sequence.length > 3 ? `${sequence.slice(0, -3)}xxx` : '0xxx';
  return `${CISA_VULNRICHMENT_BASE_URL}/${year}/${bucket}/${cve.toUpperCase()}.json`;
}

function getSsvcFromCveRecord(record, cve) {
  const containers = Array.isArray(record?.containers?.adp) ? record.containers.adp : [];
  for (const container of containers) {
    const metrics = Array.isArray(container.metrics) ? container.metrics : [];
    for (const metric of metrics) {
      const other = metric?.other;
      if (String(other?.type || '').toLowerCase() !== 'ssvc' || !other.content) {
        continue;
      }
      const options = Object.assign(
        {},
        ...(Array.isArray(other.content.options) ? other.content.options : [])
      );
      return normalizeSsvcEntry({
        cve: other.content.id || cve,
        exploitation: getSsvcOption(options, 'Exploitation'),
        automatable: getSsvcOption(options, 'Automatable'),
        technicalImpact: getSsvcOption(options, 'Technical Impact'),
        role: other.content.role || '',
        version: other.content.version || '',
        timestamp: other.content.timestamp || ''
      });
    }
  }
  return null;
}

function getSsvcOption(options, name) {
  const key = Object.keys(options || {}).find(
    (option) => option.toLowerCase() === name.toLowerCase()
  );
  return key ? String(options[key] || '').toLowerCase() : '';
}

function normalizeSsvcEntry(entry) {
  return {
    cve: String(entry.cve || '').toUpperCase(),
    exploitation: entry.exploitation || '',
    automatable: entry.automatable || '',
    technicalImpact: entry.technicalImpact || '',
    role: entry.role || '',
    version: entry.version || '',
    timestamp: entry.timestamp || ''
  };
}

function collectCvesFromSecurityResults(...results) {
  const cves: string[] = [];
  results.forEach((result) => {
    if (!result) {
      return;
    }
    result.forEach((advisories) => {
      cves.push(...collectCvesFromAdvisories(advisories));
    });
  });
  return [...new Set(cves)];
}

function collectCvesFromAdvisories(advisories) {
  const cves: string[] = [];
  (advisories || []).forEach((advisory) => {
    cves.push(...normalizeCves(advisory.cves || advisory.aliases || advisory.id || []));
  });
  return [...new Set(cves)];
}

function buildSecuritySignals(advisories, threatIntel) {
  const cves = collectCvesFromAdvisories(advisories);
  const kev: ReturnType<typeof normalizeKevEntry>[] = [];
  const epss: ReturnType<typeof normalizeEpss>[] = [];
  const ssvc: ReturnType<typeof normalizeSsvcEntry>[] = [];

  cves.forEach((cve) => {
    const kevEntry = threatIntel?.kev ? threatIntel.kev.get(cve) : null;
    const epssEntry = threatIntel?.epss ? threatIntel.epss.get(cve) : null;
    const ssvcEntry = threatIntel?.ssvc ? threatIntel.ssvc.get(cve) : null;
    if (kevEntry) {
      kev.push(kevEntry);
    }
    if (epssEntry) {
      epss.push(epssEntry);
    }
    if (ssvcEntry) {
      ssvc.push(ssvcEntry);
    }
  });

  epss.sort((a, b) => (b.epss || 0) - (a.epss || 0));

  return {
    cves,
    kev,
    epss,
    ssvc,
    maxEpss: epss[0] || null
  };
}

function getMaxSeverity(vulnerabilities) {
  const order = ['info', 'low', 'moderate', 'high', 'critical'];
  return (vulnerabilities || []).reduce((max, vulnerability) => {
    const severity = vulnerability.severity || 'unknown';
    return order.indexOf(severity) > order.indexOf(max) ? severity : max;
  }, 'info');
}

function chunkArray<T>(items: T[], size: number) {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

function getErrorMessage(error) {
  return error?.message ? error.message : String(error);
}

function reportOptionalSecurityFailure(context, error) {
  console.warn(`[npm-dependency-manager] ${context}: ${getErrorMessage(error)}`);
}

export { SecurityService };
