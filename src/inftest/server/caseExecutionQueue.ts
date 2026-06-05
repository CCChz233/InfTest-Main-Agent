import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import {
  EXECUTOR_SPAN_NAME,
  runInfTestSpan,
  type InfTestTaskTraceHandle,
} from '../langfuse/index.js'
import {
  loadCaseTracingLabelsIndex,
  readExecutableCasesFromTestCases,
} from './casePublishArtifacts.js'

export type CaseQueueItemStatus = 'pending' | 'running' | 'done' | 'failed'

export type CaseQueueMode = 'serial' | 'device_parallel'

export type CaseQueueItem = {
  case_id: string
  order: number
  status: CaseQueueItemStatus
  case_code?: string
  case_name?: string
  device_id?: string
}

export type CaseQueueInitEntry =
  | string
  | {
      case_id: string
      case_code?: string
      case_name?: string
    }

export type CaseExecutionQueue = {
  exec_id: string
  mode: CaseQueueMode
  items: CaseQueueItem[]
  cursor: number
  updated_at: string
}

export const CASE_QUEUE_REL_PATH = join('execution', 'case_queue.json')
export const CASE_QUEUE_MERGED_REL_PATH = join(
  'execution',
  'results',
  'case_result.merged.json',
)
export const DEVICE_CASE_BIND_FULL_REL_PATH = join(
  'device_scheduling',
  'device_case_bind.full.json',
)

export function caseQueuePath(workspace: string): string {
  return join(workspace, CASE_QUEUE_REL_PATH)
}

export function caseQueueMergedResultPath(workspace: string): string {
  return join(workspace, CASE_QUEUE_MERGED_REL_PATH)
}

export function deviceCaseBindFullPath(workspace: string): string {
  return join(workspace, DEVICE_CASE_BIND_FULL_REL_PATH)
}

export function deviceCaseBindPath(workspace: string): string {
  return join(workspace, 'device_scheduling', 'device_case_bind.json')
}

const DEVICE_SCHEDULING_ARTIFACTS = [
  'device_case_bind.json',
  'device_case_bind.full.json',
  'device_bindings.json',
  'schedule_info.json',
  'subagent_output.json',
  'result.json',
] as const

/** Clears COORDINATE outputs so the next case-publish always re-runs device scheduling. */
export function clearDeviceSchedulingArtifacts(workspace: string): void {
  const schedulingDir = join(workspace, 'device_scheduling')
  for (const name of DEVICE_SCHEDULING_ARTIFACTS) {
    const path = join(schedulingDir, name)
    if (existsSync(path)) {
      unlinkSync(path)
    }
  }
}

function nowIso(): string {
  return new Date().toISOString()
}

export function readCaseQueueMode(): CaseQueueMode {
  const value = process.env.INFTEST_CASE_QUEUE_MODE?.trim().toLowerCase()
  if (value === 'device_parallel' || value === 'parallel') {
    return 'device_parallel'
  }
  return 'serial'
}

