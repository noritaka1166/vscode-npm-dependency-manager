# Change Log

## 0.1.0

### Added

- Find potentially unused direct dependencies by scanning local source files, configuration and scripts. Review candidates and select which packages to uninstall.
- Uninstall one or more direct dependencies from the sidebar or dashboard using npm, pnpm, Yarn or Bun. Confirm the projects and packages before running commands. The list refreshes afterwards.
- Update multiple dependencies to the latest release across projects after reviewing version changes, major upgrades and compatibility warnings.
- Browse all projects together, spot version differences, export a combined CSV report or download a ZIP of per-project SBOMs.
- Work offline with cached package information. Refresh affected dependencies automatically when manifests or lockfiles change.
- Search with multiple terms or exact CVE and GHSA identifiers across direct and transitive advisories in the dashboard, sidebar and filtered CSV reports.
- Preview and copy package information from the dependency tree, package details or Command Palette.
- Added Japanese and English localization based on the VS Code display language.

### Changed

- Show local dependencies while registry and security checks run. You can stop loading or return to the list while package details load.
- Group update and uninstall actions together, add horizontal scrolling controls and improve keyboard navigation in the dashboard.
- Open the dashboard and refresh from the sidebar toolbar. The Open Package command now offers a package picker.
- Improved lockfile resolution, vulnerability reporting and diagnostics for network failures.

### Fixed

- Fixed a `filterDependencyEntries is not defined` error when expanding a package in the sidebar.
- Recover from missed dashboard updates, stalled registry requests and workspace search failures. Stop retrying README paths after a network timeout.
- Show the error message instead of `[object Object]` when an update or uninstall task fails to start.

### Security

- Updated minimatch to 11.0.28 in the extension and its packaging tools to address two security vulnerabilities.
- Updated DOMPurify to 3.5.2 and markdown-it to 15.2.1.
- Added an HTML sanitization step with sanitize-html before displaying package READMEs.

## 0.0.10

- Added update-target selection for the latest version within the declared range, the registry latest release, or any published version, including prereleases and older releases.
- Run dependency updates as tracked VS Code tasks and show success, failure, or an unconfirmed outcome with before/after file data in the dashboard.
- Automatically refresh dependency and security information after updates, preserving command outcomes when refresh fails.
- Prevent overlapping updates and stale project loads; keep update results associated with the original project.
- Added CISA SSVC decision-point data to vulnerability details and CSV dependency reports when it is available.
- Improved aggregation of direct and transitive vulnerability data from lockfile dependency graphs.
- Updated DOMPurify to 3.4.15 and markdown-it to 15.0.2.

## 0.0.9

- Documented the extension's privacy and network access behavior, including the public services contacted and the package data sent for package and security information.
- Updated DOMPurify from 3.4.12 to 3.4.14.
- Updated markdown-it from 14.3.0 to 15.0.1, including its transitive dependencies.

## 0.0.8

- Added SBOM export for the selected project in CycloneDX 1.5 JSON and SPDX 2.3 JSON formats, including the resolved npm dependency graph when `package-lock.json` is available.
- Added CSV dependency-report export for all direct dependencies or the current search and filter results, with version, license, update, lockfile, and vulnerability information.
- Added dashboard actions and commands for exporting SBOMs and CSV dependency reports.

## 0.0.7

- Strengthened README HTML sanitization in the package detail webview with DOMPurify.
- Improved package detail reliability, including safer parsing and resilient handling of optional registry and README data.
- Improved the package detail layout on desktop and narrow windows. README content and package metadata now scroll independently on wider screens.
- Reduced the VSIX package size by excluding development-only source maps and unused DOMPurify builds.

## 0.0.6

- Added automatic npm, pnpm, Yarn, and Bun detection from the `packageManager` field and common lockfiles.
- Updated dependency update actions and install-command hints to use the detected package manager.
- Improved repository links and GitHub README fallbacks by normalizing common repository URL formats, including HTTPS, SSH, and hosted shorthand URLs.
- Hardened audit input handling for dependency names such as `constructor` and `__proto__`.

## 0.0.5

- Improved Marketplace discoverability with a clearer extension description, the Linters category, and expanded npm, security, license, and update-related keywords.
- Redesigned the dependency icon and added it to the Dependencies view.
- Updated `markdown-it` from 14.2.0 to 14.3.0, including the updated `linkify-it` transitive dependency.

## 0.0.4

- Added a column picker for showing and hiding dependency table columns.
- Added resizable dependency table columns with persisted column width preferences.
- Persisted search, dependency type, risk, update, and license filters per workspace.
- Improved loading and empty-state handling while package.json files and dependency data are being scanned.
- Optimized package detail loading by fetching independent metadata, downloads, README fallback, and security data in parallel where possible.
- Optimized security checks by extracting security logic into a dedicated service, improving cache handling, and deferring heavier transitive OSV tree checks to package detail views.
- Simplified VS Code activation metadata and expanded syntax checks to include the extracted security module.

## 0.0.3

- Added OSV vulnerability checks for direct and transitive dependencies.
- Added CVE-linked EPSS and CISA Known Exploited Vulnerabilities signals when available.
- Added OSV, EPSS, and KEV badges to the dependency list and package detail security section.
- Added OSV, EPSS, and KEV cache visibility to the dashboard cache summary.

## 0.0.2

- Added update actions for outdated dependencies from the package list and package detail page.
- Added a confirmation prompt before running npm update commands.
- Added a copy-command path for reviewing or running the generated npm install command manually.
- Added license values to the dependency list.
- Added a license filter populated from licenses detected in the selected package.json.
- Added unknown-license handling for packages that do not publish license metadata.

## 0.0.1

Initial Marketplace-ready release.

- Added workspace `package.json` discovery and root package preference.
- Added sidebar dependency browsing with expandable transitive dependencies.
- Added editor dashboard with dependency filters, search, update candidates, publish dates, cache controls, and refresh actions.
- Added package-lock integration for resolved versions, lock paths, and dependency tree context.
- Added npm audit bulk advisory checks for direct and transitive vulnerabilities.
- Added deprecated package detection.
- Added package detail pages with rendered README content, npm metadata, weekly downloads, links, security information, and dependency details.
