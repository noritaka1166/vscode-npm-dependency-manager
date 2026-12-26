import { getDependencyLockStatus } from './project-files';

import vscode = require('vscode');

import { t } from '../l10n';

export function resolveDetailReadme(registryReadme, fallbackReadme, useRegistryReadme) {
  if (useRegistryReadme) {
    return registryReadme;
  }
  return fallbackReadme || t('This package does not publish README content to the npm registry.');
}

export function getDependencyDetailFields(dependency) {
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

export function getDependencyType(dependency) {
  return dependency?.type || 'dependencies';
}

export function getLockPackageDetailFields(lockPackage, lockInfo) {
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

export function getDetailLockInfo(lockInfo, packageManager) {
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

export function getRegistryDetailFields(registry, versionInfo) {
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
export function normalizePerson(
  person?: string | { name?: string; username?: string; email?: string }
) {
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
