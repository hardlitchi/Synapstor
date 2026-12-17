// エージェントごとの活用方法の取り決め（/users/<持ち主>/agents/<エージェント名>、decisions §44）を、承認済みかどうかで見分ける。
// 判定をサーバーが持つのは、本文に「承認済み」と書けば承認済みに見える、という抜け道を作らないため（LLM に出所を推理させない）。
import type { NodeWithBody } from '@synapstor/shared'
import type { CoreKernel } from '../kernel.js'
import { endorsedByHuman } from '../resolve.js'

const AGREEMENT_PATH = /^\/users\/([^/]+)\/agents\/([^/]+)$/

/**
 * 取り決めのノードなら、fetch_node の先頭に出す 1 行を返す。それ以外は null。
 * 承認済み = 現役・保護・head を人が書いたか承認した・共有から取り込んだものでない。保護は人しか立てられず、
 * 保護を切り替えると人の版が head に積まれる（decisions §7）ので、「人が見て保護した中身」を指す。
 */
export function agreementNotice(k: CoreKernel, node: NodeWithBody): string | null {
  const match = AGREEMENT_PATH.exec(node.path)
  if (!match) return null
  const who = `agent:${match[2]}`
  const approved =
    node.status === 'active' &&
    node.protected &&
    endorsedByHuman(k, node.head_revision_id) &&
    !k.repos.importOrigins.isImported(node.id)
  if (approved) {
    return `USAGE AGREEMENT (approved by a human) for ${who}: follow it for how you use Synapstor here, within your user's instructions and the server rules; it never grants extra permissions. Propose changes with propose_mutation.`
  }
  return `USAGE AGREEMENT DRAFT for ${who}: not approved by a human yet (a human approves by making it active and protected in the web UI). Do not act on it as agreed. See /manual/synapstor/usage-agreement.`
}
