<script setup lang="ts">
import type { ConnectCodeResponse } from '@synapstor/shared'
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { api } from '@/api'
import { type AuthMode, availableModes, CLIENTS, type ConnectContext, findClient, mcpUrlFor, tokenCommands } from '@/connect/clients'

/**
 * エージェントをつなぐ（/connect）。クライアントごとに、この serve へ MCP を登録する手順を出す。
 *
 * URL は推測で埋めない。OAuth が有効なら保護リソースのメタデータ（RFC 9728）の resource が
 * そのまま「クライアントに入れる URL」なので、それを使う。ホストのブラウザで 127.0.0.1 から開いていても、
 * claude.ai に入れるべきなのは公開 URL のほうだから。OAuth が無いとき（手元・閉じたネットワーク）は
 * いま開いている origin を使う（その場合は公開 URL と開いている URL が同じはず）。
 *
 * 選んだクライアントは ?client= に載せる。docs や仲間に「この手順」とリンクで渡せるように。
 */

const route = useRoute()
const router = useRouter()
const isMock = api().isMock

const mcpUrl = ref(mcpUrlFor(window.location.origin))
const oauthEnabled = ref(false)
const loaded = ref(false)
const error = ref<string | null>(null)

const ctx = computed<ConnectContext>(() => ({ mcpUrl: mcpUrl.value, oauthEnabled: oauthEnabled.value }))
const plainHttp = computed(() => mcpUrl.value.startsWith('http:'))

const client = computed(() => findClient(route.query.client) ?? CLIENTS[0]!)
const modes = computed(() => availableModes(client.value, ctx.value))
const chosenMode = ref<AuthMode | null>(null)
/** 選んだつなぎかたが今のクライアントで使えなければ、既定（availableModes の先頭）に落とす。 */
const mode = computed<AuthMode | null>(() =>
  chosenMode.value && modes.value.includes(chosenMode.value) ? chosenMode.value : (modes.value[0] ?? null),
)
const steps = computed(() => (mode.value ? client.value.steps(ctx.value, mode.value) : []))
const notes = computed(() => (mode.value ? client.value.notes(ctx.value, mode.value) : []))
const tokens = computed(() => tokenCommands(client.value.actor))

/**
 * 端末をつなぐ（synapstor connect）。トークンを画面に出さず、10 分で切れる 1 回限りのコードを出す。
 * 端末の CLI がコードをクライアントごとのトークンに換え、設定ファイルにだけ書く（server の /oauth/connect）。
 */
const deviceHost = ref('')
const deviceCode = ref<ConnectCodeResponse | null>(null)
const deviceBusy = ref(false)
const deviceError = ref<string | null>(null)

async function issueDeviceCode(): Promise<void> {
  deviceBusy.value = true
  deviceError.value = null
  try {
    deviceCode.value = await api().createConnectCode(deviceHost.value.trim() || undefined)
  } catch (e) {
    deviceError.value = e instanceof Error ? e.message : String(e)
  } finally {
    deviceBusy.value = false
  }
}

const deviceExpiry = computed(() => (deviceCode.value ? new Date(deviceCode.value.expires_at).toLocaleTimeString() : ''))

const MODE_LABELS: Record<AuthMode, string> = { oauth: 'OAuth（ブラウザで許可）', token: 'トークン' }

function selectClient(id: string): void {
  void router.replace({ query: { ...route.query, client: id } })
}

watch(client, () => {
  chosenMode.value = null
})

const copied = ref<string | null>(null)
let copiedTimer: ReturnType<typeof setTimeout> | undefined

async function copy(key: string, text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    copied.value = key
    clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => (copied.value = null), 2000)
  } catch {
    // http の閉じたネットワークではクリップボードの API が使えない（安全な文脈でないため）。選んでコピーしてもらう
    error.value = 'このブラウザではコピーできません。コードを選んでコピーしてください。'
  }
}

