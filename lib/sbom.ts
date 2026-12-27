import type { LockInfo, LockPackage, Manifest } from './types';

type SbomInput = {
  packageJson: Manifest;
  packageJsonPath: string;
  lockInfo: LockInfo;
  toolVersion?: string;
};
type Component = { name: string; version: string };
type Direct = Component & { type: string };
type Relationship = { spdxElementId: string; relationshipType: string; relatedSpdxElement: string };
import path = require('node:path');

import { createHash, randomUUID } from 'node:crypto';
import { resolveLockDependency } from './lock-dependency';

const CYCLONEDX_SPEC_VERSION = '1.5';
const SPDX_VERSION = 'SPDX-2.3';

function createCycloneDxSbom({
  packageJson,
  packageJsonPath,
  lockInfo,
  toolVersion = ''
}: SbomInput) {
  const manifest = packageJson && typeof packageJson === 'object' ? packageJson : {};
  const lockPackages = getLockPackages(lockInfo);
  const directDependencies = getDirectDependencies(manifest);
  const componentsByRef = new Map();

  lockPackages.forEach((lockPackage) => {
    const component = createLockedComponent(lockPackage);
    if (component) {
      componentsByRef.set(component['bom-ref'], component);
    }
  });

  directDependencies.forEach((directDependency) => {
    const lockPackage = getDirectLockPackage(directDependency.name, lockInfo);
    if (!lockPackage) {
      const component = createUnresolvedComponent(directDependency);
      componentsByRef.set(component['bom-ref'], component);
    }
  });

  const rootComponent = createRootComponent(manifest, packageJsonPath);
  const components = [...componentsByRef.values()].sort(compareComponents);
  const dependencies = createDependencyGraph(
    rootComponent,
    directDependencies,
    lockPackages,
    lockInfo
  );

  return {
    bomFormat: 'CycloneDX',
    specVersion: CYCLONEDX_SPEC_VERSION,
    version: 1,
    metadata: {
      timestamp: new Date().toISOString(),
      tools: {
        components: [
          {
            type: 'application',
            supplier: { name: 'noritaka1166' },
            name: 'npm-dependency-manager',
            version: toolVersion || 'unknown'
          }
        ]
      },
      component: rootComponent
    },
    components,
    dependencies
  };
}

function createSpdxSbom({ packageJson, packageJsonPath, lockInfo, toolVersion = '' }: SbomInput) {
  const manifest = packageJson && typeof packageJson === 'object' ? packageJson : {};
  const rootComponent = createRootComponent(manifest, packageJsonPath);
  const lockPackages = getLockPackages(lockInfo);
  const directDependencies = getDirectDependencies(manifest);
  const rootPackage = createSpdxPackage({
    name: rootComponent.name,
    version: rootComponent.version,
    purl: rootComponent.purl,
    purpose: 'APPLICATION',
    license: manifest.license
  });
  const packagesById = new Map([[rootPackage.SPDXID, rootPackage]]);

  lockPackages.forEach((lockPackage) => {
    const spdxPackage = createSpdxPackage({
      name: lockPackage.name,
      version: lockPackage.version,
      purl: createNpmPurl(lockPackage.name, lockPackage.version),
      downloadLocation: lockPackage.resolved,
      purpose: 'LIBRARY',
      integrity: lockPackage.integrity,
      path: lockPackage.path
    });
    packagesById.set(spdxPackage.SPDXID, spdxPackage);
  });

  directDependencies.forEach((directDependency) => {
    if (!getDirectLockPackage(directDependency.name, lockInfo)) {
      const spdxPackage = createSpdxPackage({
        name: directDependency.name,
        version: directDependency.version,
        purpose: 'LIBRARY',
        requestedVersion: directDependency.version,
        unresolved: true
      });
      packagesById.set(spdxPackage.SPDXID, spdxPackage);
    }
  });

  const documentName = `${rootComponent.name}-${rootComponent.version}-sbom`;
  return {
    spdxVersion: SPDX_VERSION,
    dataLicense: 'CC0-1.0',
    SPDXID: 'SPDXRef-DOCUMENT',
    name: documentName,
    documentNamespace: `https://spdx.org/spdxdocs/${encodeURIComponent(documentName)}-${randomUUID()}`,
    creationInfo: {
      created: new Date().toISOString(),
      creators: [`Tool: npm-dependency-manager-${toolVersion || 'unknown'}`]
    },
    documentDescribes: [rootPackage.SPDXID],
    packages: [...packagesById.values()].sort((a, b) => a.name.localeCompare(b.name)),
    relationships: createSpdxRelationships(rootPackage, directDependencies, lockPackages, lockInfo)
  };
}

