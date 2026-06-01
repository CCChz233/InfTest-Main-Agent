import { readFileSync } from 'fs'
import { join } from 'path'
import type { CaseExecutionQueue, CaseQueueItem } from './caseExecutionQueue.js'
import { distinctDeviceIdsFromBind } from './caseExecutionQueue.js'

export function resolveMaxParallel(
  workspace: string,
  fullBind: Record<string, unknown>,
): number {
  const deviceCount = distinctDeviceIdsFromBind(fullBind).length
  let maxScheduleDeviceNum = Number.POSITIVE_INFINITY
  let maxConcurrency = Number.POSITIVE_INFINITY
  let includedWorkerNums = Number.POSITIVE_INFINITY

  try {
    const planPath = join(workspace, 'input', 'plan_config.json')
    const plan = JSON.parse(readFileSync(planPath, 'utf-8')) as Record<string, unknown>
    const deviceScheduleInfo = plan.device_schedule_info
    if (deviceScheduleInfo && typeof deviceScheduleInfo === 'object') {
      const raw = (deviceScheduleInfo as Record<string, unknown>).max_schedule_device_num
      if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        maxScheduleDeviceNum = raw
      }
    }
    const caseExecutionInfo = plan.case_execution_info
    if (caseExecutionInfo && typeof caseExecutionInfo === 'object') {
      const raw = (caseExecutionInfo as Record<string, unknown>).max_concurrency
      if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        maxConcurrency = raw
      }
    }
    const rawWorkers = plan.included_worker_nums
    if (typeof rawWorkers === 'number' && Number.isFinite(rawWorkers) && rawWorkers > 0) {
      includedWorkerNums = rawWorkers
    }
  } catch {
    // plan_config optional for tests
  }

  const limits = [deviceCount, maxScheduleDeviceNum, maxConcurrency, includedWorkerNums]
  const finite = limits.filter(n => Number.isFinite(n) && n > 0)
  if (finite.length === 0) return 1
  return Math.max(1, Math.min(...finite))
}

export function pickRunnableCases(
  queue: CaseExecutionQueue,
  deviceInFlight: Map<string, string>,
  maxParallel: number,
  failFast: boolean,
): CaseQueueItem[] {
  if (failFast) return []
  const picked: CaseQueueItem[] = []
  const usedDevices = new Set(deviceInFlight.keys())
  const inFlightCount = deviceInFlight.size

  for (const item of queue.items) {
    if (item.status !== 'pending') continue
    if (inFlightCount + picked.length >= maxParallel) break

    const deviceId = item.device_id?.trim()
    if (!deviceId) continue
    if (usedDevices.has(deviceId)) continue

    usedDevices.add(deviceId)
    picked.push(item)
  }

  return picked
}

export function shouldContinueScheduling(
  terminated: boolean,
  queue: CaseExecutionQueue,
  runningCount: number,
): boolean {
  if (terminated) return false
  return hasPendingCases(queue) || runningCount > 0
}

function hasPendingCases(queue: CaseExecutionQueue): boolean {
  return queue.items.some(item => item.status === 'pending')
}
