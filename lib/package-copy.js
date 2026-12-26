const semver = require('semver');
const { createPackageInstallCommand } = require('./package-manager');

function packageCopyItems(dependency, manager) {
  const { name, currentVersion, resolvedVersion, type, dependencyPath } = dependency;
  const items = [];
  const add = (label, detail) => items.push({ label, detail });
  add('Package name', name);
  if (dependencyPath && dependencyPath !== name) add('Dependency path', dependencyPath);
  if (typeof currentVersion === 'string' && currentVersion) {
    add('Dependency JSON', JSON.stringify({ [name]: currentVersion }));
  }

  // A registry command for a local path, Git dependency or alias can install a different package.
  if (
    /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i.test(name) &&
    semver.validRange(currentVersion)
  ) {
    if (semver.valid(resolvedVersion)) add('Resolved package', `${name}@${resolvedVersion}`);
    add('Install command', createPackageInstallCommand(manager, name, type));
    const url = `https://www.npmjs.com/package/${name}`;
    add('npm URL', url);
    add('Markdown link', `[${name}](${url})`);
  }
  return items;
}

async function copyPackageInfo(vscode, items) {
  const choice = await vscode.window.showQuickPick(items, {
    title: 'Copy Package Info',
    placeHolder: 'Choose a format to copy',
    matchOnDetail: true
  });
  if (!choice) return;
  try {
    await vscode.env.clipboard.writeText(choice.detail);
    vscode.window.setStatusBarMessage(`${choice.label} copied`, 2500);
  } catch (error) {
    vscode.window.showErrorMessage(`Could not copy package info: ${error.message}`);
  }
}

module.exports = { packageCopyItems, copyPackageInfo };
