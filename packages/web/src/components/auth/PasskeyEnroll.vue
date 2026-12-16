<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'

import LoginHandoffDialog from '@/components/auth/LoginHandoffDialog.vue'
import { passkeySupported, usePasskeyRegistration } from '@/composables/usePasskey'
import { useAuthStore } from '@/stores/auth'

/**
 * 外からログイン URL（チケット）で入った直後の画面（auth.state === 'enroll'）。
 *
 * このセッションはパスキーの登録しかできない（serve が他の /api を 403 にする）ので、ほかの画面は出さずに
 * ここに固定する。ログイン URL は経路やブラウザの履歴に残りうるため、URL だけでナレッジや承認に届かせず、
 * この端末の認証器（生体認証・PIN）を 1 つ登録させてから先に進める。
 */

const auth = useAuthStore()
const supported = passkeySupported()
const registration = usePasskeyRegistration()
const name = ref('')
/** EXPOSE=connector のときは、登録できても外から Web は使えない。そのときの完了の案内。 */
const doneWithoutWeb = ref(false)
/**
 * PC で開いたが PC に認証器が無い、という人のために、スマホへ QR で渡せる。serve が許すのはパスキーが 0 件の
 * 初期設定だけ（handoff_available）。復旧（パスキーがあるのに --recover で入った）では出さず、ホストで
 * --recover を出し直してもらう。復旧の URL を enroll から増やせると、漏れた 1 つで登録の入口が増えるため。
 */
const handoffAvailable = computed(() => auth.me?.handoff_available === true)
const handoffOpen = ref(false)

onMounted(() => {
  if (supported) void registration.prefetch()
})

async function register(): Promise<void> {
  const result = await registration.register(name.value)
  if (!result) return
  if (result.web_available) await auth.check()
  else doneWithoutWeb.value = true
}
</script>

<template>
  <div class="enroll">
    <section class="panel" aria-labelledby="enroll-title">
      <p class="brand">Synapstor</p>

      <template v-if="doneWithoutWeb">
        <h1 id="enroll-title" class="title">パスキーを登録しました</h1>
        <p>
          この Synapstor は、外からはコネクタ（Claude などのアプリの接続）だけを受け付ける設定です。接続の確認画面で「パスキーでログイン」を押すと、いま登録したパスキーで許可できます。
        </p>
        <p class="note">Web 画面はホストから開いてください。このページは閉じてかまいません。</p>
      </template>

      <template v-else>
        <h1 id="enroll-title" class="title">パスキーを登録</h1>
        <p>
          外からのログインはパスキーだけです。この端末の指紋・顔・画面ロックの PIN などで、この Synapstor 用のパスキーを
          1 つ作ってください。登録が済むと、そのまま使い始められます。
        </p>
        <p class="note">登録するまで、ナレッジや変更提案は開けません。ログインに使った URL はもう使えません。</p>

        <template v-if="supported">
          <div class="field">
            <label for="passkey-name">このパスキーの名前（任意）</label>
            <input
              id="passkey-name"
              v-model="name"
              class="input"
              type="text"
              maxlength="64"
              autocomplete="off"
              placeholder="例: iPhone、仕事の Mac"
              :disabled="registration.busy.value"
            />
          </div>
          <button type="button" class="btn btn-primary register" :disabled="registration.busy.value" @click="register">
            {{ registration.busy.value ? '登録しています…' : 'パスキーを登録' }}
          </button>
          <p v-if="registration.message.value" class="error" role="alert">{{ registration.message.value }}</p>
        </template>
        <p v-else class="error">
          このブラウザはパスキーに対応していません。Safari・Chrome・Edge・Firefox の新しい版で、もう一度ログイン URL を出して開いてください。
        </p>

        <div class="phone">
          <h2 class="kicker">この端末で登録できないとき</h2>
          <template v-if="handoffAvailable">
            <p>QR コードをスマホのカメラで読むと、スマホでこの登録の続きができます。</p>
            <button type="button" class="btn btn-secondary phone-btn" @click="handoffOpen = true">スマホで登録する</button>
          </template>
          <p v-else class="note">
            スマホで登録するには、ホストで <code>docker compose exec synapstor synapstor login-url --recover --qr</code> をもう一度実行し、表示された QR コード（または URL）をスマホで開いてください。パスキーがすでにあるため、この画面からはスマホ用の URL を出せません。
          </p>
        </div>
        <LoginHandoffDialog v-if="handoffOpen" kind="passkey" context="enroll" @close="handoffOpen = false" />
      </template>

      <div class="actions">
        <button type="button" class="btn btn-ghost" @click="auth.logout()">ログアウト</button>
      </div>
    </section>
  </div>
</template>

<style scoped>
/* LoginGate と同じ、机の上に案内を 1 枚置く画面 */
.enroll {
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

p {
  margin: 0 0 var(--space-3);
}

.note {
  color: var(--color-muted);
  font-size: var(--text-xs);
}

.field {
  margin: var(--space-4) 0 var(--space-3);
}

.register {
  width: 100%;
  min-height: var(--size-tap);
  font-size: var(--text-base);
}

.kicker {
  margin: 0 0 var(--space-2);
  font-size: var(--text-sm);
  font-weight: var(--weight-ui-strong);
}

.phone {
  margin-top: var(--space-6);
  padding-top: var(--space-4);
  border-top: var(--border-hairline) solid var(--color-rule);
}

.phone-btn {
  width: 100%;
  min-height: var(--size-tap);
}

code {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  overflow-wrap: anywhere;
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
  .enroll {
    padding: var(--space-6) var(--space-4);
  }
  .panel {
    padding: var(--space-4);
  }
  /* iOS の Safari は 16px 未満の入力欄に触れると画面を拡大するので、スマホでは文書の本文の大きさにする */
  .input {
    font-size: var(--doc-base);
  }
}
</style>