export function resolveDeviceIdForCase(
  fullBind: Record<string, unknown>,
  caseId: string,
): string | null {
  const slice = sliceDeviceCaseBind(fullBind, caseId)
  if (!slice) return null
  const deviceCase = slice.device_case
  if (!deviceCase || typeof deviceCase !== 'object' || Array.isArray(deviceCase)) {
    return null
  }
  for (const [key, value] of Object.entries(deviceCase as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const row = value as Record<string, unknown>
    return resolveDeviceCaseBindMapKey(key, row)
  }
  return null
}

export function distinctDeviceIdsFromBind(
  fullBind: Record<string, unknown>,
): string[] {
  const deviceCase = fullBind.device_case
  if (!deviceCase || typeof deviceCase !== 'object' || Array.isArray(deviceCase)) {
    return []
  }
  const ids = new Set<string>()
  for (const [key, value] of Object.entries(deviceCase as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    ids.add(resolveDeviceCaseBindMapKey(key, value as Record<string, unknown>))
  }
  return [...ids]
}

export function hasPendingCases(queue: CaseExecutionQueue): boolean {
  return queue.items.some(item => item.status === 'pending')
}

export function hasRunningCases(queue: CaseExecutionQueue): boolean {
  return queue.items.some(item => item.status === 'running')
}

export function enrichQueueWithDeviceIds(
  queue: CaseExecutionQueue,
  fullBind: Record<string, unknown>,
): CaseExecutionQueue {
  return {
    ...queue,
    items: queue.items.map(item => ({
      ...item,
      device_id: resolveDeviceIdForCase(fullBind, item.case_id) ?? item.device_id,
    })),
    updated_at: nowIso(),
  }
}

function resolveInitQueueItem(
  entry: CaseQueueInitEntry,
  order: number,
  labelIndex: Map<string, { case_code: string; case_name: string }>,
): CaseQueueItem {
  if (typeof entry === 'string') {
    const labels = labelIndex.get(entry)
    return {
      case_id: entry,
      order,
      status: 'pending',
      ...(labels
        ? { case_code: labels.case_code, case_name: labels.case_name }
        : {}),
    }
  }
  const labels = labelIndex.get(entry.case_id)
  return {
    case_id: entry.case_id,
    order,
    status: 'pending',
    case_code: entry.case_code ?? labels?.case_code,
    case_name: entry.case_name ?? labels?.case_name,
  }
}

/** Fills missing case_code / case_name on queue items from workspace artifacts. */
export function enrichQueueWithCaseLabels(
  workspace: string,
  queue: CaseExecutionQueue,
): CaseExecutionQueue {
  const labelIndex = loadCaseTracingLabelsIndex(workspace)
  if (labelIndex.size === 0) return queue
  let changed = false
  const items = queue.items.map(item => {
    const labels = labelIndex.get(item.case_id)
    if (!labels) return item
    const caseCode = item.case_code ?? labels.case_code
    const caseName = item.case_name ?? labels.case_name
    if (caseCode === item.case_code && caseName === item.case_name) return item
    changed = true
    return {
      ...item,
      case_code: caseCode,
      case_name: caseName,
    }
  })
  if (!changed) return queue
  return { ...queue, items, updated_at: nowIso() }
}

export function initCaseExecutionQueue(
  workspace: string,
  execId: string,
  entries: CaseQueueInitEntry[],
  mode: CaseQueueMode = readCaseQueueMode(),
): CaseExecutionQueue {
  const labelIndex = loadCaseTracingLabelsIndex(workspace)
  const queue: CaseExecutionQueue = {
    exec_id: execId,
    mode,
    items: entries.map((entry, order) =>
      resolveInitQueueItem(entry, order, labelIndex),
    ),
    cursor: 0,
    updated_at: nowIso(),
  }
  saveCaseExecutionQueue(workspace, queue)
  return queue
}

/**
 * Ensures a case queue exists when test_cases.json has runnable cases.
 * Does not overwrite an existing queue (preserves case-publish progress and labels).
 */
export function ensureCaseExecutionQueueFromWorkspace(
  workspace: string,
  execId: string,
): CaseExecutionQueue | null {
  const existing = loadCaseExecutionQueue(workspace)
  if (existing) return existing

  const testCasesPath = join(workspace, 'case_generation', 'test_cases.json')
  if (!existsSync(testCasesPath)) return null

  let payload: unknown
  try {
    payload = JSON.parse(readFileSync(testCasesPath, 'utf8'))
  } catch {
    return null
  }

  const manuals = readExecutableCasesFromTestCases(payload)
  if (manuals.length === 0) return null

  const entries: CaseQueueInitEntry[] = manuals.map(manual => ({
    case_id: manual.case_id,
    case_name: manual.case_name,
  }))

  return initCaseExecutionQueue(workspace, execId, entries)
}

/** Maps a queue row to Langfuse per-case tracing fields (non-empty strings). */
export function caseTracingItemFromQueueItem(item: CaseQueueItem): {
  case_id: string
  case_code: string
  case_name: string
  device_id?: string
} {
  return {
    case_id: item.case_id,
    case_code: item.case_code ?? item.case_id,
    case_name: item.case_name ?? item.case_id,
    ...(item.device_id ? { device_id: item.device_id } : {}),
  }
}

export function loadCaseExecutionQueue(
  workspace: string,
): CaseExecutionQueue | null {
  const path = caseQueuePath(workspace)
  if (!existsSync(path)) return null
  try {
    const payload = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return null
    }
    const record = payload as Record<string, unknown>
    if (typeof record.exec_id !== 'string') return null
    if (!Array.isArray(record.items) || record.items.length === 0) return null
    const items: CaseQueueItem[] = []
    for (const item of record.items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const row = item as Record<string, unknown>
      const caseId = typeof row.case_id === 'string' ? row.case_id.trim() : ''
      if (!caseId) continue
      const order = typeof row.order === 'number' ? row.order : items.length
      const status = row.status
      if (
        status !== 'pending' &&
        status !== 'running' &&
        status !== 'done' &&
        status !== 'failed'
      ) {
        continue
      }
      const deviceId =
        typeof row.device_id === 'string' ? row.device_id.trim() : undefined
      const caseCode =
        typeof row.case_code === 'string' ? row.case_code.trim() : undefined
      const caseName =
        typeof row.case_name === 'string' ? row.case_name.trim() : undefined
      items.push({
        case_id: caseId,
        order,
        status,
        ...(caseCode ? { case_code: caseCode } : {}),
        ...(caseName ? { case_name: caseName } : {}),
        ...(deviceId ? { device_id: deviceId } : {}),
      })
    }
    if (items.length === 0) return null
    const modeRaw = record.mode
    const mode: CaseQueueMode =
      modeRaw === 'device_parallel' ? 'device_parallel' : 'serial'
    return {
      exec_id: record.exec_id,
      mode,
      items,
      cursor: typeof record.cursor === 'number' ? record.cursor : 0,
      updated_at: typeof record.updated_at === 'string' ? record.updated_at : nowIso(),
    }
  } catch {
    return null
  }
}

export function saveCaseExecutionQueue(
  workspace: string,
  queue: CaseExecutionQueue,
): void {
  const path = caseQueuePath(workspace)
  mkdirSync(join(workspace, 'execution'), { recursive: true })
  writeFileSync(
    path,
    `${JSON.stringify({ ...queue, updated_at: nowIso() }, null, 2)}\n`,
    'utf8',
  )
}

export function hasIncompleteCaseQueue(queue: CaseExecutionQueue): boolean {
  return queue.items.some(
    item => item.status === 'pending' || item.status === 'running',
  )
}

export function nextPendingCase(queue: CaseExecutionQueue): CaseQueueItem | null {
  const sorted = [...queue.items].sort((a, b) => a.order - b.order)
  return sorted.find(item => item.status === 'pending') ?? null
}

export function findQueueItem(
  queue: CaseExecutionQueue,
  caseId: string,
): CaseQueueItem | undefined {
  return queue.items.find(item => item.case_id === caseId)
}

export function markCaseStatus(
  queue: CaseExecutionQueue,
  caseId: string,
  status: CaseQueueItemStatus,
): CaseExecutionQueue {
  const nextItems = queue.items.map(item =>
    item.case_id === caseId ? { ...item, status } : item,
  )
  const cursor =
    status === 'done' || status === 'failed'
      ? Math.max(
          queue.cursor,
          (findQueueItem({ ...queue, items: nextItems }, caseId)?.order ?? 0) +
            1,
        )
      : queue.cursor
  return {
    ...queue,
    items: nextItems,
    cursor,
    updated_at: nowIso(),
  }
}

/** Resume after restart: running items become pending again. */
export function resetRunningCasesToPending(
  queue: CaseExecutionQueue,
): CaseExecutionQueue {
  return {
    ...queue,
    items: queue.items.map(item =>
      item.status === 'running' ? { ...item, status: 'pending' } : item,
    ),
    updated_at: nowIso(),
  }
}

export function readDeviceCaseBindPayload(
  path: string,
): Record<string, unknown> | null {
  if (!existsSync(path)) return null
  try {
    const payload = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return null
    }
    return payload as Record<string, unknown>
  } catch {
    return null
  }
}

