<script setup lang="ts">
import { designNameFromPath, type BacklinkEntry, type FileRecord, type NodeMeta, type OutlineEntry, type TaskLease } from '@synapstor/shared'
import { computed, ref, watch } from 'vue'

import { api } from '@/api'
import ActorLabel from '@/components/common/ActorLabel.vue'
import DesignPicker from './DesignPicker.vue'
import NodeUsage from './NodeUsage.vue'
import OutlineNav from './OutlineNav.vue'
import { FILE_KIND_LABELS, formatDateTime, kindLabel, relativeTime, STATUS_LABELS } from '@/composables/useFormat'
import { formatBytes } from '@/render/attachments'
import { useKnowledgeStore } from '@/stores/knowledge'

/**
 * 右のメタデータ欄。机の側なので、サンセリフで小さく静かに出す。
 * 本文（紙）と同じ重さにしないのは、読む人の目を本文に置いておくため。
 */

const props = defineProps<{
  node: NodeMeta
  outline: OutlineEntry[]
  backlinks: BacklinkEntry[]
  /** task の担当（claim_task）。 */
  lease?: TaskLease | null
  /** 担当を外している最中。 */
  releasing?: boolean
  /** 保護を立てる・外している最中。 */
  protecting?: boolean
  /** 保護の切り替えに失敗したときの文言。押した場所の近くに出す（本文の上の欄までは目が届かないため）。 */
  protectError?: string | null
}>()

const emit = defineEmits<{
  /** 「担当を外す」が押された。 */
  release: []
  /** 「保護する」（true）/「保護を外す」（false）が押された。確認と送信は親（版を読み直す側）がする。 */
  protect: [value: boolean]
  /** 「この文書のデザイン」でタグを付け替えた（親が読み直す）。 */
  designChanged: []
}>()

/** デザインのノード自身（/ops/design/<name>）にはデザインを選ばせない（値を持つ側なので、選ぶ意味が無い）。 */
const isDesignNode = computed(() => designNameFromPath(props.node.path) !== null)

/** 空いた理由。担当が落ちたのか、自分で外したのかで、次に人がすること（引き継がせるか）が変わるため。 */
const FREE_REASONS = { released: '外されました', expired: '期限が切れました', session_ended: '担当の作業が終わりました' } as const

const knowledge = useKnowledgeStore()

const RELATION_LABELS = { depends_on: '依存先', supersedes: '置き換え元', refs: '関連' } as const

/**
 * 逆リンクは辺の種類ごとに来る（本文のリンクと refs の両方で指していれば同じノードが 2 行）。
 * 一覧はどのノードが指しているかだけを見せるので、ノードで 1 行にまとめる（v-for の key の重複も避ける）。
 */
const uniqueBacklinks = computed(() => {
  const seen = new Set<string>()
  return props.backlinks.filter((link) => !seen.has(link.node_id) && seen.add(link.node_id))
})

/** relations は id で持っている。ストアに引かせた写しから path と表題を出す（引けるまでは id のまま）。 */
// 写しが置き換わったとき（refresh）にも見直す。引き済みのものは resolve が飛ばす
watch(
  () => [Object.values(props.node.relations).flat().filter((id): id is string => typeof id === 'string'), knowledge.byId] as const,
  ([ids]) => {
    if (ids.length > 0) void knowledge.resolve({ ids })
  },
  { immediate: true },
)

/**
 * このノードの添付（head の本文が指しているもの）。本文の中にも出ているが、長い文書では
 * どこにあるか探しにくく、ダウンロードだけのファイルは本文では小さなリンクにしかならないので、ここにも並べる。
 * 版が進んだら（本文が変わったかもしれない）引き直す。引けなければ欄ごと出さない（本文の表示が主なので）。
 */
const files = ref<FileRecord[]>([])
watch(
  () => [props.node.id, props.node.rev] as const,
  async ([id]) => {
    try {
      const { items } = await api().nodeFiles(id)
      if (id === props.node.id) files.value = items.filter((item) => item.status !== 'purged')
    } catch {
      if (id === props.node.id) files.value = []
    }
  },
  { immediate: true },
)

const fileLinks = computed(() =>
  files.value.map((file) => {
    const download = file.kind === 'download'
    return { file, href: api().fileHref(file, { download }), download, label: FILE_KIND_LABELS[file.kind], size: formatBytes(file.size) }
  }),
)

