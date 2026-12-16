import { SCOPE_WRITE, isLoopbackRedirect, type AuthorizeRequest } from './service.js'

/**
 * =============================================================================
 * OAuth の画面（サーバーで組み立てる HTML）
 * =============================================================================
 * Web の SPA に載せず、ここで素の HTML を返す。同意画面は外のアプリ（claude.ai）から開かれる入口で、
 * SPA の JS を読み込むと、画面の中の任意のスクリプトが「許可する」を押せる面が増えるため。
 * スクリプトは 1 行も置かない（CSP の script-src 'self' のままで動く）。見た目は packages/web の
 * tokens.css の値を写したもの（紙と机、金は主操作だけ、朱は拒否と警告）。
 */

const STYLE = `
:root{--paper:oklch(98.6% .005 85);--desk:oklch(95% .004 80);--desk2:oklch(92.6% .005 78);--ink:oklch(24% .012 60);--ink2:oklch(38% .012 65);--muted:oklch(52% .01 70);--rule:oklch(86% .006 78);--accent:oklch(62% .095 72);--accent-d:oklch(47% .098 68);--accent-l:oklch(95.5% .028 82);--rubric:oklch(45% .13 25);--rubric-l:oklch(95% .02 25)}
*{box-sizing:border-box}
body{margin:0;background:var(--desk);color:var(--ink);font:16px/1.7 "Hiragino Mincho ProN","Yu Mincho",serif;padding:16px}
main{max-width:34rem;margin:8vh auto;background:var(--paper);border:1px solid var(--rule);border-radius:6px;padding:28px 24px}
h1{font-size:1.4rem;line-height:1.4;margin:0 0 16px}
p{margin:0 0 12px}
dl{margin:16px 0;display:grid;grid-template-columns:auto 1fr;gap:6px 16px}
dt{color:var(--muted);font:14px/1.7 system-ui,sans-serif}
dd{margin:0;overflow-wrap:anywhere}
code,.host{font-family:ui-monospace,Menlo,monospace;font-size:.92em;background:var(--desk2);padding:1px 6px;border-radius:3px}
.host{font-size:1.05em;font-weight:600}
.note{font:14px/1.7 system-ui,sans-serif;color:var(--ink2)}
.warn{background:var(--rubric-l);color:var(--rubric);border-left:3px solid var(--rubric);padding:10px 12px;margin:16px 0;font:14px/1.7 system-ui,sans-serif}
.self{color:var(--muted);font-size:.85em}
label{display:block;font:14px/1.7 system-ui,sans-serif;margin:12px 0 4px}
.name{display:flex;align-items:center;border:1px solid var(--muted);border-radius:4px;background:#fff;font-family:ui-monospace,Menlo,monospace}
.name span{padding:6px 0 6px 10px;color:var(--muted)}
.name input{flex:1;border:0;padding:6px 10px 6px 0;font:inherit;background:transparent;min-width:0}
.check{display:flex;gap:8px;align-items:flex-start}
.actions{display:flex;gap:12px;margin:24px 0 16px;flex-wrap:wrap}
button{font:15px/1 system-ui,sans-serif;padding:12px 20px;border-radius:4px;cursor:pointer;border:1px solid var(--rule)}
.allow{background:var(--accent-d);color:#fff;border-color:var(--accent-d)}
.deny{background:var(--paper);color:var(--rubric);border-color:var(--rubric)}
:focus-visible{outline:2px solid var(--accent-d);outline-offset:2px}
`

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!)
}

