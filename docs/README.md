# GPT-Live VRM の開発環境

[template](https://github.com/5h0utat0t2uka/template) と同じ方式で Node.js と pnpm を固定する。バージョンの指定は [package.json](../package.json) に集約し、Nix は [nix/runtimes.lock.json](../nix/runtimes.lock.json) の配布 URL とハッシュを使う。

## 初回セットアップ

Flakes を有効にした Nix を用意する。direnv と nix-direnv を使う場合は、リポジトリのルートで [.envrc](../.envrc) を確認して `direnv allow` を実行する。`.envrc` の更新後は再承認が必要になる。direnv を使わない場合は `nix develop` でシェルを起動する。

```sh
node --version
pnpm --version
pnpm install --frozen-lockfile
```

開発サーバーは `pnpm dev` で起動する。暗号化された環境変数を SOPS で復号できることが前提になる。実機での確認方法は [音声接続・VRM の実装と検証](./voice-demo.md) を参照。

## コードの確認

Oxlint と Oxfmt は [flake.lock](../flake.lock) で固定した nixpkgs から取得する。コミット時には prek が Oxlint の安全な自動修正を適用してから Oxfmt で整形する。修正されたファイルは差分を確認して再度ステージする。

| コマンド | 内容 |
| --- | --- |
| `just lint` | Oxlint で検査し、未使用の抑制コメントも検出する |
| `just format` | Oxfmt で JavaScript、TypeScript、JSX、TSX、CSS、JSON を整形する |
| `just format-check` | ファイルを変更せずに整形を確認する |
| `nix flake check` | CI と同じ環境で lint と整形を検査する |
| `just prek` | セキュリティ検査を含むコミットフックを全ファイルに対して実行する。自動修正あり |
| `pnpm test` | Node.js のテストを実行する |
| `pnpm typecheck` | Next.js の型を生成して TypeScript を検査する |
| `pnpm build` | 本番用ビルドを実行する |

## Node.js と pnpm の更新

1. `package.json` の `devEngines.runtime.version` と `devEngines.packageManager.version` に正確なバージョンを指定する。メジャーの変更時は `engines` も合わせる。
2. `gh auth status` で GitHub CLI の認証を確認する。direnv はバージョンの不一致を検知するとロックを再生成する。手動で再生成する場合は `just runtime` または `nix run .#update-runtimes` を実行する。
3. 新しい開発シェルでバージョンを確認し、`pnpm install --lockfile-only` と `pnpm install --frozen-lockfile` を実行する。`package.json`、`nix/runtimes.lock.json`、`pnpm-lock.yaml` の差分をまとめて確認する。

[更新スクリプト](../scripts/update-runtimes.sh) は Node.js の署名付きチェックサムと pnpm の公式リリースの GitHub artifact attestation を検証する。pnpm には [pnpm-workspace.yaml](../pnpm-workspace.yaml) の `minimumReleaseAge` も適用する。

通常の CI は `package.json` から読み取ったバージョンと実行中のバージョンの一致を確認する。ランタイム関連の変更時には [Nix runtime](../.github/workflows/nix-runtime.yml) でもロックを再生成し、差分の有無とビルドを確認する。
