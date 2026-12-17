#!/bin/sh
# =============================================================================
# synapstor-hook.sh — synapstor コマンドを入れない端末のための軽量フック（decisions §29）
# =============================================================================
# Synapstor のサーバーが /oauth/connect/hook.sh で配る。sh・git・curl だけで動く（Node.js は要らない）。
#
#   sh synapstor-hook.sh connect https://kb.example.com --code ABCD-EFGH-JKMN [--client claude-code,codex] [--host name]
#   sh ~/.synapstor/synapstor-hook.sh remove
#
# connect: 画面で出した 1 回限りのコードをクライアントごとのトークンに換え、この端末のエージェントのクライアントに
#   MCP の接続とフックを登録する。自分自身を ~/.synapstor/synapstor-hook.sh に写し、フックはそれを呼ぶ。
# hook <start|beat|end> --client <c>: クライアントのフックから呼ばれる。`synapstor hook` と同じものを送る:
#   セッションの開始・生存・終了と、作業フォルダの git の様子（ブランチ・HEAD・upstream・先行と遅れ・変更のある
#   追跡中のファイルの数）。絶対パス・ファイル名・差分・コミットメッセージ・発言の中身は送らない。
#
# synapstor コマンドの `synapstor hook` と同じ約束を守る:
# - フックでは何も stdout に出さず、失敗しても 0 で終わる（報告できないことを理由にエージェントを止めない）
# - git は -c core.fsmonitor=false --no-optional-locks を付け、ホームを cwd にして動かす。リポジトリ自身の設定が
#   fsmonitor かフィルタを定義していたら変更は数えない（受け取ったフォルダの設定で外部コマンドを動かさないため）
# - remote の URL に入っている資格情報は落としてから送る
# - トークンは ~/.synapstor/hook-sh.conf（0600）にだけ控える。サーバーに断られたら送るのをやめる
#   （送り続けると認証の失敗の回数制限に当たり、同じ IP からの正しい接続まで止まるため）
# 設定ファイル（JSON）の書き換えには python3 か node を使う。どちらも無ければ、貼り付ける手順を表示する。

set -u
umask 077

SYN_HOME="${HOME:?}/.synapstor"
SELF_PATH="$SYN_HOME/synapstor-hook.sh"
CONF="$SYN_HOME/hook-sh.conf"
CLIENTS_ALL="claude-code gemini-cli copilot-cli codex antigravity"
BEAT_INTERVAL_MS=60000

# --- 小さな道具 ---------------------------------------------------------------------

have() { command -v "$1" >/dev/null 2>&1; }

# 時間で切る（timeout が無い環境ではそのまま動かす。git は手もとのファイルを読むだけなので、ふつうは速い）
with_timeout() {
  secs=$1
  shift
  if have timeout; then timeout "$secs" "$@"; else "$@"; fi
}

sha256_hex() {
  if have sha256sum; then
    sha256sum | cut -c1-64
  elif have shasum; then
    shasum -a 256 | cut -c1-64
  elif have openssl; then
    openssl dgst -sha256 -r | cut -c1-64
  else
    return 1
  fi
}

now_ms() { printf '%s000' "$(date +%s)"; }

# JSON の文字列の中身にする。制御文字は落とす（ブランチ名などに混ざっても表示を壊さない）
json_escape() { printf '%s' "$1" | tr -d '\000-\037' | sed 's/\\/\\\\/g; s/"/\\"/g'; }

