import { expect, test } from 'bun:test'
import { ProxyClient } from '../adapters/ProxyClient.js'
import {
  normalizeSingleCaseResultJson,
  reportCaseQueueItemResult,
  reportCaseQueueItemRunning,
} from '../server/caseExecutionReporter.js'
import type { TaskUpdate } from '../schemas/update.js'

test('normalizeSingleCaseResultJson keeps only the matching case row', () => {
  const normalized = normalizeSingleCaseResultJson(
    JSON.stringify({
      task_id: 'exec-001',
      cases: [
        { case_id: 'case-a', status: 'pass' },
        { case_id: 'case-b', status: 'fail' },
      ],
    }),
    'exec-001',
    'case-b',
  )
  expect(normalized).toContain('"case_id":"case-b"')
  expect(normalized).not.toContain('"case_id":"case-a"')
})

test('reportCaseQueueItemRunning sends RUNNING without output_json', async () => {
  const updates: TaskUpdate[] = []
  const proxy = {
    reportTaskUpdate: async (update: TaskUpdate) => {
      updates.push(update)
      return {
        accepted: true as const,
        event_id: update.event_id,
        exec_id: update.task_id,
        task_id: update.task_id,
      }
    },
  } as unknown as ProxyClient

  await reportCaseQueueItemRunning(
    {
      task_id: 'exec-001',
      case_id: 'case-a',
      started_at_ms: Date.parse('2026-05-30T04:43:15Z'),
    },
    proxy,
  )

  expect(updates.length).toBe(1)
  expect(updates[0]?.task_status).toBe('RUNNING')
  expect(updates[0]?.proxy_status).toBe('RUNNING')
  expect(updates[0]?.output_json).toBe('')
  expect(updates[0]?.step_log).toBe('Case case-a executing')
})

test('reportCaseQueueItemResult sends SUCCESS with case_result output_json', async () => {
  const updates: TaskUpdate[] = []
  const proxy = {
    reportTaskUpdate: async (update: TaskUpdate) => {
      updates.push(update)
      return {
        accepted: true as const,
        event_id: update.event_id,
        exec_id: update.task_id,
        task_id: update.task_id,
      }
    },
  } as unknown as ProxyClient

  await reportCaseQueueItemResult(
    {
      task_id: 'exec-001',
      case_id: 'case-a',
      case_status: 'pass',
      case_result_json: JSON.stringify({
        task_id: 'exec-001',
        cases: [{ case_id: 'case-a', status: 'pass' }],
      }),
      started_at_ms: Date.parse('2026-05-30T04:43:15Z'),
      ended_at_ms: Date.parse('2026-05-30T04:47:56Z'),
    },
    proxy,
  )

  expect(updates.length).toBe(1)
  expect(updates[0]?.task_status).toBe('SUCCESS')
  expect(updates[0]?.proxy_status).toBe('SUCCESS')
  expect(updates[0]?.step_log).toBe('Execution agent completed')
  expect(updates[0]?.output_json).toContain('"case_id":"case-a"')
})

test('reportCaseQueueItemResult sends FAILED for failed case', async () => {
  const updates: TaskUpdate[] = []
  const proxy = {
    reportTaskUpdate: async (update: TaskUpdate) => {
      updates.push(update)
      return {
        accepted: true as const,
        event_id: update.event_id,
        exec_id: update.task_id,
        task_id: update.task_id,
      }
    },
  } as unknown as ProxyClient

  await reportCaseQueueItemResult(
    {
      task_id: 'exec-001',
      case_id: 'case-b',
      case_status: 'fail',
      case_result_json: JSON.stringify({
        task_id: 'exec-001',
        cases: [{ case_id: 'case-b', status: 'fail' }],
      }),
      started_at_ms: Date.parse('2026-05-30T04:43:15Z'),
      ended_at_ms: Date.parse('2026-05-30T04:47:56Z'),
    },
    proxy,
  )

  expect(updates[0]?.task_status).toBe('FAILED')
  expect(updates[0]?.proxy_status).toBe('FAILED')
  expect(updates[0]?.step_log).toBe('Case case-b failed')
})
