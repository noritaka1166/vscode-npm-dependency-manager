import vscode = require('vscode');
import path = require('node:path');

import { createHash } from 'node:crypto';
import { detectPackageManager, PACKAGE_MANAGERS } from '../package-manager';
import { directVersion, matchesMember, parseLock } from '../project-lock';
import type { LockInfo, LockPackage, Manifest, RawLockPackage } from '../types';
import { projectLock } from '../workspace';
import { collectDependencyEntries } from './dependency-filters';
import { getErrorMessage } from './errors';

export async function findPackageJsonFiles() {
  const files = await vscode.workspace.findFiles(
    '**/package.json',
    '{**/node_modules/**,**/.git/**,**/dist/**,**/out/**,**/build/**}',
    500
  );

  return files
    .map((uri) => ({
      path: uri.fsPath,
      label: vscode.workspace.asRelativePath(
        uri,
        (vscode.workspace.workspaceFolders?.length || 0) > 1
      ),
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

export async function readPackageJson(fsPath: string): Promise<Manifest> {
  const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(fsPath));
  return JSON.parse(Buffer.from(bytes).toString('utf8'));
}

export async function readProjectLock(packageJsonPath, packageJson, files, cache = new Map()) {
  const directory = path.dirname(packageJsonPath);
  const local = await readLockInfo(directory, packageJson, cache);
  if (local.exists || local.error) return local;
  const parents = files
    .filter((file) =>
      path.resolve(directory).startsWith(path.resolve(path.dirname(file.path)) + path.sep)
    )
    .sort((a, b) => b.path.length - a.path.length);
  for (const parent of parents) {
    const rootDir = path.dirname(parent.path);
    const member = path.relative(rootDir, directory).split(path.sep).join('/');
    if (!cache.has(parent.path))
      cache.set(
        parent.path,
        readPackageJson(parent.path).catch(() => ({}))
      );
    const root = await cache.get(parent.path);
    const shared = await readLockInfo(rootDir, root, cache, member, packageJson);
    if (!shared.exists) continue;
    if (
      local.packageManager.source === 'packageManager' &&
      local.packageManager.id !== shared.packageManager.id
    )
      return local;
    if (shared.packageManager.id !== 'npm') return shared.memberMatched ? shared : local;
    return projectLock({ lockInfo: local, packageJson, packageJsonPath }, [
      { lockInfo: shared, packageJsonPath: parent.path }
    ]);
  }
  return local;
}

async function readLockInfo(directory, root, cache, member = '.', manifest = root) {
  if (!cache.has(directory)) cache.set(directory, findLockfiles(directory));
  const manager = detectPackageManager(root, await cache.get(directory));
  const lockPath = path.join(
    directory,
    manager.lockfile || PACKAGE_MANAGERS[manager.id].lockfiles[0]
  );
  const info = createMissingLockInfo(lockPath, manager);
  if (!manager.hasLockfile) return info;
  if (manager.id === 'npm') {
    if (!cache.has(lockPath)) cache.set(lockPath, readNpmPackageLock(lockPath, manager));
    return cache.get(lockPath);
  }
  info.exists = true;
  info.directOnly = true;
  if (manager.lockfile === 'bun.lockb') return info;
  try {
    if (!cache.has(lockPath))
      cache.set(
        lockPath,
        vscode.workspace.fs
          .readFile(vscode.Uri.file(lockPath))
          .then((bytes) => parseLock(manager.id, Buffer.from(bytes).toString('utf8')))
      );
    const data = await cache.get(lockPath);
    info.memberMatched = matchesMember(manager.id, data, member, root);
    if (!info.memberMatched) return info;
    info.lockfileVersion = data?.lockfileVersion || data?.get?.('__metadata')?.version || '';
    for (const { name, currentVersion, type } of collectDependencyEntries(manifest, 'all')) {
      const version = directVersion(manager.id, data, member, name, currentVersion, type);
      if (!version) continue;
      setLockPackage(
        info.packages,
        normalizeLockPackage(
          name,
          { version, dev: type === 'devDependencies' },
          `node_modules/${name}`
        )
      );
    }
    info.packageCount = info.packages.size;
  } catch (error) {
    info.error = getErrorMessage(error);
  }
  return info;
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
    lockInfo.signature = createHash('sha256').update(bytes).digest('hex');
    const lock = JSON.parse(Buffer.from(bytes).toString('utf8'));
    lockInfo.exists = true;
    lockInfo.lockfileVersion = lock.lockfileVersion || '';

    if (lock.packages) {
      const members = new Set<string>();
      lockInfo.members = members;
      Object.entries<RawLockPackage>(lock.packages).forEach(([packagePath, info]) => {
        if (!packagePath.split('/').includes('node_modules')) {
          if (packagePath) members.add(packagePath);
          return;
        }
        if (!info?.version) {
          return;
        }

        const name = packagePath.split('node_modules/').at(-1) || '';
        setLockPackage(lockInfo.packages, normalizeLockPackage(name, info, packagePath));
      });
      lockInfo.packageCount = lockInfo.packages.size;
      return lockInfo;
    }

    if (lock.dependencies) {
      collectLockDependencyInfo(lock.dependencies, lockInfo.packages);
    }
  } catch (error) {
    lockInfo.error =
      error && typeof error === 'object' && 'code' in error && error.code === 'FileNotFound'
        ? ''
        : getErrorMessage(error);
    return lockInfo;
  }

  lockInfo.packageCount = lockInfo.packages.size;
  return lockInfo;
}

export function createMissingLockInfo(
  lockPath: string,
  packageManager = detectPackageManager({}, [])
): LockInfo {
  const paths = new Map<string, LockPackage>();
  const packages = Object.assign(new Map<string, LockPackage>(), { paths });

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

function normalizeLockPackage(name: string, info, packagePath: string): LockPackage {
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

export function getDependencyLockStatus(lockPackage, lockInfo) {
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

function collectLockDependencyInfo(
  dependencies: Record<string, RawLockPackage>,
  packages: Map<string, LockPackage>,
  parentPath = 'node_modules'
) {
  Object.entries(dependencies || {}).forEach(([name, info]) => {
    if (info?.version) {
      const packagePath = `${parentPath}/${name}`;
      // npm v1 stores dependency ranges in requires, including hoisted packages.
      const dependencies = { ...info.dependencies, ...info.requires };
      setLockPackage(packages, normalizeLockPackage(name, { ...info, dependencies }, packagePath));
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