export function resolveDeviceCaseBindMapKey(
  mapKey: string,
  row: Record<string, unknown>,
): string {
  const deviceId = typeof row.device_id === 'string' ? row.device_id.trim() : ''
  if (deviceId) return deviceId
  if (mapKey.includes('::')) {
    const prefix = mapKey.split('::')[0]?.trim()
    if (prefix) return prefix
  }
  return mapKey
}

export function sliceDeviceCaseBind(
  fullBind: Record<string, unknown>,
  caseId: string,
): Record<string, unknown> | null {
  const deviceCase = fullBind.device_case
  if (!deviceCase || typeof deviceCase !== 'object' || Array.isArray(deviceCase)) {
    return null
  }
  const entries = Object.entries(deviceCase as Record<string, unknown>)
  for (const [key, value] of entries) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const row = value as Record<string, unknown>
    const rowCaseId = typeof row.case_id === 'string' ? row.case_id : ''
    if (rowCaseId === caseId || key.endsWith(`::${caseId}`)) {
      const bindKey = resolveDeviceCaseBindMapKey(key, row)
      return { device_case: { [bindKey]: value } }
    }
  }
  return null
}

export function persistDeviceCaseBindSlice(
  workspace: string,
  slice: Record<string, unknown>,
): string {
  const path = deviceCaseBindPath(workspace)
  mkdirSync(join(workspace, 'device_scheduling'), { recursive: true })
  writeFileSync(path, `${JSON.stringify(slice, null, 2)}\n`, 'utf8')
  return path
}

