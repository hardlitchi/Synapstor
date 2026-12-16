import { sponsorOf, type NodeMeta, type Principal, type RevisionSnapshot } from '@synapstor/shared'
import type { KindGovernance } from '../plugins/host.js'

/**
 * =============================================================================
 * ガバナンス判定（decisions §7）
 * =============================================================================
 * 「この書き込みを head に反映するか、提案（state=proposed の版）として積むか」だけを決める。
 * 楽観ロックや検証はこの手前で済んでいる前提。判定を差し替えられるよう interface にしておくのは、
 * チームごとに「task も人の承認を要る」などの運用差が出ると見込んでいるため。
 */

export type GovernanceChange = 'create' | 'mutate' | 'archive'

export interface GovernanceInput {
  principal: Principal
  change: GovernanceChange
  /** いまの head。create のときは null。 */
  current: NodeMeta | null
  /** 書き込み後のスナップショット。 */
  next: RevisionSnapshot
  /** current（create なら next）の kind に登録されたガバナンス既定。 */
  kindGovernance: KindGovernance
  /**
   * current が task で、生きたリース（claim_task）があるときの担当。無ければ null / 省略。
   * agent_owned の「作成者だけが直接書ける」の例外に使う（下）。
   */
  lease?: { actor: string; expires_at: string } | null
  /**
   * current が引退（deprecated）していて、引退してからの版に人が書いたもの・人が承認したものがあるか。
   * 呼び手は、たどり切れないときも true にする（閉じる側に倒す）。引退していなければ false / 省略。
   */
  retiredByHuman?: boolean
}

export interface GovernanceDecision {
  action: 'apply' | 'propose'
  /** なぜそうなったか（英語。MCP の text にそのまま出す）。 */
  reason: string
}

export interface GovernancePolicy {
  decide(input: GovernanceInput): GovernanceDecision
}

export const defaultGovernancePolicy: GovernancePolicy = {
  decide({ principal, change, current, next, kindGovernance, lease, retiredByHuman }) {
    // 人の書き込みは常に反映する。承認者も人なので、自分の変更を自分で承認させる手間に意味が無い
    if (principal.role === 'human') return { action: 'apply', reason: 'human edits apply directly' }
    // 新規作成は守るべき既存の内容が無いので、エージェントでも直接
    if (change === 'create' || current === null) return { action: 'apply', reason: 'new node' }

    if (current.protected) return { action: 'propose', reason: 'node is protected; a human must approve agent changes' }
    // 人が引退にしたものをエージェントが黙って現役に戻せないように（decisions §28）。agent_owned の task でも、
    // 作成者のエージェントが「まだ要る」と判断して戻すなら、人に見せる提案にする
    // 見るのは「引退に人が関わったか」で、head の作者ではない（エージェントの提案を人が承認した引退も含む）。head の作者で見ると、エージェントが引退したノードの
    // 本文を 1 回直して（head の作者が自分になる）から戻せば、人の判断を承認なしで覆せてしまう
    if (current.status === 'deprecated' && retiredByHuman === true && next.status !== 'deprecated') {
      return { action: 'propose', reason: `a human retired this ${current.kind}; reviving it needs human approval` }
    }

    switch (kindGovernance) {
      case 'human_review':
        if (current.created_by.startsWith('human:')) {
          return { action: 'propose', reason: `${current.kind} created by a human; a human must approve agent changes` }
        }
        if (current.status === 'active') {
          return { action: 'propose', reason: `active ${current.kind}; a human must approve agent changes` }
        }
        return { action: 'apply', reason: `draft ${current.kind} created by an agent` }
      case 'agent_owned': {
        // 編集権の例外: 生きたリースがあれば、作成者ではなく担当が持ち主になる。作成者が落ちたあと別の
        // エージェントが claim_task で引き継いで書き進められるように。逆に作成者でも担当でなければ提案にする
        // （落ちたと思われた作成者が戻ってきて、引き継いだ側の作業を黙って上書きしないため）。
        // 人が作った task は例外の外に置く。claim_task は誰でも呼べるので、担当になっただけで人の書いた
        // 内容をエージェントが直接書き換えられると、取るだけで人の承認を飛ばせてしまうため
        if (lease && !current.created_by.startsWith('human:')) {
          if (lease.actor === principal.actor) return { action: 'apply', reason: `you hold the lease on this ${current.kind}` }
          return { action: 'propose', reason: `${current.kind} is claimed by ${lease.actor} until ${lease.expires_at}; changes by others need approval` }
        }
        if (current.created_by === principal.actor) return { action: 'apply', reason: `your own ${current.kind}` }
        // 同じ人間スポンサー（decisions §30）配下のエージェント同士なら memory / scratchpad は直接更新できる。
        // task はリース（claim_task）による排他を優先するため、別エージェントからは claim_task を通させる
        const callerSponsor = sponsorOf(principal)
        if (current.kind !== 'task' && current.sponsor && callerSponsor && current.sponsor === callerSponsor) {
          return { action: 'apply', reason: `${current.kind} shared under your sponsor (${callerSponsor})` }
        }
        return { action: 'propose', reason: `${current.kind} owned by ${current.created_by}; changes by others need approval` }
      }
      case 'open':
        return { action: 'apply', reason: `${current.kind} is open for direct edits` }
    }
  },
}