function createSpdxPackage({
  name,
  version,
  purl,
  downloadLocation,
  purpose,
  integrity,
  path: packagePath,
  license,
  requestedVersion,
  unresolved
}: {
  name: string;
  version: string;
  purpose: string;
  purl?: string;
  downloadLocation?: string;
  integrity?: string;
  path?: string;
  license?: string;
  requestedVersion?: string;
  unresolved?: boolean;
}) {
  const spdxPackage: {
    name: string;
    SPDXID: string;
    versionInfo: string;
    downloadLocation: string;
    filesAnalyzed: boolean;
    licenseConcluded: string;
    licenseDeclared: string;
    copyrightText: string;
    primaryPackagePurpose: string;
    externalRefs?: typeof externalRefs;
    comment?: string;
  } = {
    name: String(name),
    SPDXID: createSpdxPackageId(name, version),
    versionInfo: String(version || 'NOASSERTION'),
    downloadLocation: downloadLocation || 'NOASSERTION',
    filesAnalyzed: false,
    licenseConcluded: 'NOASSERTION',
    licenseDeclared: 'NOASSERTION',
    copyrightText: 'NOASSERTION',
    primaryPackagePurpose: purpose || 'LIBRARY'
  };
  const externalRefs = purl
    ? [
        {
          referenceCategory: 'PACKAGE-MANAGER',
          referenceType: 'purl',
          referenceLocator: purl
        }
      ]
    : [];
  const commentLines = [
    requestedVersion ? `npm requested version: ${requestedVersion}` : '',
    packagePath ? `npm package path: ${packagePath}` : '',
    integrity ? `npm integrity: ${integrity}` : '',
    license ? `npm declared license: ${license}` : '',
    unresolved
      ? 'Package version is not resolved because no npm package-lock entry is available.'
      : ''
  ].filter(Boolean);

  if (externalRefs.length) {
    spdxPackage.externalRefs = externalRefs;
  }
  if (commentLines.length) {
    spdxPackage.comment = commentLines.join('\n');
  }
  return spdxPackage;
}

function createSpdxRelationships(
  rootPackage: { SPDXID: string },
  directDependencies: Direct[],
  lockPackages: LockPackage[],
  lockInfo: LockInfo
) {
  const relationships = new Map<string, Relationship>();
  addSpdxRelationship(relationships, 'SPDXRef-DOCUMENT', 'DESCRIBES', rootPackage.SPDXID);

  directDependencies.forEach((directDependency) => {
    const lockPackage = getDirectLockPackage(directDependency.name, lockInfo);
    const dependencyId = lockPackage
      ? createSpdxPackageId(lockPackage.name, lockPackage.version)
      : createSpdxPackageId(directDependency.name, directDependency.version);
    if (directDependency.type === 'devDependencies') {
      addSpdxRelationship(relationships, dependencyId, 'DEV_DEPENDENCY_OF', rootPackage.SPDXID);
    } else if (directDependency.type === 'optionalDependencies') {
      addSpdxRelationship(
        relationships,
        dependencyId,
        'OPTIONAL_DEPENDENCY_OF',
        rootPackage.SPDXID
      );
    } else {
      addSpdxRelationship(relationships, rootPackage.SPDXID, 'DEPENDS_ON', dependencyId);
    }
  });

  lockPackages.forEach((lockPackage) => {
    const packageId = createSpdxPackageId(lockPackage.name, lockPackage.version);
    getLockDependencyNames(lockPackage)
      .map((name) => resolveLockDependency(lockPackage.path, name, lockInfo))
      .filter((dependency) => dependency !== null)
      .forEach((dependency) => {
        addSpdxRelationship(
          relationships,
          packageId,
          'DEPENDS_ON',
          createSpdxPackageId(dependency.name, dependency.version)
        );
      });
  });

  return [...relationships.values()].sort((a, b) => {
    return `${a.spdxElementId}:${a.relationshipType}:${a.relatedSpdxElement}`.localeCompare(
      `${b.spdxElementId}:${b.relationshipType}:${b.relatedSpdxElement}`
    );
  });
}

function addSpdxRelationship(
  relationships: Map<string, Relationship>,
  spdxElementId: string,
  relationshipType: string,
  relatedSpdxElement: string
) {
  const key = `${spdxElementId}:${relationshipType}:${relatedSpdxElement}`;
  relationships.set(key, { spdxElementId, relationshipType, relatedSpdxElement });
}

function createSpdxPackageId(name: string, version: string) {
  const digest = createHash('sha256').update(`${name}@${version}`).digest('hex').slice(0, 24);
  return `SPDXRef-Package-${digest}`;
}

function createRootComponent(packageJson: Manifest, packageJsonPath: string) {
  const fallbackName = packageJsonPath
    ? path.basename(path.dirname(packageJsonPath))
    : 'application';
  const name = String(packageJson.name || fallbackName || 'application');
  const version = String(packageJson.version || '0.0.0');
  const reference = createNpmReference(name, version);
  const component = {
    type: 'application',
    'bom-ref': reference,
    name,
    version,
    purl: createNpmPurl(name, version),
    ...(packageJson.license
      ? { licenses: [{ license: { name: String(packageJson.license) } }] }
      : {})
  };

  return component;
}

