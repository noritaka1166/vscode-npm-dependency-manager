import type { Dependency } from './types';

const REPORT_COLUMNS = [
  'Package',
  'Dependency type',
  'Requested version',
  'Resolved version',
  'Latest version',
  'License',
  'Lock status',
  'Update type',
  'Audit status',
  'Direct vulnerabilities',
  'Transitive vulnerabilities',
  'Maximum severity',
  'CISA KEV',
  'KEV CVEs',
  'KEV added dates',
  'KEV due dates',
  'KEV ransomware use',
  'CISA SSVC available',
  'SSVC CVEs',
  'SSVC exploitation',
  'SSVC automatable',
  'SSVC technical impact',
  'SSVC version',
  'Deprecated',
  'Lock path',
  'Resolved URL',
  'Description'
];
const FORMULA_PROTECTED_COLUMNS = new Set([
  'Project',
  'License',
  'KEV CVEs',
  'KEV added dates',
  'KEV due dates',
  'KEV ransomware use',
  'SSVC CVEs',
  'SSVC exploitation',
  'SSVC automatable',
  'SSVC technical impact',
  'SSVC version',
  'Resolved URL',
  'Description'
]);

function createDependencyReportCsv(dependencies: Dependency[], includeProject = false) {
  const columns = includeProject ? ['Project', ...REPORT_COLUMNS] : REPORT_COLUMNS;
  const header = columns.map((column) => escapeCsvCell(column)).join(',');
  const records = (Array.isArray(dependencies) ? dependencies : []).map((entry) => {
    const row = createDependencyRow(entry);
    return includeProject ? [entry.projectLabel, ...row] : row;
  });
  const body = records.map((row) =>
    row
      .map((value, index) => {
        return escapeCsvCell(value, FORMULA_PROTECTED_COLUMNS.has(columns[index]));
      })
      .join(',')
  );
  return `\uFEFF${[header, ...body].join('\r\n')}\r\n`;
}

function createDependencyRow(dependency: Dependency) {
  const source: Partial<Dependency> =
    dependency && typeof dependency === 'object' ? dependency : {};
  return [
    source.name,
    source.type,
    source.currentVersion,
    source.resolvedVersion,
    source.latestVersion,
    source.license,
    source.lockStatus,
    source.updateType,
    source.auditStatus,
    getDirectVulnerabilityCount(source),
    source.transitiveVulnerabilityCount || 0,
    source.maxSeverity,
    hasKev(source) ? 'Yes' : 'No',
    getKevField(source, 'cve'),
    getKevField(source, 'dateAdded'),
    getKevField(source, 'dueDate'),
    getKevField(source, 'knownRansomwareCampaignUse'),
    hasSsvc(source) ? 'Yes' : 'No',
    getSsvcField(source, 'cve'),
    getSsvcField(source, 'exploitation'),
    getSsvcField(source, 'automatable'),
    getSsvcField(source, 'technicalImpact'),
    getSsvcField(source, 'version'),
    source.deprecated ? 'Yes' : 'No',
    source.lockPath,
    source.lockResolved,
    source.description
  ];
}

function hasKev(dependency: Partial<Dependency>) {
  return (
    Array.isArray(dependency.securitySignals?.kev) && dependency.securitySignals.kev.length > 0
  );
}

function getKevField(dependency: Partial<Dependency>, field: string) {
  if (!hasKev(dependency)) {
    return '';
  }

  return [
    ...new Set(dependency.securitySignals?.kev?.map((entry) => entry?.[field]).filter(Boolean))
  ].join('; ');
}

function hasSsvc(dependency: Partial<Dependency>) {
  return (
    Array.isArray(dependency.securitySignals?.ssvc) && dependency.securitySignals.ssvc.length > 0
  );
}

function getSsvcField(dependency: Partial<Dependency>, field: string) {
  if (!hasSsvc(dependency)) {
    return '';
  }

  return [
    ...new Set(dependency.securitySignals?.ssvc?.map((entry) => entry?.[field]).filter(Boolean))
  ].join('; ');
}

function getDirectVulnerabilityCount(dependency: Partial<Dependency>) {
  return (dependency.vulnerabilities || []).length + (dependency.osvVulnerabilities || []).length;
}

function escapeCsvCell(
  value: string | number | boolean | undefined | null,
  protectFormula = false
) {
  let cell = value === undefined || value === null ? '' : String(value);
  if (protectFormula && /^[=+\-@]/.test(cell)) {
    cell = `\u200B${cell}`;
  }
  return `"${cell.replaceAll('"', '""')}"`;
}

export { createDependencyReportCsv };
