# syntax=docker/dockerfile:1
#
# Synapstor のコンテナ。使いかたは docs/guide/docker.md。
#
# 段は 3 つ:
#   build   … 全依存を入れて tsc -b と Web（Vite）をビルドする
#   deps    … 実行に要る依存だけを入れ直す（Web の依存や TypeScript・Vite を持ち込まない）
#   runtime … dist と node_modules だけを載せ、root ではないユーザーで動かす
#
# SQLite ドライバ: better-sqlite3（optionalDependencies）を第一にする。bookworm（glibc）なら
# 配布済みのバイナリがそのまま入り、取れない環境でも deps 段のビルドツールで組める。
# それでも入らなかったときは core が Node 24 組み込みの node:sqlite に自動で落ちる（driver.ts）ので、
# どちらに転んでも起動はする。apt に届かない環境では --build-arg BUILD_TOOLS=0 でツールを省ける。alpine（musl）にしないのは、better-sqlite3 の配布バイナリが
# 揃いにくく、ソースビルドに寄って不安定になるため。
#
# ベースイメージはダイジェストで固定する（タグの付け替えで中身が黙って変わらないように）。
# 更新するときは `docker pull node:24-bookworm-slim` の Digest に差し替える。
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:c86ecead9e55a5210ac1727de38a4ca840bf03dcaf34dc9749addbf383b1920c
# npm も完全な版で固定する。`npm@11` のままだと、ビルドのたびに registry の最新 11.x を取りに行き、
# 公開された版が差し替わったり乗っ取られたりしたときに黙ってそれを実行してしまうため。
# 上げるときは `npm view npm@11 version` の最後の版に、ci.yml の同じ値と揃えて差し替える
ARG NPM_VERSION=11.21.2

