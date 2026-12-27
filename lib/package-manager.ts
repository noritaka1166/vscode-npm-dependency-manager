import type { ManagerId, Manifest, PackageManager } from './types';

const PACKAGE_MANAGERS = {
  npm: {
    label: 'npm',
    lockfiles: ['package-lock.json']
  },
  pnpm: {
    label: 'pnpm',
    lockfiles: ['pnpm-lock.yaml']
  },
  yarn: {
    label: 'Yarn',
    lockfiles: ['yarn.lock']
  },
  bun: {
    label: 'Bun',
    lockfiles: ['bun.lock', 'bun.lockb']
  }
};

function detectPackageManager(packageJson: Manifest, lockfiles: string[]): PackageManager {
  const availableLockfiles = new Set((lockfiles || []).filter(Boolean));
  const declared = parsePackageManagerDeclaration(packageJson?.packageManager);

  if (declared) {
    return createPackageManagerInfo(
      declared.id,
      declared.version,
      'packageManager',
      availableLockfiles
    );
  }

  for (const id of Object.keys(PACKAGE_MANAGERS) as ManagerId[]) {
    if (PACKAGE_MANAGERS[id].lockfiles.some((lockfile) => availableLockfiles.has(lockfile))) {
      return createPackageManagerInfo(id, '', 'lockfile', availableLockfiles);
    }
  }

  return createPackageManagerInfo('npm', '', 'default', availableLockfiles);
}

function parsePackageManagerDeclaration(value: unknown) {
  const declarationPattern = /^(npm|pnpm|yarn|bun)(?:@(.+))?$/i;
  const match = declarationPattern.exec(typeof value === 'string' ? value.trim() : '');
  if (!match) {
    return null;
  }

  return {
    id: match[1].toLowerCase() as ManagerId,
    version: match[2] || ''
  };
}

function createPackageManagerInfo(
  id: ManagerId,
  version: string,
  source: PackageManager['source'],
  availableLockfiles: Set<string>
): PackageManager {
  const definition = PACKAGE_MANAGERS[id] || PACKAGE_MANAGERS.npm;
  const lockfile = definition.lockfiles.find((name) => availableLockfiles.has(name)) || '';

  return {
    id,
    label: definition.label,
    version,
    source,
    lockfile,
    hasLockfile: Boolean(lockfile)
  };
}

function createPackageInstallCommand(
  packageManager: PackageManager,
  specifier: string,
  dependencyType: string
) {
  const { executable, args } = createPackageInstallArguments(
    packageManager,
    specifier,
    dependencyType
  );
  return [executable, ...args.map((arg) => (arg === specifier ? shellQuote(arg) : arg))].join(' ');
}

function createPackageInstallArguments(
  packageManager: PackageManager,
  specifier: string | string[],
  dependencyType: string
) {
  const id = packageManager?.id in PACKAGE_MANAGERS ? packageManager.id : 'npm';
  const specs = Array.isArray(specifier) ? specifier : [specifier];
  const isDevDependency = dependencyType === 'devDependencies';

  if (id === 'pnpm') {
    return {
      executable: id,
      args: ['add', ...specs, isDevDependency ? '--save-dev' : '--save-prod']
    };
  }
  if (id === 'yarn') {
    return { executable: id, args: ['add', ...specs, ...(isDevDependency ? ['--dev'] : [])] };
  }
  if (id === 'bun') {
    return { executable: id, args: ['add', ...specs, ...(isDevDependency ? ['--dev'] : [])] };
  }

  return {
    executable: 'npm',
    args: ['install', ...specs, isDevDependency ? '--save-dev' : '--save']
  };
}

function shellQuote(value: string) {
  const escaped = String(value).replaceAll("'", String.raw`'\''`);
  return `'${escaped}'`;
}

export {
  createPackageInstallArguments,
  createPackageInstallCommand,
  detectPackageManager,
  PACKAGE_MANAGERS
};
