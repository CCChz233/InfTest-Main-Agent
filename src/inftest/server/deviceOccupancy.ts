import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { ProxyClient } from '../adapters/ProxyClient.js'
import {
  distinctDeviceIdsFromBind,
  loadFullDeviceCaseBind,
  readDeviceCaseBindPayload,
} from './caseExecutionQueue.js'
import { readJsonFile } from './planContextArtifacts.js'
import { logEvent } from '../observability/logger.js'
import type { SkillInput, SkillResult } from '../skills/types.js'

const RELEASE_RETRY_ATTEMPTS = 3
const RELEASE_RETRY_DELAY_MS = 200

export type DeviceOccupancyContext = {
  exec_id: string
  plan_id: string
  device_ids: string[]
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function stringFromRecord(
  record: Record<string, unknown>,
  key: string,
): string | null {
  const value = record[key]
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export function resolvePlanIdForWorkspace(workspace: string): string | null {
  const taskDetail = readJsonFile<Record<string, unknown>>(
    join(workspace, 'input', 'task_detail.json'),
  )
  if (taskDetail) {
    const fromDetail =
      stringFromRecord(taskDetail, 'plan_id') ??
      stringFromRecord(taskDetail, 'plan_uuid')
    if (fromDetail) return fromDetail
  }

  const planJson = readJsonFile<Record<string, unknown>>(
    join(workspace, 'plan.json'),
  )
  if (planJson) {
    const fromPlan = stringFromRecord(planJson, 'plan_id')
    if (fromPlan) return fromPlan
  }

  return null
}

function deviceIdsFromScheduleInfo(workspace: string): string[] {
  const path = join(workspace, 'device_scheduling', 'schedule_info.json')
  if (!existsSync(path)) return []
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as {
      devices?: Array<{ device_id?: string }>
    }
    const ids = new Set<string>()
    for (const row of raw.devices ?? []) {
      const id = row.device_id?.trim()
      if (id) ids.add(id)
    }
    return [...ids]
  } catch {
    return []
  }
}

function deviceIdsFromBindings(workspace: string): string[] {
  const path = join(workspace, 'device_scheduling', 'device_bindings.json')
  const payload = readDeviceCaseBindPayload(path)
  if (!payload) return []
  const devices = payload.devices
  if (Array.isArray(devices)) {
    const ids = new Set<string>()
    for (const row of devices) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue
      const id = stringFromRecord(row as Record<string, unknown>, 'device_id')
      if (id) ids.add(id)
    }
    if (ids.size > 0) return [...ids]
  }
  const fullBind = loadFullDeviceCaseBind(workspace)
  if (fullBind) return distinctDeviceIdsFromBind(fullBind)
  return []
}

export function resolveDeviceIdsForWorkspace(workspace: string): string[] {
  const fromSchedule = deviceIdsFromScheduleInfo(workspace)
  if (fromSchedule.length > 0) return fromSchedule

  const fromBindings = deviceIdsFromBindings(workspace)
  if (fromBindings.length > 0) return fromBindings

  const fullBind = loadFullDeviceCaseBind(workspace)
  if (fullBind) return distinctDeviceIdsFromBind(fullBind)

  return []
}

export function resolveDeviceOccupancyContext(
  workspace: string,
  execId: string,
): DeviceOccupancyContext | null {
  const planId = resolvePlanIdForWorkspace(workspace)
  if (!planId) return null
  const deviceIds = resolveDeviceIdsForWorkspace(workspace)
  if (deviceIds.length === 0) return null
  return {
    exec_id: execId,
    plan_id: planId,
    device_ids: deviceIds,
  }
}

function occupancyFailure(message: string): SkillResult {
  return {
    status: 'FAILED',
    artifacts: {},
    error: {
      code: 'DEVICE_OCCUPY_FAILED',
      message,
    },
  }
}

function missingContextFailure(reason: string): SkillResult {
  return {
    status: 'FAILED',
    artifacts: {},
    error: {
      code: 'DEVICE_OCCUPANCY_CONTEXT_MISSING',
      message: reason,
    },
  }
}

async function releaseDevicesBestEffort(
  proxy: ProxyClient,
  context: DeviceOccupancyContext,
): Promise<void> {
  let lastError: unknown = null
  for (let attempt = 1; attempt <= RELEASE_RETRY_ATTEMPTS; attempt += 1) {
    try {
      await proxy.reportDevicesReleases({
        exec_id: context.exec_id,
        plan_id: context.plan_id,
        device_ids: context.device_ids,
      })
      logEvent('info', 'device.release.ok', {
        exec_id: context.exec_id,
        plan_id: context.plan_id,
        device_count: context.device_ids.length,
        attempt,
      })
      return
    } catch (error) {
      lastError = error
      logEvent('warn', 'device.release.retry', {
        exec_id: context.exec_id,
        plan_id: context.plan_id,
        attempt,
        error,
      })
      if (attempt < RELEASE_RETRY_ATTEMPTS) {
        await sleep(RELEASE_RETRY_DELAY_MS * attempt)
      }
    }
  }
  logEvent('error', 'device.release.failed', {
    exec_id: context.exec_id,
    plan_id: context.plan_id,
    device_ids: context.device_ids,
    error: lastError,
  })
}

export async function withDeviceOccupancy(
  input: SkillInput,
  execute: () => Promise<SkillResult>,
  proxyClient: ProxyClient = new ProxyClient(),
): Promise<SkillResult> {
  const context = resolveDeviceOccupancyContext(input.workspace, input.task_id)
  if (!context) {
    const planId = resolvePlanIdForWorkspace(input.workspace)
    if (!planId) {
      return missingContextFailure(
        'Missing plan_id in task_detail.json or plan.json before execution',
      )
    }
    return missingContextFailure(
      'Missing device_ids from device scheduling artifacts before execution',
    )
  }

  try {
    await proxyClient.reportDevicesOccupy(context)
    logEvent('info', 'device.occupy.ok', {
      exec_id: context.exec_id,
      plan_id: context.plan_id,
      device_count: context.device_ids.length,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return occupancyFailure(message)
  }

  try {
    return await execute()
  } finally {
    await releaseDevicesBestEffort(proxyClient, context)
  }
}
