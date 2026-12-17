#!/bin/sh
# Claude Code on the web（claude.ai のクラウドのセッション）で、report_status に添える値を出す。
#
# なぜ要るか: クラウドのコンテナは使い捨てで、Synapstor の CLI もフックの資格情報も無く、コンテナから
# Synapstor へ直接つながるとも限らない。報告は claude.ai のコネクタ（MCP）からエージェントが送るしかない。
# 値（作業コピーの id・ブランチ・未 push の数など）をエージェントに手で組ませると間違えるので、
# 機械が計算して文脈に流し込み、エージェントはそれを写して report_status を呼ぶだけにする。
#
# SessionStart フックの出力は文脈に入る。クラウドでなければ何も出さずに終わる（手もとの端末は
# synapstor hook / 軽量フックが送るので、二重にしない）。ネットワークには触れず、ファイルも書かない。
# 送らないもの（decisions §29 と同じ）: 絶対パス・ファイル名・差分・コミットメッセージ・remote の資格情報。
set -u

[ "${CLAUDE_CODE_REMOTE:-}" = "true" ] || exit 0
raw=${CLAUDE_CODE_REMOTE_SESSION_ID:-}
[ -n "$raw" ] || exit 0
# 環境の id は cse_...、claude.ai の URL は session_...（同じ後半）。サーバーは session_ の形だけを受ける
remote_id="session_${raw#cse_}"
case "$remote_id" in
  *[!0-9A-Za-z_]*) exit 0 ;;
esac

sha() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum | cut -c1-32
  else shasum -a 256 | cut -c1-32
  fi
}

# 受け取ったフォルダの設定で外部コマンド（fsmonitor など）を動かさない
g() { git -c core.fsmonitor=false --no-optional-locks -C "$dir" "$@" 2>/dev/null; }

report() {
  dir=$1
  top=$(g rev-parse --show-toplevel) || return 0
  label=$(basename "$top" | tr -cd '0-9A-Za-z._-' | cut -c1-100)
  # URL の利用者名・トークンを落とす（サーバーも正規化で落とすが、文脈にも残さない）
  origin=$(g remote get-url origin | sed -E 's#^([a-z][a-z0-9+.-]*://)[^/@]*@#\1#')
  branch=$(g symbolic-ref --quiet --short HEAD)
  head=$(g rev-parse HEAD)
  upstream=$(g rev-parse --abbrev-ref --symbolic-full-name '@{upstream}')
  ahead='' behind=''
  if [ -n "$upstream" ]; then
    counts=$(g rev-list --left-right --count 'HEAD...@{upstream}')
    ahead=$(echo "$counts" | awk '{print $1}')
    behind=$(echo "$counts" | awk '{print $2}')
  fi
  dirty=$(g status --porcelain --untracked-files=no | wc -l | tr -d ' ')
  id=$(printf '%s\0%s' "$remote_id" "$top" | sha)

  printf -- '- %s: project=%s worktree_id=%s worktree_label=%s' "$label" "${origin:-$label}" "$id" "$label"
  [ -n "$branch" ] && printf ' git_branch=%s' "$branch"
  [ -n "$head" ] && printf ' git_head=%s' "$head"
  [ -n "$upstream" ] && printf ' git_upstream=%s git_ahead=%s git_behind=%s' "$upstream" "$ahead" "$behind"
  printf ' git_dirty=%s\n' "$dirty"
}

out=$(
  base=${CLAUDE_PROJECT_DIR:-$PWD}
  if git -C "$base" rev-parse --git-dir >/dev/null 2>&1; then
    report "$base"
  else
    # プロジェクトのスレッドでは作業ディレクトリの下に複数のリポジトリを clone する
    for d in "$base"/*/; do
      [ -e "$d.git" ] && report "${d%/}"
    done
  fi
)
[ -n "$out" ] || exit 0

cat <<EOF
Synapstor: this is a Claude Code on the web session (disposable container). Report your work through the synapstor MCP so it shows on the Repositories page:
- report_status target=session action=start with title, host=claude-cloud, remote_session_id=$remote_id and the fields of the repository you work in (one per session):
$out
- Send the same remote_session_id on every update / end (not only session_id). After each commit or push, re-run this script (sh "$0") and send action=update with the new git_* values. End with action=end and a summary.
EOF
