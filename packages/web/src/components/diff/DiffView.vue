<script setup lang="ts">
import { parsePatch } from '@synapstor/markdown-core'
import { computed, ref, watch } from 'vue'

import { useMediaQuery } from '@/composables/useMediaQuery'

/**
 * unified diff の文字列を、1 列（unified）か左右（split）で見せる。
 *
 * サーバーは差分を unified diff の文字列で返す（DiffResponse.diff、衝突時の diff_base_to_head）。
 * 画面で行の対応を計算し直さず、その文字列を markdown-core の parsePatch で読むだけにしている。
 * サーバーとエージェントが見ている差分と、人が見ている差分を同じものにするため。
 *
 * 狭い画面では左右に並べると 1 列が 10 字ほどになって読めないので、既定を 1 列にする。
 */

const props = withDefaults(
  defineProps<{
    diff: string
    /** 見出しに出す説明（「r3 → r5」など） */
    caption?: string
  }>(),
  { caption: '' },
)

const narrow = useMediaQuery('(max-width: 720px)')
const mode = ref<'unified' | 'split'>(narrow.value ? 'unified' : 'split')
watch(narrow, (isNarrow) => {
  if (isNarrow) mode.value = 'unified'
})

interface Row {
  kind: 'ctx' | 'add' | 'del' | 'hunk'
  oldNo: number | null
  newNo: number | null
  text: string
}

interface SplitRow {
  kind: 'pair' | 'hunk'
  left: { no: number | null; text: string; kind: 'ctx' | 'del' | 'empty' } | null
  right: { no: number | null; text: string; kind: 'ctx' | 'add' | 'empty' } | null
  text?: string
}

const rows = computed<Row[]>(() => {
  const out: Row[] = []
  for (const patch of parsePatch(props.diff)) {
    for (const hunk of patch.hunks) {
      out.push({ kind: 'hunk', oldNo: null, newNo: null, text: `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@` })
      let oldNo = hunk.oldStart
      let newNo = hunk.newStart
      for (const line of hunk.lines) {
        const mark = line[0]
        const text = line.slice(1)
        if (mark === '+') out.push({ kind: 'add', oldNo: null, newNo: newNo++, text })
        else if (mark === '-') out.push({ kind: 'del', oldNo: oldNo++, newNo: null, text })
        else if (mark === ' ') out.push({ kind: 'ctx', oldNo: oldNo++, newNo: newNo++, text })
        // `\ No newline at end of file` は行ではないので出さない
      }
    }
  }
  return out
})

/** 消した行と足した行を、変更のかたまりごとに左右へ並べる。 */
const splitRows = computed<SplitRow[]>(() => {
  const out: SplitRow[] = []
  let dels: Row[] = []
  let adds: Row[] = []
  const flush = () => {
    const n = Math.max(dels.length, adds.length)
    for (let i = 0; i < n; i += 1) {
      const d = dels[i]
      const a = adds[i]
      out.push({
        kind: 'pair',
        left: d ? { no: d.oldNo, text: d.text, kind: 'del' } : { no: null, text: '', kind: 'empty' },
        right: a ? { no: a.newNo, text: a.text, kind: 'add' } : { no: null, text: '', kind: 'empty' },
      })
    }
    dels = []
    adds = []
  }
  for (const row of rows.value) {
    if (row.kind === 'del') dels.push(row)
    else if (row.kind === 'add') adds.push(row)
    else {
      flush()
      if (row.kind === 'hunk') out.push({ kind: 'hunk', left: null, right: null, text: row.text })
      else out.push({ kind: 'pair', left: { no: row.oldNo, text: row.text, kind: 'ctx' }, right: { no: row.newNo, text: row.text, kind: 'ctx' } })
    }
  }
  flush()
  return out
})

const stats = computed(() => ({
  add: rows.value.filter((row) => row.kind === 'add').length,
  del: rows.value.filter((row) => row.kind === 'del').length,
}))
</script>

