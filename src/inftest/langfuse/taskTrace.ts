import {
  LangfuseOtelSpanAttributes,
  startObservation,
  type LangfuseSpan,
} from '@langfuse/tracing'
import type { SpanContext } from '@opentelemetry/api'
import { isLangfuseEnabled } from 'src/services/langfuse/client.js'
import { sanitizeGlobal } from 'src/services/langfuse/sanitize.js'
import { logForDebugging } from 'src/utils/debug.js'
import { mergeInfTestTraceLabels, resolveInfTestTraceLabels } from './resolveLabels.js'
import {
  loadPersistedInfTestTaskTrace,
  savePersistedInfTestTaskTrace,
} from './taskTracePersistence.js'
import type {
  InfTestLangfuseSpan,
  InfTestSpanParams,
  InfTestTaskTraceStatus,
  InfTestTraceLabels,
  PartialInfTestTraceLabels,
} from './types.js'

const MAX_SUBAGENT_OUTPUT_CHARS = 500

type RootSpan = LangfuseSpan & { _sessionId?: string }

export type InfTestTaskTraceHandle = {
  execId: string
  workspace: string
  labels: InfTestTraceLabels
  root: LangfuseSpan
  /** True when reattached from registry/disk without a live root Langfuse object. */
  resumed?: boolean
}

const activeTaskTraces = new Map<string, InfTestTaskTraceHandle>()

/** @internal test-only */
export function clearActiveInfTestTaskTracesForTest(): void {
  activeTaskTraces.clear()
}

function traceFlagsSampled(): number {
  return 1
}

function persistActiveTaskTrace(handle: InfTestTaskTraceHandle): void {
  const ctx = handle.root.otelSpan.spanContext()
  savePersistedInfTestTaskTrace(handle.workspace, {
    exec_id: handle.execId,
    trace_id: ctx.traceId,
    root_span_id: ctx.spanId,
    active: true,
    updated_at: new Date().toISOString(),
  })
}

function markPersistedTaskTraceEnded(workspace: string, execId: string): void {
  const existing = loadPersistedInfTestTaskTrace(workspace)
  if (!existing || existing.exec_id !== execId) return
  savePersistedInfTestTaskTrace(workspace, {
    ...existing,
    active: false,
    updated_at: new Date().toISOString(),
  })
}

function createResumedRootSpan(rootSpanContext: SpanContext): LangfuseSpan {
  return {
    id: `resumed:${rootSpanContext.spanId}`,
    otelSpan: {
      spanContext: () => rootSpanContext,
      setAttribute: () => {},
    },
    update: () => {},
    end: () => {},
  } as LangfuseSpan
}

function buildResumedTaskTraceHandle(params: {
  execId: string
  workspace: string
  traceId: string
  rootSpanId: string
  labels?: PartialInfTestTraceLabels
}): InfTestTaskTraceHandle {
  const labels = resolveInfTestTraceLabels(params.workspace, params.execId, {
    task_id: params.execId,
    ...params.labels,
  })
  const rootSpanContext: SpanContext = {
    traceId: params.traceId,
    spanId: params.rootSpanId,
    traceFlags: traceFlagsSampled(),
  }
  const handle: InfTestTaskTraceHandle = {
    execId: params.execId,
    workspace: params.workspace,
    labels,
    root: createResumedRootSpan(rootSpanContext),
    resumed: true,
  }
  activeTaskTraces.set(params.execId, handle)
  return handle
}

function sanitizePayload(value: unknown): unknown {
  return sanitizeGlobal(value)
}

function buildSpanMetadata(
  labels: InfTestTraceLabels,
  params: { module?: string; extraMetadata?: Record<string, string> },
): Record<string, string> {
  return {
    task_id: labels.task_id,
    task_name: labels.task_name,
    plan_id: labels.plan_id,
    plan_name: labels.plan_name,
    log_scope: 'task',
    ...(params.module ? { module: params.module } : {}),
    ...(params.extraMetadata ?? {}),
  }
}

function setSessionOnSpan(span: LangfuseSpan, sessionId: string): void {
  span.otelSpan.setAttribute(LangfuseOtelSpanAttributes.TRACE_SESSION_ID, sessionId)
}

