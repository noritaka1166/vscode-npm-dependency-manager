import type { LockInfo, LockPackage, Manifest, Project, Ranges } from './types';

import path = require('node:path');

import { resolveLockDependency } from './lock-dependency';
import { createCycloneDxSbom, createSpdxSbom } from './sbom';

const ALL_PROJECTS = 'workspace:all';

async function mapLimited<T, U>(
  items: T[],
  limit: number,
  mapper: (item: T, index: number) => Promise<U>
): Promise<U[]> {
  const results: U[] = [];
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      results[index] = await mapper(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Restrict a shared npm lockfile to the graph reachable from this manifest.
// A package installed inside the workspace takes precedence over a hoisted one.
function scopedLock(lock: LockInfo, directory: string | undefined, manifest: Manifest): LockInfo {
  const paths = new Map();
  const packages = new Map();
  const scope = { ...lock, workspacePath: directory };
  const queue: LockPackage[] = [];
  function include(parent: string, deps?: Ranges) {
    for (const name of Object.keys(deps || {})) {
      const item = resolveLockDependency(parent, name, scope);
      if (!item || paths.has(item.path)) continue;
      paths.set(item.path, item);
      if (!packages.has(item.name)) packages.set(item.name, item);
      queue.push(item);
    }
  }
  include('', manifest.dependencies);
  include('', manifest.devDependencies);
  include('', manifest.optionalDependencies);
  for (const item of queue) {
    include(item.path, item.dependencies);
    include(item.path, item.optionalDependencies);
    include(item.path, item.peerDependencies);
  }
  return { ...scope, paths, packages, packageCount: paths.size };
}

function projectLock(
  project: Omit<Project, 'label'>,
  ancestors: Pick<Project, 'lockInfo' | 'packageJsonPath'>[]
): LockInfo {
  const { lockInfo, packageJson, packageJsonPath } = project;
  if (lockInfo.exists || lockInfo.error || lockInfo.packageManager.id !== 'npm') return lockInfo;
  for (const ancestor of ancestors) {
    const directory = path
      .relative(path.dirname(ancestor.packageJsonPath), path.dirname(packageJsonPath))
      .split(path.sep)
      .join('/');
    if (ancestor.lockInfo.members?.has(directory))
      return scopedLock(ancestor.lockInfo, directory, packageJson);
  }
  return lockInfo;
}

async function createWorkspaceArchive(projects: Project[], format: string, toolVersion: string) {
  const JSZip = require('jszip');
  const zip = new JSZip();
  const generate = format === 'spdx' ? createSpdxSbom : createCycloneDxSbom;
  const index = projects.map((project, i) => {
    const file = `${String(i + 1).padStart(3, '0')}-${format}.json`;
    const sbom = generate({ ...project, toolVersion });
    zip.file(file, `${JSON.stringify(sbom, null, 2)}\n`);
    return { project: project.label, file };
  });
  zip.file('index.json', `${JSON.stringify(index, null, 2)}\n`);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

export { ALL_PROJECTS, createWorkspaceArchive, mapLimited, projectLock, scopedLock };