export function ensureFullDeviceCaseBindBackup(workspace: string): string | null {
  const fullPath = deviceCaseBindFullPath(workspace)
  if (existsSync(fullPath)) return fullPath
  const currentPath = deviceCaseBindPath(workspace)
  const current = readDeviceCaseBindPayload(currentPath)
  if (!current) return null
  mkdirSync(join(workspace, 'device_scheduling'), { recursive: true })
  writeFileSync(fullPath, `${JSON.stringify(current, null, 2)}\n`, 'utf8')
  return fullPath
}

export function loadFullDeviceCaseBind(
  workspace: string,
): Record<string, unknown> | null {
  const fullPath = deviceCaseBindFullPath(workspace)
  const fromFull = readDeviceCaseBindPayload(fullPath)
  if (fromFull) return fromFull
  return readDeviceCaseBindPayload(deviceCaseBindPath(workspace))
}

export function caseExecutionCoordinateDone(workspace: string): boolean {
  return (
    existsSync(deviceCaseBindFullPath(workspace)) ||
    existsSync(deviceCaseBindPath(workspace))
  )
}

export type CaseTracingItem = {
  case_id: string
  case_code?: string
  case_name?: string
  device_id?: string
}

/** Per-case Executor span (AGENT_CONTEXT §12). */
export async function runCaseWithTracing<T>(
  traceHandle: InfTestTaskTraceHandle | null,
  item: CaseTracingItem,
  handler: () => Promise<T>,
): Promise<T> {
  const caseCode = item.case_code ?? item.case_id
  const caseName = item.case_name ?? item.case_id
  return runInfTestSpan(
    traceHandle,
    {
      name: EXECUTOR_SPAN_NAME,
      module: 'Executor',
      input: {
        case_id: item.case_id,
        case_code: caseCode,
        case_name: caseName,
        device_id: item.device_id,
      },
      extraMetadata: {
        case_id: item.case_id,
        log_scope: 'case',
        case_code: caseCode,
        case_name: caseName,
        ...(item.device_id ? { device_id: item.device_id } : {}),
      },
    },
    async span => {
      span.update({
        statusMessage: `执行用例 ${caseCode}`,
      })
      return handler()
    },
  )
}

type CaseExecutionQueueItem = {
  case_id: string
  case_code?: string
  case_name?: string
  status: CaseQueueItemStatus
}

/** In-memory queue helper for per-case Langfuse tracing tests. */
export class CaseExecutionQueueTracer {
  constructor(private readonly items: CaseExecutionQueueItem[]) {}

  list(): CaseExecutionQueueItem[] {
    return this.items
  }

  async runCaseWithTracing<T>(
    traceHandle: InfTestTaskTraceHandle | null,
    item: CaseExecutionQueueItem,
    handler: () => Promise<T>,
  ): Promise<T> {
    return runCaseWithTracing(traceHandle, item, handler)
  }
}