/** Create the task-level root observation (one trace per exec_id). */
export function beginInfTestTaskTrace(params: {
  execId: string
  workspace: string
  labels?: PartialInfTestTraceLabels
  traceName?: string
}): InfTestTaskTraceHandle | null {
  if (!isLangfuseEnabled()) return null

  try {
    const labels = resolveInfTestTraceLabels(
      params.workspace,
      params.execId,
      { task_id: params.execId, ...params.labels },
    )
    const traceName = params.traceName ?? labels.task_name ?? params.execId

    const root = startObservation(
      traceName,
      {
        metadata: buildSpanMetadata(labels, { module: 'InfTestTask' }),
      },
      { asType: 'span' },
    ) as RootSpan

    setSessionOnSpan(root, params.execId)
    root._sessionId = params.execId

    const handle: InfTestTaskTraceHandle = {
      execId: params.execId,
      workspace: params.workspace,
      labels,
      root,
    }
    activeTaskTraces.set(params.execId, handle)
    persistActiveTaskTrace(handle)

    logForDebugging(
      `[inftest/langfuse] Task trace started: ${root.id} trace=${root.otelSpan.spanContext().traceId} session=${params.execId}`,
    )

    return handle
  } catch (e) {
    logForDebugging(`[inftest/langfuse] beginInfTestTaskTrace failed: ${e}`, {
      level: 'error',
    })
    return null
  }
}

/**
 * One task → one trace for the full lifecycle (plan publish pause → case-publish resume).
 * Reuses in-memory handle, then persisted trace context, before creating a new root.
 */
export function acquireInfTestTaskTrace(params: {
  execId: string
  workspace: string
  labels?: PartialInfTestTraceLabels
  traceName?: string
}): InfTestTaskTraceHandle | null {
  if (!isLangfuseEnabled()) return null

  const inMemory = activeTaskTraces.get(params.execId)
  if (inMemory) {
    inMemory.workspace = params.workspace
    if (params.labels) {
      inMemory.labels = mergeInfTestTraceLabels(inMemory.labels, params.labels)
    }
    refreshInfTestTraceLabels(inMemory, params.workspace)
    logForDebugging(
      `[inftest/langfuse] Task trace resumed in-memory: exec=${params.execId} trace=${inMemory.root.otelSpan.spanContext().traceId}`,
    )
    return inMemory
  }

  const persisted = loadPersistedInfTestTaskTrace(params.workspace)
  if (persisted?.active && persisted.exec_id === params.execId) {
    const handle = buildResumedTaskTraceHandle({
      execId: params.execId,
      workspace: params.workspace,
      traceId: persisted.trace_id,
      rootSpanId: persisted.root_span_id,
      labels: params.labels,
    })
    refreshInfTestTraceLabels(handle, params.workspace)
    logForDebugging(
      `[inftest/langfuse] Task trace resumed from disk: exec=${params.execId} trace=${persisted.trace_id}`,
    )
    return handle
  }

  return beginInfTestTaskTrace(params)
}

/** Park trace after stop_after_stage; keeps root open for later runner invocations. */
export function pauseInfTestTaskTrace(
  handle: InfTestTaskTraceHandle | null,
  message?: string,
): void {
  if (!handle) return
  try {
    refreshInfTestTraceLabels(handle)
    if (message) {
      handle.root.update({ statusMessage: message })
    }
    persistActiveTaskTrace(handle)
    activeTaskTraces.set(handle.execId, handle)
    logForDebugging(
      `[inftest/langfuse] Task trace paused: exec=${handle.execId} trace=${handle.root.otelSpan.spanContext().traceId}`,
    )
  } catch (e) {
    logForDebugging(`[inftest/langfuse] pauseInfTestTaskTrace failed: ${e}`, {
      level: 'error',
    })
  }
}

/** Re-read workspace artifacts after PLANNING and refresh cached labels. */
export function refreshInfTestTraceLabels(
  handle: InfTestTaskTraceHandle,
  workspace?: string,
): InfTestTraceLabels {
  const ws = workspace ?? handle.workspace
  handle.workspace = ws
  handle.labels = resolveInfTestTraceLabels(ws, handle.execId, handle.labels)
  try {
    handle.root.update({
      metadata: buildSpanMetadata(handle.labels, { module: 'InfTestTask' }),
    })
  } catch (e) {
    logForDebugging(`[inftest/langfuse] refreshInfTestTraceLabels root update failed: ${e}`, {
      level: 'error',
    })
  }
  return handle.labels
}

