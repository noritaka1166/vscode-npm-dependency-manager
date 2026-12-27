import type { NpmWorkspaceModel } from './workspace-model';

import vscode = require('vscode');

import { t } from '../l10n';
import { isCancellation } from '../network';
import type { Dependency } from '../types';
import { filterDependencyEntries } from './dependency-filters';
import { getErrorMessage } from './errors';

export class DependenciesTreeProvider {
  emitter: vscode.EventEmitter<void>;
  model: NpmWorkspaceModel;
  onDidChangeTreeData: vscode.Event<void>;
  constructor(model: NpmWorkspaceModel) {
    this.model = model;
    this.emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.emitter.event;
  }

  refresh() {
    this.emitter.fire();
  }

  getTreeItem(item) {
    return item;
  }

  async getChildren(item) {
    if (item?.dependency) {
      if (item.ancestry.includes(item.dependency.name)) {
        return [
          new MessageTreeItem(
            t('Circular dependency: {0}', [...item.ancestry, item.dependency.name].join(' > '))
          )
        ];
      }

      try {
        const dependencies = filterDependencyEntries(
          await this.model.getPackageDependencies(item.dependency),
          this.model.searchQuery
        );
        if (!dependencies.length) {
          return [
            new MessageTreeItem(
              t(
                'No dependencies for {0}@{1}',
                item.dependency.name,
                item.dependency.resolvedVersion || item.dependency.currentVersion || 'latest'
              )
            )
          ];
        }

        const ancestry = [...item.ancestry, item.dependency.name];
        return dependencies.map((dependency) => new DependencyTreeItem(dependency, ancestry));
      } catch (error) {
        if (isCancellation(error)) return [];
        return [new MessageTreeItem(getErrorMessage(error))];
      }
    }

    if (
      this.model.message &&
      !(this.model.isLoading && this.model.hasData && this.model.dependencies.length)
    ) {
      return [new MessageTreeItem(this.model.message)];
    }

    if (!this.model.selectedPackageJson) {
      return [new MessageTreeItem(t('No package.json selected'))];
    }

    if (!this.model.dependencies.length) {
      return [
        new MessageTreeItem(
          this.model.searchQuery ? t('No packages match search') : t('No dependencies found')
        )
      ];
    }

    return this.model.dependencies.map(
      (dependency) =>
        new DependencyTreeItem(
          dependency,
          [],
          dependency.projectPath || this.model.selectedPackageJson
        )
    );
  }
}

class DependencyTreeItem extends vscode.TreeItem {
  ancestry: string[];
  dependency: Dependency & { dependencyPath: string };
  constructor(
    dependency,
    ancestry,
    readonly packageJsonPath?: string
  ) {
    super(
      dependency.name,
      dependency.projectPath
        ? vscode.TreeItemCollapsibleState.None
        : vscode.TreeItemCollapsibleState.Collapsed
    );
    this.dependency = {
      ...dependency,
      dependencyPath: [...ancestry, dependency.name].join(' > '),
      dependencyDepth: ancestry.length
    };
    this.ancestry = ancestry;
    this.description = [
      dependency.versionDifference ? '⚠' : '',
      dependency.projectLabel,
      getTreeDescription(this.dependency, ancestry)
    ]
      .filter(Boolean)
      .join(' · ');
    this.tooltip = getTreeTooltip(this.dependency, ancestry);
    this.contextValue = ancestry.length ? 'transitiveDependency' : 'dependency';
    this.command = {
      command: 'workspaceNpmSidebar.openPackage',
      title: t('Open Package'),
      arguments: [this.dependency]
    };
    this.iconPath = getDependencyIcon(this.dependency);
  }
}

