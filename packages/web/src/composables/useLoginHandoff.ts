import type { IssueTicketRequest, LoginHandoffKind, LoginTicketResponse } from '@synapstor/shared'
import { computed, onBeforeUnmount, ref } from 'vue'

import { api } from '@/api'

/**
 * 別の端末（スマホ）へ渡す 1 回限りのログイン URL と、その QR コード。
 *
 * QR はこのブラウザの中で組む（qrcode）。URL にはチケットが入っているので、QR を作る外のサービスへは
 * 決して送らない。SVG は利用者の入力ではなくライブラリが組んだものだが、v-html で DOM に差し込まず、
 * data: URL にして <img> に入れる。<img> の SVG はスクリプトを動かせず、CSP（img-src に data: を許可済み）
 * も緩めずに済むため。
 */

/** 押すたびに新しいチケットを出す。チケットは serve で 1 回限り・10 分。 */
export function useLoginHandoff() {
  const ticket = ref<LoginTicketResponse | null>(null)
  const qrSrc = ref<string | null>(null)
  const busy = ref(false)
  const error = ref<string | null>(null)
  /** 期限の判定に使う「いま」。1 秒ごとに進め、残り時間の表示を動かす。 */
  const now = ref(Date.now())
  /** この端末の時計での期限。expires_at（serve の時計）から、受け取った時点の残りに直して持つ。 */
  const deadline = ref(0)
  let timer: ReturnType<typeof setInterval> | null = null

  const remainingMs = computed(() => (ticket.value ? Math.max(0, deadline.value - now.value) : 0))
  const expired = computed(() => ticket.value !== null && remainingMs.value <= 0)
  const remainingLabel = computed(() => {
    const total = Math.ceil(remainingMs.value / 1000)
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
  })

  async function setTicket(issued: LoginTicketResponse): Promise<void> {
    busy.value = true
    error.value = null
    try {
      qrSrc.value = await qrDataUrl(issued.login_url)
      ticket.value = issued
      now.value = Date.now()
      deadline.value = now.value + remainingAtReceipt(issued.expires_at, now.value)
      startTimer()
    } catch (e) {
      ticket.value = null
      qrSrc.value = null
      error.value = e instanceof Error ? e.message : String(e)
    } finally {
      busy.value = false
    }
  }

  async function issue(request?: IssueTicketRequest): Promise<void> {
    busy.value = true
    error.value = null
    try {
      const issued = await api().issueLoginUrl(request)
      // 先に QR を組んでから差し替える（古い QR と新しい URL が一瞬食い違わないように）
      qrSrc.value = await qrDataUrl(issued.login_url)
      ticket.value = issued
      now.value = Date.now()
      deadline.value = now.value + remainingAtReceipt(issued.expires_at, now.value)
      startTimer()
    } catch (e) {
      ticket.value = null
      qrSrc.value = null
      error.value = e instanceof Error ? e.message : String(e)
    } finally {
      busy.value = false
    }
  }

  /** 閉じたら URL を画面から消す（チケット自体は serve で 10 分後に消える。取り消しの API は持たない）。 */
  function clear(): void {
    ticket.value = null
    qrSrc.value = null
    error.value = null
    stopTimer()
  }

  function startTimer(): void {
    stopTimer()
    timer = setInterval(() => {
      now.value = Date.now()
      if (remainingMs.value <= 0) stopTimer()
    }, 1000)
  }

  function stopTimer(): void {
    if (timer) clearInterval(timer)
    timer = null
  }

  onBeforeUnmount(stopTimer)

  return { ticket, qrSrc, busy, error, expired, remainingLabel, setTicket, issue, clear }
}

/** チケットの寿命の上限（serve の LOGIN_TICKET_TTL_MS と同じ）。 */
const TICKET_TTL_MS = 10 * 60 * 1000

/**
 * 受け取った時点の残り時間。PC の時計が serve とずれていると expires_at との差がおかしくなるので、
 * 0 以下や 10 分超えは 10 分とみなす（出した直後に受け取っているので、ほぼ 10 分のはず）。
 */
function remainingAtReceipt(expiresAt: string, now: number): number {
  const ms = Date.parse(expiresAt) - now
  return ms > 0 && ms <= TICKET_TTL_MS ? ms : TICKET_TTL_MS
}

/** QR コードの SVG を data: URL に。白地に黒で組む（暗い配色でもカメラが読めるように、色は画面に合わせない）。 */
export async function qrDataUrl(text: string): Promise<string> {
  const { default: QRCode } = await import('qrcode')
  const svg = await QRCode.toString(text, { type: 'svg', margin: 2, errorCorrectionLevel: 'M', color: { dark: '#000000', light: '#ffffff' } })
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

/** ボタンの文言。http の閉じたネットワークではパスキーを使えないので「ログイン」と呼ぶ（パスキーを約束しない）。 */
export function handoffButtonLabel(kind: LoginHandoffKind, context: 'settings' | 'enroll'): string {
  if (kind === 'login') return 'スマホでログイン'
  return context === 'enroll' ? 'スマホで登録する' : 'スマホで追加'
}
