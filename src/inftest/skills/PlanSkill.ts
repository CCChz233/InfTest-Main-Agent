import { ProxyClient } from '../adapters/ProxyClient.js'
import { WorkspaceManager } from '../adapters/WorkspaceManager.js'
import { buildPlanDag } from './staticArtifacts.js'
import type { InfTestSkill, SkillInput, SkillResult } from './types.js'

function pickOptionalString(
  record: Record<string, unknown>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

export class PlanSkill implements InfTestSkill {
  readonly name = 'PlanSkill'
  readonly stage = 'PLANNING' as const

  constructor(
    private readonly workspaceManager = new WorkspaceManager(),
    private readonly proxyClient = new ProxyClient(),
  ) {}

  async run(input: SkillInput): Promise<SkillResult> {
    const taskDetail = await this.proxyClient.getTaskDetail(input.task_id)
    const raw = taskDetail as Record<string, unknown>
    const taskName =
      pickOptionalString(raw, 'task_name') ?? taskDetail.task_target ?? input.task_id
    const planId = pickOptionalString(raw, 'plan_id', 'plan_uuid') ?? input.task_id
    const planName =
      pickOptionalString(raw, 'plan_name') ?? taskName

    const enrichedDetail = {
      ...taskDetail,
      task_name: taskName,
      plan_id: planId,
      plan_name: planName,
    }

    const taskDetailPath = await this.workspaceManager.writeJson(
      input.workspace,
      'input/task_detail.json',
      enrichedDetail,
    )
    const planPath = await this.workspaceManager.writeJson(
      input.workspace,
      'plan.json',
      buildPlanDag(input.task_id, { plan_id: planId, plan_name: planName }),
    )
    return {
      status: 'SUCCESS',
      artifacts: {
        task_detail: taskDetailPath,
        plan: planPath,
      },
      message: `Plan generated for ${taskDetail.task_target}`,
    }
  }
}
