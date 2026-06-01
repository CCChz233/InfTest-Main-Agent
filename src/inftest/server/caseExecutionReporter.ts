import { buildExecutionStatusReportFromCaseResultJson } from '../adapters/executionStatusReport.js'
import { ProxyClient } from '../adapters/ProxyClient.js'
import type { MergedCaseResult } from './caseResultMerge.js'

export type CaseQueueItemReportInput = {
  task_id: string
  case_id: string
  started_at_ms: number
  ended_at_ms?: number
}

export type CaseQueueItemResultReportInput = CaseQueueItemReportInput & {
  case_status: 'pass' | 'fail'
  case_result_json: string
}

export function normalizeSingleCaseResultJson(
  raw: string,
  taskId: string,
  caseId: string,
): string {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (Array.isArray(parsed.cases)) {
      const match = parsed.cases.find(
        row =>
          row &&
          typeof row === 'object' &&
          !Array.isArray(row) &&
          String((row as Record<string, unknown>).case_id ?? '') === caseId,
      )
      if (match) {
        return JSON.stringify(match)
      }
      if (parsed.cases.length === 1) {
        return JSON.stringify(parsed.cases[0])
      }
    }
    if ('case_id' in parsed) {
      return JSON.stringify(parsed)
    }
  } catch {
    /* fall through */
  }
  return JSON.stringify({ task_id: taskId, case_id: caseId, status: 'fail' })
}

export async function reportCaseQueueItemRunning(
  input: CaseQueueItemReportInput,
  proxyClient: ProxyClient = new ProxyClient(),
): Promise<void> {
  try {
    await proxyClient.reportTaskUpdate({
      event_id: `${input.task_id}:executing:case:${input.case_id}:running`,
      task_id: input.task_id,
      agent_name: 'test_executor',
      task_status: 'RUNNING',
      proxy_status: 'RUNNING',
      current_stage: 'EXECUTING',
      total_tokens: 0,
      output_json: '',
      step_log: `Case ${input.case_id} executing`,
      start_time: new Date(input.started_at_ms).toISOString(),
      stage_operations: [],
      case_node_operations: [],
      case_detail_operations: [],
    })
  } catch {
    /* best effort */
  }
}

export async function reportCaseQueueItemResult(
  input: CaseQueueItemResultReportInput,
  proxyClient: ProxyClient = new ProxyClient(),
): Promise<void> {
  const proxyStatus = input.case_status === 'pass' ? 'SUCCESS' : 'FAILED'
  const stepLog =
    input.case_status === 'pass'
      ? 'Execution agent completed'
      : `Case ${input.case_id} failed`
  const report = buildExecutionStatusReportFromCaseResultJson(
    normalizeSingleCaseResultJson(
      input.case_result_json,
      input.task_id,
      input.case_id,
    ),
    stepLog,
  )
  const endedAtMs = input.ended_at_ms ?? Date.now()
  try {
    await proxyClient.reportTaskUpdate({
      event_id: `${input.task_id}:executing:case:${input.case_id}:${input.case_status}`,
      task_id: input.task_id,
      agent_name: 'test_executor',
      task_status: proxyStatus,
      proxy_status: proxyStatus,
      current_stage: 'EXECUTING',
      total_tokens: report.total_tokens,
      output_json: report.output_json,
      step_log: report.step_log,
      start_time: new Date(input.started_at_ms).toISOString(),
      end_time: new Date(endedAtMs).toISOString(),
      stage_operations: [],
      case_node_operations: [],
      case_detail_operations: [],
    })
  } catch {
    /* best effort */
  }
}

function buildMergedCaseResultJson(
  merged: MergedCaseResult,
  caseId: string,
  caseStatus: 'pass' | 'fail',
): string {
  const existing = merged.cases.find(row => String(row.case_id ?? '') === caseId)
  if (existing) {
    return JSON.stringify({ task_id: merged.task_id, cases: [existing] })
  }
  return JSON.stringify({
    task_id: merged.task_id,
    cases: [{ case_id: caseId, status: caseStatus === 'pass' ? 'pass' : 'fail' }],
  })
}

export async function reportCaseQueueItemFailureWithoutResult(
  input: CaseQueueItemReportInput & { merged: MergedCaseResult },
  proxyClient: ProxyClient = new ProxyClient(),
): Promise<void> {
  await reportCaseQueueItemResult(
    {
      ...input,
      case_status: 'fail',
      case_result_json: buildMergedCaseResultJson(
        input.merged,
        input.case_id,
        'fail',
      ),
      ended_at_ms: input.ended_at_ms ?? Date.now(),
    },
    proxyClient,
  )
}
