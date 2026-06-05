import { mock, describe, test, expect, beforeEach } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const mockRootUpdate = mock(() => {})
const mockRootEnd = mock(() => {})
const mockChildUpdate = mock(() => {})
const mockChildEnd = mock(() => {})
const mockSetAttribute = mock(() => {})
const mockSpanContext = { traceId: 'trace-abc', spanId: 'span-root', traceFlags: 1 }

const mockStartObservation = mock(() => ({
  id: 'root-span-id',
  otelSpan: {
    spanContext: () => mockSpanContext,
    setAttribute: mockSetAttribute,
  },
  update: mockRootUpdate,
  end: mockRootEnd,
}))

mock.module('@langfuse/tracing', () => ({
  startObservation: mockStartObservation,
  LangfuseOtelSpanAttributes: {
    TRACE_SESSION_ID: 'session.id',
    TRACE_USER_ID: 'user.id',
  },
}))

mock.module('src/services/langfuse/client.js', () => ({
  isLangfuseEnabled: mock(() => true),
  initLangfuse: mock(() => true),
}))

mock.module('src/utils/debug.ts', () => ({
  logForDebugging: mock(() => {}),
}))

describe('InfTest Langfuse', () => {
  let tmpDir: string

  beforeEach(() => {
    delete process.env.LANGFUSE_PUBLIC_KEY
    mockStartObservation.mockClear()
    mockRootUpdate.mockClear()
    mockRootEnd.mockClear()
    mockChildUpdate.mockClear()
    mockChildEnd.mockClear()
    mockSetAttribute.mockClear()

    mockStartObservation.mockImplementation(() => ({
      id: mockStartObservation.mock.calls.length === 0 ? 'root-span-id' : 'child-span-id',
      otelSpan: {
        spanContext: () =>
          mockStartObservation.mock.calls.length <= 1
            ? mockSpanContext
            : { traceId: 'trace-abc', spanId: 'span-child', traceFlags: 1 },
        setAttribute: mockSetAttribute,
      },
      update: mockStartObservation.mock.calls.length === 0 ? mockRootUpdate : mockChildUpdate,
      end: mockStartObservation.mock.calls.length === 0 ? mockRootEnd : mockChildEnd,
    }))

    tmpDir = mkdtempSync(join(tmpdir(), 'inftest-lf-'))
  })

  test('resolveInfTestTraceLabels falls back to full quad when plan fields missing', async () => {
    const { resolveInfTestTraceLabels } = await import('../resolveLabels.js')
    const labels = resolveInfTestTraceLabels(tmpDir, 'exec-fallback-001')
    expect(labels).toEqual({
      task_id: 'exec-fallback-001',
      task_name: 'exec-fallback-001',
      plan_id: 'exec-fallback-001',
      plan_name: 'exec-fallback-001',
    })
    rmSync(tmpDir, { recursive: true, force: true })
  })

  test('resolveInfTestTraceLabels reads task_detail and plan fields', async () => {
    const { resolveInfTestTraceLabels } = await import('../resolveLabels.js')
    mkdirSync(join(tmpDir, 'input'), { recursive: true })
    writeFileSync(
      join(tmpDir, 'input', 'task_detail.json'),
      JSON.stringify({
        task_name: 'Login Test',
        plan_id: 'plan-001',
        plan_name: 'Login Plan',
      }),
    )

    const labels = resolveInfTestTraceLabels(tmpDir, 'exec-001')
    expect(labels).toEqual({
      task_id: 'exec-001',
      task_name: 'Login Test',
      plan_id: 'plan-001',
      plan_name: 'Login Plan',
    })
    rmSync(tmpDir, { recursive: true, force: true })
  })

  test('beginInfTestTaskTrace sets sessionId to execId', async () => {
    const { beginInfTestTaskTrace } = await import('../taskTrace.js')
    const handle = beginInfTestTaskTrace({
      execId: 'exec-001',
      workspace: tmpDir,
    })
    expect(handle).not.toBeNull()
    expect(handle!.execId).toBe('exec-001')
    expect(handle!.labels).toMatchObject({
      task_id: 'exec-001',
      task_name: 'exec-001',
      plan_id: 'exec-001',
      plan_name: 'exec-001',
    })
    expect(mockStartObservation).toHaveBeenCalled()
    const rootMeta = mockStartObservation.mock.calls[0]?.[1]?.metadata
    expect(rootMeta).toMatchObject({
      task_id: 'exec-001',
      plan_id: 'exec-001',
      plan_name: 'exec-001',
    })
    expect(mockSetAttribute).toHaveBeenCalledWith('session.id', 'exec-001')
    rmSync(tmpDir, { recursive: true, force: true })
  })

  test('acquireInfTestTaskTrace reuses one trace across pause and resume', async () => {
    const {
      acquireInfTestTaskTrace,
      pauseInfTestTaskTrace,
      runInfTestSpan,
    } = await import('../taskTrace.js')

    const first = acquireInfTestTaskTrace({
      execId: 'exec-lifecycle',
      workspace: tmpDir,
    })
    expect(first).not.toBeNull()
    const traceId = first!.root.otelSpan.spanContext().traceId

    await runInfTestSpan(first, { name: 'DATA_GEN', module: 'DATA_GEN' }, async () => 'ok')
    pauseInfTestTaskTrace(first, 'paused for case-publish')

    mockStartObservation.mockClear()

    const second = acquireInfTestTaskTrace({
      execId: 'exec-lifecycle',
      workspace: tmpDir,
    })
    expect(second).not.toBeNull()
    expect(second!.root.otelSpan.spanContext().traceId).toBe(traceId)
    expect(mockStartObservation).not.toHaveBeenCalled()

    await runInfTestSpan(second, { name: 'Executor', module: 'Executor' }, async () => 'ok')
    expect(mockStartObservation).toHaveBeenCalledTimes(1)
    const childCall = mockStartObservation.mock.calls[0]
    expect(childCall[2]?.parentSpanContext?.traceId).toBe(traceId)

    rmSync(tmpDir, { recursive: true, force: true })
  })

  test('acquireInfTestTaskTrace resumes same trace from disk after registry cleared', async () => {
    const {
      acquireInfTestTaskTrace,
      pauseInfTestTaskTrace,
      clearActiveInfTestTaskTracesForTest,
    } = await import('../taskTrace.js')

    const first = acquireInfTestTaskTrace({
      execId: 'exec-disk',
      workspace: tmpDir,
    })
    const traceId = first!.root.otelSpan.spanContext().traceId
    pauseInfTestTaskTrace(first, 'paused')
    clearActiveInfTestTaskTracesForTest()

    expect(existsSync(join(tmpDir, 'execution', 'langfuse_task_trace.json'))).toBe(
      true,
    )

    const second = acquireInfTestTaskTrace({
      execId: 'exec-disk',
      workspace: tmpDir,
    })
    expect(second!.root.otelSpan.spanContext().traceId).toBe(traceId)
    expect(second!.resumed).toBe(true)
  })

  test('runInfTestSpan merges quad metadata on child span', async () => {
    const { beginInfTestTaskTrace, runInfTestSpan } = await import('../taskTrace.js')
    const handle = beginInfTestTaskTrace({
      execId: 'exec-001',
      workspace: tmpDir,
      labels: {
        task_id: 'exec-001',
        task_name: 'T',
        plan_id: 'p1',
        plan_name: 'P',
      },
    })

    await runInfTestSpan(handle, { name: 'DATA_GEN', module: 'DATA_GEN' }, async span => {
      span.update({ output: { ok: true } })
      return 'done'
    })

    expect(mockStartObservation).toHaveBeenCalledTimes(2)
    const childCall = mockStartObservation.mock.calls[1]
    expect(childCall[0]).toBe('DATA_GEN')
    expect(childCall[2]?.parentSpanContext).toEqual(mockSpanContext)
    expect(childCall[1]?.metadata).toMatchObject({
      task_id: 'exec-001',
      task_name: 'T',
      plan_id: 'p1',
      plan_name: 'P',
      log_scope: 'task',
    })
    expect(mockChildEnd).toHaveBeenCalled()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  test('isLangfuseEnabled false yields no-op handle path', async () => {
    mock.module('src/services/langfuse/client.js', () => ({
      isLangfuseEnabled: mock(() => false),
    }))
    const { beginInfTestTaskTrace, runInfTestSpan } = await import('../taskTrace.js')
    const handle = beginInfTestTaskTrace({
      execId: 'exec-001',
      workspace: tmpDir,
    })
    expect(handle).toBeNull()
    const result = await runInfTestSpan(null, { name: 'Plan' }, async () => 'ok')
    expect(result).toBe('ok')
    rmSync(tmpDir, { recursive: true, force: true })
  })
})
