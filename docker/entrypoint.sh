#!/bin/sh
# Synapstor コンテナの起動スクリプト（docs/guide/docker.md）。
#
#   1. 初回（設定ファイルが無い）なら init を非対話で流す。人の名前は SYNAPSTOR_HUMAN_NAME。
#      人のトークンはログに出さず、ボリュームの中（SYNAPSTOR_TOKEN_FILE、0600）に置く。
#      docker logs は収集基盤へ転送されることが多く、秘密の置き場として弱いため。
#   2. 2 回目以降で未適用のマイグレーションがあれば、当てる前に DB を backups/ へ複製してから当てる。
#      マイグレーションは前へしか進めない（適用済みは書き換えない規約）ので、戻れる点を残す。
#   3. serve を exec する（PID 1 を node にして SIGTERM を直接受けさせる。compose の init: true で
#      tini が前に立つ）。ログイン URL は serve が SYNAPSTOR_PUBLIC_URL（無ければ 127.0.0.1）で出す。
set -eu

DATA_DIR="${SYNAPSTOR_HOME:-/data}"
CONFIG="${SYNAPSTOR_CONFIG:-$DATA_DIR/synapstor.config.json}"
TOKEN_FILE="${SYNAPSTOR_TOKEN_FILE:-$DATA_DIR/.human-token}"
VERSION="${SYNAPSTOR_VERSION:-dev}"

# 作るファイル（DB・ミラー・バックアップ・トークン）を持ち主だけが読めるようにする
umask 077

if [ ! -w "$DATA_DIR" ]; then
  echo "synapstor: $DATA_DIR に書き込めません。ボリュームの持ち主を UID 10001 にしてください（docs/guide/docker.md）。" >&2
  exit 1
fi

if [ ! -f "$CONFIG" ]; then
  if [ -z "${SYNAPSTOR_HUMAN_NAME:-}" ]; then
    echo "synapstor: 初回起動には SYNAPSTOR_HUMAN_NAME が要ります（.env か環境変数で渡してください。例: SYNAPSTOR_HUMAN_NAME=synaps docker compose up -d）。" >&2
    exit 1
  fi
  echo "synapstor: 初回起動です。$DATA_DIR に設定と DB を作ります。"
  synapstor init "$DATA_DIR" --name "$SYNAPSTOR_HUMAN_NAME" --port "${SYNAPSTOR_PORT:-7777}" --token-file "$TOKEN_FILE"
else
  status=0
  synapstor migrate --check || status=$?
  if [ "$status" -eq 3 ]; then
    mkdir -p "$DATA_DIR/backups"
    dest="$DATA_DIR/backups/pre-$VERSION.db"
    # 同じ版で 2 度目（前回のマイグレーションが途中で落ちた等）なら、前の複製を残して別名にする
    if [ -e "$dest" ]; then dest="$DATA_DIR/backups/pre-$VERSION-$(date -u +%Y%m%dT%H%M%SZ).db"; fi
    synapstor backup "$dest"
    synapstor migrate
  elif [ "$status" -ne 0 ]; then
    exit "$status"
  fi
fi

exec synapstor serve "$@"
