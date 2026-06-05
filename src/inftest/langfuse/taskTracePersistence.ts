import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'

export const LANGFUSE_TASK_TRACE_REL_PATH = join(
  'execution',
  'langfuse_task_trace.json',
)

export type PersistedInfTestTaskTrace = {
  exec_id: string
  trace_id: string
  root_span_id: string
  active: boolean
  updated_at: string
}

export function langfuseTaskTracePath(workspace: string): string {
  return join(workspace, LANGFUSE_TASK_TRACE_REL_PATH)
}

export function loadPersistedInfTestTaskTrace(
  workspace: string,
): PersistedInfTestTaskTrace | null {
  const path = langfuseTaskTracePath(workspace)
  if (!existsSync(path)) return null
  try {
    const payload = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return null
    }
    const record = payload as Record<string, unknown>
    const execId = typeof record.exec_id === 'string' ? record.exec_id.trim() : ''
    const traceId = typeof record.trace_id === 'string' ? record.trace_id.trim() : ''
    const rootSpanId =
      typeof record.root_span_id === 'string' ? record.root_span_id.trim() : ''
    if (!execId || !traceId || !rootSpanId) return null
    return {
      exec_id: execId,
      trace_id: traceId,
      root_span_id: rootSpanId,
      active: record.active === true,
      updated_at:
        typeof record.updated_at === 'string' ? record.updated_at : new Date().toISOString(),
    }
  } catch {
    return null
  }
}

export function savePersistedInfTestTaskTrace(
  workspace: string,
  state: PersistedInfTestTaskTrace,
): void {
  const path = langfuseTaskTracePath(workspace)
  mkdirSync(join(workspace, 'execution'), { recursive: true })
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}
