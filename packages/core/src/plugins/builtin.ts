import { definePlugin, type KindGovernance } from './host.js'

/**
 * 組込みの kind（shared の BUILTIN_KINDS）。プラグインと同じ registerKind で登録する（decisions §15）。
 *
 * frontmatter スキーマは付けていない。組込み kind の共通の制約（path・tags・tldr など）は
 * shared の node.ts のスキーマで全 kind に掛かっており、kind 固有の追加制約がまだ無いため。
 */
const BUILTIN: Array<{ name: string; description: string; governance: KindGovernance }> = [
  {
    name: 'spec',
    description: 'Specification. Agent edits to human-created or active specs become proposals for human review.',
    governance: 'human_review',
  },
  {
    name: 'adr',
    description: 'Architecture decision record. Same review rule as spec.',
    governance: 'human_review',
  },
  {
    name: 'task',
    description: 'Work item with an end. Tag state:todo|doing|blocked|done (open tasks stay on the dashboard until state:done). Not for handoffs or ledgers (use memory). The agent that created it may update it directly; others propose.',
    governance: 'agent_owned',
  },
  {
    name: 'memory',
    description: 'Long-lived notes an agent keeps for itself. Owner agent updates directly.',
    governance: 'agent_owned',
  },
  {
    name: 'scratchpad',
    description: 'Short-lived working notes. Owner agent updates directly.',
    governance: 'agent_owned',
  },
  {
    name: 'project',
    description: 'A project shown on the status dashboard. Report progress with report_status (target project).',
    governance: 'human_review',
  },
  {
    name: 'app',
    description: 'An application shown on the status dashboard. Report progress with report_status (target app).',
    governance: 'human_review',
  },
  {
    // 引退（decisions §46、shared の RETIRED_KINDS）。既にあるノードのために登録だけ残し、新しくは作れない
    name: 'architecture',
    description: 'Retired (former architecture map). Existing nodes stay readable and editable; new ones cannot be created. Draw diagrams with ```mermaid in a spec or memory.',
    governance: 'human_review',
  },
]

export const builtinKindsPlugin = definePlugin({
  name: 'core',
  setup(ctx) {
    for (const kind of BUILTIN) {
      ctx.registerKind({ name: kind.name, description: kind.description, governanceDefault: kind.governance })
    }
  },
})
