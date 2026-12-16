<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'

import { isApiError } from '@/api'
import { passkeySupported, usePasskeyLogin } from '@/composables/usePasskey'
import { useAuthStore } from '@/stores/auth'

/**
 * ログインしていないとき（/api/auth/me が 401）と、serve につながらないときの画面。
 *
 * 人のログインはパスキーだけ（decisions §14）。パスワードの入力欄は置かない。総当たりとフィッシングの的を
 * 増やさないため。初めて使うとき・パスキーを無くしたときは、serve を動かしているホストで出す
 * 1 回限りの URL から入り、そこでパスキーを登録する（その URL を外から開くと登録しかできない）。
 */

const auth = useAuthStore()
const checking = ref(false)
const supported = passkeySupported()
const passkey = usePasskeyLogin()
/** 「パスキーがまだ無い」は options の段階で serve が教えてくれる。そのときはボタンより手順を先に見せる。 */
const noPasskeyYet = computed(() => isApiError(passkey.prefetchError.value, 'FORBIDDEN'))

onMounted(() => {
  if (supported && auth.state === 'out') void passkey.prefetch()
})
watch(
  () => auth.state,
  (state) => {
    if (state === 'out' && supported) void passkey.prefetch()
  },
)

async function loginWithPasskey(): Promise<void> {
  if (await passkey.login()) await auth.check()
}

async function recheck(): Promise<void> {
  checking.value = true
  try {
    await auth.check()
  } finally {
    checking.value = false
  }
}
</script>

<template>
  <div class="gate">
    <section class="panel" aria-labelledby="gate-title">
      <p class="brand">Synapstor</p>

      <template v-if="auth.state === 'unreachable'">
        <h1 id="gate-title" class="title">serve につながりません</h1>
        <p>この画面は <code>synapstor serve</code> が配っています。serve が動いているか、開いている URL のポートが合っているかを確かめてください。</p>
        <p v-if="auth.message" class="detail">{{ auth.message }}</p>
      </template>

      <template v-else>
        <h1 id="gate-title" class="title">ログインしてください</h1>

        <div v-if="supported && !noPasskeyYet" class="passkey">
          <button type="button" class="btn btn-primary passkey-btn" :disabled="passkey.busy.value" @click="loginWithPasskey">
            {{ passkey.busy.value ? '確かめています…' : 'パスキーでログイン' }}
          </button>
          <p v-if="passkey.message.value" class="error" role="alert">{{ passkey.message.value }}</p>
        </div>
        <p v-else-if="!supported" class="error">このブラウザはパスキーに対応していません。Safari・Chrome・Edge・Firefox の新しい版で開いてください。</p>
        <p v-else class="note">まだパスキーが登録されていません。下の 1 回限りの URL で入ると、最初のパスキーを登録する画面になります。</p>

        <h2 class="kicker">初めて使うとき・パスキーを無くしたとき</h2>
        <p>
          <code>synapstor serve</code> を起動したとき、端末に <strong>1 回限りのログイン URL</strong> が表示されます。
          その URL をこのブラウザで開くとログインできます（外から開いたときは、パスキーの登録だけができます）。
        </p>
        <pre class="sample" aria-label="serve の表示の例">ブラウザでログイン（1 回限り、10 分有効）:
  http://127.0.0.1:7777/login?ticket=…</pre>

        <h2 class="kicker">URL が切れた・使ってしまったとき</h2>
        <p>
          URL は 10 分で切れ、1 回しか使えません。serve を止めずに新しい URL を出すには、
          <code>synapstor init</code> で表示された <strong>人のトークン</strong> を入れて次を実行します。
        </p>
        <pre class="sample">SYNAPSTOR_TOKEN=syn_… synapstor login-url
# Docker（compose）で動かしているとき
docker compose exec synapstor synapstor login-url</pre>
        <p class="note">
          エージェントのトークンでは URL を出せません（変更提案の承認は人が Web でだけ行うため）。
          トークンを無くしたら <code>synapstor token create --actor human:&lt;名前&gt;</code> で作り直せます。
        </p>
      </template>

      <div class="actions">
        <button type="button" class="btn btn-secondary" :disabled="checking" @click="recheck">
          {{ checking ? '確かめています…' : 'もう一度確かめる' }}
        </button>
      </div>
    </section>
  </div>
</template>

<style scoped>
/*
 * 机の上に案内を 1 枚置くだけの画面。紙（--color-paper）は文書にしか使わないので（design.md）、
 * ここは机の色の面に墨の文字で書く。
 */
.gate {
  min-height: 100dvh;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: var(--space-12) var(--space-4);
  background: var(--color-desk);
  font-family: var(--font-ui);
  color: var(--color-ink);
}

.panel {
  width: 100%;
  max-width: var(--size-dialog);
  background: var(--color-desk-2);
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-lg);
  padding: var(--space-6);
  line-height: var(--leading-ui);
  font-size: var(--text-sm);
}

.brand {
  margin: 0 0 var(--space-4);
  font-family: var(--font-display);
  font-size: var(--text-md);
}

.title {
  margin: 0 0 var(--space-3);
  font-size: var(--text-md);
  font-weight: var(--weight-ui-strong);
}

.kicker {
  margin: var(--space-6) 0 var(--space-2);
}

p {
  margin: 0 0 var(--space-3);
}

code,
.sample {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}

.sample {
  margin: 0 0 var(--space-3);
  padding: var(--space-3);
  background: var(--color-desk-3);
  border-radius: var(--radius-md);
  white-space: pre-wrap;
  word-break: break-all;
}

.note,
.detail {
  color: var(--color-muted);
  font-size: var(--text-xs);
}

.passkey {
  margin: var(--space-4) 0 var(--space-2);
}
/* 指で押す主操作なので、スマホでも押しやすい高さと幅にする */
.passkey-btn {
  width: 100%;
  min-height: var(--size-tap);
  font-size: var(--text-base);
}
.error {
  margin: var(--space-2) 0 0;
  color: var(--color-rubric);
  font-size: var(--text-xs);
}

.actions {
  margin-top: var(--space-6);
  display: flex;
  justify-content: flex-end;
}

@media (max-width: 720px) {
  .gate {
    padding: var(--space-6) var(--space-4);
  }
  .panel {
    padding: var(--space-4);
  }
}
</style>
