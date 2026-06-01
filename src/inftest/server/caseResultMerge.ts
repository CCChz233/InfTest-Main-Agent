import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { extractCaseResultRows } from './reportTaskLogFormat.js'
import {
  CASE_QUEUE_MERGED_REL_PATH,
  caseQueueMergedResultPath,
} from './caseExecutionQueue.js'

export type MergedCaseResult = {
  task_id: string
  cases: Record<string, unknown>[]
  token_consumption?: Record<string, unknown>
}

function isPassStatus(value: unknown): boolean {
  const normalized = String(value ?? '').trim().toLowerCase()
  return ['pass', 'passed', 'success', 'completion', 'ok'].includes(normalized)
}

export function isCaseResultFailure(payload: unknown): boolean {
  const rows = extractCaseResultRows(payload)
  if (rows.length === 0) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return true
    }
    const record = payload as Record<string, unknown>
    if ('status' in record) {
      return !isPassStatus(record.status)
    }
    return true
  }
  return rows.some(row => !isPassStatus(row.status))
}

export function parseCaseResultPayload(raw: string): Record<string, unknown> {
  return JSON.parse(raw) as Record<string, unknown>
}

export function mergeCaseResults(
  accumulated: MergedCaseResult | null,
  sliceRaw: string,
  taskId: string,
): MergedCaseResult {
  const slicePayload = parseCaseResultPayload(sliceRaw)
  const sliceRows = extractCaseResultRows(slicePayload)
  const existingRows = accumulated?.cases ?? []
  const byCaseId = new Map<string, Record<string, unknown>>()
  for (const row of existingRows) {
    const caseId = String(row.case_id ?? '')
    if (caseId) byCaseId.set(caseId, row)
  }
  for (const row of sliceRows) {
    const caseId = String(row.case_id ?? '')
    if (caseId) byCaseId.set(caseId, row)
  }
  const tokenConsumption =
    (slicePayload.token_consumption as Record<string, unknown> | undefined) ??
    accumulated?.token_consumption
  return {
    task_id: taskId,
    cases: [...byCaseId.values()],
    ...(tokenConsumption ? { token_consumption: tokenConsumption } : {}),
  }
}

export function loadMergedCaseResult(
  workspace: string,
): MergedCaseResult | null {
  const path = caseQueueMergedResultPath(workspace)
  try {
    const raw = readFileSync(path, 'utf8')
    const payload = JSON.parse(raw) as unknown
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return null
    }
    const record = payload as Record<string, unknown>
    const cases = Array.isArray(record.cases)
      ? record.cases.filter(
          (item): item is Record<string, unknown> =>
            Boolean(item) && typeof item === 'object' && !Array.isArray(item),
        )
      : []
    return {
      task_id: typeof record.task_id === 'string' ? record.task_id : '',
      cases,
      ...(record.token_consumption &&
      typeof record.token_consumption === 'object' &&
      !Array.isArray(record.token_consumption)
        ? { token_consumption: record.token_consumption as Record<string, unknown> }
        : {}),
    }
  } catch {
    return null
  }
}

export function saveMergedCaseResult(
  workspace: string,
  merged: MergedCaseResult,
): string {
  const path = caseQueueMergedResultPath(workspace)
  mkdirSync(join(workspace, 'execution', 'results'), { recursive: true })
  writeFileSync(path, `${JSON.stringify(merged, null, 2)}\n`, 'utf8')
  return path
}

export function writeFinalCaseResultFromMerged(
  workspace: string,
  merged: MergedCaseResult,
): string {
  const path = join(workspace, 'execution', 'results', 'case_result.json')
  mkdirSync(join(workspace, 'execution', 'results'), { recursive: true })
  writeFileSync(path, `${JSON.stringify(merged, null, 2)}\n`, 'utf8')
  return path
}

export function writeExecutionSummaryFromMerged(
  workspace: string,
  merged: MergedCaseResult,
): string {
  const passed = merged.cases.filter(row => isPassStatus(row.status)).length
  const failed = merged.cases.length - passed
  const summary = {
    task_id: merged.task_id,
    total: merged.cases.length,
    passed,
    failed,
    skipped: 0,
    status: failed === 0 ? 'SUCCESS' : 'PARTIAL',
    case_results: merged.cases.map(row => String(row.case_id ?? '')),
  }
  const path = join(workspace, 'execution', 'results', 'summary.json')
  mkdirSync(join(workspace, 'execution', 'results'), { recursive: true })
  writeFileSync(path, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  return path
}

export { CASE_QUEUE_MERGED_REL_PATH }

let mergeChain: Promise<void> = Promise.resolve()

/** Serializes merge + save of case_result.merged.json across parallel workers. */
export async function withCaseResultMergeLock<T>(
  fn: () => Promise<T> | T,
): Promise<T> {
  const run = mergeChain.then(() => fn())
  mergeChain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}