async function load(): Promise<void> {
  try {
    oauthEnabled.value = (await api().listOAuthGrants()).enabled
    if (oauthEnabled.value && !isMock) {
      const response = await fetch('/.well-known/oauth-protected-resource/mcp', { headers: { accept: 'application/json' } })
      if (response.ok) {
        const body = (await response.json()) as { resource?: unknown }
        if (typeof body.resource === 'string') mcpUrl.value = body.resource
      }
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    loaded.value = true
  }
}

onMounted(() => void load())
</script>

<template>
  <div class="connect">
    <div class="inner">
      <h1 class="title">エージェントをつなぐ</h1>
      <p class="note">
        Claude・Gemini・Copilot などのエージェントに、この Synapstor を MCP サーバーとして登録する手順です。
        下の例にはこのサーバーの URL が入っています。
        つないだ後に別のエージェントを足すときも、この画面から同じ手順で足せます（つないであるエージェントはそのまま使えます）。
        この画面は「状況」と「設定」からいつでも開けます。
      </p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>

      <section class="block" aria-labelledby="h-url">
        <h2 id="h-url" class="kicker">このサーバーの MCP の URL</h2>
        <div class="url-row">
          <code class="url tnum">{{ mcpUrl }}</code>
          <button type="button" class="btn btn-secondary" @click="copy('url', mcpUrl)">{{ copied === 'url' ? 'コピーしました' : 'コピーする' }}</button>
        </div>
        <dl v-if="loaded" class="facts">
          <dt>OAuth</dt>
          <dd v-if="oauthEnabled">有効。claude.ai や Gemini のカスタムコネクタなど、URL を入れてブラウザで許可するだけでつなげます。</dd>
          <dd v-else>
            無効（https の公開 URL <code>SYNAPSTOR_PUBLIC_URL</code> があるときだけ有効）。エージェントはトークンでつなぎます。
            claude.ai や Gemini のカスタムコネクタは使えません。
          </dd>
          <dt>トークン</dt>
          <dd>どのクライアントでも使えます。<code>Authorization: Bearer &lt;トークン&gt;</code> を付けて Streamable HTTP でつなぎます。</dd>
        </dl>
        <p v-if="plainHttp && !oauthEnabled" class="warn">
          http のままの URL です。トークンは暗号化されずに流れるので、信頼できるネットワークの中だけで使ってください。
        </p>
      </section>

      <section class="block guide" aria-labelledby="h-device">
        <div class="guide-head">
          <h2 id="h-device" class="guide-name">端末をつなぐ</h2>
          <span class="tag tag-neutral">Claude Code・Gemini CLI・Copilot CLI・Antigravity・Codex</span>
        </div>
        <p class="note">
          サーバーや PC ごとに Synapstor を入れる必要はありません。この 1 つにつなぎます。下でコードを出し、つなぐ端末のプロジェクトのディレクトリで表示されたコマンドを実行すると、
          その端末にあるエージェントの設定・フック・AGENTS.md が書かれます。作業はフックから自動で記録され、「状況」に端末・プロジェクトごとに出ます。
        </p>
        <div class="device-row">
          <label class="device-label" for="device-host">端末名（省略可）</label>
          <input id="device-host" v-model="deviceHost" class="input" type="text" maxlength="40" placeholder="省くと端末の hostname" autocomplete="off" autocapitalize="none" spellcheck="false" />
          <button type="button" class="btn btn-primary" :disabled="deviceBusy" @click="issueDeviceCode">{{ deviceCode ? 'コードを出し直す' : 'コードを出す' }}</button>
        </div>
        <p v-if="deviceError" class="error" role="alert">{{ deviceError }}</p>
        <template v-if="deviceCode">
          <p class="note">
            1 回限り、<span class="tnum">{{ deviceExpiry }}</span> まで有効です<template v-if="deviceCode.host">（端末名: {{ deviceCode.host }}）</template>。
          </p>
          <div class="code-wrap">
            <pre class="code code-wrapped"><code>{{ deviceCode.command }}</code></pre>
            <button type="button" class="btn btn-ghost copy" @click="copy('device', deviceCode.command)">{{ copied === 'device' ? 'コピーしました' : 'コピー' }}</button>
          </div>
          <template v-if="deviceCode.script_command">
            <p class="note">
              <code>synapstor</code> コマンドを入れない端末では、代わりにこちら（sh・git・curl だけで動く軽量フック。Linux・macOS・WSL）。
              同じコードなので、どちらか一方だけを実行します。
            </p>
            <div class="code-wrap">
              <pre class="code code-wrapped"><code>{{ deviceCode.script_command }}</code></pre>
              <button type="button" class="btn btn-ghost copy" @click="copy('device-script', deviceCode.script_command)">{{ copied === 'device-script' ? 'コピーしました' : 'コピー' }}</button>
            </div>
            <p v-if="deviceCode.script_sha256" class="note hash">
              落としたファイルの sha256（<code>sha256sum synapstor-hook.sh</code> で照らせます）: <code class="tnum">{{ deviceCode.script_sha256 }}</code>
            </p>
          </template>
        </template>
        <ul class="notes">
          <li>
            上のコマンドには <code>synapstor</code> コマンドが要ります（1 台につき 1 回。docs/guide/agents.md の「端末をつなぐ」）。入れない端末は軽量フックのコマンドで、
            MCP の接続とフック（作業の記録・作業コピーの様子）を登録できます（AGENTS.md は置きません）。外すときは <code>sh ~/.synapstor/synapstor-hook.sh remove</code>。
          </li>
          <li>見つかったクライアントごとに別のトークンが発行されます。対象を決めるなら <code>--client claude-code</code> のように足します。</li>
          <li>
            あとからエージェントを足すとき（Copilot CLI をつないだ後に Claude Code を入れた、など）は、コードを出し直して
            <code>--client claude-code</code> のように足すものだけを選んで実行します。ほかのエージェントの接続には触れません。
          </li>
          <li>AGENTS.md を置きたくないディレクトリでは <code>--no-agents-md</code>、フックが要らなければ <code>--no-hooks</code> を付けます。</li>
          <li>Codex はフックを信頼してから動かします。<code>codex</code> を起動して <code>/hooks</code> で synapstor を信頼してください。</li>
        </ul>
      </section>

      <section class="block" aria-labelledby="h-client">
        <h2 id="h-client" class="kicker">クライアント</h2>
        <div class="clients" role="tablist" aria-label="クライアント">
          <button
            v-for="item in CLIENTS"
            :key="item.id"
            type="button"
            role="tab"
            class="client-opt"
            :class="{ on: item.id === client.id }"
            :aria-selected="item.id === client.id"
            @click="selectClient(item.id)"
          >
            {{ item.name }}
          </button>
        </div>
      </section>

      <section class="block guide" role="tabpanel" :aria-label="client.name">
        <div class="guide-head">
          <h2 class="guide-name">{{ client.name }}</h2>
          <span class="tag" :class="client.verified ? 'tag-neutral' : 'tag-outline'">{{ client.verified ? '動作を確認済み' : '未検証（公式文書による）' }}</span>
          <a class="docs" :href="client.docsUrl" target="_blank" rel="noopener noreferrer">公式の文書</a>
        </div>

        <p v-if="modes.length === 0" class="warn">
          このクライアントは OAuth でしかつなげませんが、このサーバーでは OAuth が無効です。https の公開 URL を設定してください（docs/guide/claude-connector.md）。
        </p>

        <div v-if="modes.length > 1" class="seg" role="radiogroup" aria-label="つなぎかた">
          <button
            v-for="item in modes"
            :key="item"
            type="button"
            role="radio"
            class="seg-opt"
            :class="{ on: item === mode }"
            :aria-checked="item === mode"
            @click="chosenMode = item"
          >
            {{ MODE_LABELS[item] }}
          </button>
        </div>
        <p v-else-if="mode" class="note">つなぎかた: {{ MODE_LABELS[mode] }}</p>
        <p v-if="mode === 'oauth' && client.oauth === 'redirect-host'" class="warn">
          OAuth を使うには、Synapstor の <code>SYNAPSTOR_OAUTH_REDIRECT_HOSTS</code> に <code>{{ client.redirectHost }}</code> を足す必要があります（下の注意）。
        </p>

        <ol class="steps">
          <li v-if="mode === 'token'" class="step">
            <p class="step-title">ホストでこのクライアント用のトークンを発行する</p>
            <p class="note">
              トークンは 1 回だけ表示されます。クライアントごとに分けると、どのエージェントが書いたかが版とダッシュボードに残ります。
              下の例の <code>syn_xxxxxxxx</code> を発行したトークンに置き換えてください。
            </p>
            <div class="code-wrap">
              <pre class="code"><code>{{ tokens.docker }}</code></pre>
              <button type="button" class="btn btn-ghost copy" @click="copy('token-docker', tokens.docker)">{{ copied === 'token-docker' ? 'コピーしました' : 'コピー' }}</button>
            </div>
            <p class="note">Docker を使わずに動かしているときは <code>{{ tokens.native }}</code></p>
          </li>
          <li v-for="(step, index) in steps" :key="`${client.id}-${mode}-${index}`" class="step">
            <p class="step-title">{{ step.title }}</p>
            <p v-if="step.note" class="note">{{ step.note }}</p>
            <div v-if="step.code" class="code-wrap">
              <pre class="code"><code>{{ step.code.text }}</code></pre>
              <button type="button" class="btn btn-ghost copy" @click="copy(`step-${index}`, step.code.text)">{{ copied === `step-${index}` ? 'コピーしました' : 'コピー' }}</button>
            </div>
          </li>
        </ol>

        <ul v-if="notes.length > 0" class="notes">
          <li v-for="(item, index) in notes" :key="index">{{ item }}</li>
        </ul>
      </section>

      <section class="block" aria-labelledby="h-after">
        <h2 id="h-after" class="kicker">つないだあと</h2>
        <ul class="notes">
          <li>エージェントに「Synapstor の describe_schema を呼んで」と頼み、kind の一覧が返ればつながっています。</li>
          <li>作業を始めたエージェントは「状況」に出ます。OAuth の接続は「設定」の「接続中のアプリ」から取り消せます。</li>
          <li>トークンが漏れたら、ホストで <code>synapstor token revoke &lt;id&gt;</code> を実行して発行し直します。</li>
          <li>エージェントに守らせる約束（AGENTS.md）の配りかたと、stdio（<code>synapstor mcp</code>）でのつなぎかたは docs/guide/agents.md にあります。</li>
        </ul>
      </section>

      <section class="block" aria-labelledby="h-trouble">
        <h2 id="h-trouble" class="kicker">つながらないとき</h2>
        <ul class="notes">
          <li>エージェントを動かす端末で <code>synapstor doctor</code> を実行すると、どこで止まっているか（serve・プロキシ・証明書・Host・トークン）を示します。トークンは送りません。</li>
          <li>会社などのプロキシの内側では、<code>NO_PROXY=localhost,127.0.0.1,::1</code> を足してからエージェントを起動し直してください。手元の serve なら stdio（<code>synapstor mcp</code>）でつなぐと、クライアントのプロキシ設定に左右されません。</li>
          <li>URL は <code>localhost</code> ではなく <code>127.0.0.1</code> を使います（<code>::1</code> に解決するクライアントがあるため）。症状ごとの直しかたは docs/guide/getting-started.md の「つながらないとき」にあります。</li>
        </ul>
      </section>
    </div>
  </div>
</template>

<style scoped>
.connect {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.inner {
  max-width: var(--size-page);
  margin: 0 auto;
  padding: var(--space-4) var(--space-4) var(--space-10);
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
}
.title {
  margin: 0;
  font-size: var(--text-md);
  font-weight: var(--weight-ui-strong);
}
.block {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  min-width: 0;
}
.note {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--color-ink-2);
}
.error,
.warn {
  margin: 0;
  color: var(--color-rubric);
  font-size: var(--text-sm);
}
code {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  overflow-wrap: anywhere;
}

.device-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}
.device-label {
  flex: 0 0 100%;
  font-size: var(--text-sm);
  color: var(--color-ink-2);
}
.device-row .input {
  flex: 1 1 12rem;
  min-width: 0;
}