/** 素の HTML の画面の枠。/download（download.ts）も同じ見た目で使う。 */
export function layout(title: string, body: string, extraHead = ''): string {
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="same-origin">${extraHead}<title>${escapeHtml(title)} — Synapstor</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`
}

export function errorPage(message: string, back?: string): string {
  const link = back ? `<p><a href="${escapeHtml(back)}">確認画面に戻る</a></p>` : '<p class="note">アプリの設定からコネクタを追加し直してください。</p>'
  return layout('接続できません', `<h1>接続できません</h1><p>${escapeHtml(message)}</p>${link}`)
}

/**
 * 自分の origin から別 URL へ移る中継ページ。
 * - `/oauth/authorize` → `/oauth/consent`: SameSite=Strict の Cookie を付けて同意画面を開くため
 * - `POST /oauth/consent` → クライアントの `redirect_uri`: フォーム POST からの 302 だと、Chrome が
 *   リダイレクトチェーン全体（例: oauth-redirect.googleusercontent.com → gemini.google.com の 2 ホップ目）に
 *   CSP の form-action を適用してブロックしてしまうため。フォーム送信は 'self' への 200 で完結させ、
 *   通常のトップレベル遷移としてクライアントへ戻す。
 */
export function interstitialPage(nextUrl: string, heading = '確認画面へ移動しています'): string {
  const href = escapeHtml(nextUrl)
  return layout(
    heading,
    `<h1>${escapeHtml(heading)}</h1><p><a href="${href}">自動で切り替わらないときはこちら</a></p>`,
    `<meta http-equiv="refresh" content="0;url=${href}">`,
  )
}

/**
 * 同意画面を開いたが、人のセッションが無いとき。パスキーがあれば、この場でパスキーでログインできる
 * （SYNAPSTOR_EXPOSE=connector で Web 画面を外に出していなくても同意できるように、Web の SPA ではなく
 * この画面と /oauth/passkey-login.js だけで完結させる）。パスキーがまだ無いなら、そう明示して初期設定の手順を示す。
 */
export function loginRequiredPage(consentPath: string, options: { passkeys: number } = { passkeys: 0 }): string {
  const back = escapeHtml(consentPath)
  if (options.passkeys === 0) {
    return layout(
      'パスキーが登録されていません',
      `<h1>パスキーが登録されていません</h1>
<p>アプリの接続を許可できるのは、この Synapstor の持ち主だけです。持ち主の確認にはパスキーを使いますが、<strong>まだ 1 つも登録されていない</strong>ため、ここではログインできません。</p>
<ol class="note">
<li>Synapstor を動かしているホストで <code>docker compose exec synapstor synapstor login-url</code>（コンテナでなければ <code>synapstor login-url</code>）を実行します。</li>
<li>表示された URL をこのブラウザで開き、「パスキーを登録」を済ませます（URL は 1 回限り、10 分で切れます）。</li>
<li>登録できたら、<a href="${back}">この確認画面</a>を開き直してください（15 分以内）。</li>
</ol>
<p class="note">心当たりのない接続であれば、このページを閉じてください。何も許可されません。</p>`,
    )
  }
  return layout(
    'ログインしてください',
    `<h1>ログインしてください</h1>
<p>アプリの接続を許可できるのは、この Synapstor の持ち主だけです。このブラウザでまだログインしていません。</p>
<div class="actions"><button class="allow" type="button" id="passkey-login" data-next="${back}">パスキーでログイン</button></div>
<p class="warn" id="passkey-error" role="alert" hidden></p>
<p class="note">ログインできると、この確認画面に戻ります。パスキーを無くしたときは、ホストで <code>synapstor login-url</code> を実行して出した URL から新しいパスキーを登録してください。</p>
<p class="note">心当たりのない接続であれば、このページを閉じてください。何も許可されません。</p>`,
    '<script src="/oauth/passkey-login.js" defer></script>',
  )
}

/**
 * 外から Web・/api・ログインを開こうとして閉じていたとき（decisions §14）。
 * 何が閉じているのかと、持ち主がホストでする手順だけを書く。パスキーの有無は「初期設定がまだ」と分かる程度に出す
 * （同意画面でも同じことが分かるので、隠しても守れるものが無い）。
 */
export function exposureDeniedPage(reason: 'no-passkey' | 'connector-only'): string {
  const body =
    reason === 'connector-only'
      ? `<h1>Web 画面は外に公開していません</h1>
<p>この Synapstor は、外からはコネクタ（<code>/mcp</code>）と接続の確認画面だけを受け付ける設定です（<code>SYNAPSTOR_EXPOSE=connector</code>）。</p>
<p class="note">Web 画面は Synapstor を動かしているホストから開いてください。外から使いたいときは、ホストの <code>.env</code> で <code>SYNAPSTOR_EXPOSE=all</code> にし、パスキーを登録してください。</p>`
      : `<h1>まだ外からは開けません</h1>
<p>この Synapstor にはパスキーがまだ登録されていないため、外からの Web 画面とログインを閉じています。</p>
<ol class="note">
<li>Synapstor を動かしているホストで <code>docker compose exec synapstor synapstor login-url</code> を実行します（コンテナでなければ <code>synapstor login-url</code>）。</li>
<li>表示された URL をスマホや PC のブラウザで開くと、最初のパスキーの登録画面になります（URL は 1 回限り、10 分で切れます）。</li>
<li>登録が済むと、外からはパスキーでログインできるようになります。</li>
</ol>`
  return layout('開けません', body)
}

/**
 * 同意画面のログイン（loginRequiredPage）で使う、パスキーでログインするだけのスクリプト。
 * Web の SPA を読み込ませないのは、EXPOSE=connector では SPA を外に出していないのと、同意画面の周りに
 * 置くスクリプトを最小にしたいため。base64url の変換も手で書く（parseRequestOptionsFromJSON は
 * 古い Safari に無い）。CSP（script-src 'self'）の内側で動かすため、インラインには書かずにファイルで配る。
 */
export const PASSKEY_LOGIN_SCRIPT = `'use strict';
(function () {
  var button = document.getElementById('passkey-login');
  var error = document.getElementById('passkey-error');
  if (!button) return;
  function b64urlToBuf(value) {
    var s = value.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    var bin = atob(s);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out.buffer;
  }
  function bufToB64url(buf) {
    var bytes = new Uint8Array(buf);
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  }
  function show(message) {
    error.textContent = message;
    error.hidden = false;
  }
  function readJson(res) {
    return res.json().then(function (data) {
      if (!res.ok) throw new Error((data && data.error && data.error.message) || 'HTTP ' + res.status);
      return data;
    }, function () {
      throw new Error('HTTP ' + res.status);
    });
  }
  if (!window.PublicKeyCredential || !navigator.credentials) {
    button.disabled = true;
    show('このブラウザはパスキーに対応していません。Safari・Chrome の新しい版で開いてください。');
    return;
  }
  // チャレンジは押す前に取っておく。iOS の Safari は、押してから通信を挟むと「利用者の操作から
  // 呼ばれていない」として navigator.credentials.get を拒むことがあるため
  var options = null;
  function prefetch() {
    options = null;
    return fetch('/api/auth/passkeys/login/options', { method: 'POST', credentials: 'same-origin', headers: { accept: 'application/json' } })
      .then(readJson)
      .then(function (data) {
        options = { data: data, at: Date.now() };
      })
      .catch(function (e) {
        show('ログインの準備ができませんでした: ' + e.message);
      });
  }
  prefetch();
  button.addEventListener('click', function () {
    if (!options || Date.now() - options.at > 4 * 60 * 1000) {
      show('準備し直しています。もう一度押してください。');
      prefetch();
      return;
    }
    var o = options.data;
    options = null;
    button.disabled = true;
    error.hidden = true;
    navigator.credentials
      .get({
        publicKey: {
          challenge: b64urlToBuf(o.challenge),
          rpId: o.rpId,
          timeout: o.timeout,
          userVerification: o.userVerification,
          allowCredentials: (o.allowCredentials || []).map(function (c) {
            return { id: b64urlToBuf(c.id), type: c.type, transports: c.transports };
          }),
        },
      })
      .then(function (cred) {
        var r = cred.response;
        var body = {
          id: cred.id,
          rawId: bufToB64url(cred.rawId),
          type: cred.type,
          response: {
            clientDataJSON: bufToB64url(r.clientDataJSON),
            authenticatorData: bufToB64url(r.authenticatorData),
            signature: bufToB64url(r.signature),
            userHandle: r.userHandle ? bufToB64url(r.userHandle) : undefined,
          },
          clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
          authenticatorAttachment: cred.authenticatorAttachment || undefined,
        };
        return fetch('/api/auth/passkeys/login/verify', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(body),
        }).then(readJson);
      })
      .then(function () {
        location.replace(button.getAttribute('data-next') || '/');
      })
      .catch(function (e) {
        button.disabled = false;
        var name = e && e.name;
        if (name === 'NotAllowedError' || name === 'AbortError') show('パスキーでのログインを取りやめました。もう一度押してください。');
        else show('ログインできませんでした: ' + (e && e.message ? e.message : String(e)));
        prefetch();
      });
  });
})();
`

export function consentPage(input: {
  request: AuthorizeRequest
  requestId: string
  csrf: string
  approver: string
  defaultAgentName: string
  registeredAgo: string
}): string {
  const { request } = input
  const redirect = new URL(request.redirectUri)
  const loopback = isLoopbackRedirect(redirect)
  const wantsWrite = request.scopes.includes(SCOPE_WRITE)
  const clientName = request.client.client_name ?? '（名前なし）'
  return layout(
    'アプリの接続を許可しますか',
    `<h1>アプリの接続を許可しますか</h1>
