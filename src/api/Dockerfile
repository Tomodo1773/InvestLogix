# Cloud Run向けの本番実行用イメージ。API / MCP / ジョブで共用する
# ビルドはリポジトリルートをコンテキストにする: docker build -f src/api/Dockerfile .
# NodeはTypeScriptを型ストリップで直接実行するため、ビルド段は持たない
FROM node:22.24.0-slim

WORKDIR /app

# 依存の取得はSocket Firewallを通す。pnpmもsfw経由で入れる
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && curl -fsSL -o /usr/local/bin/sfw \
        https://github.com/SocketDev/sfw-free/releases/latest/download/sfw-free-linux-x86_64 \
    && chmod +x /usr/local/bin/sfw \
    && rm -rf /var/lib/apt/lists/* \
    && sfw npm install -g pnpm@11.15.1

# lockfileの整合検査はworkspace全体のpackage.jsonを見るため、webのものもコピーする
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY src/api/package.json src/api/
COPY src/web/package.json src/web/
RUN sfw pnpm install --frozen-lockfile --prod --filter @investlogix/api

COPY src/api/src src/api/src/
COPY src/api/migrations src/api/migrations/

ENV NODE_ENV=production
USER node
EXPOSE 8080

# Cloud RunはPORT環境変数を注入する。MCPは APP_TARGET=mcp で起動する（Commit 3）
CMD ["node", "src/api/src/server.ts"]
