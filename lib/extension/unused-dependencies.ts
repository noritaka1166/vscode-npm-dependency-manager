import path = require('node:path');
import vscode = require('vscode');

import { t } from '../l10n';
import type { Dependency } from '../types';
import { readPackageJson } from './project-files';

const sources =
  '**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts,vue,svelte,astro,mdx,css,scss,sass,less,html,json,jsonc,yaml,yml,toml,sh}';
const exclude =
  '{**/node_modules/**,**/.git/**,**/.next/**,**/.nuxt/**,**/.yarn/**,**/dist/**,**/out/**,**/build/**,**/coverage/**,**/package-lock.json,**/npm-shrinkwrap.json,**/pnpm-lock.yaml}';

// Keep literal references in config and scripts too, even when they are not imports.
function recordReferences(text: string, names: Set<string>, used: Set<string>) {
  for (const match of text.matchAll(/(?:@[\w.-]+\/)?[\w-][\w.-]*/g)) {
    if (names.has(match[0])) used.add(match[0]);
  }
}

export async function findUnused(
  packageJsonPath: string,
  entries: Dependency[],
  token: vscode.CancellationToken
) {
  const root = path.dirname(packageJsonPath);
  const files = await vscode.workspace.findFiles(
    new vscode.RelativePattern(root, sources),
    exclude,
    10001,
    token
  );
  const incomplete = () =>
    new Error(t('Too much source code to scan safely. Select a smaller project.'));
  if (files.length > 10000) throw incomplete();
  const names = new Set(['tsc', 'babel']);
  for (const { name } of entries) {
    names.add(name);
    names.add(name.split('/').pop() || name);
  }
  const used = new Set<string>();
  let size = 0;
  let hasSource = false;
  for (const uri of files) {
    if (token.isCancellationRequested) return [];
    const open = vscode.workspace.textDocuments.find((doc) => doc.uri.fsPath === uri.fsPath);
    if (path.basename(uri.fsPath) === 'package.json') {
      recordReferences(await manifestConfig(uri, open), names, used);
      continue;
    }
    size += (await vscode.workspace.fs.stat(uri)).size;
    if (size > 64 * 1024 * 1024) throw incomplete();
    const text = open
      ? open.getText()
      : Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
    if (text.trim()) hasSource = true;
    recordReferences(text, names, used);
  }
  if (token.isCancellationRequested) return [];
  if (!hasSource) {
    vscode.window.showWarningMessage(t('No source files found in {0}.', root));
    return [];
  }
  return entries.filter(({ name, currentVersion }) => {
    if (name.startsWith('@types/') || currentVersion.startsWith('workspace:')) return false;
    const short = name.split('/').pop() || name;
    if (used.has(name) || used.has(short)) return false;
    if (name === 'typescript' && used.has('tsc')) return false;
    if (name === '@babel/cli' && used.has('babel')) return false;
    return true;
  });
}

async function manifestConfig(uri: vscode.Uri, open?: vscode.TextDocument) {
  if (open?.isDirty) throw new Error(t('Save package.json before scanning.'));
  const { dependencies, devDependencies, ...config } = await readPackageJson(uri.fsPath);
  return JSON.stringify(config);
}