<div class="warn">今あなた自身が接続元のアプリ（Claude・Gemini など）で「接続」を押した場合だけ承認してください。身に覚えがなければ「拒否する」を押してください。</div>
<dl>
<dt>アプリ</dt><dd>${escapeHtml(clientName)} <span class="self">（自己申告の名前）</span></dd>
<dt>戻り先</dt><dd><span class="host">${escapeHtml(redirect.host)}</span></dd>
<dt>登録</dt><dd>${escapeHtml(input.registeredAgo)}に登録</dd>
<dt>権限</dt><dd>${wantsWrite ? 'ナレッジの読み取りと書き込み（変更提案・メモ・状況の報告）' : 'ナレッジの読み取りだけ'}</dd>
<dt>承認する人</dt><dd>${escapeHtml(input.approver)}</dd>
</dl>
${
  loopback
    ? '<div class="warn">戻り先がこの端末の中（ループバック）です。Claude Code などを今まさに起動して接続しているのでなければ、拒否してください。同じ端末の別のプログラムがなりすましている可能性があります。</div>'
    : ''
}
<form method="post" action="/oauth/consent">
<input type="hidden" name="request_id" value="${escapeHtml(input.requestId)}">
<input type="hidden" name="csrf_token" value="${escapeHtml(input.csrf)}">
<label for="agent_name">このアプリが書いた変更に付く名前</label>
<div class="name"><span>agent:</span><input id="agent_name" name="agent_name" value="${escapeHtml(input.defaultAgentName)}" required maxlength="64" pattern="[a-z0-9][a-z0-9._\\-]{0,63}" autocomplete="off" spellcheck="false"></div>
<p class="note">小文字英数と . _ - 。同じ名前の接続はまとめて表示されます。</p>
${
  wantsWrite
    ? '<label class="check"><input type="checkbox" name="read_only" value="1"> 読み取りのみ（書き込みのツールを渡さない）</label>'
    : '<input type="hidden" name="read_only" value="1">'
}
<div class="actions">
<button class="allow" type="submit" name="decision" value="approve">許可する</button>
<button class="deny" type="submit" name="decision" value="deny">拒否する</button>
</div>
</form>
<p class="note">許可した接続は、Synapstor の「設定 › 接続中のアプリ」からいつでも取り消せます。</p>`,
  )
}

/** 「12 秒前」「3 分前」のような相対時間。 */
export function relativeAgo(fromIso: string, now: Date): string {
  const seconds = Math.max(0, Math.round((now.getTime() - Date.parse(fromIso)) / 1000))
  if (seconds < 60) return `${seconds} 秒前`
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分前`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 時間前`
  return `${Math.floor(seconds / 86400)} 日前`
}
