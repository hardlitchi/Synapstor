<script setup lang="ts">
import type { Actor, IssueTicketRequest, LoginHandoffKind, LoginTicketResponse } from '@synapstor/shared'
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'

import { useLoginHandoff } from '@/composables/useLoginHandoff'
import { useAuthStore } from '@/stores/auth'

/**
 * PC の画面に QR コードを出し、スマホのカメラで読んでもらってスマホ側でログイン（とパスキーの登録）を続ける。
 * チーム利用（decisions §30）では、オーナーがメンバー管理から他メンバー宛ての招待・復旧 URL を出すときにも使う。
 *
 * 渡すのは serve の 1 回限り・10 分のログイン URL。外から開くと enroll のセッションになり、パスキーを登録すると
 * ふつうのセッションに上がる（decisions §14）。QR は URL そのものなので、読めた人なら誰でも使える。
 * だから「人に見せない・画面を撮らない」を必ず書き、閉じたら画面から消す。
 *
 * kind が login（閉じたネットワークの http）のときは、スマホでパスキーを使えない（ブラウザが安全な文脈でしか
 * WebAuthn を許さない）ので、文言でパスキーを約束せず「スマホでログイン」とだけ言う。
 */

const props = defineProps<{
  kind: LoginHandoffKind
  /** settings: ログイン済みの「設定」から。enroll: 最初のパスキーの登録画面から。 */
  context: 'settings' | 'enroll'
  /** オーナーが別メンバーの招待・復旧 URL を出すときに指定する。 */
  targetActor?: Actor | null
  targetDisplayName?: string | null
  recover?: boolean
  /** メンバー登録と同時に発行されたチケットがあれば、初回表示で再発行せずそのまま使う。 */
  initialTicket?: LoginTicketResponse | null
}>()
const emit = defineEmits<{ close: [] }>()

const auth = useAuthStore()
const handoff = useLoginHandoff()
const copied = ref(false)
const urlInput = ref<HTMLInputElement | null>(null)
const dialog = ref<HTMLElement | null>(null)

const isMemberInvite = computed(() => Boolean(props.targetActor && props.targetActor !== auth.me?.actor))
const targetLabel = computed(() => props.targetDisplayName || props.targetActor || '')

const title = computed(() => {
  if (isMemberInvite.value) {
    return props.recover ? `${targetLabel.value} の復旧用 URL` : `${targetLabel.value} を招待する`
  }
  if (props.kind === 'login') return 'スマホでログイン'
  return props.context === 'enroll' ? 'スマホでパスキーを登録' : 'スマホでパスキーを追加'
})

function ticketRequest(): IssueTicketRequest | undefined {
  if (!props.targetActor) return undefined
  return { actor: props.targetActor, ...(props.recover ? { recover: true } : {}) }
}

/** localhost などを指す URL は、スマホからは開けない（スマホ自身を指してしまう）。そのときのホスト名。 */
const loopbackHost = computed(() => {
  const url = handoff.ticket.value?.login_url
  if (!url) return null
  const parsed = new URL(url)
  return ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) ? parsed.host : null
})

async function copy(): Promise<void> {
  const url = handoff.ticket.value?.login_url
  if (!url) return
  try {
    await navigator.clipboard.writeText(url)
    copied.value = true
  } catch {
    // http の閉じたネットワークでは Clipboard API が無い。選択状態にして、手でコピーしてもらう
    urlInput.value?.select()
    copied.value = false
  }
}

async function reissue(): Promise<void> {
  copied.value = false
  await handoff.issue(ticketRequest())
}

function close(): void {
  handoff.clear()
  emit('close')
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') close()
}

onMounted(async () => {
  window.addEventListener('keydown', onKeydown)
  await nextTick()
  dialog.value?.focus()
  if (props.initialTicket) await handoff.setTicket(props.initialTicket)
  else await handoff.issue(ticketRequest())
})
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>