const relations = computed(() =>
  (Object.keys(RELATION_LABELS) as (keyof typeof RELATION_LABELS)[]).flatMap((type) =>
    (props.node.relations[type] ?? []).map((id) => {
      const target = knowledge.byId.get(id)
      return { type, label: RELATION_LABELS[type], id, text: target?.title ?? target?.path ?? id }
    }),
  ),
)
</script>

<template>
  <aside class="meta" aria-label="メタデータ">
    <section class="block">
      <h2 class="kicker">要約</h2>
      <p class="tldr">{{ node.tldr }}</p>
    </section>

    <dl class="props">
      <dt>種類</dt>
      <dd>{{ kindLabel(node.kind) }} <span class="raw">{{ node.kind }}</span></dd>
      <dt>状態</dt>
      <dd>
        <span class="status" :class="`status-${node.status}`">{{ STATUS_LABELS[node.status] }}</span>
        <span v-if="node.protected" class="protected" title="エージェントの変更は変更提案になります">保護</span>
        <!-- 保管済みは書き込めないので出さない。共有の規則のように、エージェントが作ったノードを後から人の承認の下に置くための操作 -->
        <div v-if="node.status !== 'archived'" class="protect">
          <p class="protect-note">
            <template v-if="node.protected">エージェントの変更はすべて変更提案になり、あなたの承認を待ちます。</template>
            <template v-else>保護すると、エージェントの変更はすべて変更提案になり、あなたの承認を待ちます。</template>
          </p>
          <button type="button" class="btn btn-secondary" :disabled="protecting" @click="emit('protect', !node.protected)">
            {{ protecting ? (node.protected ? '保護を外しています…' : '保護しています…') : node.protected ? '保護を外す' : '保護する' }}
          </button>
          <p v-if="protectError" class="protect-error" role="alert">{{ protectError }}</p>
        </div>
      </dd>
      <dt>版</dt>
      <dd class="tnum">
        r{{ node.rev }}
        <RouterLink :to="`/n/${node.id}/history`" class="link">版の一覧</RouterLink>
      </dd>
      <dt>更新</dt>
      <dd class="tnum" :title="formatDateTime(node.updated_at)"><ActorLabel :actor="node.author" /> · {{ relativeTime(node.updated_at) }}</dd>
      <dt>作成</dt>
      <dd class="tnum" :title="formatDateTime(node.created_at)"><ActorLabel :actor="node.created_by" :sponsor="node.sponsor" /> · {{ relativeTime(node.created_at) }}</dd>
    </dl>

    <section v-if="lease" class="block">
      <h2 class="kicker">担当</h2>
      <template v-if="lease.live">
        <p class="lease">
          <ActorLabel :actor="lease.actor" /> が作業中
          <span class="tnum lease-until" :title="formatDateTime(lease.expires_at)">{{ formatDateTime(lease.expires_at) }} まで</span>
        </p>
        <button type="button" class="btn btn-secondary lease-release" :disabled="releasing" @click="emit('release')">担当を外す</button>
      </template>
      <p v-else class="lease muted">
        空いています（<ActorLabel :actor="lease.actor" /> の担当は{{ FREE_REASONS[lease.free_reason ?? 'released'] }}）
      </p>
    </section>

    <section v-if="node.repos?.length" class="block">
      <h2 class="kicker">リポジトリ</h2>
      <ul class="links">
        <li v-for="repo in node.repos" :key="repo" class="mono repo">{{ repo }}</li>
      </ul>
    </section>

    <section v-if="node.tags.length" class="block">
      <h2 class="kicker">タグ</h2>
      <ul class="tags">
        <li v-for="tag in node.tags" :key="tag" class="tag tag-neutral">{{ tag }}</li>
      </ul>
    </section>

    <!-- 目次はタグのすぐ下。下の欄（デザイン・つながり・添付）より読むときに使うので上に置く。見出しが 1 つなら目次にならないので出さない -->
    <OutlineNav v-if="outline.length > 1" :outline="outline" />

    <DesignPicker v-if="!isDesignNode" :node="node" @changed="emit('designChanged')" />

    <section v-if="relations.length" class="block">
      <h2 class="kicker">つながり</h2>
      <ul class="links">
        <li v-for="relation in relations" :key="`${relation.type}-${relation.id}`">
          <span class="rel">{{ relation.label }}</span>
          <RouterLink :to="`/n/${relation.id}`" class="link">{{ relation.text }}</RouterLink>
        </li>
      </ul>
    </section>

    <section v-if="uniqueBacklinks.length" class="block">
      <h2 class="kicker">ここを参照しているノード</h2>
      <ul class="links">
        <li v-for="link in uniqueBacklinks" :key="link.node_id">
          <RouterLink :to="`/n/${link.node_id}`" class="link mono">{{ link.path }}</RouterLink>
        </li>
      </ul>
    </section>

    <NodeUsage :node-id="node.id" />

    <section v-if="fileLinks.length" class="block">
      <h2 class="kicker">このノードの添付</h2>
      <ul class="links">
        <li v-for="entry in fileLinks" :key="entry.file.id" class="file">
          <a
            :href="entry.href"
            class="link file-name"
            :target="entry.download ? undefined : '_blank'"
            :rel="entry.download ? undefined : 'noopener'"
            :download="entry.download ? entry.file.name : undefined"
          >{{ entry.file.name }}</a>
          <span class="file-meta tnum">
            {{ entry.label }} · {{ entry.size }}<template v-if="entry.file.status === 'archived'"> · 保管済み</template>
          </span>
        </li>
      </ul>
      <!-- 置き換え・外すは本文の書き換えなので編集画面でする（保存前に差分とプレビューを見られる、decisions §38） -->
      <RouterLink v-if="node.status !== 'archived'" :to="{ path: `/n/${node.id}/edit`, query: { attachments: '1' } }" class="link files-edit">置き換え・本文から外す</RouterLink>
    </section>

    <RouterLink v-if="relations.length || backlinks.length" :to="{ path: '/graph', query: { node: node.id } }" class="link graph-link">
      つながりを図で見る
    </RouterLink>
  </aside>
