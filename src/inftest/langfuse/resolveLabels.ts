import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { logForDebugging } from 'src/utils/debug.js'
import type { InfTestTraceLabels, PartialInfTestTraceLabels } from './types.js'

function readJsonIfExists(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

function pickString(obj: Record<string, unknown> | null, ...keys: string[]): string {
  if (!obj) return ''
  for (const key of keys) {
    const value = obj[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return ''
}

/** Ensure all four metadata keys are non-empty (ingest drops empty strings). */
export function applyQuadFallback(
  labels: InfTestTraceLabels,
  taskTarget = '',
): InfTestTraceLabels {
  const task_id = labels.task_id
  const task_name = labels.task_name || taskTarget || task_id
  const plan_id = labels.plan_id || task_id
  const plan_name = labels.plan_name || task_name || taskTarget || task_id
  return { task_id, task_name, plan_id, plan_name }
}

function mergeFromSources(
  taskId: string,
  taskDetail: Record<string, unknown> | null,
  casePublish: Record<string, unknown> | null,
  plan: Record<string, unknown> | null,
): InfTestTraceLabels {
  let task_name = ''
  let plan_id = ''
  let plan_name = ''

  for (const source of [taskDetail, casePublish]) {
    if (!source) continue
    task_name ||= pickString(source, 'task_name', 'task_target')
    plan_id ||= pickString(source, 'plan_id', 'plan_uuid')
    plan_name ||= pickString(source, 'plan_name')
  }

  if (plan) {
    plan_id ||= pickString(plan, 'plan_id', 'plan_uuid', 'id')
    plan_name ||= pickString(plan, 'plan_name', 'title')
  }

  if (!task_name) {
    task_name = taskId
    logForDebugging(
      `[inftest/langfuse] task_name missing for ${taskId}, using task_id as fallback`,
    )
  }

  const taskTarget = pickString(taskDetail, 'task_target')
  return applyQuadFallback(
    { task_id: taskId, task_name, plan_id, plan_name },
    taskTarget,
  )
}

/** Resolve task/plan quad from workspace JSON artifacts. */
export function resolveInfTestTraceLabels(
  workspace: string,
  taskId: string,
  overrides: PartialInfTestTraceLabels = { task_id: taskId },
): InfTestTraceLabels {
  const taskDetail = readJsonIfExists(join(workspace, 'input', 'task_detail.json'))
  const casePublish = readJsonIfExists(
    join(workspace, 'input', 'case_publish_request.json'),
  )
  const plan = readJsonIfExists(join(workspace, 'plan.json'))

  const merged = mergeFromSources(taskId, taskDetail, casePublish, plan)
  const taskTarget = pickString(taskDetail, 'task_target')

  const patched: InfTestTraceLabels = {
    task_id: overrides.task_id ?? merged.task_id,
    task_name: overrides.task_name ?? merged.task_name,
    plan_id: overrides.plan_id ?? merged.plan_id,
    plan_name: overrides.plan_name ?? merged.plan_name,
  }

  return applyQuadFallback(patched, taskTarget)
}

export function mergeInfTestTraceLabels(
  base: InfTestTraceLabels,
  patch: PartialInfTestTraceLabels,
): InfTestTraceLabels {
  return applyQuadFallback({
    task_id: patch.task_id ?? base.task_id,
    task_name: patch.task_name ?? base.task_name,
    plan_id: patch.plan_id ?? base.plan_id,
    plan_name: patch.plan_name ?? base.plan_name,
  })
}
