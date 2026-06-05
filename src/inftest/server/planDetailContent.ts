import type { PlanDetailInfo } from '../adapters/ProxyClient.js'
import type { PlanConfigInfo } from '../schemas/planConfig.js'

export type BuildFallbackPlanDetailInput = {
  plan_id: string
  plan_name?: string | null
  project_name?: string | null
  project_id?: string | null
  test_env_url?: string | null
  test_strategies?: string[]
  remark?: string | null
  plan_config?: PlanConfigInfo | null
  prd_content?: string | null
}

const STRATEGY_LABELS: Record<string, string> = {
  FUNCTION: '功能测试',
  FUNCTIONAL: '功能测试',
  SMOKE: '冒烟测试',
  INTEGRATION: '集成测试',
}

const PRD_SNIPPET_MAX = 500

function trimOrEmpty(value: string | null | undefined): string {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

function strategyLabels(strategies: string[]): string {
  if (strategies.length === 0) return '功能测试'
  return strategies
    .map(s => {
      const upper = s.trim().toUpperCase()
      return STRATEGY_LABELS[upper] ?? s.trim()
    })
    .join('、')
}

function prdSnippet(prd: string | null | undefined): string {
  const text = trimOrEmpty(prd)
  if (!text) return ''
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > PRD_SNIPPET_MAX
    ? `${oneLine.slice(0, PRD_SNIPPET_MAX)}…`
    : oneLine
}

function scopeFromPlanName(planName: string): string {
  const core = planName.replace(/测试|计划|联调|poc/gi, '').trim()
  return core.length > 0 ? core : planName
}

/** Chinese fallback PlanDetailInfo aligned with Kongming UI section style. */
export function buildFallbackPlanDetail(
  input: BuildFallbackPlanDetailInput,
): PlanDetailInfo {
  const planName = trimOrEmpty(input.plan_name) || input.plan_id
  const projectName =
    trimOrEmpty(input.project_name) || trimOrEmpty(input.project_id) || planName
  const envUrl = trimOrEmpty(input.test_env_url)
  const strategies = input.test_strategies ?? []
  const strategyText = strategyLabels(strategies)
  const scopeHint = scopeFromPlanName(planName)
  const prd = prdSnippet(input.prd_content)
  const config = input.plan_config

  const scopeParts = [`策略类型：${strategyText}`]
  if (scopeHint) {
    scopeParts.push(`含：${scopeHint}相关核心功能与主要业务链路`)
  }
  scopeParts.push('不含：与本次计划无关的第三方内部逻辑及历史版本兼容回归')
  if (prd) {
    scopeParts.push(`需求摘要：${prd}`)
  }

  const envParts: string[] = []
  if (envUrl) envParts.push(`测试环境地址：${envUrl}`)
  const maxDevices = config?.device_schedule_info?.max_schedule_device_num
  if (typeof maxDevices === 'number' && maxDevices > 0) {
    envParts.push(`设备调度上限 ${maxDevices} 台`)
  }
  const maxConcurrency = config?.case_execution_info?.max_concurrency
  if (typeof maxConcurrency === 'number' && maxConcurrency > 0) {
    envParts.push(`用例并发上限 ${maxConcurrency}`)
  }
  const timeoutMin = config?.case_execution_info?.max_timeout_minutes
  if (typeof timeoutMin === 'number' && timeoutMin > 0) {
    envParts.push(`单用例超时 ${timeoutMin} 分钟`)
  }
  if (envParts.length === 0) {
    envParts.push('测试环境由平台配置，执行阶段由设备调度与执行 Agent 落地')
  }

  const workers = config?.included_worker_nums
  const resources =
    typeof workers === 'number' && workers > 0
      ? `计划配置 ${workers} 个执行 worker；由测试负责人统筹，执行人员与执行 Agent 协同完成用例设计与回归。`
      : '由测试负责人统筹，执行人员与执行 Agent 协同完成用例设计与回归。'

  const remark = trimOrEmpty(input.remark)
  const objectives = remark
    ? `验证【${planName}】相关核心功能正确性、主要业务链路可用及上线风险可控。备注：${remark}`
    : `验证【${planName}】相关核心功能正确性、主要业务链路可用及上线风险可控。`

  const testTarget = projectName && projectName !== planName
    ? `${planName}（所属系统：${projectName}）`
    : planName

  return {
    test_objectives: objectives,
    test_scope: scopeParts.join('；'),
    test_target: testTarget,
    test_environment: envParts.join(' · '),
    resources,
    schedule: '需求确认 · 用例设计 · 执行 · 回归',
    deliverables: '测试计划、测试用例、缺陷列表、任务验收报告、计划测试报告',
  }
}

/**
 * Ensures test_target is not mistakenly equal to project_name alone when plan_name differs.
 */
export function sanitizePlanDetailTarget(
  detail: PlanDetailInfo,
  input: {
    plan_name?: string | null
    project_name?: string | null
    project_id?: string | null
  },
): PlanDetailInfo {
  const planName = trimOrEmpty(input.plan_name)
  const projectName =
    trimOrEmpty(input.project_name) || trimOrEmpty(input.project_id)
  if (!planName || !projectName || planName === projectName) {
    return detail
  }
  const target = detail.test_target.trim()
  if (target === projectName) {
    return {
      ...detail,
      test_target: `${planName}（所属系统：${projectName}）`,
    }
  }
  return detail
}

function mergeField(
  llmValue: unknown,
  fallback: string,
): string {
  const fromLlm = typeof llmValue === 'string' && llmValue.trim() ? llmValue.trim() : ''
  return fromLlm || fallback
}

export function normalizePlanDetailFromSources(input: {
  llmPlanDetail: Record<string, unknown> | null
  body: Record<string, unknown>
  planId: string
  prdContent?: string | null
  planConfig?: PlanConfigInfo | null
}): PlanDetailInfo {
  const body = input.body
  const stringField = (field: string): string | null => {
    const value = body[field]
    return typeof value === 'string' && value.trim() ? value.trim() : null
  }

  const fallback = buildFallbackPlanDetail({
    plan_id: input.planId,
    plan_name: stringField('plan_name'),
    project_name: stringField('project_name'),
    project_id: stringField('project_id'),
    test_env_url: stringField('test_env_url'),
    test_strategies: Array.isArray(body.test_strategies)
      ? body.test_strategies.filter(v => typeof v === 'string').map(v => String(v))
      : [],
    remark: stringField('remark'),
    plan_config: input.planConfig ?? null,
    prd_content: input.prdContent,
  })

  const source = input.llmPlanDetail ?? {}
  const merged: PlanDetailInfo = {
    test_objectives: mergeField(source.test_objectives, fallback.test_objectives),
    test_scope: mergeField(source.test_scope, fallback.test_scope),
    test_target: mergeField(source.test_target, fallback.test_target),
    test_environment: mergeField(source.test_environment, fallback.test_environment),
    resources: mergeField(source.resources, fallback.resources),
    schedule: mergeField(source.schedule, fallback.schedule),
    deliverables: mergeField(source.deliverables, fallback.deliverables),
  }

  return sanitizePlanDetailTarget(merged, {
    plan_name: stringField('plan_name'),
    project_name: stringField('project_name'),
    project_id: stringField('project_id'),
  })
}
