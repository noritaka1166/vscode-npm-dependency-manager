const { createHash } = require('node:crypto');
const CACHE_KEY = 'npm.listCache.v1';
const LIMIT = 2000;
const MAX_AGE = 30 * 24 * 60 * 60 * 1000;

class DashboardCache {
  constructor(storage, selectedProject) {
    this.selectedProject = selectedProject;
    this.storage = storage;
    const saved = storage?.get(CACHE_KEY);
    this.entries = new Map(
      Array.isArray(saved)
        ? saved
            .slice(-LIMIT)
            .filter(
              (item) =>
                Array.isArray(item) &&
                typeof item[0] === 'string' &&
                Date.now() - item[1]?.cachedAt < MAX_AGE
            )
        : []
    );
  }
  // A transitive warning for one workspace must not be reused in a sibling project.
  key(row) {
    const identity = [
      row.projectPath || this.selectedProject(),
      row.name,
      row.resolvedVersion || row.currentVersion
    ];
    return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  }

  preview(row) {
    const old = this.entries.get(this.key(row));
    if (!old || Date.now() - old.cachedAt >= MAX_AGE) return row;
    return {
      ...row,
      previousVersion: old.latestVersion,
      description: old.description,
      license: old.license,
      cachedAt: old.cachedAt,
      previousRisk: old.previousRisk
    };
  }
  async save(rows) {
    let changed = false;
    for (const row of rows) {
      if (!row.latestVersion || row.registryError || row.cachedAt) continue;
      const id = this.key(row);
      const old = this.entries.get(id);
      this.entries.delete(id);
      this.entries.set(id, {
        latestVersion: row.latestVersion,
        description: String(row.description || '').slice(0, 300),
        license: String(row.license || '').slice(0, 100),
        cachedAt: Date.now(),
        previousRisk:
          row.auditStatus === 'vulnerable' ||
          row.transitiveVulnerabilityCount > 0 ||
          (row.auditStatus === 'unknown' && Boolean(old?.previousRisk))
      });
      changed = true;
    }
    while (this.entries.size > LIMIT) this.entries.delete(this.entries.keys().next().value);
    if (changed) await this.storage?.update(CACHE_KEY, [...this.entries]);
  }
}

function markVersionDifferences(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!row.projectPath) continue;
    if (!groups.has(row.name)) groups.set(row.name, []);
    groups.get(row.name).push(row);
  }
  let count = 0;
  for (const group of groups.values()) {
    if (new Set(group.map((row) => row.projectPath)).size < 2) continue;
    const locked = new Set(group.map((row) => row.resolvedVersion).filter(Boolean));
    const resolved = locked.size > 1 || group.every((row) => row.resolvedVersion);
    const values = Array.from(
      new Set(
        group.map((row) => (resolved ? row.resolvedVersion : row.currentVersion)).filter(Boolean)
      )
    );
    if (values.length < 2) continue;
    count++;
    const summary = values.slice(0, 6).join(', ') + (values.length > 6 ? ' …' : '');
    for (const row of group) {
      row.versionDifference = summary;
      row.differentDeclarations = !resolved;
    }
  }
  return count;
}

module.exports = { DashboardCache, markVersionDifferences };
