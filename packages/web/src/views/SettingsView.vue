<script setup lang="ts">
import type {
  Actor,
  ApiTokenSummary,
  AuthEventItem,
  ListOAuthGrantsResponse,
  ListPasskeysResponse,
  ListUsersResponse,
  LoginTicketResponse,
  OAuthGrantSummary,
  PasskeySummary,
  UserRole,
  UserSummary,
} from '@synapstor/shared'
import { computed, nextTick, onMounted, ref } from 'vue'

import { api } from '@/api'
import LoginHandoffDialog from '@/components/auth/LoginHandoffDialog.vue'
import ActorLabel from '@/components/common/ActorLabel.vue'
import DesignSection from '@/components/settings/DesignSection.vue'
import TokensSection from '@/components/settings/TokensSection.vue'
import UploadLimitsSection from '@/components/settings/UploadLimitsSection.vue'
import { formatDateTime, relativeTime } from '@/composables/useFormat'
import { handoffButtonLabel } from '@/composables/useLoginHandoff'
import { passkeyErrorMessage, passkeySupported, usePasskeyRegistration } from '@/composables/usePasskey'
import { useAuthStore } from '@/stores/auth'
import { useShareStore } from '@/stores/share'

/**
 * 設定（/settings）。「パスキー」「接続中のアプリ」「認証の記録」の 3 つ。
 * エージェントの登録の手順は /connect に分けた（クライアントが多く、この画面が手順で埋まるため）。
 *
 * パスキーは外から Web に入る唯一の手段（decisions §14）。端末を無くしたときに困らないよう 2 つ以上を勧め、
 * 無くした端末のものはここで取り消す（そのパスキーで入ったセッションも終わる）。最後の 1 つは外からは
 * 取り消せない（serve が断る）。取り消すとホストに行かないと入れなくなるため。
 *
 * 接続中のアプリは、Claude のカスタムコネクタなどに OAuth で許可した接続。取り消すと、
 * そのアプリが持っているトークンはすぐ使えなくなる（もう一度つなぐには同意し直す）。
 * 認証の記録は、外に出した serve に「いつ・どこから・何が起きたか」を人が確かめるためのもの。
 * 黄色や赤の行（失敗・盗用の兆候）があれば、心当たりを確かめる。
 * 「デザイン」節（紙の見た目、decisions §42）は一覧だけをここに置き、編集は /settings/design/:name に分けた（スマホで埋もれないため）。
 */

/** 共有（取り込み）の入口。書き出しはノード画面と木から（何を出すかはそこで選ぶため）。 */
const share = useShareStore()
const auth = useAuthStore()

const grants = ref<ListOAuthGrantsResponse | null>(null)
const users = ref<ListUsersResponse | null>(null)
const tokens = ref<ApiTokenSummary[]>([])
const events = ref<AuthEventItem[]>([])
const nextBefore = ref<number | null>(null)
const error = ref<string | null>(null)
const busy = ref<string | null>(null)

const isOwner = computed(() => auth.me?.is_owner === true || auth.me?.user_role === 'owner')
const activeOwnerCount = computed(() => (users.value?.items ?? []).filter((u) => u.role === 'owner' && u.status === 'active').length)

const newMemberName = ref('')
const newMemberDisplayName = ref('')
const newMemberRole = ref<UserRole>('member')
const memberBusy = ref(false)
const memberError = ref<string | null>(null)
const memberResult = ref<string | null>(null)
const inviteDialog = ref<{
  actor: Actor
  displayName: string
  recover: boolean
  initialTicket?: LoginTicketResponse | null
} | null>(null)

const passkeys = ref<ListPasskeysResponse | null>(null)
const supported = passkeySupported()
const registration = usePasskeyRegistration()
const newName = ref('')
const editing = ref<string | null>(null)
const editName = ref('')
const passkeyError = ref<string | null>(null)
/** 外から開いていて残りが 1 つなら、取り消しのボタンを出さない（serve も断る）。 */
const lastOne = computed(() => !!passkeys.value && passkeys.value.items.length <= 1 && !passkeys.value.local)
/**
 * 「スマホで追加」の QR を出しているか。PC に認証器が無くても、スマホにパスキーを作れるように。
 * http の閉じたネットワーク（handoff: login）ではパスキーを使えないので、同じボタンで「スマホでログイン」だけを行う。
 */
