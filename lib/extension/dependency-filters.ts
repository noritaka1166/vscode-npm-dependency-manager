import { t } from '../l10n';
import type { Dependency, DependencyType, Manifest, Ranges } from '../types';

export const { filterDependencyEntries } = require('../../media/dependency-search') as {
  filterDependencyEntries: typeof globalThis.filterDependencyEntries;
};

export function collectDependencyEntries(packageJson: Manifest, filter: string): Dependency[] {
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

export function filterDependencyType(entries, filter) {
  if (filter === 'all') {
    return entries;
  }
  return entries.filter((entry) => entry.type === filter);
}

export function filterDependencyRisk(entries, filter) {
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

export function filterDependencyUpdate(entries, filter) {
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

export function filterDependencyLicense(entries, filter) {
  if (!filter || filter === 'all') {
    return entries;
  }

  return entries.filter((entry) => getLicenseFilterValue(entry.license) === filter);
}

export function normalizeFilterState(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    filter: normalizeDependencyFilter(source.filter),
    riskFilter: normalizeRiskFilter(source.riskFilter),
    updateFilter: normalizeUpdateFilter(source.updateFilter),
    licenseFilter: normalizeLicenseFilter(source.licenseFilter),
    searchQuery: String(source.searchQuery || '')
  };
}

export function normalizeDependencyFilter(value) {
  return ['all', 'dependencies', 'devDependencies'].includes(value) ? value : 'all';
}

export function normalizeRiskFilter(value) {
  return ['all', 'vulnerable', 'deprecated', 'notChecked', 'ok'].includes(value) ? value : 'all';
}

export function normalizeUpdateFilter(value) {
  return ['all', 'update', 'major', 'minor', 'patch', 'current'].includes(value) ? value : 'all';
}

export function normalizeLicenseFilter(value) {
  const normalized = String(value || 'all').trim();
  return normalized || 'all';
}

export function getLicenseOptions(entries) {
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

export function normalizeLicenseValue(license) {
  if (Array.isArray(license)) {
    return license.map(normalizeLicenseValue).filter(Boolean).join(', ');
  }

  if (license && typeof license === 'object') {
    return normalizeLicenseValue(license.type || license.name || '');
  }

  return String(license || '').trim();
}

export function getDependencyCounts(packageJson) {
  return {
    dependencies: Object.keys(packageJson.dependencies || {}).length,
    devDependencies: Object.keys(packageJson.devDependencies || {}).length
  };
}
