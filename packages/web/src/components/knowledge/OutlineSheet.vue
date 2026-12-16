<script setup lang="ts">
import type { OutlineEntry } from '@synapstor/shared'
import { nextTick, ref } from 'vue'

import OutlineNav from './OutlineNav.vue'

/**
 * 狭い画面の「目次」ボタンと、押すと下から出る目次のシート。狭い画面では情報欄が本文の下に回り、
 * 目次も本文を読み終えた後にしか見えないので、読んでいる途中でもいつでも開けるよう画面の右下に置く。
 */

defineProps<{ outline: OutlineEntry[] }>()

const dialog = ref<HTMLDialogElement | null>(null)

async function open(): Promise<void> {
  if (!dialog.value || dialog.value.open) return
  dialog.value.showModal()
  await nextTick()
  // 長い目次でも、いま読んでいる節がシートの見える範囲に入った状態で開く
  dialog.value.querySelector<HTMLElement>('[aria-current="location"]')?.scrollIntoView({ block: 'center' })
}

function close(): void {
  dialog.value?.close()
}

/** シートの外（::backdrop）を押したら閉じる。<dialog> 自身が押されたときだけが背景。 */
function onDialogClick(event: MouseEvent): void {
  if (event.target === dialog.value) close()
}
</script>

<template>
  <button type="button" class="toc-fab" aria-haspopup="dialog" @click="open">目次</button>
  <dialog ref="dialog" class="toc-sheet" aria-label="目次" @click="onDialogClick">
    <div class="sheet-body">
      <!-- 飛ぶ前に閉じる。開いたままだと、モーダルの裏で本文が動くだけで読む人には見えない -->
      <OutlineNav :outline="outline" @jump="close" />
      <!-- 長い目次でも探さずに済むよう、閉じるは見出しの横（シートの右上）に置く -->
      <button type="button" class="btn btn-ghost sheet-close" @click="close">閉じる</button>
    </div>
  </dialog>
</template>

<style scoped>
/* 本文の上に浮かぶ小さなボタン。机の一段上の地に墨の文字で、主ボタン（金）にはしない（その画面の主は「編集する」） */
.toc-fab {
  position: fixed;
  right: var(--space-4);
  bottom: calc(var(--space-4) + env(safe-area-inset-bottom));
  z-index: 20;
  min-width: var(--size-tap);
  min-height: var(--size-tap);
  padding: 0 var(--space-4);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: 999px;
  background: var(--color-desk-2);
  color: var(--color-ink);
  font-family: var(--font-ui);
  font-size: var(--text-sm);
  box-shadow: var(--shadow-md);
  cursor: pointer;
}
.toc-fab:hover {
  border-color: var(--color-control);
}

/* 下のタブバーがある幅では、その上に置く（App.vue が本文の下に空けているのと同じ高さ） */
@media (max-width: 720px) {
  .toc-fab {
    bottom: calc(var(--size-tap-lg) + var(--space-3) + env(safe-area-inset-bottom));
  }
}

/* 下から出るシート。片手で押せるよう画面の下半分に寄せる */
.toc-sheet {
  inset: auto 0 0 0;
  width: 100%;
  max-width: 560px;
  max-height: 70vh;
  margin: 0 auto;
  padding: 0;
  border: var(--border-hairline) solid var(--color-rule-2);
  border-bottom: 0;
  border-radius: var(--radius-lg) var(--radius-lg) 0 0;
  background: var(--color-desk-2);
  color: var(--color-ink);
  box-shadow: var(--shadow-md);
  font-family: var(--font-ui);
  font-size: var(--text-sm);
  overflow-y: auto;
  overscroll-behavior: contain;
}
.toc-sheet::backdrop {
  background: var(--color-scrim-soft);
}
.sheet-body {
  position: relative;
  padding: var(--space-4) var(--space-4) calc(var(--space-4) + env(safe-area-inset-bottom));
}
.sheet-close {
  position: absolute;
  top: var(--space-1);
  right: var(--space-2);
  min-height: var(--size-tap);
}
</style>
