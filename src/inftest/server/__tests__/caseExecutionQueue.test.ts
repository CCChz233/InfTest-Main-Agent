import { describe, test, expect, mock, beforeEach } from 'bun:test'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const mockStartObservation = mock(() => ({
  id: 'span-id',
  otelSpan: {
    spanContext: () => ({ traceId: 't1', spanId: 's1', traceFlags: 1 }),
    setAttribute: mock(() => {}),
  },
  update: mock(() => {}),
  end: mock(() => {}),
}))

mock.module('@langfuse/tracing', () => ({
  startObservation: mockStartObservation,
  LangfuseOtelSpanAttributes: { TRACE_SESSION_ID: 'session.id' },
}))

mock.module('src/services/langfuse/client.js', () => ({
  isLangfuseEnabled: mock(() => true),
}))

mock.module('src/utils/debug.ts', () => ({
  logForDebugging: mock(() => {}),
}))

describe('CaseExecutionQueue', () => {
  let tmpDir: string

  beforeEach(() => {
    mockStartObservation.mockClear()
    tmpDir = mkdtempSync(join(tmpdir(), 'inftest-queue-'))
  })

  test('runCaseWithTracing creates Executor span with case metadata', async () => {
    const { CaseExecutionQueueTracer } = await import('../caseExecutionQueue.js')
    const { beginInfTestTaskTrace } = await import('../../langfuse/taskTrace.js')

    mkdirSync(join(tmpDir, 'input'), { recursive: true })
    writeFileSync(
      join(tmpDir, 'input', 'task_detail.json'),
      JSON.stringify({
        task_name: 'T',
        plan_id: 'p1',
        plan_name: 'P',
      }),
    )

    const handle = beginInfTestTaskTrace({
      execId: 'exec-1',
      workspace: tmpDir,
    })
    const queue = new CaseExecutionQueueTracer([
      {
        case_id: 'c1',
        case_code: 'CASE_001',
        case_name: '登录用例',
        status: 'pending',
      },
    ])

    await queue.runCaseWithTracing(handle, queue.list()[0]!, async () => ({
      status: 'success',
    }))

    expect(mockStartObservation).toHaveBeenCalled()
    const executorCall = mockStartObservation.mock.calls.find(
      call => call[0] === 'Executor',
    )
    expect(executorCall).toBeDefined()
    expect(executorCall![1]?.metadata).toMatchObject({
      case_id: 'c1',
      case_code: 'CASE_001',
      case_name: '登录用例',
      log_scope: 'case',
    })
    rmSync(tmpDir, { recursive: true, force: true })
  })
})
