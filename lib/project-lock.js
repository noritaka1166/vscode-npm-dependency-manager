const semver = require('semver');
const { minimatch } = require('minimatch');

function parseLock(id, text) {
  if (id === 'bun') {
    const errors = [];
    const data = require('jsonc-parser').parse(text, errors, { allowTrailingComma: true });
    if (errors.length || !data?.packages) throw new Error('Invalid bun.lock');
    return data;
  }
  if (id === 'yarn' && !/^__metadata:/m.test(text)) {
    const data = require('@yarnpkg/lockfile').parse(text);
    if (data.type !== 'success') throw new Error('Invalid yarn.lock');
    return new Map(Object.entries(data.object));
  }
  const data = require('yaml').parse(text, { maxAliasCount: 50, logLevel: 'error' });
  if (id === 'pnpm') return data;
  const descriptors = new Map();
  for (const [key, entry] of Object.entries(data)) {
    for (const descriptor of key.split(/,\s+/)) descriptors.set(descriptor, entry);
  }
  return descriptors;
}

function matchesMember(id, data, member, root) {
  if (member === '.') return true;
  if (id === 'pnpm') return Boolean(data?.importers?.[member]);
  if (id === 'bun') return Boolean(data?.workspaces?.[member]);
  const patterns = root.workspaces?.packages || root.workspaces;
  return (
    Array.isArray(patterns) &&
    patterns.some((p) => typeof p === 'string' && !p.startsWith('!') && minimatch(member, p)) &&
    !patterns.some(
      (p) => typeof p === 'string' && p.startsWith('!') && minimatch(member, p.slice(1))
    )
  );
}

function directVersion(id, data, member, name, range, type) {
  if (typeof range !== 'string' || !semver.validRange(range)) return '';
  let version;
  if (id === 'pnpm') {
    const importer =
      data?.importers?.[member] || (!data?.importers && member === '.' ? data : null);
    const record = importer?.[type]?.[name];
    const spec = record?.specifier ?? importer?.specifiers?.[name];
    if (spec !== undefined && String(spec) !== range) return '';
    const value = record?.version ?? record;
    if (typeof value === 'string') version = value.split(/[(_]/)[0];
  } else if (id === 'yarn') {
    const entry = data.get(`${name}@${range}`) || data.get(`${name}@npm:${range}`);
    if (entry?.resolution && !entry.resolution.startsWith(`${name}@npm:`)) return '';
    version = entry?.version;
  } else {
    const workspace = data.workspaces?.[member === '.' ? '' : member];
    if (workspace && workspace[type]?.[name] !== range) return '';
    const direct =
      member === '.'
        ? undefined
        : (data.packages[`${member}/${name}`] ??
          (workspace?.name ? data.packages[`${workspace.name}/${name}`] : undefined));
    const value = (direct ?? data.packages[name])?.[0];
    if (typeof value === 'string' && value.startsWith(`${name}@`))
      version = value.slice(name.length + 1);
  }
  return semver.valid(version) && semver.satisfies(version, range) ? version : '';
}

module.exports = { parseLock, matchesMember, directVersion };
