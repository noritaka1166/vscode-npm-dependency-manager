import type { RegistryVersions } from '../types';

export interface RegistryPackage extends RegistryVersions {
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
export function getVersionStatus(currentRange, latestVersion) {
  const current = String(currentRange || '').replace(/^[~^<>=\s]+/, '');
  if (!latestVersion) {
    return 'unknown';
  }
  if (current === latestVersion) {
    return 'current';
  }
  return 'update';
}

export function getUpdateInfo(currentRange, latestVersion) {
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

export function getPublishedAt(timeMap, version) {
  if (!timeMap || !version || !timeMap[version]) {
    return '';
  }
  return timeMap[version];
}
export function resolveVersionInfo(registry: RegistryPackage, requestedRange?: string) {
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