const handoffOpen = ref(false)
const handoffKind = computed(() => passkeys.value?.handoff ?? 'passkey')
/** 「ほかの端末をログアウト」の結果。押した後に何が起きたかを同じ場所で伝える。 */
const othersBusy = ref(false)
const othersResult = ref<string | null>(null)

const EVENT_LABELS: Record<string, string> = {
  login: 'ログイン',
  'login.ticket': 'ログイン URL の発行',
  'oauth.register': 'アプリの登録',
  'oauth.consent': '接続の同意',
  'oauth.token': 'トークンの発行',
  'oauth.refresh': 'トークンの更新',
  'oauth.revoke': '接続の取り消し',
  'oauth.code_reuse': '認可コードの再使用（盗用の兆候）',
  'oauth.refresh_reuse': 'リフレッシュトークンの再使用（盗用の兆候）',
  'login.passkey': 'パスキーでログイン',
  'passkey.register': 'パスキーの登録',
  'passkey.rename': 'パスキーの名前の変更',
  'passkey.revoke': 'パスキーの取り消し',
  'passkey.clone_suspected': 'パスキーの署名カウンタの逆戻り（複製の兆候）',
  'auth.human_token_remote': '外からの人のトークン',
  'session.revoke_others': 'ほかの端末をログアウト',
  'user.register': 'メンバーの追加',
  'user.suspend': 'メンバーの停止（一括失効）',
  'user.activate': 'メンバーの再開',
  'token.owner_changed': 'トークン所有者の変更',
  'settings.uploads': 'アップロードの上限の変更',
  ratelimit: '回数の上限',
}

const OUTCOME_LABELS: Record<AuthEventItem['outcome'], string> = { ok: '成功', fail: '失敗', warn: '要確認' }

function scopeLabel(grant: OAuthGrantSummary): string {
  return grant.scopes.includes('synapstor:write') ? '読み取りと書き込み' : '読み取りのみ'
}

