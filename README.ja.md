# npm-dependency-manager

[![CI](https://github.com/noritaka1166/vscode-npm-dependency-manager/actions/workflows/ci.yml/badge.svg)](https://github.com/noritaka1166/vscode-npm-dependency-manager/actions/workflows/ci.yml)
[![Marketplace バージョン](https://vsmarketplacebadges.dev/version/noritaka1166.npm-dependency-manager.svg)](https://marketplace.visualstudio.com/items?itemName=noritaka1166.npm-dependency-manager)
[![インストール数](https://vsmarketplacebadges.dev/installs/noritaka1166.npm-dependency-manager.svg)](https://marketplace.visualstudio.com/items?itemName=noritaka1166.npm-dependency-manager)
[![Marketplace 評価](https://vsmarketplacebadges.dev/rating/noritaka1166.npm-dependency-manager.svg)](https://marketplace.visualstudio.com/items?itemName=noritaka1166.npm-dependency-manager&ssr=false#review-details)
[![ライセンス](https://img.shields.io/github/license/noritaka1166/vscode-npm-dependency-manager)](LICENSE)

[English](README.md)

**VS Code を開いたまま、依存パッケージの調査から更新まで。** 最新版との差や脆弱性を一覧で確認し、各パッケージの README を読んでから更新先を選べます。npm、pnpm、Yarn、Bun に対応しています。

## 更新候補と脆弱性を確認する

**更新あり** でメジャー・マイナー・パッチの違いを確認し、**脆弱性あり** で調査が必要なパッケージに絞り込みます。デモではサンプルの `lodash` を開き、影響を受けるバージョンの範囲、深刻度、CVE 番号を確認します。

![更新候補の一覧から脆弱性のある3件に絞り込み、lodash のセキュリティ情報を開く様子](https://raw.githubusercontent.com/noritaka1166/vscode-npm-dependency-manager/main/media/demo-security.gif)

[更新候補と脆弱性の確認を動画で見る（MP4・約19秒）](https://raw.githubusercontent.com/noritaka1166/vscode-npm-dependency-manager/main/media/demo-security.mp4)

## クイックスタート

1. [Marketplace から拡張機能をインストール](https://marketplace.visualstudio.com/items?itemName=noritaka1166.npm-dependency-manager)し、`package.json` があるフォルダーを VS Code で開きます。
2. アクティビティバーの **npm Packages** を選ぶか、コマンドパレットから **npm Packages: ダッシュボードを表示** を実行します。
3. 複数のプロジェクトがある場合は、対象の `package.json` または **すべてのプロジェクト** を選びます。

| やりたいこと | ダッシュボードでの操作 |
| --- | --- |
| 使い方を調べる | パッケージ名を選んで [README を開きます](#パッケージの-readme-を読む)。 |
| 不要な依存を整理する | [未使用パッケージを検出](#未使用パッケージの検出)し、候補を確認してから削除します。 |
| 依存関係を更新する | パッケージごとに[バージョンを指定](#パッケージの更新)するか、複数の行を選んで[一括更新](#パッケージの一括更新)します。 |
| 脆弱性を調べる | 検索欄に CVE や GHSA の番号を入力し、パッケージ名をクリックして詳細を開きます。 |
| レポートを共有する | [エクスポート](#モノレポの一覧表示と一括出力)から、絞り込み結果の CSV やプロジェクトごとの SBOM を保存します。 |

## パッケージの README を読む

一覧でパッケージ名を選ぶと、README とバージョン情報が並びます。デモでは `dayjs` のインストール手順とコード例を読みながら、右側でライセンスや週間ダウンロード数を確認します。

![VS Code で dayjs の README をスクロールし、バージョンとパッケージ情報を確認する様子](https://raw.githubusercontent.com/noritaka1166/vscode-npm-dependency-manager/main/media/demo-readme.gif)

[README 閲覧の動画を見る（MP4・約17秒）](https://raw.githubusercontent.com/noritaka1166/vscode-npm-dependency-manager/main/media/demo-readme.mp4)

## 未使用パッケージの検出

サンプルプロジェクトで `lodash` を検索し、未使用候補から選んで削除します。確認ダイアログで承認すると、依存関係の一覧が自動で更新され、6件から5件に変わります。

![VS Code で lodash を検索し、未使用候補を確認してアンインストールする様子](https://raw.githubusercontent.com/noritaka1166/vscode-npm-dependency-manager/main/media/demo.gif)

[デモ動画を開く（MP4・約20秒・音声なし）](https://raw.githubusercontent.com/noritaka1166/vscode-npm-dependency-manager/main/media/demo.mp4)

ダッシュボードまたはサイドバーの「…」から **未使用パッケージを検出** を選択します。候補をチェックして Enter を押し、対象プロジェクトと名前を確認してからアンインストールします。

選択したプロジェクト配下のソース、設定、スクリプトをローカルで検索します。直接依存のうち名前の参照が見つからないものを候補にします。型定義（`@types/*`）と `workspace:` 指定は除外します。動的な読み込み、暗黙のプラグイン、名前の異なる CLI では使用中でも候補になることがあります。コメントや子プロジェクトでの言及によって未使用でも候補から外れる場合があります。

## パッケージのアンインストール

信頼済みのワークスペースで対象の `package.json` を保存してください。サイドバーで直接依存を選択し、右クリックから **アンインストール** を選びます。複数選択も可能です。ダッシュボードでは削除したい行にチェックを入れ、**アンインストール** を押します。

確認画面で対象のプロジェクトとパッケージ名を確認してください。承認するとプロジェクトごとに npm、Yarn、pnpm、Bun を自動判別して削除し、一覧を再読み込みします。途中で失敗すると後続の処理を停止します。完了した削除は元に戻りません。

## パッケージの一括更新

1. 対象の `package.json` を保存します。信頼済みのワークスペースで、更新したい行にチェックを入れるか、**表示中の更新候補をすべて選択** を押します。モノレポでは「すべてのプロジェクト」から複数のプロジェクトを選べます。検索や絞り込みで非表示になった行は選択から外れます。
2. **更新 (○)** を押し、対象プロジェクト、変更前後のバージョン、メジャー更新、Node.js の要件、非推奨の注意事項を確認します。更新先はレジストリの `latest` で、指定範囲を超える場合があります。
3. **更新を実行** を押すと、プロジェクトごとに通常依存と開発依存を分けて順番に実行します。失敗や中断があれば後続の処理を停止します。完了済みの変更は自動で元に戻りません。

一括更新は、選択した全件が更新候補の場合に有効になります。更新候補は、ロックファイルまたは完全固定の指定から現行版を特定でき、より新しいバージョンがあるレジストリの直接依存です。更新先を個別に指定する場合は単体更新を使ってください。

## パッケージの更新

一覧の **更新…** または詳細画面の **バージョンを選択…** を押して更新先を選択します。対象プロジェクト、現在のバージョン、更新先、Node.js の必要バージョンや deprecated の注意事項を確認し、**コマンドを実行** で実行します。**コマンドをコピー** はコピーのみで、実行や結果の追跡は行いません。

インストールのログはタスクのターミナルに表示されます。終了後は、成功・失敗・結果未確認（終了コードのない中断など）と更新前後の情報をダッシュボードに表示し、元のプロジェクトのファイルを読み直して依存・セキュリティ情報を再取得します。結果は拡張機能の実行セッション中、プロジェクトごとに保持します。同時に実行できる更新は1件です。

対象は semver のバージョン範囲で指定された registry の依存です。`package.json` は先に保存してください。file・Git・workspace・alias 指定は対象外です。指定範囲内の更新も互換性を保証するものではなく、保存されるバージョン範囲はパッケージマネージャーに従います。ロックファイルでバージョンを特定できない場合は、`package.json` の指定値と「解決済みバージョンは取得不可」を表示します。更新コマンドの成功と、情報の再取得失敗は分けて表示します。

## モノレポの一覧表示と一括出力

`package.json` が2件以上見つかると、**プロジェクト → すべてのプロジェクト** を選択できます。同じ直接依存も宣言ごとに別の行で表示します。プロジェクトのパスやパッケージ名で検索でき、パッケージ名を押すと該当プロジェクトに切り替わります。チェックボックスで複数のプロジェクトにまたがる更新やアンインストールもできます。

- **エクスポート → CSV** では、依存元の Project 列を含む1ファイルにまとめます。全件と検索・絞り込み結果を選べます。
- **エクスポート → プロジェクト別の SBOM（ZIP）** では、絞り込みに関係なく全プロジェクトを CycloneDX または SPDX 形式で出力します。ZIP 内の `index.json` で各プロジェクトのパスと出力ファイルを照合できます。

検出上限は500件です。`node_modules`、`.git`、`dist`、`out`、`build` は除外します。個別のロックファイルがない npm ワークスペースでは、親の `package-lock.json` の `packages` に該当ディレクトリがあれば、その情報を使います。全体表示では、全プロジェクトがレジストリ照会とセキュリティチェックの対象です。

## パッケージ情報をコピーする

1. アクティビティバーで **npm Packages** を開きます。サイドバー上部のボタンでダッシュボードの表示や再読み込みができます。
2. 依存パッケージにカーソルを合わせてコピーアイコンを押すか、右クリックして **パッケージ情報をコピー…** を選びます。詳細画面にも同じボタンがあります。
3. プレビューを確認して形式を選びます。たとえば **Dependency JSON** は `{"semver":"^7.8.6"}` のように宣言を保持し、**Resolved package** は `semver@7.8.6` のようにロックファイルで確認できたバージョンを使います。

ツリーを展開すると、間接依存の経路もコピーできます。通常の semver 指定では npm の URL、Markdown リンク、検出したパッケージマネージャーのインストールコマンドも選べます。コマンドは実行されません。形式を選んだときだけクリップボードに書き込みます。

## キャッシュ・オフライン・自動更新

- 起動時は前回のプロジェクトを開き、最新情報の取得中に前回のバージョン・説明・ライセンスを表示します。「前回」の付いたバージョンにカーソルを合わせると取得日時が分かります。VS Code のワークスペースごとに最大2,000件を保存し、30日以内の結果を使います。前回の脆弱性警告は参考情報です。キャッシュだけで更新は実行できません。
- **オフラインに切り替え** で外部照会を止め、一覧・ローカルの詳細・エクスポートを使えます。**オンラインに戻す** と再照会します。設定はワークスペースごとに保持します。オンラインで通信に失敗した場合も、一致する前回値を表示します。
- `package.json` を保存すると、追加・変更された依存だけを再取得し、削除された行を取り除きます。ロックファイルの変更も検出し、npm の依存グラフが変わった場合はセキュリティを再検査します。全件を取得し直すには **再読み込み** を押します。
- **すべてのプロジェクト** で同じパッケージの解決済みバージョンが異なると警告します。解決済みの値を比較できないときは、指定範囲の違いを区別して表示します。

## 読み込みに時間がかかる場合

一覧には、まず `package.json` とロックファイル の情報が表示され、その後に最新版と脆弱性の確認結果が反映されます。**Stop loading** で通信を中断し、取得済みの情報を確認できます。**not checked** は未確認を意味します。確認をやり直すには **Refresh** を押してください。詳細画面の読み込み中も **Back to dependencies** で一覧に戻れます。

## 機能

- ソースや設定をローカルで解析し、未使用の可能性がある直接依存を選んで削除できます。
- ワークスペース内の `package.json` を検出し、デフォルトではワークスペース直下の `package.json` を優先します。
- `packageManager` フィールドを優先し、なければ `package-lock.json`、`pnpm-lock.yaml`、`yarn.lock`、`bun.lock` / `bun.lockb` から npm / pnpm / Yarn / Bun を自動判定します。
- 更新・アンインストールとパッケージ詳細のインストールコマンドは、検出したパッケージマネージャーに合わせて切り替わります。
- 選択中の `package.json` に含まれるパッケージだけをサイドバーに表示します。
- サイドバーでパッケージを展開し、npm registry metadata から transitive dependencies を確認できます。
- パッケージ名と説明文を対象に、空白で区切ったすべての語を順不同で検索できます。たとえば `http client` なら、名前に `http`、説明文に `client` があるパッケージも表示します。
- 完全な CVE・GHSA 番号を入力すると、直接依存またはその推移的な依存から該当する脆弱性が検出されたパッケージに絞り込めます。検索語と番号は併用でき、検索時に追加の通信は行いません。
- `dependencies`、`devDependencies`、脆弱性あり、deprecated、audit 未確認、問題なし、更新候補でフィルタできます。
- 検索語とフィルタ条件をワークスペースごとに保存します。
- 依存関係の一覧にライセンスを表示し、ライセンスごとに絞り込めます。
- package.json の指定バージョン、ロックファイルの解決済みバージョン、最新バージョン、公開日を比較できます。
- 表示する列と列幅を変更できます。設定は次回も保持されます。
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
- npm audit と OSV vulnerability API には、選択中のプロジェクトの `package.json` と対応ロックファイル にある package name と resolved version を送信します。direct dependency と transitive dependency の両方が対象になる場合があります。
- vulnerability service が返す CVE identifier を FIRST EPSS API に送信し、CISA の公開 KEV catalog と、SSVC の意思決定要素を得るための CISA 公開 Vulnrichment dataset（GitHub）を取得します。
- npm registry に有用な README がない場合、`raw.githubusercontent.com` にある公開 repository の README を取得します。

アカウント登録、API キー、サインインは不要です。これらのサービスにワークスペースのソースファイルや認証情報を送信することはありません。

## コマンド

- `npm Packages: ダッシュボードを表示`
- `npm Packages: 再読み込み`
- `npm Packages: SBOM をエクスポート`（CycloneDX JSON または SPDX JSON）
- `npm Packages: 依存関係レポートを CSV で出力`
- `npm Packages: パッケージを開く`
- `npm Packages: パッケージ情報をコピー…`
- `npm Packages: 未使用パッケージを検出`

表示言語は VS Code の設定に従います。日本語と英語に対応し、その他の言語では英語を表示します。切り替えるにはコマンドパレットで **Configure Display Language** を実行し、表示言語を選んで VS Code を再起動してください。パッケージの README や外部サービスからのメッセージは原文で表示します。

## 既知の制限

- npm audit と OSV には解決済みバージョンが必要です。レジストリの直接依存は `package-lock.json`、`pnpm-lock.yaml`、`yarn.lock`（Classic・Berry）、テキスト形式の `bun.lock` に対応しています。バイナリ形式の `bun.lockb` はマネージャーの判定のみです。リンクや該当する項目がない依存は未解決になります。
- SBOM は上記形式の直接依存を出力します。間接依存を含むグラフの出力には `package-lock.json` が必要です。
- transitive vulnerability の関連付けは、`package-lock.json` に記録されている dependency graph に依存します。
- EPSS / KEV signals は、advisory に CVE identifier が含まれている場合のみ表示されます。
- SSVC では、CISA が公開している CVE ごとの意思決定要素（exploitation、automatable、technical impact）を表示します。組織固有の状況が必要な `Track`、`Attend`、`Act` などの対応判断を拡張機能が自動で決定することはありません。
- README rendering は一般的な npm / GitHub Markdown を想定していますが、特殊な HTML や repository asset layout は npmjs.com と完全に同じ表示にならない場合があります。

[開発者向けガイド](https://github.com/noritaka1166/vscode-npm-dependency-manager/blob/main/CONTRIBUTING.ja.md)
