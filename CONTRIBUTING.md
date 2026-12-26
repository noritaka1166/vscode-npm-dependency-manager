# Contributing

[日本語](CONTRIBUTING.ja.md)

## Debug locally

1. Use Node.js 24 and run `npm ci --ignore-scripts`.
2. Open this repository in VS Code, select **Run Extension** in **Run and Debug**, and press F5.
3. In the Extension Development Host, open a folder containing a `package.json` and check the npm Packages dashboard. To test with other extensions disabled, use **Run Extension (Isolated)**.

### npm and OSV timeouts during F5 debugging on macOS

If local dependencies appear but **Output → npm Packages** shows `#1 fetch TimeoutError` followed by `#2 https TimeoutError` for both npm and OSV without any `socket` events, try these steps.

1. Stop debugging. In the VS Code window where you pressed F5, press **⌘⇧P**.
2. Run **Preferences: Open User Settings (JSON)**. This setting has no effect in the project's `.vscode/settings.json`.
3. Add the following entry to your user `settings.json`, or change its value if it already exists.

   ```json
   "http.systemCertificatesNode": false
   ```

4. Save and press F5 again. Check **Output → npm Packages** for `OK` responses from both `registry.npmjs.org` and `api.osv.dev`.

This changes how VS Code loads system certificates and can affect other projects and extensions. Keep `http.systemCertificates` and TLS certificate verification enabled. Restore the previous setting if the issue persists.

## TypeScript development

After installing dependencies, run `npm run compile` to generate JavaScript and source maps in `out/`. Use `npm run watch` while editing. F5, npm test scripts and VSIX packaging compile automatically. Edit the TypeScript sources and keep generated files out of Git.

`npm run check` checks types without emitting files. Strict checks apply throughout, with implicit `any` still allowed in `extension.ts`, `lib/extension/`, `lib/security.ts` and `media/main.ts`. The additional core configuration rejects implicit `any` in the other libraries and dependency search.

### Extension structure

`extension.ts` registers commands and file watchers. In `lib/extension/`, `workspace-model.ts` coordinates data loading and state. The tree and Webview live in `dependency-tree.ts` and `dashboard-panel.ts`. Keep project file access, filtering, version comparisons, package details and README rendering in their respective modules.

## CI and releases

Pull requests and pushes to `main` run TypeScript checks, unit tests and a VS Code dashboard smoke test on Linux, macOS and Windows. Linux also packages and checks the VSIX. CI audits development and runtime dependencies. Pull requests additionally check dependency changes.

Use Node.js 24 and run `npm ci --ignore-scripts`, `npm run check`, `npm test`, `npm run test:integration` and `npm run package`. The integration test downloads VS Code Stable unless `VSCODE_EXECUTABLE_PATH` points to an installed executable. On headless Linux use `xvfb-run -a npm run test:integration`.

Pushing a stable tag matching the version in `package.json` (for example, `v0.0.10`) reruns CI and creates a GitHub Release with the checked VSIX. Marketplace publishing remains manual.

Run `npm run check:biome` for the same TypeScript, JavaScript, CSS and JSON checks as CI. Use `npm run format` to format, `npm run lint` to lint, or `npm run fix:biome` to format and apply safe fixes.

### Dashboard performance

With Google Chrome installed, run `npm run test:performance`. Set `CHROME_PATH` to use another Chromium executable. Linux CI reports the results in the GitHub Actions job summary.

The benchmark uses 500 synthetic packages and 11 columns. It measures DOM updates through layout, excluding network calls. After two warm-ups, the median of seven runs must stay within 300 ms for rendering, 15 ms for an all-matching search, 25 ms for narrowing to 111 matches and 75 ms for clearing the search. Incorrect matches and rebuilding rows during these searches also fail the test.