<template>
  <div class="diff">
    <div class="diff-head">
      <span v-if="caption" class="caption">{{ caption }}</span>
      <span class="stat tnum"><span class="plus">+{{ stats.add }}</span> <span class="minus">−{{ stats.del }}</span></span>
      <span class="spacer" />
      <div class="seg" role="group" aria-label="差分の見せかた">
        <button type="button" class="seg-opt" :class="{ on: mode === 'unified' }" @click="mode = 'unified'">1 列</button>
        <button type="button" class="seg-opt" :class="{ on: mode === 'split' }" :disabled="narrow" @click="mode = 'split'">左右</button>
      </div>
    </div>

    <p v-if="rows.length === 0" class="empty">本文の違いはありません</p>

    <div v-else class="scroll">
      <table v-if="mode === 'unified'" class="lines">
        <colgroup><col class="c-no" /><col class="c-no" /><col /></colgroup>
        <tbody>
          <tr v-for="(row, index) in rows" :key="index" :class="row.kind">
            <template v-if="row.kind === 'hunk'">
              <td colspan="3" class="hunk-text">{{ row.text }}</td>
            </template>
            <template v-else>
              <td class="no tnum">{{ row.oldNo ?? '' }}</td>
              <td class="no tnum">{{ row.newNo ?? '' }}</td>
              <td class="code"><span class="sign">{{ row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : ' ' }}</span>{{ row.text }}</td>
            </template>
          </tr>
        </tbody>
      </table>

      <!-- 1 行目が見出し（colspan）でも列幅が崩れないよう、幅は colgroup で決める -->
      <table v-else class="lines split">
        <colgroup><col class="c-no" /><col /><col class="c-no" /><col /></colgroup>
        <tbody>
          <tr v-for="(row, index) in splitRows" :key="index" :class="{ hunk: row.kind === 'hunk' }">
            <template v-if="row.kind === 'hunk'">
              <td colspan="4" class="hunk-text">{{ row.text }}</td>
            </template>
            <template v-else>
              <td class="no tnum" :class="row.left?.kind">{{ row.left?.no ?? '' }}</td>
              <td class="code half" :class="row.left?.kind">{{ row.left?.text }}</td>
              <td class="no tnum" :class="row.right?.kind">{{ row.right?.no ?? '' }}</td>
              <td class="code half" :class="row.right?.kind">{{ row.right?.text }}</td>
            </template>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.diff {
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-md);
  background: var(--color-paper);
  min-width: 0;
}

.diff-head {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-2) var(--space-3);
  border-bottom: var(--border-hairline) solid var(--color-rule);
  background: var(--color-desk);
  font-size: var(--text-xs);
  flex-wrap: wrap;
}
.caption {
  font-family: var(--font-mono);
  color: var(--color-ink-2);
}
.plus {
  color: var(--color-diff-add-mark);
}
.minus {
  color: var(--color-diff-del-mark);
}

.seg-opt {
  font-size: var(--text-xs);
}

.empty {
  margin: 0;
  padding: var(--space-4);
  color: var(--color-muted);
  font-size: var(--text-sm);
}

.scroll {
  overflow-x: auto;
}

.lines {
  width: 100%;
  border-collapse: collapse;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: 1.6;
  table-layout: fixed;
}
.c-no {
  width: var(--size-control-lg);
}

.no {
  padding: 0 var(--space-2);
  text-align: right;
  color: var(--color-muted);
  user-select: none;
  vertical-align: top;
  white-space: nowrap;
}

.code {
  padding: 0 var(--space-2);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--color-ink);
}
.sign {
  display: inline-block;
  width: 1.2em;
  color: var(--color-muted);
  user-select: none;
}

tr.add,
td.add {
  background: var(--color-diff-add);
}
tr.add .sign {
  color: var(--color-diff-add-mark);
}
tr.del,
td.del {
  background: var(--color-diff-del);
}
tr.del .sign {
  color: var(--color-diff-del-mark);
}
td.empty {
  background: var(--color-paper-2);
}

.hunk-text {
  padding: var(--space-1) var(--space-2);
  color: var(--color-muted);
  background: var(--color-desk);
  border-top: var(--border-hairline) solid var(--color-rule);
  border-bottom: var(--border-hairline) solid var(--color-rule);
}
</style>
