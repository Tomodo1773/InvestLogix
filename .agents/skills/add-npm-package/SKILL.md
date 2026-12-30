---
name: add-npm-package
description: |
  **[src/api・src/web共通]** バックエンド（Hono）またはフロントエンド（React）にnpmパッケージを追加する際に使用します。
  開発用と、プロダクト用途問わずこれを使います。shadcnはnpxのため本スキルでは扱いません。
---

# パッケージ追加スキル

このリポジトリは pnpm workspace（ルートの `pnpm-workspace.yaml`）で、lockfile はルートの `pnpm-lock.yaml` だけです。
依存の取得は必ず Socket Firewall（`sfw`）を通します。

## Instructions

1. リポジトリのルートで実行します。追加先は `--filter` で指定します。
   - API（`src/api`）: `--filter @investlogix/api`
   - Web（`src/web`）: `--filter investlogix-web`
2. `sfw pnpm add` でパッケージを追加する
   - 通常の依存パッケージ: `sfw pnpm add --filter <追加先> <package-name>`
   - 開発用依存パッケージ: `sfw pnpm add -D --filter <追加先> <package-name>`
   - ルート共通の開発ツール（Biome など）: `sfw pnpm add -D -w <package-name>`
3. 追加先の `package.json` にパッケージが追加されていることを確認する
4. ルートの `pnpm-lock.yaml` が更新されていることを確認する
5. API の本番依存を足したときは、本番イメージ（`src/api/Dockerfile`）でも入ることを確認する（`--prod --filter @investlogix/api` で入れている）

## 注意事項

⚠️ **package.jsonを直接編集しないでください**

パッケージを追加する際は、必ず `sfw pnpm add` コマンドを使用してください。package.jsonを直接編集すると、pnpm-lock.yamlが更新されず、依存関係の整合性が失われます。
