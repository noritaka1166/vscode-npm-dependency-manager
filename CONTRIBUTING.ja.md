# 開発に参加する

[English](CONTRIBUTING.md)

## ローカルでデバッグする

1. Node.js 24 で `npm ci --ignore-scripts` を実行します。
2. VS Code でこのリポジトリを開き、「実行とデバッグ」で **Run Extension** を選んで F5 を押します。
3. 拡張機能開発ホストで `package.json` を含むフォルダーを開き、npm Packages の一覧を確認します。他の拡張機能の影響を調べる場合は **Run Extension (Isolated)** で起動します。

### macOS で F5 デバッグ中に npm と OSV がタイムアウトする場合

ローカルの依存関係は表示されても、**出力 → npm Packages** で npm と OSV の両方に `#1 fetch TimeoutError` と `#2 https TimeoutError` が続き、`socket` のログが出ない場合は、次の手順を試してください。

1. デバッグを停止し、F5 を押した元の VS Code ウィンドウで **⌘⇧P** を押します。
2. 「基本設定: ユーザー設定を開く (JSON)」を実行します。この設定はプロジェクトの `.vscode/settings.json` では適用されません。
3. ユーザー設定の `settings.json` に次の項目を追加します。既にある場合は値だけを変更します。

   ```json
   "http.systemCertificatesNode": false
   ```

4. 保存して F5 で再起動し、**出力 → npm Packages** で `registry.npmjs.org` と `api.osv.dev` の両方に `OK` が出ることを確認します。

この変更は OS の証明書の読み込み方法を切り替え、他のプロジェクトや拡張機能にも影響します。`http.systemCertificates` と TLS 証明書の検証は有効のままにしてください。改善しなければ変更前の設定に戻してください。

## TypeScript での開発

依存関係をインストールした後、`npm run compile` で JavaScript とソースマップを `out/` に生成します。編集中は `npm run watch` で変更を監視できます。F5、npm の各テスト、VSIX 作成時には自動でコンパイルします。編集対象は TypeScript のソースで、生成物は Git に含めません。

`npm run check` はファイルを出力せずに型を検査します。strict モードを基本とし、`extension.ts`、`lib/extension/`、`lib/security.ts`、`media/main.ts` では暗黙の `any` を許可しています。他のライブラリと依存検索では追加の設定で暗黙の `any` も検査します。

### 拡張機能の構成

`extension.ts` はコマンド登録とファイル監視を担当します。`lib/extension/` 内の `workspace-model.ts` はデータの読み込みと状態管理、`dependency-tree.ts` はツリー表示、`dashboard-panel.ts` は Webview を担当します。ファイルの読み取り、絞り込み、バージョン比較、パッケージ詳細、README 描画は個別のモジュールに分けています。

## CI とリリース

プルリクエストと `main` へのプッシュで、Linux・macOS・Windows の型チェック、単体テスト、VS Code のダッシュボード起動テストを実行します。Linux で VSIX を作成して内容を検査します。開発用を含む依存の監査に加え、プルリクエストでは依存の変更も確認します。

ローカルでは Node.js 24 を使い、`npm ci --ignore-scripts`、`npm run check`、`npm test`、`npm run test:integration`、`npm run package` の順に実行します。統合テストは `VSCODE_EXECUTABLE_PATH` に実行ファイルを指定しない場合、VS Code 安定版をダウンロードします。画面のない Linux では `xvfb-run -a npm run test:integration` を使います。

`package.json` のバージョンと一致する安定版タグ（例 `v0.0.10`）をプッシュすると、CI を再実行し、検証済み VSIX を添付した GitHub Release を作成します。Marketplace への公開は手動です。

Biome で TypeScript・JavaScript・CSS・JSON を検査します。CI と同じ検査は `npm run check:biome`、整形のみは `npm run format`、Lint のみは `npm run lint`、整形と安全な自動修正は `npm run fix:biome` を実行してください。

### 一覧と検索のパフォーマンステスト

Google Chrome をインストールし、`npm run test:performance` を実行します。別の Chromium 実行ファイルを使う場合は `CHROME_PATH` にパスを指定できます。CI では Linux で実行し、結果を GitHub Actions のジョブ概要に表示します。

500 件・11 列のテストデータを使い、外部 API の通信を含めずに DOM の更新からレイアウト計算までを測ります。2 回の予備実行後、7 回の中央値が一覧描画 300 ms、全件一致の検索 15 ms、111 件への絞り込み 25 ms、検索解除 75 ms のいずれかを超えると失敗します。件数や内容の不一致、検索中の行の再生成も検出します。