<template>
  <div class="dialog-backdrop" @click.self="close">
    <div
      ref="dialog"
      class="dialog handoff"
      role="dialog"
      aria-modal="true"
      aria-labelledby="handoff-title"
      tabindex="-1"
      :data-login-url="handoff.ticket.value?.login_url ?? ''"
    >
      <h2 id="handoff-title" class="dialog-title">{{ title }}</h2>

      <ol v-if="isMemberInvite" class="steps dialog-body">
        <li>下の URL または QR コードを、本人（{{ targetLabel }}）だけに安全な経路で渡してください。</li>
        <template v-if="kind === 'passkey'">
          <li>本人がリンクを開き、自分の端末の生体認証や画面ロックでパスキーを登録します。</li>
          <li>登録が終わると、この設定画面の「パスキー」件数が 1 以上になり利用できるようになります。</li>
        </template>
        <template v-else>
          <li>本人がリンクを開くとログインした状態になります（http の閉じたネットワークではパスキーは使えません）。</li>
        </template>
      </ol>
      <ol v-else class="steps dialog-body">
        <li>スマホのカメラでこの QR コードを読み取り、表示されたリンクを開きます。</li>
        <template v-if="kind === 'passkey'">
          <li>スマホの指紋・顔・画面ロックで、スマホにパスキーを登録します。</li>
          <li>
            登録が済むと、スマホからそのまま使えます。<template v-if="context === 'settings'">この画面のパスキーの一覧にも出ます。</template
            ><template v-else>この画面は閉じてかまいません。</template>
          </li>
        </template>
        <template v-else>
          <li>スマホのブラウザがログインした状態になります。</li>
          <li>http の閉じたネットワークでは、パスキーは使えません。ログインが切れたら、もう一度ここから出してください。</li>
        </template>
      </ol>

      <div class="qr-area">
        <div class="qr" :class="{ dim: handoff.expired.value }">
          <img v-if="handoff.qrSrc.value" :src="handoff.qrSrc.value" alt="ログイン URL の QR コード" width="240" height="240" />
          <span v-else class="qr-placeholder">{{ handoff.busy.value ? '用意しています…' : '' }}</span>
          <span v-if="handoff.expired.value" class="qr-expired">期限切れ</span>
        </div>
        <p v-if="handoff.ticket.value" class="remaining tnum" aria-live="polite">
          <template v-if="handoff.expired.value">期限が切れました。「新しく発行」を押してください。</template>
          <template v-else>残り {{ handoff.remainingLabel.value }}・1 回だけ使えます</template>
        </p>
      </div>

      <p v-if="handoff.error.value" class="error" role="alert">{{ handoff.error.value }}</p>

      <div v-if="handoff.ticket.value" class="url-row">
        <label class="sr-only" for="handoff-url">ログイン URL</label>
        <input id="handoff-url" ref="urlInput" class="input url" type="text" readonly :value="handoff.ticket.value.login_url" @focus="urlInput?.select()" />
        <button type="button" class="btn btn-secondary" :disabled="handoff.expired.value" @click="copy">{{ copied ? 'コピーしました' : 'コピー' }}</button>
      </div>

      <p v-if="loopbackHost" class="note">
        この URL はこの端末自身（{{ loopbackHost }}）を指しているため、スマホからは開けません。スマホから届く公開 URL（<code>SYNAPSTOR_PUBLIC_URL</code>）を設定してください。
      </p>

      <p class="warn">
        <template v-if="isMemberInvite">
          この QR コードと URL を開いた人は、{{ targetLabel }}（{{ targetActor }}）としてログインを始められます。公開チャットなどに貼らず、本人だけに渡してください。
        </template>
        <template v-else>
          この QR コードと URL を読み取った人は、あなたとしてログインを始められます。人に見せたり、画面を撮って残したり、チャットに貼ったりしないでください。
        </template>
      </p>

      <div class="dialog-actions">
        <button type="button" class="btn btn-ghost" :disabled="handoff.busy.value" @click="reissue">新しく発行</button>
        <button type="button" class="btn btn-primary" @click="close">閉じる</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.handoff {
  width: min(var(--size-dialog-sm), 100%);
  max-height: calc(100dvh - 2 * var(--space-4));
  overflow-y: auto;
  font-family: var(--font-ui);
  color: var(--color-ink);
}
.handoff:focus {
  outline: none;
}

.steps {
  margin: 0;
  padding-left: var(--space-6);
}

.qr-area {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-2);
}
/* QR は白地に黒でないとカメラが読めない。机の色に合わせず、画像の台紙（--color-media-mat）に載せる */
.qr {
  position: relative;
  width: min(var(--size-menu), 100%);
  aspect-ratio: 1;
  display: grid;
  place-items: center;
  background: var(--color-media-mat);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-md);
}
.qr img {
  width: 100%;
  height: 100%;
  display: block;
}
.qr.dim img {
  opacity: 0.12;
}
.qr-placeholder {
  color: var(--color-muted);
  font-size: var(--text-xs);
}
.qr-expired {
  position: absolute;
  font-weight: var(--weight-ui-strong);
  color: var(--color-rubric);
}
.remaining {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-ink-2);
}

.url-row {
  display: flex;
  gap: var(--space-2);
  align-items: center;
}
.url {
  flex: 1 1 auto;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}

.note,
.warn,
.error {
  margin: 0;
  font-size: var(--text-xs);
  line-height: var(--leading-ui);
}
.note {
  color: var(--color-ink-2);
}
.note code {
  font-family: var(--font-mono);
}
/* 漏らすと乗っ取りの入口になる、という注意なので朱 */
.warn,
.error {
  color: var(--color-rubric);
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}

@media (max-width: 720px) {
  .handoff {
    padding: var(--space-4);
  }
  /* iOS の Safari は 16px 未満の入力欄に触れると画面を拡大するので、スマホでは文書の本文の大きさにする */
  .url {
    font-size: var(--doc-base);
  }
  .dialog-actions {
    flex-wrap: wrap;
  }
}
</style>
