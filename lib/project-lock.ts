import type { DependencyType, Manifest } from './types';

type Importer = Partial<
  Record<DependencyType, Record<string, string | { version: string; specifier?: string }>>
> & { specifiers?: Record<string, string> };
type PnpmLock = Importer & { importers?: Record<string, Importer> };
type BunLock = { workspaces?: Record<string, Manifest>; packages: Record<string, string[]> };
type YarnLock = Map<string, { version: string; resolution?: string }>;
type ParsedLock = PnpmLock | BunLock | YarnLock;
import semver = require('semver');

import { minimatch } from 'minimatch';

function parseLock(id: string, text: string) {
  if (id === 'bun') {
    const errors: import('jsonc-parser').ParseError[] = [];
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

function matchesMember(id: string, data: ParsedLock, member: string, root: Manifest) {
  if (member === '.') return true;
  if (id === 'pnpm') return Boolean((data as PnpmLock)?.importers?.[member]);
  if (id === 'bun') return Boolean((data as BunLock)?.workspaces?.[member]);
  const patterns = Array.isArray(root.workspaces) ? root.workspaces : root.workspaces?.packages;
  return (
    Array.isArray(patterns) &&
    patterns.some((p) => typeof p === 'string' && !p.startsWith('!') && minimatch(member, p)) &&
    !patterns.some(
      (p) => typeof p === 'string' && p.startsWith('!') && minimatch(member, p.slice(1))
    )
  );
}

function pnpmVersion(
  pnpm: PnpmLock,
  member: string,
  name: string,
  range: string,
  type: DependencyType
) {
  const importer = pnpm.importers?.[member] ?? (!pnpm.importers && member === '.' ? pnpm : null);
  const record = importer?.[type]?.[name];
  const spec =
    (typeof record === 'object' ? record.specifier : undefined) ?? importer?.specifiers?.[name];
  if (spec !== undefined && String(spec) !== range) return '';
  const value = typeof record === 'object' ? record.version : record;
  return typeof value === 'string' ? value.split(/[(_]/)[0] : '';
}

function yarnVersion(yarn: YarnLock, name: string, range: string) {
  const entry = yarn.get(`${name}@${range}`) || yarn.get(`${name}@npm:${range}`);
  if (entry?.resolution && !entry.resolution.startsWith(`${name}@npm:`)) return '';
  return entry?.version;
}

function bunVersion(
  bun: BunLock,
  member: string,
  name: string,
  range: string,
  type: DependencyType
) {
  const workspace = bun.workspaces?.[member === '.' ? '' : member];
  if (workspace && workspace[type]?.[name] !== range) return '';
  let direct: string[] | undefined;
  if (member !== '.')
    direct =
      bun.packages[`${member}/${name}`] ??
      (workspace?.name ? bun.packages[`${workspace.name}/${name}`] : undefined);
  const value = (direct ?? bun.packages[name])?.[0];
  if (typeof value === 'string' && value.startsWith(`${name}@`))
    return value.slice(name.length + 1);
  return '';
}

function directVersion(
  id: string,
  data: ParsedLock,
  member: string,
  name: string,
  range: string,
  type: DependencyType
): string {
  if (typeof range !== 'string' || !semver.validRange(range)) return '';
  let version: string | undefined;
  if (id === 'pnpm') version = pnpmVersion(data as PnpmLock, member, name, range, type);
  else if (id === 'yarn') version = yarnVersion(data as YarnLock, name, range);
  else version = bunVersion(data as BunLock, member, name, range, type);
  return version && semver.valid(version) && semver.satisfies(version, range) ? version : '';
}

export { directVersion, matchesMember, parseLock };