async function load(): Promise<void> {
  try {
    const [p, g, e, u, t] = await Promise.all([
      api().listPasskeys(),
      api().listOAuthGrants(),
      api().listAuthEvents(),
      api().listUsers(),
      api().listTokens(),
    ])
    passkeys.value = p
    grants.value = g
    events.value = e.items
    nextBefore.value = e.next_before
    users.value = u
    tokens.value = t.items
    error.value = null
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
}

async function addMember(): Promise<void> {
  const actor = newMemberName.value.trim()
  if (!actor || memberBusy.value) return
  memberBusy.value = true
  memberError.value = null
  memberResult.value = null
  try {
    const display = newMemberDisplayName.value.trim()
    const created = await api().registerUser({
      actor,
      ...(display ? { display_name: display } : {}),
      role: newMemberRole.value,
    })
    newMemberName.value = ''
    newMemberDisplayName.value = ''
    newMemberRole.value = 'member'
    memberResult.value = `${created.user.display_name}（${created.user.actor}）を追加しました。`
    if (created.login_url && created.expires_at) {
      inviteDialog.value = {
        actor: created.user.actor,
        displayName: created.user.display_name,
        recover: false,
        initialTicket: {
          login_url: created.login_url,
          expires_at: created.expires_at,
          handoff: created.handoff ?? handoffKind.value,
        },
      }
    }
    await load()
  } catch (e) {
    memberError.value = e instanceof Error ? e.message : String(e)
  } finally {
    memberBusy.value = false
  }
}

function openInviteFor(user: UserSummary): void {
  memberError.value = null
  inviteDialog.value = {
    actor: user.actor,
    displayName: user.display_name,
    recover: user.passkeys > 0,
    initialTicket: null,
  }
}

async function closeInvite(): Promise<void> {
  inviteDialog.value = null
  await load()
}

async function suspendMember(user: UserSummary): Promise<void> {
  if (
    !window.confirm(
      `メンバー「${user.display_name}」（${user.actor}）を停止しますか？ 本人のパスキー・ログイン中の画面・本人および配下エージェントの全トークンと接続中のアプリが一括で失効します。`,
    )
  ) {
    return
  }
  busy.value = user.actor
  memberError.value = null
  memberResult.value = null
  try {
    const res = await api().suspendUser(user.actor)
    const { passkeys: pk, web_sessions: ws, api_tokens: tk, oauth_grants: og } = res.revoked
    memberResult.value = `${res.user.display_name}（${res.user.actor}）を停止しました（失効: パスキー ${pk}・セッション ${ws}・トークン ${tk}・アプリ ${og}）。`
    await load()
  } catch (e) {
    memberError.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = null
  }
}

async function activateMember(user: UserSummary): Promise<void> {
  busy.value = user.actor
  memberError.value = null
  memberResult.value = null
  try {
    const res = await api().activateUser(user.actor)
    memberResult.value = `${res.user.display_name}（${res.user.actor}）を再開しました。ログインするには「招待 URL / QR」でパスキーを登録し直してください。`
    await load()
  } catch (e) {
    memberError.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = null
  }
}

async function more(): Promise<void> {
  if (nextBefore.value === null) return
  try {
    const page = await api().listAuthEvents(nextBefore.value)
    events.value = [...events.value, ...page.items]
    nextBefore.value = page.next_before
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
}

async function revoke(grant: OAuthGrantSummary): Promise<void> {
  const name = grant.client_name ?? grant.client_id
  if (!window.confirm(`「${name}」（${grant.actor}）の接続を取り消しますか？ このアプリはもう一度許可するまで Synapstor を使えなくなります。`)) return
  busy.value = grant.id
  try {
    await api().revokeOAuthGrant(grant.id)
    await load()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = null
  }
}

async function addPasskey(): Promise<void> {
  passkeyError.value = null
  const result = await registration.register(newName.value)
  if (!result) return
  newName.value = ''
  await load()
}

/** スマホで登録し終えてから閉じることが多いので、閉じたら一覧を読み直す。 */
async function closeHandoff(): Promise<void> {
  handoffOpen.value = false
  await load()
}

async function startRename(passkey: PasskeySummary): Promise<void> {
  editing.value = passkey.id
  editName.value = passkey.name
  await nextTick()
  document.getElementById(`rename-${passkey.id}`)?.focus()
}

async function saveRename(passkey: PasskeySummary): Promise<void> {
  busy.value = passkey.id
  passkeyError.value = null
  try {
    await api().renamePasskey(passkey.id, editName.value)
    editing.value = null
    await load()
  } catch (e) {
    passkeyError.value = passkeyErrorMessage(e)
  } finally {
    busy.value = null
  }
}

async function revokePasskey(passkey: PasskeySummary): Promise<void> {
  if (!window.confirm(`パスキー「${passkey.name}」を取り消しますか？ このパスキーではもうログインできず、これでログインしている画面もログアウトされます。`)) return
  busy.value = passkey.id
  passkeyError.value = null
  try {
    await api().revokePasskey(passkey.id)
    await load()
  } catch (e) {
    passkeyError.value = passkeyErrorMessage(e)
  } finally {
    busy.value = null
  }
}

/**
 * ほかの端末の Web のログインを終える。Cookie が盗まれたかもしれないとき、ログインの最長の寿命を待たずに締め出すため。
 * エージェントの接続トークンや接続中のアプリは止めない（止めるとエージェントの作業まで止まる。それぞれの所で取り消す）。
 */
async function revokeOtherSessions(): Promise<void> {
  if (!window.confirm('この端末のほかの、Web 画面へのログインをすべて終えますか？ ほかの端末ではパスキーでログインし直すことになります。エージェントの接続と接続中のアプリはそのままです。')) return
  othersBusy.value = true
  othersResult.value = null
  try {
    const { ended } = await api().revokeOtherSessions()
    othersResult.value = ended > 0 ? `ほかの端末のログインを ${ended} 件終えました` : 'ほかの端末のログインはありませんでした'
    await load()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    othersBusy.value = false
  }
}

onMounted(() => {
  void load()
  if (supported) void registration.prefetch()
})
</script>

<template>
  <div class="settings">
    <div class="inner">
      <h1 class="title">設定</h1>
      <p v-if="error" class="error" role="alert">{{ error }}</p>

      <section class="block" aria-labelledby="h-passkeys">
        <h2 id="h-passkeys" class="kicker">パスキー</h2>
        <p class="note">
          外からのログインはパスキーだけです。端末を無くしたときのために、2 つ以上（例: スマホと PC）登録しておくと安心です。
          <template v-if="passkeys">パスキーは <code>{{ passkeys.rp_id }}</code> に結びつきます。</template>
        </p>
        <p v-if="passkeyError" class="error" role="alert">{{ passkeyError }}</p>
        <p v-if="passkeys && passkeys.items.length === 0" class="note">登録されたパスキーはありません</p>
        <ul v-if="passkeys && passkeys.items.length > 0" class="grants">
          <li v-for="passkey in passkeys.items" :key="passkey.id" class="grant">
            <div class="grant-main">
              <form v-if="editing === passkey.id" class="rename" @submit.prevent="saveRename(passkey)">
                <label class="sr-only" :for="`rename-${passkey.id}`">パスキーの名前</label>
                <input :id="`rename-${passkey.id}`" v-model="editName" class="input" type="text" maxlength="64" required autocomplete="off" />
                <button type="submit" class="btn btn-secondary" :disabled="busy === passkey.id">保存</button>
                <button type="button" class="btn btn-ghost" @click="editing = null">やめる</button>
              </form>
              <p v-else class="grant-name">
                {{ passkey.name }}
                <span class="self">{{ passkey.backed_up ? '同期されるパスキー' : 'この認証器だけ' }}</span>
              </p>
              <dl class="grant-meta">
                <dt>登録</dt>
                <dd class="tnum">{{ formatDateTime(passkey.created_at) }}</dd>
                <dt>最後に使った</dt>
                <dd class="tnum">{{ passkey.last_used_at ? relativeTime(passkey.last_used_at) : 'まだ使われていません' }}</dd>
              </dl>
            </div>
            <div v-if="editing !== passkey.id" class="row-actions">
              <button type="button" class="btn btn-ghost" @click="startRename(passkey)">名前を変える</button>
              <button v-if="!lastOne" type="button" class="btn danger" :disabled="busy === passkey.id" @click="revokePasskey(passkey)">取り消す</button>
            </div>
          </li>
        </ul>
        <p v-if="lastOne" class="note">最後の 1 つは外からは取り消せません。別のパスキーを追加してから取り消すか、ホストから操作してください。</p>
        <form v-if="supported" class="add" @submit.prevent="addPasskey">
          <label class="sr-only" for="new-passkey-name">新しいパスキーの名前</label>
          <input
            id="new-passkey-name"
            v-model="newName"
            class="input"
            type="text"
            maxlength="64"
            autocomplete="off"
            placeholder="名前（任意。例: iPhone）"
            :disabled="registration.busy.value"
          />
          <button type="submit" class="btn btn-secondary" :disabled="registration.busy.value">
            {{ registration.busy.value ? '登録しています…' : 'パスキーを追加' }}
          </button>
        </form>
        <p v-else class="note">このブラウザはパスキーに対応していません。</p>
        <p v-if="registration.message.value" class="error" role="alert">{{ registration.message.value }}</p>
        <div v-if="passkeys" class="handoff">
          <button type="button" class="btn btn-secondary" @click="handoffOpen = true">{{ handoffButtonLabel(handoffKind, 'settings') }}</button>
          <p class="note">
            <template v-if="handoffKind === 'passkey'">QR コードをスマホのカメラで読むと、スマホにパスキーを登録できます（この端末に指紋や顔の認証が無くても）。</template>
            <template v-else>QR コードをスマホのカメラで読むと、スマホでログインできます。http の閉じたネットワークでは、パスキーは使えません。</template>
          </p>
        </div>
        <LoginHandoffDialog v-if="handoffOpen" :kind="handoffKind" context="settings" @close="closeHandoff" />
        <div v-if="passkeys" class="handoff">
          <button type="button" class="btn btn-secondary" :disabled="othersBusy" @click="revokeOtherSessions">
            {{ othersBusy ? 'ログアウトしています…' : 'ほかの端末をログアウト' }}
          </button>
          <p class="note">
            この端末を残して、ほかのブラウザでの Web 画面のログインを終えます。エージェントの接続トークンと接続中のアプリは止まりません。
          </p>
        </div>
        <p v-if="othersResult" class="note" role="status">{{ othersResult }}</p>
      </section>

      <section class="block" aria-labelledby="h-users">
        <h2 id="h-users" class="kicker">チームメンバー</h2>
        <p class="note">
          同じ Synapstor を共有するメンバーです。ナレッジの変更提案の承認・保護・削除の復元は有効なメンバー全員が行えます。
          メンバーの追加・招待・停止はオーナーだけが行えます。
        </p>
        <p v-if="memberError" class="error" role="alert">{{ memberError }}</p>
        <p v-if="memberResult" class="note" role="status">{{ memberResult }}</p>
        <ul v-if="users && users.items.length > 0" class="grants">
          <li v-for="user in users.items" :key="user.actor" class="grant" :class="{ suspended: user.status === 'suspended' }">
            <div class="grant-main">
              <p class="grant-name">
                <ActorLabel :actor="user.actor" :display-name="user.display_name" />
                <span class="self">{{ user.role === 'owner' ? 'オーナー' : 'メンバー' }}</span>
                <span v-if="user.status === 'suspended'" class="member-status suspended">停止中</span>
                <span v-else-if="user.passkeys === 0" class="member-status pending">パスキー未登録</span>
              </p>
              <dl class="grant-meta">
                <dt>ID</dt>
                <dd class="mono">{{ user.actor }}</dd>
                <dt>パスキー</dt>
                <dd class="tnum">{{ user.passkeys }} 件</dd>
                <dt>ログイン中</dt>
                <dd class="tnum">{{ user.active_sessions }} 件</dd>
                <dt>エージェント</dt>
                <dd class="tnum">トークン {{ user.active_tokens }} · アプリ {{ user.active_grants }}</dd>
                <dt>登録</dt>
                <dd class="tnum">{{ formatDateTime(user.created_at) }}</dd>
                <template v-if="user.suspended_at">
                  <dt>停止</dt>
                  <dd class="tnum">{{ formatDateTime(user.suspended_at) }}</dd>
                </template>
              </dl>
            </div>
            <div v-if="isOwner" class="row-actions">
              <template v-if="user.status === 'active'">
                <button type="button" class="btn btn-secondary" :disabled="busy === user.actor" @click="openInviteFor(user)">
                  {{ user.passkeys === 0 ? '招待 URL / QR' : '復旧 URL / QR' }}
                </button>
                <button
                  type="button"
                  class="btn danger"
                  :disabled="busy === user.actor || user.actor === auth.me?.actor || (user.role === 'owner' && activeOwnerCount <= 1)"
                  :title="user.actor === auth.me?.actor ? '自分自身は停止できません' : user.role === 'owner' && activeOwnerCount <= 1 ? '最後のオーナーは停止できません' : undefined"
                  @click="suspendMember(user)"
                >
                  停止する
                </button>
              </template>
              <button v-else type="button" class="btn btn-secondary" :disabled="busy === user.actor" @click="activateMember(user)">再開する</button>
            </div>
          </li>
        </ul>
        <form v-if="isOwner" class="add member-add" @submit.prevent="addMember">
          <label class="sr-only" for="new-member-actor">メンバー ID</label>
          <input
            id="new-member-actor"
            v-model="newMemberName"
            class="input"
            type="text"
            maxlength="64"
            required
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
            placeholder="メンバー名（例: bob。英小文字・数字・._-）"
            :disabled="memberBusy"
          />
          <label class="sr-only" for="new-member-display">表示名（任意）</label>
          <input
            id="new-member-display"
            v-model="newMemberDisplayName"
            class="input"
            type="text"
            maxlength="64"
            autocomplete="off"
            placeholder="表示名（任意）"
            :disabled="memberBusy"
          />
          <label class="sr-only" for="new-member-role">役割</label>
          <select id="new-member-role" v-model="newMemberRole" class="input role-select" :disabled="memberBusy">
            <option value="member">メンバー</option>
            <option value="owner">オーナー</option>
          </select>
          <button type="submit" class="btn btn-secondary" :disabled="memberBusy || !newMemberName.trim()">
            {{ memberBusy ? '追加しています…' : 'メンバーを追加して招待 URL を出す' }}
          </button>
        </form>
        <LoginHandoffDialog
          v-if="inviteDialog"
          :kind="handoffKind"
          context="settings"
          :target-actor="inviteDialog.actor"
          :target-display-name="inviteDialog.displayName"
          :recover="inviteDialog.recover"
          :initial-ticket="inviteDialog.initialTicket"
          @close="closeInvite"
        />
      </section>

      <TokensSection :tokens="tokens" :users="users?.items ?? []" :is-owner="isOwner" @changed="load" />

      <section class="block" aria-labelledby="h-apps">
        <h2 id="h-apps" class="kicker">接続中のアプリ</h2>
        <p class="note">
          Claude・Gemini・Copilot などを MCP でつなぐ手順です。つないだ後に別のエージェントを足すときも、ここから同じ手順で足せます。
        </p>
        <p class="connect-link"><RouterLink to="/connect" class="btn btn-secondary">エージェントをつなぐ</RouterLink></p>
        <p v-if="grants && !grants.enabled" class="note">
          OAuth は無効です。外向きの URL（<code>SYNAPSTOR_PUBLIC_URL</code>）を設定すると、Claude のカスタムコネクタから URL だけでつなげます。
        </p>
        <p v-else-if="grants && grants.items.length === 0" class="note">接続中のアプリはありません</p>
        <ul v-if="grants && grants.items.length > 0" class="grants">
          <li v-for="grant in grants.items" :key="grant.id" class="grant">
            <div class="grant-main">
              <p class="grant-name">
                {{ grant.client_name ?? '（名前なし）' }}
                <span class="self">自己申告の名前</span>
              </p>
              <dl class="grant-meta">
                <dt>書き込みの名前</dt>
                <dd><ActorLabel :actor="grant.actor" :sponsor="grant.approved_by" /></dd>
                <dt>許可した人</dt>
                <dd><ActorLabel :actor="grant.approved_by" /></dd>
                <dt>戻り先</dt>
                <dd>{{ grant.redirect_hosts.join(', ') }}</dd>
                <dt>権限</dt>
                <dd>{{ scopeLabel(grant) }}</dd>
                <dt>許可</dt>
                <dd class="tnum">{{ formatDateTime(grant.created_at) }}</dd>
                <dt>最後に使った</dt>
                <dd class="tnum">{{ grant.last_used_at ? relativeTime(grant.last_used_at) : 'まだ使われていません' }}</dd>
              </dl>
            </div>
            <button type="button" class="btn danger" :disabled="busy === grant.id" @click="revoke(grant)">取り消す</button>
          </li>
        </ul>
      </section>

      <UploadLimitsSection :is-owner="isOwner" @changed="load" />

      <DesignSection />

      <section class="block" aria-labelledby="h-share">
        <h2 id="h-share" class="kicker">共有</h2>
        <p class="note">
          ほかの人の Synapstor から書き出した <code>.md</code> や <code>.synapstor.zip</code> を取り込めます。
          書き出すときは、ノードの画面の「共有…」か、木の「選んで書き出す」から選びます。
        </p>
        <p class="connect-link"><button type="button" class="btn btn-secondary" @click="share.importOpen = true">取り込む</button></p>
      </section>

      <section class="block" aria-labelledby="h-events">
        <h2 id="h-events" class="kicker">認証の記録</h2>
        <p v-if="events.length === 0" class="note">記録はまだありません</p>
        <ol v-else class="events">
          <li v-for="event in events" :key="event.seq" class="event" :class="event.outcome">
            <span class="event-at tnum">{{ formatDateTime(event.at) }}</span>
            <span class="event-kind">{{ EVENT_LABELS[event.kind] ?? event.kind }}</span>
            <span class="event-outcome">{{ OUTCOME_LABELS[event.outcome] }}</span>
            <span v-if="event.actor" class="event-detail">{{ event.actor }}</span>
            <span v-if="event.ip" class="event-detail tnum">{{ event.ip }}</span>
            <span v-if="event.detail" class="event-detail">{{ event.detail }}</span>
          </li>
        </ol>
        <button v-if="nextBefore !== null" type="button" class="btn btn-ghost" @click="more">さらに読む</button>
      </section>
    </div>
  </div>
</template>

<style scoped>
.settings {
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
}
.note {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--color-ink-2);
}
.connect-link {
  margin: 0;
}
.error {
  margin: 0;
  color: var(--color-rubric);
  font-size: var(--text-sm);
}

.grants {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.grant {
  display: flex;
  gap: var(--space-3);
  align-items: flex-start;
  justify-content: space-between;
  padding: var(--space-3);
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-md);
  background: var(--color-desk-2);
}
.grant-main {
  min-width: 0;
}
.grant-name {
  margin: 0 0 var(--space-1);
  font-weight: var(--weight-ui-strong);
}
.grant.suspended {
  opacity: 0.7;
}
.member-status {
  margin-left: var(--space-1);
  font-size: var(--text-2xs);
  font-weight: var(--weight-ui-label);
  padding: 0 var(--space-1);
  border-radius: var(--radius-sm);
  border: var(--border-hairline) solid var(--color-rule-2);
}
.member-status.pending {
  color: var(--color-accent-d);
  border-color: var(--color-accent);
}
.member-status.suspended {
  color: var(--color-rubric);
  border-color: var(--color-rubric);
}
.mono {
  font-family: var(--font-mono);
}
.role-select {
  flex: 0 0 auto;
  width: auto;
}
.self {
  margin-left: var(--space-1);
  font-size: var(--text-2xs);
  font-weight: normal;
  color: var(--color-muted);
}
.grant-meta {
  margin: 0;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 2px var(--space-3);
  font-size: var(--text-xs);
}
.grant-meta dt {
  color: var(--color-muted);
}
.grant-meta dd {
  margin: 0;
  overflow-wrap: anywhere;
}
.row-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
  justify-content: flex-end;
}
.rename,
.add {
  display: flex;
  gap: var(--space-2);
  align-items: center;
  flex-wrap: wrap;
}
.rename {
  margin-bottom: var(--space-1);
}
.handoff {
  display: flex;
  gap: var(--space-3);
  align-items: center;
  flex-wrap: wrap;
}
.handoff .note {
  flex: 1 1 16rem;
  font-size: var(--text-xs);
}
.rename .input,
.add .input {
  flex: 1 1 12rem;
  width: auto;
  min-width: 0;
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
  .grant {
    flex-direction: column;
  }
  .row-actions {
    align-self: stretch;
    justify-content: flex-start;
  }
  /* iOS の Safari は 16px 未満の入力欄に触れると画面を拡大するので、スマホでは文書の本文の大きさにする */
  .input {
    font-size: var(--doc-base);
  }
}
/* 取り消しは破壊的な操作なので朱 */
.danger {
  color: var(--color-rubric);
  border-color: var(--color-rubric);
  white-space: nowrap;
}

.events {
  list-style: none;
  margin: 0;
  padding: 0;
  font-size: var(--text-xs);
}
.event {
  display: flex;
  flex-wrap: wrap;
  gap: 0 var(--space-3);
  padding: var(--space-2) 0;
  border-bottom: var(--border-hairline) solid var(--color-rule);
}
.event-at {
  color: var(--color-muted);
}
.event-kind {
  font-weight: var(--weight-ui-label);
}
.event-detail {
  color: var(--color-ink-2);
  overflow-wrap: anywhere;
}
.event.fail .event-outcome,
.event.warn .event-outcome,
.event.warn .event-kind {
  color: var(--color-rubric);
}
</style>
