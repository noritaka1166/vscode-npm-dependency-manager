# npm-dependency-manager

[![CI](https://github.com/noritaka1166/vscode-npm-dependency-manager/actions/workflows/ci.yml/badge.svg)](https://github.com/noritaka1166/vscode-npm-dependency-manager/actions/workflows/ci.yml)
[![Marketplace version](https://vsmarketplacebadges.dev/version/noritaka1166.npm-dependency-manager.svg)](https://marketplace.visualstudio.com/items?itemName=noritaka1166.npm-dependency-manager)
[![Installs](https://vsmarketplacebadges.dev/installs/noritaka1166.npm-dependency-manager.svg)](https://marketplace.visualstudio.com/items?itemName=noritaka1166.npm-dependency-manager)
[![Marketplace rating](https://vsmarketplacebadges.dev/rating/noritaka1166.npm-dependency-manager.svg)](https://marketplace.visualstudio.com/items?itemName=noritaka1166.npm-dependency-manager&ssr=false#review-details)
[![License](https://img.shields.io/github/license/noritaka1166/vscode-npm-dependency-manager)](LICENSE)

[日本語](README.ja.md)

Use npm-dependency-manager to inspect, update and uninstall npm dependencies in VS Code. Compare versions across projects, review vulnerabilities and find packages that may be unused.

The extension follows the VS Code display language. It supports Japanese and English, with English as the fallback. Run **Configure Display Language** in the Command Palette and restart VS Code to switch languages. Package READMEs and messages from external services keep their original language.

![npm-dependency-manager demo](https://raw.githubusercontent.com/noritaka1166/vscode-npm-dependency-manager/main/media/demo.gif)

## Review and export a monorepo

When two or more manifests are detected, choose **Project → All projects**. Each direct dependency appears once per declaration, with its project path. Search by path or package name. Select a package name to open its project, or use the checkboxes to update or uninstall packages across projects.

- **Export → Dependency report (CSV)** writes one file with a Project column. Choose all rows or the current search and filters.
- **Export → SBOM per project (ZIP)** includes every detected project regardless of filters. Choose CycloneDX or SPDX. The archive's `index.json` maps manifest paths to JSON files.

Discovery covers up to 500 manifests, excluding `node_modules`, `.git`, `dist`, `out` and `build`. npm workspace members listed in a parent lockfile's `packages` can use that lockfile when they have no local lockfile. Registry and security checks cover all selected projects.

## Copy package information

1. Open **npm Packages** in the Activity Bar. Use the sidebar toolbar to reopen the dashboard or refresh the data.
2. Hover over a package and select the copy icon, or right-click and choose **Copy Package Info…**. The same action is available on the package detail page.
3. Preview the formats and select one. **Dependency JSON** preserves the declaration, such as `{"semver":"^7.8.6"}`. **Resolved package** uses a version verified in the lockfile, such as `semver@7.8.6`.

Expand the tree to copy the path to a transitive dependency. For semver ranges, you can also copy the npm URL, a Markdown link or an install command for the detected package manager. The extension writes to the clipboard only after you choose a format. It never runs a command from this menu.

## Cache, offline mode and automatic refresh

- The dashboard restores the last project and previews cached versions, descriptions and licenses while refreshing. Hover over a version marked **previous** for its retrieval time. VS Code stores up to 2,000 summaries per workspace and uses them for up to 30 days. Cached warnings are historical. Update actions require fresh metadata.
- **Work offline** stops lookups and keeps the list, local details and exports available. **Go online** resumes lookups. This choice persists per workspace. If an online lookup fails, matching cached data remains visible.
- Saving `package.json` refreshes added or changed dependencies and removes deleted rows. Lockfile changes also trigger a refresh. A changed npm dependency graph triggers another security check. Use **Refresh** to request all data again.
- **All projects** flags packages with different resolved versions. When versions cannot be compared, it highlights differences in the declared ranges separately.

## If loading takes a long time

The list shows local manifest and lockfile data first, followed by registry and security results. Select **Stop loading** to interrupt requests and keep available data. **Not checked** means the security check is incomplete. Select **Refresh** to try again. While a package is loading, select **Back to dependencies** to return to the list.

## Features

- Scans local source files and configuration for potentially unused direct dependencies and lets you select packages to remove.
- Finds workspace `package.json` files and prefers the workspace root `package.json` by default.
- Detects npm, pnpm, Yarn, or Bun from the `packageManager` field first, then from `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, or `bun.lockb`.
- Uses the detected package manager for updates, uninstalls and install commands shown in package details.
- Shows only the selected `package.json` dependencies in the sidebar.
- Expands packages in the sidebar to browse transitive dependencies from npm registry metadata.
- Searches package names and descriptions for all space-separated terms in any order. For example, `http client` can match `http` in the name and `client` in the description.
- Enter a complete CVE or GHSA ID to find packages with a matching direct or transitive advisory. Combine IDs with search terms without making additional network requests.
- Filters by `dependencies`, `devDependencies`, vulnerable packages, deprecated packages, unknown audit state, healthy packages, and update candidates.
- Remembers search and filter selections per workspace.
- Shows package licenses in the dependency list and filters by detected license.
- Compares the requested version, lockfile version, latest version, and publish dates.
- Lets you show, hide, and resize dependency table columns, with column preferences remembered.
- Highlights major, minor, and patch update candidates.
- Lets you choose the latest version within the declared range, the registry latest release, or a specific published version (including prereleases and older versions) from the list or package detail page, then confirms the command before running it.
- Tracks updates as VS Code tasks, automatically reloads dependency and security information after completion, and displays the command outcome and before/after versions in the dashboard.
- Reads `package-lock.json` for resolved versions, lock paths, and dependency tree context.
- Exports the selected project as a CycloneDX 1.5 JSON or SPDX 2.3 JSON SBOM. Both formats include the resolved npm dependency graph when `package-lock.json` is available.
- Exports a CSV dependency report for all direct dependencies or the current search and filter results. It includes versions, license, update, lockfile, vulnerability information, and CISA KEV status, CVEs, dates, and ransomware-use signals.
- Checks npm audit bulk advisories for direct and transitive vulnerabilities when a resolved version is available.
- Adds OSV vulnerability results plus CVE-linked EPSS, CISA KEV, and CISA SSVC decision points when available.
- Shows deprecated package messages from npm registry metadata.
- Opens a polished package detail page with npm metadata, weekly downloads, links, security information, lockfile context, dependencies, and rendered README content.
- Falls back to GitHub README files when the npm registry does not publish useful README content, including when GitHub repositories use common HTTPS, SSH, or hosted shorthand URL formats.
- Opens README external links through VS Code.
- Includes cache controls and explicit refresh actions for registry, audit, README, dependency, and download data.

## Finding unused packages

Choose **Find unused packages** in the dashboard or the sidebar overflow menu. Check candidates, press Enter, and review the projects and names before confirming removal.

The local scan looks for direct dependency names in source files, configuration and scripts under each selected project. It skips `@types/*` and `workspace:` declarations. Dynamic imports, implicit plugins and differently named CLI tools can be missed. Comments and nested projects can also make an unused package appear used.

## Uninstalling packages

Save the affected `package.json` files in a trusted workspace. Select one or more direct dependencies in the sidebar and right-click **Uninstall**. In the dashboard, check the packages and choose **Uninstall**.

Review the projects and package names before confirming. The extension runs npm, Yarn, pnpm or Bun for each project and refreshes the list afterwards. A failure stops subsequent commands. Completed removals are kept.

## Updating multiple dependencies

1. Save your manifests. In a trusted workspace, check individual packages or choose **Select visible updates**. Filtering a row out clears its selection.
2. Choose **Update**. Review the projects, versions, major upgrades, Node.js requirements and deprecation notices. Each target is the registry's `latest` version, which can fall outside the declared range.
3. Choose **Run updates**. The extension runs one command per project and dependency group, separating production and development dependencies. If a command fails or is cancelled, remaining commands stop. Earlier changes are not rolled back.

Bulk updates are enabled only when every selected package qualifies. A package qualifies when a newer version is available for a direct registry dependency with a known current version (from a parsed lockfile or an exact declaration). Use individual updates to choose a different target.

## Updating a dependency

Select **Update…** in the list or **Choose version…** in package details. Choose an update target and review the project path, current version, target version, and any Node.js requirement or deprecation notice before selecting **Run command**. **Copy command** copies the command without running or tracking it.

The task terminal shows installation logs. When the command ends, the dashboard displays success, failure, or an unconfirmed outcome (for example, cancellation without an exit code), rereads the original project's files, and refreshes dependency and security information. Results are kept per project for the current extension session. Only one update runs at a time.

Version selection supports registry dependencies declared with a semantic version range. Save `package.json` first; file, Git, workspace, and alias dependencies are not supported. A version within the declared range does not guarantee compatibility. The package manager controls the saved version range. When a lockfile cannot resolve the current version, the result shows the declaration and marks the resolved version unavailable. A successful command and a failed information refresh are reported separately.

## Requirements

The extension reads package metadata from the public npm registry and related npm APIs:

- `https://registry.npmjs.org`
- `https://api.npmjs.org`
- `https://api.osv.dev`
- `https://api.first.org`
- `https://www.cisa.gov`

Some README fallbacks are loaded from repository URLs such as `https://raw.githubusercontent.com` when the npm registry only exposes a README filename or placeholder text.

Vulnerability and dependency tree results are most accurate when a `package-lock.json` exists next to the selected `package.json`.

## Privacy and network access

This extension does not include telemetry or analytics. It does not upload workspace source code, `.npmrc` files, environment variables, authentication tokens, or other credentials.

To provide current package and security information, it makes requests only to the public services listed above. Depending on the feature you use, these requests can include:

- Package names to the npm registry and npm downloads API.
- Package names and resolved versions from the selected projects’ manifests and supported lockfiles to npm audit and OSV vulnerability APIs. This can include direct and transitive dependencies.
- CVE identifiers returned by vulnerability services to the FIRST EPSS API, a request for CISA's public KEV catalog, and CISA's public Vulnrichment dataset on GitHub for SSVC decision points.
- A request for a public repository README from `raw.githubusercontent.com` when the npm registry does not provide useful README content.

No account, API key, or sign-in is required. The extension does not send your workspace source files or credentials to these services.

## Usage

1. Open a Node.js workspace in VS Code.
2. Select the `npm Packages` activity bar view.
3. Pick a `package.json` from the dashboard dropdown when the workspace contains more than one.
4. Use the sticky search and filters to narrow the list.
5. Select a package to open the package detail page.
6. Adjust visible columns or resize column widths when you want a denser or simpler table.
7. Expand packages in the sidebar to inspect transitive dependencies.
8. Select **Export SBOM** in the dashboard, or run the export command, then choose CycloneDX or SPDX JSON.
9. Select **Export CSV** to save all direct dependencies or the current search and filter results as a spreadsheet-friendly report.

## Commands

- `npm Packages: Show Dashboard`
- `npm Packages: Refresh`
- `npm Packages: Export SBOM` (CycloneDX JSON or SPDX JSON)
- `npm Packages: Export Dependency Report CSV`
- `npm Packages: Open Package`
- `npm Packages: Copy Package Info…`
- `npm Packages: Find Unused Packages`

## Known Limitations

- npm audit and OSV need a resolved version. Direct registry dependencies can be resolved from `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock` (Classic and Berry) and text `bun.lock`. Binary `bun.lockb` only identifies the package manager. Links and unmatched entries remain unresolved.
- SBOM exports include direct dependencies for these formats. The full transitive graph requires `package-lock.json`.
- Transitive vulnerability attribution depends on the dependency graph recorded in `package-lock.json`.
- EPSS and KEV signals are shown only for advisories that expose CVE identifiers.
- SSVC displays CISA's available decision points—exploitation, automatable, and technical impact—for each CVE. It does not create an organization-specific SSVC response decision such as Track, Attend, or Act.
- README rendering supports common npm/GitHub Markdown, but unusual HTML or repository asset layouts may not render exactly like npmjs.com.

[Contributing](https://github.com/noritaka1166/vscode-npm-dependency-manager/blob/main/CONTRIBUTING.md)