# --- build -------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS build
ARG NPM_VERSION
WORKDIR /app
ARG BUILD_TOOLS=1
RUN if [ "$BUILD_TOOLS" = "1" ]; then \
      apt-get update \
      && apt-get install -y --no-install-recommends python3 make g++ \
      && rm -rf /var/lib/apt/lists/*; \
    fi
# 依存の層をソースの変更から切り離す（package.json が変わらない限り npm ci をやり直さない）
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/markdown-core/package.json packages/markdown-core/
COPY packages/core/package.json packages/core/
COPY packages/mcp/package.json packages/mcp/
COPY packages/server/package.json packages/server/
COPY packages/cli/package.json packages/cli/
COPY packages/web/package.json packages/web/
COPY plugins/plugin-example-runbook/package.json plugins/plugin-example-runbook/
# extra_ca: TLS を検査する社内プロキシ越しにビルドするときの追加 CA（任意。docs/guide/docker.md）
RUN --mount=type=secret,id=extra_ca,required=false \
    if [ -f /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi \
 && npx -y npm@${NPM_VERSION} ci --no-audit --no-fund
COPY tsconfig.base.json tsconfig.json tsconfig.test.json ./
COPY packages ./packages
COPY plugins ./plugins
RUN npm run build && npm run build -w @synapstor/web

# --- deps --------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS deps
ARG NPM_VERSION
WORKDIR /app
ARG BUILD_TOOLS=1
RUN if [ "$BUILD_TOOLS" = "1" ]; then \
      apt-get update \
      && apt-get install -y --no-install-recommends python3 make g++ \
      && rm -rf /var/lib/apt/lists/*; \
    fi
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/packages/shared/package.json packages/shared/
COPY --from=build /app/packages/markdown-core/package.json packages/markdown-core/
COPY --from=build /app/packages/core/package.json packages/core/
COPY --from=build /app/packages/mcp/package.json packages/mcp/
COPY --from=build /app/packages/server/package.json packages/server/
COPY --from=build /app/packages/cli/package.json packages/cli/
COPY --from=build /app/packages/web/package.json packages/web/
COPY --from=build /app/plugins/plugin-example-runbook/package.json plugins/plugin-example-runbook/
# cli（→ server・mcp・core・markdown-core・shared）の実行時依存だけ。web の依存（mermaid など）は
# dist に焼き込まれているので要らない
RUN --mount=type=secret,id=extra_ca,required=false \
    if [ -f /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi \
 && npx -y npm@${NPM_VERSION} ci --omit=dev --no-audit --no-fund -w @synapstor/cli \
 && npx -y npm@${NPM_VERSION} cache clean --force

# --- runtime -----------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
ARG SYNAPSTOR_VERSION=dev
# SYNAPSTOR_HOST / SYNAPSTOR_PORT はコンテナの中の待ち受け。外へどう出すかは compose.yaml の ports で決める
ENV NODE_ENV=production \
    SYNAPSTOR_VERSION=${SYNAPSTOR_VERSION} \
    SYNAPSTOR_HOME=/data \
    SYNAPSTOR_CONFIG=/data/synapstor.config.json \
    SYNAPSTOR_TOKEN_FILE=/data/.human-token \
    SYNAPSTOR_HOST=0.0.0.0 \
    SYNAPSTOR_PORT=7777
WORKDIR /app
# 固定の UID/GID 10001。イメージの node ユーザー（1000）はホストの一般ユーザーと番号が
# 重なりやすく、バインドマウントで意図せず読み書きできてしまうため別にする
# git はソース一式のダウンロード（/download）が git archive で ZIP を作るのに使う
RUN apt-get update \
 && apt-get install -y --no-install-recommends git \
 && rm -rf /var/lib/apt/lists/*
RUN groupadd --system --gid 10001 synapstor \
 && useradd --system --uid 10001 --gid 10001 --home-dir /data --no-create-home --shell /usr/sbin/nologin synapstor \
 && mkdir -p /data \
 && chown 10001:10001 /data \
 && chmod 0700 /data
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/package.json ./
COPY --from=build /app/packages/shared/package.json packages/shared/
COPY --from=build /app/packages/shared/dist packages/shared/dist
COPY --from=build /app/packages/markdown-core/package.json packages/markdown-core/
COPY --from=build /app/packages/markdown-core/dist packages/markdown-core/dist
COPY --from=build /app/packages/core/package.json packages/core/
COPY --from=build /app/packages/core/dist packages/core/dist
COPY --from=build /app/packages/core/migrations packages/core/migrations
COPY --from=build /app/packages/mcp/package.json packages/mcp/
COPY --from=build /app/packages/mcp/dist packages/mcp/dist
COPY --from=build /app/packages/server/package.json packages/server/
COPY --from=build /app/packages/server/dist packages/server/dist
# synapstor コマンドを入れない端末に配る軽量フック（/oauth/connect/hook.sh）
COPY --from=build /app/packages/server/assets packages/server/assets
COPY --from=build /app/packages/cli/package.json packages/cli/
COPY --from=build /app/packages/cli/dist packages/cli/dist
COPY --from=build /app/packages/web/dist packages/web/dist
# 取り込んだコードの許諾文（licenses/）は、配る物と一緒に置く決まり（BSD・MIT）なのでイメージにも入れる
COPY LICENSE NOTICE ./
COPY licenses ./licenses
COPY docker/entrypoint.sh /usr/local/bin/synapstor-entrypoint
COPY docker/healthcheck.mjs /app/docker/healthcheck.mjs
# `docker compose exec synapstor synapstor ...` で CLI を使えるように PATH に置く
RUN chmod 0755 packages/cli/dist/bin.js /usr/local/bin/synapstor-entrypoint \
 && ln -s /app/packages/cli/dist/bin.js /usr/local/bin/synapstor
USER 10001:10001
VOLUME ["/data"]
EXPOSE 7777
# slim には curl が無いので node で見る（/healthz は SELECT 1 まで流す。TLS のときは https）
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "/app/docker/healthcheck.mjs"]
ENTRYPOINT ["synapstor-entrypoint"]
