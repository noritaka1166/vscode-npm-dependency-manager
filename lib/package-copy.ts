import type { Dependency, PackageManager } from './types';

type CopyItem = { label: string; detail: string };

import { t } from './l10n';

import semver = require('semver');

import { createPackageInstallCommand } from './package-manager';

function packageCopyItems(dependency: Dependency, manager: PackageManager) {
  const { name, currentVersion, resolvedVersion, type, dependencyPath } = dependency;
  const items: CopyItem[] = [];
  const add = (label: string, detail: string) => items.push({ label, detail });
  add(t('Package name'), name);
  if (dependencyPath && dependencyPath !== name) add(t('Dependency path'), dependencyPath);
  if (typeof currentVersion === 'string' && currentVersion) {
    add(t('Dependency JSON'), JSON.stringify({ [name]: currentVersion }));
  }

  // A registry command for a local path, Git dependency or alias can install a different package.
  if (
    /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i.test(name) &&
    semver.validRange(currentVersion)
  ) {
    if (semver.valid(resolvedVersion)) add(t('Resolved package'), `${name}@${resolvedVersion}`);
    add(t('Install command'), createPackageInstallCommand(manager, name, type));
    const url = `https://www.npmjs.com/package/${name}`;
    add('npm URL', url);
    add(t('Markdown link'), `[${name}](${url})`);
  }
  return items;
}

async function copyPackageInfo(vscode: typeof import('vscode'), items: CopyItem[]) {
  const choice = await vscode.window.showQuickPick(items, {
    title: t('Copy Package Info'),
    placeHolder: t('Choose a format to copy'),
    matchOnDetail: true
  });
  if (!choice) return;
  try {
    await vscode.env.clipboard.writeText(choice.detail);
    vscode.window.setStatusBarMessage(t('{0} copied', choice.label), 2500);
  } catch (error) {
    vscode.window.showErrorMessage(
      t('Could not copy package info: {0}', error instanceof Error ? error.message : String(error))
    );
  }
}

export { copyPackageInfo, packageCopyItems };