</template>

<style scoped>
.meta {
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
  font-size: var(--text-sm);
}

.kicker {
  margin: 0 0 var(--space-2);
}

.lease {
  margin: 0 0 var(--space-2);
  line-height: var(--leading-ui);
}
.lease-until {
  display: block;
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.muted {
  color: var(--color-muted);
}
.repo {
  font-size: var(--text-xs);
  overflow-wrap: anywhere;
}

.tldr {
  margin: 0;
  color: var(--color-ink);
  line-height: var(--leading-ui);
}

.props {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: var(--space-2) var(--space-3);
  margin: 0;
}
.props dt {
  color: var(--color-muted);
  font-size: var(--text-xs);
  padding-top: 1px;
}
.props dd {
  margin: 0;
  min-width: 0;
  overflow-wrap: anywhere;
}

.raw {
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  color: var(--color-muted);
}

.status-draft {
  border: var(--border-hairline) dashed var(--color-rule-2);
  border-radius: var(--radius-sm);
  padding: 0 var(--space-1);
}
.status-deprecated,
.status-archived {
  color: var(--color-muted);
}

.protected {
  margin-left: var(--space-2);
  font-size: var(--text-2xs);
  color: var(--color-muted);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-sm);
  padding: 0 var(--space-1);
}

.protect {
  margin-top: var(--space-2);
}
.protect-note {
  margin: 0 0 var(--space-2);
  font-size: var(--text-xs);
  color: var(--color-muted);
  line-height: var(--leading-ui);
}
.protect-error {
  margin: var(--space-2) 0 0;
  font-size: var(--text-xs);
  color: var(--color-rubric);
}

.tags {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
  list-style: none;
  margin: 0;
  padding: 0;
}

.links {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.file-name {
  overflow-wrap: anywhere;
}
.file-meta {
  display: block;
  font-size: var(--text-2xs);
  color: var(--color-muted);
}
.rel {
  font-size: var(--text-2xs);
  color: var(--color-muted);
  margin-right: var(--space-2);
}

.link {
  color: var(--color-ink-2);
  text-decoration: none;
}
.link:hover {
  color: var(--color-ink);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.props .link {
  margin-left: var(--space-2);
  font-size: var(--text-xs);
}
.graph-link {
  font-size: var(--text-xs);
  margin-top: calc(-1 * var(--space-3));
}
.mono {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}
.files-edit {
  display: inline-block;
  margin-top: var(--space-2);
  font-size: var(--text-xs);
}
</style>