function createLockedComponent(lockPackage: LockPackage) {
  if (!lockPackage?.name || !lockPackage.version) {
    return null;
  }

  const reference = createNpmReference(lockPackage.name, lockPackage.version);
  const properties = [
    createProperty('npm:packagePath', lockPackage.path),
    createProperty('npm:integrity', lockPackage.integrity),
    createProperty('npm:resolved', lockPackage.resolved),
    lockPackage.dev ? createProperty('npm:dev', 'true') : null,
    lockPackage.peer ? createProperty('npm:peer', 'true') : null
  ].filter(Boolean);
  const component = {
    type: 'library',
    'bom-ref': reference,
    name: lockPackage.name,
    version: String(lockPackage.version),
    purl: createNpmPurl(lockPackage.name, lockPackage.version),
    scope: lockPackage.optional ? 'optional' : 'required',
    ...(properties.length ? { properties } : {})
  };

  return component;
}

function createUnresolvedComponent(directDependency: Direct) {
  const reference = createUnresolvedReference(directDependency.name);
  return {
    type: 'library',
    'bom-ref': reference,
    name: directDependency.name,
    version: '0.0.0',
    scope: directDependency.type === 'optionalDependencies' ? 'optional' : 'required',
    properties: [createProperty('npm:requestedVersion', directDependency.version)]
  };
}

function createDependencyGraph(
  rootComponent: { 'bom-ref': string },
  directDependencies: Direct[],
  lockPackages: LockPackage[],
  lockInfo: LockInfo
) {
  const dependencies = new Map();
  const rootReferences = directDependencies.map((dependency) => {
    const lockPackage = getDirectLockPackage(dependency.name, lockInfo);
    return lockPackage
      ? createNpmReference(lockPackage.name, lockPackage.version)
      : createUnresolvedReference(dependency.name);
  });

  dependencies.set(
    rootComponent['bom-ref'],
    createDependencyEntry(rootComponent['bom-ref'], rootReferences)
  );
  lockPackages.forEach((lockPackage) => {
    const reference = createNpmReference(lockPackage.name, lockPackage.version);
    const dependencyReferences = getLockDependencyNames(lockPackage)
      .map((name) => resolveLockDependency(lockPackage.path, name, lockInfo))
      .filter((dependency) => dependency !== null)
      .map((dependency) => createNpmReference(dependency.name, dependency.version));
    dependencies.set(reference, createDependencyEntry(reference, dependencyReferences));
  });

  return [...dependencies.values()].sort((a, b) => a.ref.localeCompare(b.ref));
}

function createDependencyEntry(reference: string, dependsOn: string[]) {
  return {
    ref: reference,
    dependsOn: [...new Set<string>(dependsOn)].sort((a, b) => a.localeCompare(b))
  };
}

function getLockPackages(lockInfo: LockInfo) {
  let source: import('./types').LockPackage[] = [];
  if (lockInfo?.paths instanceof Map && lockInfo.paths.size) {
    source = [...lockInfo.paths.values()];
  } else if (lockInfo?.packages instanceof Map) {
    source = [...lockInfo.packages.values()];
  }
  const packagesByPath = new Map<string, LockPackage>();
  source.forEach((lockPackage) => {
    if (lockPackage?.name && lockPackage.version) {
      packagesByPath.set(
        lockPackage.path || `${lockPackage.name}@${lockPackage.version}`,
        lockPackage
      );
    }
  });
  return [...packagesByPath.values()];
}

function getDirectDependencies(packageJson: Manifest) {
  const groups = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;
  const result = new Map<string, Direct>();
  groups.forEach((type) => {
    Object.entries(packageJson[type] || {}).forEach(([name, version]) => {
      if (!result.has(name)) {
        result.set(name, { name, version: String(version), type });
      }
    });
  });
  return [...result.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function getDirectLockPackage(name: string, lockInfo: LockInfo) {
  return resolveLockDependency('', name, lockInfo);
}

function getLockDependencyNames(lockPackage: LockPackage) {
  return [
    ...new Set([
      ...Object.keys(lockPackage.dependencies || {}),
      ...Object.keys(lockPackage.optionalDependencies || {}),
      ...Object.keys(lockPackage.peerDependencies || {})
    ])
  ];
}

function createNpmReference(name: string, version: string) {
  return createNpmPurl(name, version);
}

function createUnresolvedReference(name: string) {
  return `npm:${name}@unresolved`;
}

function createNpmPurl(name: string, version: string) {
  return `pkg:npm/${encodePackageName(name)}@${encodeURIComponent(String(version))}`;
}

function encodePackageName(name: string) {
  return encodeURIComponent(String(name)).replace(/%2F/gi, '/');
}

function createProperty(name: string, value: string | undefined) {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  return { name, value: String(value) };
}

function compareComponents(a: Component, b: Component) {
  return `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`);
}

export { createCycloneDxSbom, createSpdxSbom, resolveLockDependency };