class MessageTreeItem extends vscode.TreeItem {
  constructor(message) {
    super(message, vscode.TreeItemCollapsibleState.None);
    this.tooltip = message;
  }
}
function getTreeDescription(dependency, ancestry = []) {
  const flags: string[] = [];
  if (
    dependency.updateType &&
    dependency.updateType !== 'current' &&
    dependency.updateType !== 'unknown'
  ) {
    flags.push(t(dependency.updateType));
  }
  if (dependency.lockStatus === 'unlocked') {
    flags.push(t('unlocked'));
  }
  if (dependency.deprecated) {
    flags.push(t('deprecated'));
  }
  if (dependency.auditStatus === 'vulnerable') {
    flags.push(dependency.maxSeverity ? t(dependency.maxSeverity) : t('Vulnerable'));
  }
  if (dependency.transitiveVulnerabilityCount) {
    flags.push(t('{0} transitive', dependency.transitiveVulnerabilityCount));
  }

  const versionText = getTreeVersionText(dependency);
  const parentText = dependency.parentName
    ? `via ${dependency.parentName}@${dependency.parentVersion || dependency.resolvedFromVersion || 'unknown'}`
    : '';
  const depthText = ancestry.length ? t('depth {0}', ancestry.length) : t('direct');
  return [versionText, parentText || depthText, flags.join(', ')].filter(Boolean).join('  ');
}

function getTreeTooltip(dependency, ancestry = []) {
  const dependencyPath = [...ancestry, dependency.name];
  const lines = [
    dependency.name,
    `${t('Type')}: ${ancestry.length ? t('transitive dependency') : t('direct dependency')}`,
    `${t('Path')}: ${dependencyPath.join(' > ')}`,
    `${t('Depth')}: ${ancestry.length}`,
    `${t('Required')}: ${dependency.currentVersion}`,
    `${t('Resolved')}: ${dependency.resolvedVersion || '-'}`,
    `${t('Latest')}: ${dependency.latestVersion || '-'}`,
    `${t('Update')}: ${t(dependency.updateLabel || '-')}`,
    `${t('Lock')}: ${t(dependency.lockStatus || 'unknown')}`
  ];

  if (dependency.parentName) {
    lines.push(`${t('Required by')}: ${dependency.parentName}@${dependency.parentVersion || '-'}`);
  }
  if (dependency.resolvedFromVersion) {
    lines.push(`${t('Parent manifest version')}: ${dependency.resolvedFromVersion}`);
  }

  if (dependency.lockPath) {
    lines.push(`${t('Lock path')}: ${dependency.lockPath}`);
  }
  if (dependency.lockResolved) {
    lines.push(`${t('Tarball')}: ${dependency.lockResolved}`);
  }

  if (dependency.deprecated) {
    lines.push(t('Deprecated: {0}', dependency.deprecatedMessage || 'yes'));
  }
  if (dependency.auditStatus === 'vulnerable') {
    lines.push(`${t('Vulnerabilities')}: ${dependency.vulnerabilities.length}`);
  }
  if (dependency.transitiveVulnerabilityCount) {
    lines.push(`${t('Transitive vulnerabilities')}: ${dependency.transitiveVulnerabilityCount}`);
  }
  if (dependency.auditStatus === 'unknown') {
    lines.push(t('Vulnerabilities: not checked'));
  }

  return lines.join('\n');
}

function getTreeVersionText(dependency) {
  if (
    dependency.currentVersion &&
    dependency.resolvedVersion &&
    dependency.resolvedVersion !== normalizeVersionRange(dependency.currentVersion)
  ) {
    return `${dependency.currentVersion} -> ${dependency.resolvedVersion}`;
  }
  return dependency.currentVersion || dependency.resolvedVersion || '-';
}

function normalizeVersionRange(value) {
  return String(value || '')
    .replace(/^[~^<>=\s]+/, '')
    .trim();
}

function getDependencyIcon(dependency) {
  if (dependency.auditStatus === 'vulnerable') {
    return new vscode.ThemeIcon('warning', new vscode.ThemeColor('testing.iconFailed'));
  }
  if (dependency.deprecated) {
    return new vscode.ThemeIcon('warning', new vscode.ThemeColor('testing.iconQueued'));
  }
  return new vscode.ThemeIcon(dependency.type === 'dependencies' ? 'package' : 'tools');
}