export function endInfTestTaskTrace(
  handle: InfTestTaskTraceHandle | null,
  params: {
    status?: InfTestTaskTraceStatus
    output?: unknown
    message?: string
  } = {},
): void {
  if (!handle) return
  try {
    const updatePayload: Record<string, unknown> = {}
    if (params.output !== undefined) {
      updatePayload.output = sanitizePayload(params.output)
    }
    if (params.message) {
      updatePayload.statusMessage = params.message
    }
    if (params.status === 'FAILED' || params.status === 'TERMINATED') {
      updatePayload.level = 'ERROR'
    } else if (params.status === 'SUCCESS') {
      updatePayload.level = 'DEFAULT'
    }
    if (Object.keys(updatePayload).length > 0) {
      handle.root.update(updatePayload)
    }
    if (!handle.resumed) {
      handle.root.end()
    }
    markPersistedTaskTraceEnded(handle.workspace, handle.execId)
    activeTaskTraces.delete(handle.execId)
    logForDebugging(
      `[inftest/langfuse] Task trace ended: ${handle.root.id}${params.status ? ` (${params.status})` : ''}`,
    )
  } catch (e) {
    logForDebugging(`[inftest/langfuse] endInfTestTaskTrace failed: ${e}`, {
      level: 'error',
    })
  }
}

/** Flat sibling span under the task root (AGENT_CONTEXT §12). */
export async function runInfTestSpan<T>(
  handle: InfTestTaskTraceHandle | null,
  params: InfTestSpanParams,
  fn: (span: InfTestLangfuseSpan) => Promise<T>,
): Promise<T> {
  if (!handle) return fn(noopSpan())

  handle.labels = resolveInfTestTraceLabels(
    handle.workspace,
    handle.execId,
    handle.labels,
  )

  const buildCurrentMetadata = (): Record<string, string> =>
    buildSpanMetadata(handle!.labels, {
      module: params.module ?? params.name,
      extraMetadata: params.extraMetadata,
    })

  let metadata = buildCurrentMetadata()

  const span = startObservation(
    params.name,
    {
      ...(params.input !== undefined
        ? { input: sanitizePayload(params.input) }
        : {}),
      metadata,
    },
    {
      asType: 'span',
      parentSpanContext: handle.root.otelSpan.spanContext(),
    },
  ) as LangfuseSpan

  setSessionOnSpan(span, handle.execId)

  const adapter: InfTestLangfuseSpan = {
    update(payload) {
      handle!.labels = resolveInfTestTraceLabels(
        handle!.workspace,
        handle!.execId,
        handle!.labels,
      )
      metadata = buildCurrentMetadata()
      const merged: Record<string, unknown> = { ...payload }
      if (payload.metadata && typeof payload.metadata === 'object') {
        merged.metadata = {
          ...metadata,
          ...(payload.metadata as Record<string, string>),
        }
      }
      if (payload.input !== undefined) {
        merged.input = sanitizePayload(payload.input)
      }
      if (payload.output !== undefined) {
        merged.output = sanitizePayload(payload.output)
      }
      span.update(merged)
    },
    end() {
      span.end()
    },
  }

  try {
    adapter.update({ metadata })
    const result = await fn(adapter)
    return result
  } catch (e) {
    adapter.update({
      level: 'ERROR',
      statusMessage: e instanceof Error ? e.message : String(e),
    })
    throw e
  } finally {
    handle.labels = resolveInfTestTraceLabels(
      handle.workspace,
      handle.execId,
      handle.labels,
    )
    metadata = buildCurrentMetadata()
    adapter.update({ metadata })
    adapter.end()
  }
}

/** Sanitize sub-agent stdout/stderr for Langfuse output fields. */
export function sanitizeSubAgentLog(text: string): string {
  if (text.length <= MAX_SUBAGENT_OUTPUT_CHARS) return text
  return `${text.slice(0, MAX_SUBAGENT_OUTPUT_CHARS)}… [truncated, ${text.length} chars]`
}

export function updateInfTestTraceLabels(
  handle: InfTestTaskTraceHandle | null,
  patch: PartialInfTestTraceLabels,
): void {
  if (!handle) return
  handle.labels = mergeInfTestTraceLabels(handle.labels, patch)
}

function noopSpan(): InfTestLangfuseSpan {
  return {
    update() {},
    end() {},
  }
}