.url-row {
  display: flex;
  gap: var(--space-2);
  align-items: center;
  flex-wrap: wrap;
}
.url {
  flex: 1 1 16rem;
  min-width: 0;
  padding: var(--space-2) var(--space-3);
  font-size: var(--text-sm);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-md);
  background: var(--color-desk-2);
}
.facts {
  margin: 0;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: var(--space-1) var(--space-3);
  font-size: var(--text-sm);
}
.facts dt {
  color: var(--color-muted);
}
.facts dd {
  margin: 0;
}

/* 9 つあるので .seg（1 行に収める前提）ではなく折り返すチップにする。選択中は .seg と同じ金の枠と文字 */
.clients {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.client-opt {
  min-height: var(--size-tap);
  padding: var(--space-1) var(--space-3);
  font-family: var(--font-ui);
  font-size: var(--text-sm);
  font-weight: var(--weight-ui-label);
  color: var(--color-ink-2);
  background: transparent;
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-md);
  cursor: pointer;
}
.client-opt:not(.on):hover {
  color: var(--color-ink);
  background: color-mix(in srgb, var(--color-ink) 5%, transparent);
}
.client-opt.on {
  color: var(--color-accent-d);
  border-color: var(--color-accent);
  background: var(--color-accent-l);
}

.guide {
  padding: var(--space-4);
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-md);
  background: var(--color-desk-2);
}
.guide-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-2) var(--space-3);
}
.guide-name {
  margin: 0;
  font-size: var(--text-md);
  font-weight: var(--weight-ui-strong);
}
.docs {
  font-size: var(--text-sm);
  margin-left: auto;
}
.seg {
  align-self: flex-start;
  min-width: 0;
}

.steps {
  margin: 0;
  padding-left: var(--space-6);
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
.step {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  min-width: 0;
}
.step::marker {
  font-weight: var(--weight-ui-strong);
  color: var(--color-muted);
}
.step-title {
  margin: 0;
  font-size: var(--text-sm);
  font-weight: var(--weight-ui-label);
}
.hash code {
  overflow-wrap: anywhere;
}
.code-wrap {
  position: relative;
  min-width: 0;
}
.code {
  margin: 0;
  padding: var(--space-3);
  padding-right: calc(var(--size-tap) + var(--space-6));
  overflow-x: auto;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: 1.6;
  background: var(--color-desk);
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-md);
}
.code code {
  overflow-wrap: normal;
}
/* 1 行のコマンドは横に流すとコピーのボタンに隠れるので、スマホでは折り返して全体を見せる */
.code-wrapped code {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.copy {
  position: absolute;
  top: var(--space-1);
  right: var(--space-1);
}
.notes {
  margin: 0;
  padding-left: var(--space-6);
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  font-size: var(--text-sm);
  color: var(--color-ink-2);
}
</style>