# 1 行の JSON から "key":"value" を取り出す（値に \ や " を含むものは取らない。無ければ空）
json_field() {
  printf '%s\n' "$2" | sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\([^\"\\\\]*\)\".*/\1/p" | head -n 1
}

conf_get() {
  [ -f "$CONF" ] || return 0
  sed -n "s/^$1=//p" "$CONF" | head -n 1
}

normalize_repo_key() {
  raw=$(printf '%s' "$1" | sed -E 's#^([a-zA-Z][a-zA-Z0-9+.-]*://)([^/@]*@)?##; s#^[^@]+@([^:/]+):(.*)$#\1/\2#; s#\.git$##; s#/*$##' | tr 'A-Z' 'a-z')
  printf '%s' "$raw" | sed -E 's#^([^/]+):[0-9]+/#\1/#'
}

has_agents_marker() {
  d=$1
  [ -n "$d" ] || return 1
  case "$d" in /*) ;; *) return 1 ;; esac
  while :; do
    if [ -f "$d/AGENTS.md" ] && grep -q '<!-- synapstor:start -->' "$d/AGENTS.md" 2>/dev/null; then
      return 0
    fi
    [ "$d" = "/" ] && break
    parent=$(dirname "$d")
    [ "$parent" = "$d" ] && break
    d=$parent
  done
  return 1
}

# 送信対象の作業ツリーか（AGENTS.md のマーカー、または hook-sh.conf の allowed_path= / allowed_repo= の OR 条件）。
# 連携していない個人リポジトリや副業フォルダの作業コピー情報をチームサーバーへ送らないためのゲート（decisions §30）。
is_opted_in() {
  dir=$1
  real_dir=$(cd "$dir" 2>/dev/null && pwd -P) || real_dir=$dir
  has_agents_marker "$dir" && return 0
  [ "$real_dir" != "$dir" ] && has_agents_marker "$real_dir" && return 0
  [ -f "$CONF" ] || return 1
  norm_dir=$(printf '%s' "$real_dir" | sed 's#/*$##')
  [ -n "$norm_dir" ] || norm_dir='/'
  norm_orig=$(printf '%s' "$dir" | sed 's#/*$##')
  [ -n "$norm_orig" ] || norm_orig='/'
  while IFS= read -r line; do
    case "$line" in
      allowed_path=*)
        ap=$(printf '%s' "${line#allowed_path=}" | sed 's#/*$##')
        [ -n "$ap" ] || continue
        case "$norm_dir" in "$ap" | "$ap"/*) return 0 ;; esac
        case "$norm_orig" in "$ap" | "$ap"/*) return 0 ;; esac
        ;;
    esac
  done <"$CONF"
  if grep -q '^allowed_repo=' "$CONF" 2>/dev/null; then
    remote=$(g "$dir" config --get remote.origin.url)
    if [ -n "$remote" ]; then
      rkey=$(normalize_repo_key "$remote")
      while IFS= read -r line; do
        case "$line" in
          allowed_repo=*)
            ar=$(normalize_repo_key "${line#allowed_repo=}")
            [ -n "$ar" ] && [ "$rkey" = "$ar" ] && return 0
            ;;
        esac
      done <"$CONF"
    fi
  fi
  return 1
}

# --- フック（クライアントから呼ばれる） ------------------------------------------------

# git を作業フォルダの設定に引きずられないように動かす
g() {
  dir=$1
  shift
  (cd "$HOME" 2>/dev/null && with_timeout 2 git -C "$dir" -c core.fsmonitor=false --no-optional-locks "$@") 2>/dev/null
}

read_salt() {
  salt_path="$SYN_HOME/worktree-salt"
  salt=$(tr -d ' \n' <"$salt_path" 2>/dev/null)
  case "$salt" in
    *[!0-9a-f]* | '') salt='' ;;
  esac
  if [ "${#salt}" -ne 64 ]; then
    mkdir -p "$SYN_HOME" 2>/dev/null || return 1
    salt=$(od -An -tx1 -N32 /dev/urandom 2>/dev/null | tr -d ' \n')
    [ "${#salt}" -eq 64 ] || return 1
    printf '%s\n' "$salt" >"$salt_path" && chmod 600 "$salt_path"
  fi
  printf '%s' "$salt"
}

# 作業コピーの様子を、report_status に足す JSON の断片（先頭に , 付き）で出す。git の外なら何も出さない
git_fields() {
  top=$(g "$1" rev-parse --show-toplevel) || return 0
  [ -n "$top" ] || return 0
  salt=$(read_salt) || return 0
  id=$(printf '%s\000%s' "$salt" "$top" | sha256_hex | cut -c1-32) || return 0
  [ "${#id}" -eq 32 ] || return 0
  label=$(basename "$top")
  out=",\"worktree_id\":\"$id\",\"worktree_label\":\"$(json_escape "${label:-repo}")\""
  head_sha=$(g "$top" rev-parse --verify --quiet HEAD)
  case "$head_sha" in
    *[!0-9a-f]* | '') ;;
    *) out="$out,\"git_head\":\"$head_sha\"" ;;
  esac
  branch=$(g "$top" symbolic-ref --quiet --short HEAD)
  [ -n "$branch" ] && out="$out,\"git_branch\":\"$(json_escape "$(printf '%s' "$branch" | cut -c1-255)")\""
  upstream=$(g "$top" rev-parse --abbrev-ref --symbolic-full-name '@{upstream}')
  if [ -n "$upstream" ] && [ "$upstream" != '@{upstream}' ]; then
    out="$out,\"git_upstream\":\"$(json_escape "$(printf '%s' "$upstream" | cut -c1-255)")\""
    counts=$(g "$top" rev-list --left-right --count 'HEAD...@{upstream}' | tr '\t' ' ')
    ahead=${counts%% *}
    behind=${counts##* }
    case "$ahead$behind" in
      *[!0-9]* | '') ;;
      *) out="$out,\"git_ahead\":$ahead,\"git_behind\":$behind" ;;
    esac
  fi
  # --includes: status は include 先の設定も読むので、ここでも同じ範囲を見る
  if [ -z "$(g "$top" config --local --includes --get-regexp '^(core\.fsmonitor|filter\..*\.(clean|smudge|process))$')" ]; then
    # -z を使わない形でも 1 件 1 行になる（改行などを含むパスは git が引用符で囲んでエスケープする）
    if status=$(g "$top" status --porcelain=v2 --untracked-files=no --ignore-submodules=all); then
      dirty=$(printf '%s\n' "$status" | grep -c '^[12u] ')
      out="$out,\"git_dirty\":${dirty:-0}"
    fi
  fi
  printf '%s' "$out"
}

# report_status を 1 回送る。結果: ok <session_id> / gone / auth / failed
call_report() {
  token=$1 args=$2 secs=$3
  mcp_url=$(conf_get mcp_url)
  [ -n "$mcp_url" ] || { echo failed; return; }
  body="{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"report_status\",\"arguments\":{$args}}}"
  # トークンは引数に置かない（ps で見えないよう、標準入力から curl の設定として渡す）
  resp=$(printf 'header = "Authorization: Bearer %s"\n' "$token" |
    curl -sS --max-time "$secs" -K - -X POST \
      -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -H 'x-synapstor-hook: 1' \
      --data-binary "$body" -w '\n%{http_code}' "$mcp_url" 2>/dev/null) || { echo failed; return; }
  code=$(printf '%s' "$resp" | tail -n 1)
  text=$(printf '%s' "$resp" | sed '$d')
  if [ "$code" != 200 ]; then
    # 止めるのは serve 自身がトークンを断ったときだけ（途中のプロキシの 403・407 では止めない）
    if [ "$code" = 401 ] && printf '%s' "$text" | grep -q 'UNAUTHENTICATED'; then echo auth; else echo failed; fi
    return
  fi
  if printf '%s' "$text" | grep -q '"isError":true'; then
    if printf '%s' "$text" | grep -Eq 'ERROR (NOT_FOUND|VALIDATION_FAILED):'; then echo gone; else echo failed; fi
    return
  fi
  sid=$(printf '%s' "$text" | grep -oE '"session":\{"id":"[0-9A-HJKMNP-TV-Z]{26}"' | head -n 1 | grep -oE '[0-9A-HJKMNP-TV-Z]{26}')
  [ -n "$sid" ] || sid=$(printf '%s' "$text" | grep -oE 'session [0-9A-HJKMNP-TV-Z]{26}' | head -n 1 | cut -c9-)
  if [ -n "$sid" ]; then echo "ok $sid"; else echo failed; fi
}

run_hook() {
  event=$1 client=$2
  token=$(conf_get "token_$client")
  [ -n "$token" ] || return 0
  [ -f "$SYN_HOME/hook-sh.disabled.$client" ] && return 0
  payload=''
  if [ ! -t 0 ]; then payload=$(with_timeout 1 head -c 1048576 2>/dev/null | tr -d '\000' | tr '\n' ' '); fi
  cwd=$(json_field cwd "$payload")
  [ -n "$cwd" ] || cwd=$(printf '%s\n' "$payload" | sed -n 's/.*"workspacePaths"[[:space:]]*:[[:space:]]*\[[[:space:]]*"\([^"\\]*\)".*/\1/p' | head -n 1)
  [ -n "$cwd" ] || cwd=${GEMINI_CWD:-${CLAUDE_PROJECT_DIR:-$PWD}}
  is_opted_in "$cwd" || return 0
  csid=$(json_field session_id "$payload")
  [ -n "$csid" ] || csid=$(json_field sessionId "$payload")
  [ -n "$csid" ] || csid=$(json_field conversationId "$payload")
  [ -n "$csid" ] || csid=${GEMINI_SESSION_ID:-"cwd:$cwd"}
  key=$(printf '%s\000%s' "$client" "$csid" | sha256_hex | cut -c1-32) || return 0
  state_dir="$SYN_HOME/hook-sessions"
  state="$state_dir/$key.json"
  mkdir -p "$state_dir" 2>/dev/null
  sid=''
  beat_at=0
  if [ -f "$state" ]; then
    sid=$(json_field session_id "$(cat "$state")")
    beat_at=$(sed -n 's/.*"beat_at"[[:space:]]*:[[:space:]]*\([0-9]*\).*/\1/p' "$state" | head -n 1)
  fi

  handle() {
    case "$1" in
      auth) : >"$SYN_HOME/hook-sh.disabled.$client" ;;
    esac
  }

  do_start() {
    remote=$(g "$cwd" config --get remote.origin.url)
    [ -n "$remote" ] || remote=$(g "$cwd" rev-parse --show-toplevel)
    if [ -n "$remote" ]; then
      # 資格情報（https://user:token@host/…）を落とす
      project=$(printf '%s' "$remote" | sed -E 's#^([a-zA-Z][a-zA-Z0-9+.-]*://)[^/@]*@#\1#')
      case "$project" in */* | *:*) ;; *) project='' ;; esac
      name=$(basename "$(printf '%s' "$project" | sed 's#\.git$##; s#/*$##')")
      case "$project" in /*) project=$name ;; esac
    else
      project='' name=''
    fi
    [ -n "$name" ] || name=$(basename "$cwd")
    folder=$(basename "$cwd")
    args="\"target\":\"session\",\"action\":\"start\",\"title\":\"$(json_escape "${name:-$client}")\",\"message\":\"$(json_escape "$client を開始しました（${folder:-$cwd}）")\""
    [ -n "$project" ] && args="$args,\"project\":\"$(json_escape "$project")\""
    args="$args$(git_fields "$cwd")"
    result=$(call_report "$token" "$args" 3)
    handle "$result"
    case "$result" in
      ok\ *) printf '{"session_id":"%s","beat_at":%s}\n' "${result#ok }" "$(now_ms)" >"$state" ;;
    esac
    # 終わらなかったセッションの状態は 3 日で消す
    find "$state_dir" -name '*.json' -mtime +3 -exec rm -f {} + 2>/dev/null
  }

  do_beat() {
    args="\"target\":\"session\",\"action\":\"update\",\"session_id\":\"$sid\"$(git_fields "$cwd")"
    result=$(call_report "$token" "$args" 2)
    handle "$result"
    case "$result" in
      gone) do_start ;;
      ok\ *) printf '{"session_id":"%s","beat_at":%s}\n' "$sid" "$(now_ms)" >"$state" ;;
    esac
  }

  case "$event" in
    start)
      # 再開（resume・compact）では同じ ID のまま開始のフックがもう一度来る。続きとして生存だけ送る
      if [ -n "$sid" ]; then do_beat; else do_start; fi
      ;;
    beat)
      if [ -z "$sid" ]; then
        do_start
      elif [ $(($(now_ms) - ${beat_at:-0})) -ge "$BEAT_INTERVAL_MS" ]; then
        do_beat
      fi
      ;;
    end)
      [ -n "$sid" ] || return 0
      rm -f "$state"
      handle "$(call_report "$token" "\"target\":\"session\",\"action\":\"end\",\"session_id\":\"$sid\",\"summary\":\"$(json_escape "$client を終了しました")\"" 2)"
      ;;
  esac
}

# --- 設定ファイル（JSON）の書き換え -----------------------------------------------------
# mode: hooks（登録）/ unhooks（外す）/ mcp（mcpServers.synapstor）。値は環境変数で渡す（トークンを ps に出さない）

JSON_PY='
import json, os, re, sys, tempfile
mode, client, path = sys.argv[1:4]
SYN = re.compile(r"\" hook (start|beat|end) --client [a-z-]+$")
EVENTS = {
  "claude-code": [["SessionStart","start"],["UserPromptSubmit","beat"],["Stop","beat"],["SessionEnd","end"]],
  "codex": [["SessionStart","start"],["UserPromptSubmit","beat"],["Stop","beat"],["SessionEnd","end"]],
  "gemini-cli": [["SessionStart","start"],["BeforeAgent","beat"],["AfterAgent","beat"],["SessionEnd","end"]],
  "antigravity": [["SessionStart","start"],["PreInvocation","beat"],["Stop","beat"]],
}
config = {}
if os.path.exists(path):
  try:
    with open(path, encoding="utf-8") as f:
      config = json.load(f)
    if not isinstance(config, dict): raise ValueError()
  except Exception:
    sys.exit(3)
prefix = os.environ.get("SYN_LAUNCH", "")
def command(event): return prefix + " hook " + event + " --client " + client
def handler(event):
  if client == "gemini-cli": return {"type": "command", "name": "synapstor", "command": command(event), "timeout": 10000}
  return {"type": "command", "command": command(event), "timeout": 3 if event == "end" else 10}
if mode == "mcp":
  servers = config.get("mcpServers")
  servers = dict(servers) if isinstance(servers, dict) else {}
  servers["synapstor"] = json.loads(os.environ["SYN_SERVER"])
  config["mcpServers"] = servers
elif client == "antigravity":
  config.pop("synapstor", None)
  if mode == "hooks":
    config["synapstor"] = {name: [{"type": "command", "command": command(ev), "timeout": 10}] for name, ev in EVENTS[client]}
else:
  hooks = dict(config["hooks"]) if isinstance(config.get("hooks"), dict) else {}
  names = list(hooks.keys()) + [n for n, _ in EVENTS[client] if n not in hooks]
  for name in names:
    groups = hooks.get(name) if isinstance(hooks.get(name), list) else []
    kept = []
    for group in groups:
      if not isinstance(group, dict) or not isinstance(group.get("hooks"), list):
        kept.append(group); continue
      others = [h for h in group["hooks"] if not (isinstance(h, dict) and isinstance(h.get("command"), str) and SYN.search(h["command"]))]
      if others: kept.append(dict(group, hooks=others))
    if mode == "hooks":
      kept += [{"hooks": [handler(ev)]} for n, ev in EVENTS[client] if n == name]
    if kept: hooks[name] = kept
    else: hooks.pop(name, None)
  if hooks: config["hooks"] = hooks
  else: config.pop("hooks", None)
target = os.path.realpath(path)
os.makedirs(os.path.dirname(target), mode=0o700, exist_ok=True)
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(target), prefix=".synapstor-")
with os.fdopen(fd, "w", encoding="utf-8") as f:
  json.dump(config, f, indent=2, ensure_ascii=False); f.write("\n")
os.chmod(tmp, 0o600)
os.replace(tmp, target)
'

JSON_JS='
const fs = require("fs"), path = require("path"), crypto = require("crypto")
const [mode, client, file] = process.argv.slice(1)
const SYN = /" hook (start|beat|end) --client [a-z-]+$/
const EVENTS = {
  "claude-code": [["SessionStart","start"],["UserPromptSubmit","beat"],["Stop","beat"],["SessionEnd","end"]],
  codex: [["SessionStart","start"],["UserPromptSubmit","beat"],["Stop","beat"],["SessionEnd","end"]],
  "gemini-cli": [["SessionStart","start"],["BeforeAgent","beat"],["AfterAgent","beat"],["SessionEnd","end"]],
  antigravity: [["SessionStart","start"],["PreInvocation","beat"],["Stop","beat"]],
}
const isRec = (v) => typeof v === "object" && v !== null && !Array.isArray(v)
let config = {}
if (fs.existsSync(file)) {
  try { config = JSON.parse(fs.readFileSync(file, "utf8")); if (!isRec(config)) throw 0 } catch { process.exit(3) }
}
const prefix = process.env.SYN_LAUNCH || ""
const command = (ev) => `${prefix} hook ${ev} --client ${client}`
const handler = (ev) => client === "gemini-cli" ? { type: "command", name: "synapstor", command: command(ev), timeout: 10000 } : { type: "command", command: command(ev), timeout: ev === "end" ? 3 : 10 }
if (mode === "mcp") {
  config.mcpServers = { ...(isRec(config.mcpServers) ? config.mcpServers : {}), synapstor: JSON.parse(process.env.SYN_SERVER) }
} else if (client === "antigravity") {
  delete config.synapstor
  if (mode === "hooks") config.synapstor = Object.fromEntries(EVENTS[client].map(([n, ev]) => [n, [{ type: "command", command: command(ev), timeout: 10 }]]))
} else {
  const hooks = isRec(config.hooks) ? { ...config.hooks } : {}
  for (const name of new Set([...Object.keys(hooks), ...EVENTS[client].map(([n]) => n)])) {
    const kept = []
    for (const group of Array.isArray(hooks[name]) ? hooks[name] : []) {
      if (!isRec(group) || !Array.isArray(group.hooks)) { kept.push(group); continue }
      const others = group.hooks.filter((h) => !(isRec(h) && typeof h.command === "string" && SYN.test(h.command)))
      if (others.length) kept.push({ ...group, hooks: others })
    }
    if (mode === "hooks") for (const [n, ev] of EVENTS[client]) if (n === name) kept.push({ hooks: [handler(ev)] })
    if (kept.length) hooks[name] = kept; else delete hooks[name]
  }
  if (Object.keys(hooks).length) config.hooks = hooks; else delete config.hooks
}
const target = fs.existsSync(file) ? fs.realpathSync(file) : file
fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
const tmp = `${target}.synapstor-${crypto.randomBytes(6).toString("hex")}.tmp`
fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600, flag: "wx" })
fs.chmodSync(tmp, 0o600)
fs.renameSync(tmp, target)
'

# 0: 書いた / 3: JSON として読めない（壊さないよう書かない）/ 4: 書き換える道具が無い
edit_json() {
  if have python3; then
    python3 -c "$JSON_PY" "$@" 2>/dev/null
  elif have node; then
    node -e "$JSON_JS" "$@" 2>/dev/null
  else
    return 4
  fi
}

hook_config_path() {
  case "$1" in
    claude-code) echo "$HOME/.claude/settings.json" ;;
    gemini-cli) echo "$HOME/.gemini/settings.json" ;;
    copilot-cli) echo "${COPILOT_HOME:-$HOME/.copilot}/hooks/synapstor.json" ;;
    codex) echo "$HOME/.codex/hooks.json" ;;
    antigravity) echo "$HOME/.gemini/config/hooks.json" ;;
  esac
}

launch_prefix() { printf '"%s" "%s"' "$SH_PATH" "$SELF_PATH"; }

install_hooks() {
  client=$1
  file=$(hook_config_path "$client")
  if [ "$client" = copilot-cli ]; then
    # ~/.copilot/hooks/*.json を全部読むので、自分のファイルを 1 つ置く（ほかのフックのファイルに触らない）
    mkdir -p "$(dirname "$file")" || return 1
    p=$(launch_prefix | sed 's/\\/\\\\/g; s/"/\\"/g')
    {
      printf '{\n  "version": 1,\n  "hooks": {\n'
      printf '    "sessionStart": [{ "type": "command", "bash": "%s hook start --client copilot-cli", "timeoutSec": 10 }],\n' "$p"
      printf '    "userPromptSubmitted": [{ "type": "command", "bash": "%s hook beat --client copilot-cli", "timeoutSec": 10 }],\n' "$p"
      printf '    "sessionEnd": [{ "type": "command", "bash": "%s hook end --client copilot-cli", "timeoutSec": 10 }]\n' "$p"
      printf '  }\n}\n'
    } >"$file" && chmod 600 "$file"
    echo "✓ $client のフック: $file"
    return 0
  fi
  SYN_LAUNCH=$(launch_prefix) edit_json hooks "$client" "$file"
  case $? in
    0)
      echo "✓ $client のフック: $file"
      [ "$client" = codex ] && echo "  Codex は自分で書いたフックを確認してから動かします。codex を起動して /hooks で synapstor のフックを信頼してください。"
      return 0
      ;;
    3) echo "$client: $file を JSON として読めないため、フックを書き足しませんでした。" ;;
    *)
      echo "$client: python3 も node も無いため、設定を自動では書けませんでした。$file に次のフックを登録してください:"
      for ev in start beat end; do echo "  $ev: $(launch_prefix) hook $ev --client $client"; done
      ;;
  esac
  return 1
}

configure_mcp() {
  client=$1 mcp_url=$2 token=$3
  case "$client" in
    claude-code)
      if have claude; then
        claude mcp remove --scope user synapstor >/dev/null 2>&1
        if claude mcp add --transport http --scope user synapstor "$mcp_url" --header "Authorization: Bearer $token" >/dev/null 2>&1; then
          echo "✓ $client: claude mcp add --scope user（~/.claude.json）"
          return 0
        fi
      fi
      ;;
    gemini-cli) file="$HOME/.gemini/settings.json" server="{\"type\":\"http\",\"url\":\"$mcp_url\",\"headers\":{\"Authorization\":\"Bearer $token\"}}" ;;
    copilot-cli) file="${COPILOT_HOME:-$HOME/.copilot}/mcp-config.json" server="{\"type\":\"http\",\"url\":\"$mcp_url\",\"headers\":{\"Authorization\":\"Bearer $token\"},\"tools\":[\"*\"]}" ;;
    antigravity) file="$HOME/.gemini/config/mcp_config.json" server="{\"serverUrl\":\"$mcp_url\",\"headers\":{\"Authorization\":\"Bearer $token\"}}" ;;
  esac
  case "$client" in
    gemini-cli | copilot-cli | antigravity)
      if SYN_SERVER=$server edit_json mcp "$client" "$file"; then
        echo "✓ $client: $file"
        return 0
      fi
      ;;
  esac
  echo
  echo "$client: MCP の接続を自動では書けませんでした。次の手順で登録してください。"
  echo "  トークン（この 1 回だけ表示します。設定に入れたら控えは消してください）:"
  echo "    $token"
  case "$client" in
    codex) echo "  codex mcp add synapstor --url $mcp_url --bearer-token-env-var SYNAPSTOR_TOKEN" ;;
    *) echo "  MCP の URL: $mcp_url（ヘッダ Authorization: Bearer <上のトークン>）。画面の「エージェントをつなぐ」の $client の手順も参考にしてください" ;;
  esac
}

detect_clients() {
  found=''
  have claude && found="$found claude-code"
  have gemini && found="$found gemini-cli"
  { have copilot || [ -d "$HOME/.copilot" ]; } && found="$found copilot-cli"
  [ -f "$HOME/.gemini/config/mcp_config.json" ] && found="$found antigravity"
  have codex && found="$found codex"
  printf '%s' "$found"
}

die() {
  echo "synapstor-hook: $*" >&2
  exit 1
}

cmd_connect() {
  url='' code='' clients='' host='' insecure=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --code) code=${2:-}; shift 2 ;;
      --client) clients=$(printf '%s' "${2:-}" | tr ',' ' '); shift 2 ;;
      --host) host=${2:-}; shift 2 ;;
      --insecure-http) insecure=1; shift ;;
      -*) die "知らないオプションです: $1" ;;
      *) url=$1; shift ;;
    esac
  done
  [ -n "$url" ] && [ -n "$code" ] || die '使いかた: sh synapstor-hook.sh connect https://kb.example.com --code XXXX-XXXX-XXXX [--client claude-code,codex] [--host name]'
  have git || die 'git が要ります。'
  have curl || die 'curl が要ります。'
  sha256_hex </dev/null >/dev/null || die 'sha256sum・shasum・openssl のどれかが要ります。'
  base=$(printf '%s' "$url" | sed -nE 's#^(https?://[][A-Za-z0-9.:_-]+)/?$#\1#p')
  [ -n "$base" ] || die "URL は https://ホスト名（パスなし）で書いてください: $url"
  case "$base" in
    https://*) ;;
    http://127.0.0.1* | http://localhost* | http://\[::1\]*) ;;
    *) [ "$insecure" = 1 ] || die 'http の URL ではトークンが暗号化されずに流れます。信頼できる閉じたネットワークの中なら --insecure-http を付けてください。' ;;
  esac
  case "$code" in *[!A-Za-z0-9-]*) die 'コードの形が違います。' ;; esac
  [ -n "$host" ] || host=$(hostname 2>/dev/null | cut -d. -f1 | tr 'A-Z' 'a-z')
  case "$host" in '' | *[!a-z0-9_-]*) die '端末名を決められませんでした。--host <name>（小文字英数と - _）で指定してください。' ;; esac
  [ -n "$clients" ] || clients=$(detect_clients)
  [ -n "$(printf '%s' "$clients" | tr -d ' ')" ] || die "この端末にエージェントのクライアントが見つかりませんでした。--client で指定して、同じコマンドをもう一度実行してください（コードはまだ使われていません）。使えるもの: $CLIENTS_ALL"
  list=''
  for c in $clients; do
    case " $CLIENTS_ALL " in *" $c "*) ;; *) die "--client「$c」は使えません（$CLIENTS_ALL）。" ;; esac
    list="$list${list:+,}\"$c\""
  done
  SH_PATH=$(command -v sh)
  case "$SH_PATH$SELF_PATH" in
    *[\"\'\`\$%!\;\&\|\<\>^]*) die "フックのコマンドに使えない文字を含むパスです: $SELF_PATH" ;;
  esac

  resp=$(curl -sS --max-time 15 -X POST -H 'content-type: application/json' -H 'accept: application/json' \
    --data-binary "{\"code\":\"$code\",\"host\":\"$host\",\"clients\":[$list]}" -w '\n%{http_code}' "$base/oauth/connect") ||
    die "$base につながりません。"
  status=$(printf '%s' "$resp" | tail -n 1)
  body=$(printf '%s' "$resp" | sed '$d' | tr -d '\n')
  case "$status" in
    201) ;;
    401) die 'コードが違うか、期限（10 分）が切れています。画面の「端末をつなぐ」でコードを出し直してください。' ;;
    *) die "トークンを受け取れませんでした（HTTP $status）。" ;;
  esac
  # 応答の形を確かめる（つなぎ先を名乗る別物が、別の URL やシェルに解釈される文字を設定へ紛れ込ませられないように）
  mcp_url=$(json_field mcp_url "$body")
  [ "$mcp_url" = "$base/mcp" ] || die "サーバーが $mcp_url を返しました。つなぎ先（$base）と違うため止めました。公開 URL でつないでください。"
  got_host=$(json_field host "$body")
  case "$got_host" in '' | *[!a-z0-9_-]*) die 'サーバーの応答が不正です（host）。' ;; esac

  mkdir -p "$SYN_HOME" && chmod 700 "$SYN_HOME"
  if [ "$0" != "$SELF_PATH" ]; then cp "$0" "$SELF_PATH" || die "$SELF_PATH に写せませんでした。"; fi
  chmod 700 "$SELF_PATH"
  # 接続先が変わったら前のトークンは捨てる
  old_url=$(conf_get mcp_url)
  tmp_conf="$CONF.tmp.$$"
  {
    echo "mcp_url=$mcp_url"
    if [ "$old_url" = "$mcp_url" ] && [ -f "$CONF" ]; then
      for c in $CLIENTS_ALL; do
        case " $clients " in *" $c "*) ;; *) t=$(conf_get "token_$c"); [ -n "$t" ] && echo "token_$c=$t" ;; esac
      done
      grep -E '^(allowed_path|allowed_repo)=' "$CONF" 2>/dev/null || true
    fi
  } >"$tmp_conf"

  echo "$mcp_url につなぎます（端末名: $got_host）"
  for obj in $(printf '%s' "$body" | grep -oE '\{[^{}]*"token":"[^"]*"[^{}]*\}' | tr -d ' '); do
    c=$(json_field client "$obj")
    t=$(json_field token "$obj")
    a=$(json_field actor "$obj")
    case " $clients " in *" $c "*) ;; *) rm -f "$tmp_conf"; die 'サーバーの応答が不正です（tokens）。' ;; esac
    printf '%s' "$t" | grep -Eq '^syn_[A-Za-z0-9_-]{16,200}$' || { rm -f "$tmp_conf"; die 'サーバーの応答が不正です（tokens）。'; }
    printf '%s' "$a" | grep -Eq '^agent:[a-z0-9][a-z0-9._-]{0,63}$' || { rm -f "$tmp_conf"; die 'サーバーの応答が不正です（tokens）。'; }
    configure_mcp "$c" "$mcp_url" "$t"
    if install_hooks "$c"; then
      echo "token_$c=$t" >>"$tmp_conf"
      rm -f "$SYN_HOME/hook-sh.disabled.$c"
    fi
  done
  mv "$tmp_conf" "$CONF" && chmod 600 "$CONF"
  echo
  echo "フックのトークンは $CONF に控えました。外すときは: sh $SELF_PATH remove"
  echo 'エージェントに「Synapstor の describe_schema を呼んで」と頼み、kind の一覧が返ればつながっています。'
}

cmd_remove() {
  for c in $CLIENTS_ALL; do
    file=$(hook_config_path "$c")
    [ -f "$file" ] || continue
    if [ "$c" = copilot-cli ]; then
      grep -q 'synapstor-hook.sh' "$file" && rm -f "$file" && echo "✓ $c のフックを外しました: $file"
      continue
    fi
    grep -q 'synapstor-hook.sh' "$file" || continue
    if edit_json unhooks "$c" "$file"; then echo "✓ $c のフックを外しました: $file"; else echo "$c: $file を書き換えられませんでした。synapstor-hook.sh の行を手で消してください。"; fi
  done
  rm -f "$CONF" "$SYN_HOME"/hook-sh.disabled.*
  echo 'トークンの控えを消しました。サーバーのトークンも取り消すなら、サーバーで synapstor token list / synapstor token revoke <id>。'
}

case "${1:-}" in
  hook)
    # フックは何も出さず、いつも 0 で終わる
    case "${2:-}:${3:-}:${4:-}" in
      start:--client:* | beat:--client:* | end:--client:*)
        case " $CLIENTS_ALL " in *" ${4:-} "*) run_hook "$2" "$4" >/dev/null 2>&1 ;; esac
        ;;
    esac
    exit 0
    ;;
  connect) shift; cmd_connect "$@" ;;
  remove) cmd_remove ;;
  *)
    echo '使いかた:'
    echo '  sh synapstor-hook.sh connect https://kb.example.com --code XXXX-XXXX-XXXX [--client claude-code,codex] [--host name] [--insecure-http]'
    echo '  sh ~/.synapstor/synapstor-hook.sh remove'
    exit 1
    ;;
esac
