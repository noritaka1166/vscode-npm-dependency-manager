# npm-dependency-manager

[![CI](https://github.com/noritaka1166/vscode-npm-dependency-manager/actions/workflows/ci.yml/badge.svg)](https://github.com/noritaka1166/vscode-npm-dependency-manager/actions/workflows/ci.yml)
[![Marketplace バージョン](https://vsmarketplacebadges.dev/version/noritaka1166.npm-dependency-manager.svg)](https://marketplace.visualstudio.com/items?itemName=noritaka1166.npm-dependency-manager)
[![インストール数](https://vsmarketplacebadges.dev/installs/noritaka1166.npm-dependency-manager.svg)](https://marketplace.visualstudio.com/items?itemName=noritaka1166.npm-dependency-manager)
[![Marketplace 評価](https://vsmarketplacebadges.dev/rating/noritaka1166.npm-dependency-manager.svg)](https://marketplace.visualstudio.com/items?itemName=noritaka1166.npm-dependency-manager&ssr=false#review-details)
[![ライセンス](https://img.shields.io/github/license/noritaka1166/vscode-npm-dependency-manager)](LICENSE)

[English](README.md)

npm-dependency-manager は、VS Code の中で npm dependencies を確認するための拡張機能です。ワークスペース内の `package.json` を見つけ、選択した `package.json` のパッケージ一覧をサイドバーに表示し、エディタ側のダッシュボードで更新候補、package-lock 情報、README、ダウンロード数、セキュリティ関連の情報を確認できます。

表示言語は VS Code の設定に従います。日本語と英語に対応し、その他の言語では英語を表示します。切り替えるにはコマンドパレットで **Configure Display Language** を実行し、表示言語を選んで VS Code を再起動してください。パッケージの README や外部サービスからのメッセージは原文で表示します。

![npm-dependency-manager demo](https://raw.githubusercontent.com/noritaka1166/vscode-npm-dependency-manager/main/media/demo.gif)

## モノレポの一覧表示と一括出力

`package.json` が2件以上見つかると、**プロジェクト → すべてのプロジェクト** を選択できます。同じ直接依存も宣言ごとに別の行で表示します。プロジェクトのパスやパッケージ名で検索でき、パッケージ名を押すと該当プロジェクトに切り替えて更新できます。

- **エクスポート → CSV** では、依存元の Project 列を含む1ファイルにまとめます。全件と検索・絞り込み結果を選べます。
- **エクスポート → プロジェクト別の SBOM（ZIP）** では、絞り込みに関係なく全プロジェクトを CycloneDX または SPDX 形式で出力します。ZIP 内の `index.json` で各プロジェクトのパスと出力ファイルを照合できます。

検出上限は500件です。`node_modules`、`.git`、`dist`、`out`、`build` は除外します。個別のロックファイルがない npm ワークスペースでは、親の `package-lock.json` の `packages` に該当ディレクトリがあれば、その情報を使います。全体表示では、全プロジェクトがレジストリ照会とセキュリティチェックの対象です。

## パッケージ情報をコピーする

1. アクティビティバーで **npm Packages** を開きます。サイドバー上部のボタンでダッシュボードの表示や再読み込みができます。
2. 依存パッケージにカーソルを合わせてコピーアイコンを押すか、右クリックして **Copy Package Info…** を選びます。詳細画面にも同じボタンがあります。
3. プレビューを確認して形式を選びます。たとえば **Dependency JSON** は `{"semver":"^7.8.6"}` のように宣言を保持し、**Resolved package** は `semver@7.8.6` のようにロックファイルで確認できたバージョンを使います。

ツリーを展開すると、間接依存の経路もコピーできます。通常の semver 指定では npm の URL、Markdown リンク、検出したパッケージマネージャーのインストールコマンドも選べます。コマンドは実行されません。形式を選んだときだけクリップボードに書き込みます。

## 読み込みに時間がかかる場合

一覧には、まず `package.json` と `package-lock.json` の情報が表示され、その後に最新版と脆弱性の確認結果が反映されます。**Stop loading** で通信を中断し、取得済みの情報を確認できます。**not checked** は未確認を意味します。確認をやり直すには **Refresh** を押してください。詳細画面の読み込み中も **Back to dependencies** で一覧に戻れます。

## 機能

- ワークスペース内の `package.json` を検出し、デフォルトではワークスペース直下の `package.json` を優先します。
- `packageManager` フィールドを優先し、なければ `package-lock.json`、`pnpm-lock.yaml`、`yarn.lock`、`bun.lock` / `bun.lockb` から npm / pnpm / Yarn / Bun を自動判定します。
- 更新アクションとパッケージ詳細のインストールコマンドは、検出したパッケージマネージャーに合わせて切り替わります。
- 選択中の `package.json` に含まれるパッケージだけをサイドバーに表示します。
- サイドバーでパッケージを展開し、npm registry metadata から transitive dependencies を確認できます。
- パッケージ名と説明文を対象に、空白で区切ったすべての語を順不同で検索できます。たとえば `http client` なら、名前に `http`、説明文に `client` があるパッケージも表示します。
- 完全な CVE・GHSA 番号を入力すると、直接依存またはその推移的な依存から該当する脆弱性が検出されたパッケージに絞り込めます。検索語と番号は併用でき、検索時に追加の通信は行いません。
- `dependencies`、`devDependencies`、脆弱性あり、deprecated、audit 未確認、問題なし、更新候補でフィルタできます。
- 検索語とフィルタ条件をワークスペースごとに保存します。
- dependency list に license を表示し、検出された license でフィルタできます。
- package.json の指定バージョン、package-lock の resolved version、最新バージョン、公開日を比較できます。
- dependency table のカラム表示/非表示とカラム幅を調整でき、設定は保持されます。
- major / minor / patch の更新候補を見やすく表示します。
- 一覧または詳細画面から「指定範囲内の最新版」「registry の latest バージョン」「任意の公開バージョン（プレリリース・旧版を含む）」を選び、コマンドを確認して更新できます。
- 更新を VS Code タスクとして実行し、終了後に依存・セキュリティ情報を再取得します。ダッシュボードにはコマンドの実行結果と更新前後のバージョンを表示します。
- `package-lock.json` から resolved version、lock path、dependency tree context を読み取ります。
- 選択中のプロジェクトを CycloneDX 1.5 JSON または SPDX 2.3 JSON 形式の SBOM として出力します。どちらも `package-lock.json` があれば、解決済みの npm dependency graph を含めます。
- 全直接依存、または現在の検索・フィルタ結果を、version、license、更新、lockfile、脆弱性情報に加え、CISA KEV の該当状況、CVE、日付、ランサムウェア悪用シグナルを含む CSV dependency report として出力します。
- resolved version がある場合、npm audit bulk advisories を使って直接・推移的な脆弱性シグナルを確認します。
- OSV vulnerability results と、CVE に紐づく EPSS / CISA KEV signal / CISA SSVC の意思決定要素も表示します。
- npm registry metadata から deprecated package message を表示します。
- パッケージ詳細画面で npm metadata、weekly downloads、リンク、セキュリティ情報、lockfile context、dependencies、レンダリング済み README を確認できます。
- npm registry に有用な README が公開されていない場合、GitHub repository の一般的な HTTPS / SSH / ホスト名省略形式の URL にも対応して README への fallback を試みます。
- README 内の外部リンクは VS Code 経由で開きます。
- registry、audit、README、dependency、download data のキャッシュと明示的な refresh action を備えています。

## 必要条件

この拡張機能は、以下の公開 npm API から package metadata を取得します。

- `https://registry.npmjs.org`
- `https://api.npmjs.org`
- `https://api.osv.dev`
- `https://api.first.org`
- `https://www.cisa.gov`

npm registry が README filename や placeholder text しか公開していない場合、`https://raw.githubusercontent.com` などの repository URL から README fallback を読み込むことがあります。

脆弱性や dependency tree の結果は、選択中の `package.json` の隣に `package-lock.json` がある場合により正確になります。

## プライバシーとネットワーク通信

この拡張機能には、telemetry や analytics は含まれていません。ワークスペースの source code、`.npmrc`、environment variable、authentication token、その他の credential をアップロードすることはありません。

最新の package・security 情報を表示するために、上記の公開サービスだけにリクエストを送信します。利用する機能によって、次の情報が含まれる場合があります。

- npm registry と npm downloads API には、package name を送信します。
- npm audit と OSV vulnerability API には、選択中の project の `package.json` と `package-lock.json` にある package name と resolved version を送信します。direct dependency と transitive dependency の両方が対象になる場合があります。
- vulnerability service が返す CVE identifier を FIRST EPSS API に送信し、CISA の公開 KEV catalog と、SSVC の意思決定要素を得るための CISA 公開 Vulnrichment dataset（GitHub）を取得します。
- npm registry に有用な README がない場合、`raw.githubusercontent.com` にある公開 repository の README を取得します。

account、API key、sign-in は不要です。これらのサービスに、ワークスペースの source file や credential を送信することはありません。

## 使い方

1. VS Code で Node.js workspace を開きます。
2. activity bar から `npm Packages` view を選択します。
3. ワークスペースに複数の `package.json` がある場合は、ダッシュボードの dropdown から対象を選択します。
4. 固定表示される検索欄とフィルタで package list を絞り込みます。
5. パッケージを選択すると詳細画面が開きます。
6. 必要に応じて表示カラムやカラム幅を調整します。
7. サイドバーでパッケージを展開すると transitive dependencies を確認できます。
8. ダッシュボードの **Export SBOM**、または export command から CycloneDX JSON / SPDX JSON を選んで保存できます。
9. **Export CSV** から、全直接依存または現在の検索・フィルタ結果を spreadsheet 向けの report として保存できます。

## パッケージの更新

一覧の **Update…** または詳細画面の **Choose version…** を押して更新先を選択します。対象プロジェクト、現在のバージョン、更新先、Node.js の必要バージョンや deprecated の注意事項を確認し、**Run command** で実行します。**Copy command** はコピーのみで、実行や結果の追跡は行いません。

インストールのログはタスクのターミナルに表示されます。終了後は、成功・失敗・結果未確認（終了コードのない中断など）と更新前後の情報をダッシュボードに表示し、元のプロジェクトのファイルを読み直して依存・セキュリティ情報を再取得します。結果は拡張機能の実行セッション中、プロジェクトごとに保持します。同時に実行できる更新は1件です。

対象は semver のバージョン範囲で指定された registry の依存です。`package.json` は先に保存してください。file・Git・workspace・alias 指定は対象外です。指定範囲内の更新も互換性を保証するものではなく、保存されるバージョン範囲はパッケージマネージャーに従います。解決済みバージョンは `package-lock.json` から取得します。他の lockfile や lockfile がない場合は、`package.json` の指定値と「解決済みバージョンは取得不可」を表示します。更新コマンドの成功と、情報の再取得失敗は分けて表示します。

## コマンド

- `npm Packages: Show Dashboard`
- `npm Packages: Refresh`
- `npm Packages: Export SBOM`（CycloneDX JSON または SPDX JSON）
- `npm Packages: Export Dependency Report CSV`
- `npm Packages: Open Package`
- `npm Packages: Copy Package Info…`

## 既知の制限

- npm audit / OSV checks には resolved package version が必要です。`Vulnerabilities not checked` と表示される場合は、`package-lock.json` を追加または更新してください。
- lockfile の個別パッケージ解析、resolved version、dependency tree context は現在 `package-lock.json` に対応しています。pnpm / Yarn / Bun の lockfile は検出と更新コマンドの切り替えに対応しています。
- SBOM の dependency graph 出力は現在 `package-lock.json` の解析に対応しています。lockfile がない場合は、`package.json` の直接依存を未解決 component として出力します。
- transitive vulnerability の関連付けは、`package-lock.json` に記録されている dependency graph に依存します。
- EPSS / KEV signals は、advisory に CVE identifier が含まれている場合のみ表示されます。
- SSVC では、CISA が公開している CVE ごとの意思決定要素（exploitation、automatable、technical impact）を表示します。組織固有の状況が必要な `Track`、`Attend`、`Act` などの対応判断を拡張機能が自動で決定することはありません。
- README rendering は一般的な npm / GitHub Markdown を想定していますが、特殊な HTML や repository asset layout は npmjs.com と完全に同じ表示にならない場合があります。

## CI とリリース

プルリクエストと `main` へのプッシュで、Linux・macOS・Windows の構文チェック、単体テスト、VS Code のダッシュボード起動テストを実行します。Linux で VSIX を作成して内容を検査します。開発用を含む依存の監査に加え、プルリクエストでは依存の変更も確認します。

ローカルでは Node.js 24 を使い、`npm ci --ignore-scripts`、`npm run check`、`npm test`、`npm run test:integration`、`npm run package` の順に実行します。統合テストは `VSCODE_EXECUTABLE_PATH` に実行ファイルを指定しない場合、VS Code 安定版をダウンロードします。画面のない Linux では `xvfb-run -a npm run test:integration` を使います。

`package.json` のバージョンと一致する安定版タグ（例 `v0.0.10`）をプッシュすると、CI を再実行し、検証済み VSIX を添付した GitHub Release を作成します。Marketplace への公開は手動です。

Biome で JavaScript・CSS・JSON を検査します。CI と同じ検査は `npm run check:biome`、整形のみは `npm run format`、Lint のみは `npm run lint`、整形と安全な自動修正は `npm run fix:biome` を実行してください。

### 一覧と検索のパフォーマンステスト

Google Chrome をインストールし、`npm run test:performance` を実行します。別の Chromium 実行ファイルを使う場合は `CHROME_PATH` にパスを指定できます。CI では Linux で実行し、結果を GitHub Actions のジョブ概要に表示します。

500 件・11 列のテストデータを使い、外部 API の通信を含めずに DOM の更新からレイアウト計算までを測ります。2 回の予備実行後、7 回の中央値が一覧描画 300 ms、全件一致の検索 15 ms、111 件への絞り込み 25 ms、検索解除 75 ms のいずれかを超えると失敗します。件数や内容の不一致、検索中の行の再生成も検出します。
