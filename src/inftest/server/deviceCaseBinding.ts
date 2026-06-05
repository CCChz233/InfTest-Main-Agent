import { join } from 'path'
import type { PlanConfigInfo } from '../schemas/planConfig.js'
import type { ManualCase } from '../skills/staticArtifacts.js'
import { readJsonFile } from './planContextArtifacts.js'

export type ScheduledDevice = {
  device_id: string
  device_name: string
  device_type: string
}

export type DeviceCaseBindingRow = {
  case_id: string
  case_index: number
  device_id: string | null
  device_name: string | null
  platform: string
  status: 'BOUND'
}

export type DeviceTaskBind = {
  task_id: string
  source: string
  devices: ScheduledDevice[]
  case_bindings: Array<{
    case_index: number
    device_id: string
    device_name: string
    device_type: string
  }>
}

export function defaultDeviceType(): string {
  return process.env.INFTEST_DEVICE_TYPE?.trim() || 'adb'
}

export function deviceIdsToScheduledDevices(deviceIds: string[]): ScheduledDevice[] {
  const deviceType = defaultDeviceType()
  const devices: ScheduledDevice[] = []
  const seen = new Set<string>()
  for (const raw of deviceIds) {
    const deviceId = raw.trim()
    if (!deviceId || seen.has(deviceId)) continue
    seen.add(deviceId)
    devices.push({
      device_id: deviceId,
      device_name: deviceId,
      device_type: deviceType,
    })
  }
  if (devices.length === 0) {
    throw new Error('no usable device ids after search')
  }
  return devices
}

export function resolveMaxScheduleDeviceNum(
  workspace: string,
  planConfig: PlanConfigInfo | null,
  cliOverride?: number,
): number {
  if (typeof cliOverride === 'number' && cliOverride > 0) {
    return cliOverride
  }
  const fromPlan = planConfig?.device_schedule_info?.max_schedule_device_num
  if (typeof fromPlan === 'number' && fromPlan > 0) {
    return fromPlan
  }
  const envValue = process.env.INFTEST_MAX_SCHEDULE_DEVICE_NUM?.trim()
  if (envValue && /^\d+$/.test(envValue) && Number(envValue) > 0) {
    return Number(envValue)
  }
  const workspaceDevices = readJsonFile<{ max_schedule_device_num?: number }>(
    join(workspace, 'input', 'devices.json'),
  )
  if (
    workspaceDevices &&
    typeof workspaceDevices.max_schedule_device_num === 'number' &&
    workspaceDevices.max_schedule_device_num > 0
  ) {
    return workspaceDevices.max_schedule_device_num
  }
  return 8
}

export function bindDevicesLocally(
  taskId: string,
  caseCount: number,
  devices: ScheduledDevice[],
  source: string,
): DeviceTaskBind {
  if (caseCount <= 0) {
    throw new Error('case_count must be positive')
  }
  if (devices.length === 0) {
    throw new Error('no devices to bind')
  }

  const caseBindings: DeviceTaskBind['case_bindings'] = []
  for (let index = 1; index <= caseCount; index += 1) {
    const device = devices[(index - 1) % devices.length]
    caseBindings.push({
      case_index: index,
      device_id: device.device_id,
      device_name: device.device_name,
      device_type: device.device_type,
    })
  }

  return {
    task_id: taskId,
    source,
    devices,
    case_bindings: caseBindings,
  }
}

export function buildDeviceBindingsPayload(
  taskId: string,
  bind: DeviceTaskBind,
  cases: ManualCase[],
): {
  task_id: string
  bindings: DeviceCaseBindingRow[]
  device_task_bind: DeviceTaskBind
} {
  const bindings: DeviceCaseBindingRow[] = bind.case_bindings.map((binding, index) => {
    const caseIndex = binding.case_index || index + 1
    const manual = cases[caseIndex - 1]
    return {
      case_id: manual?.case_id ?? `case_${String(caseIndex).padStart(3, '0')}`,
      case_index: caseIndex,
      device_id: binding.device_id,
      device_name: binding.device_name,
      platform: binding.device_type || 'android',
      status: 'BOUND',
    }
  })

  return {
    task_id: taskId,
    bindings,
    device_task_bind: bind,
  }
}

export function buildDeviceCaseBindArtifact(
  cases: ManualCase[],
  bindings: DeviceCaseBindingRow[],
  fallbackDeviceId?: string,
): { device_case: Record<string, unknown> } {
  const bindingByIndex = new Map<number, DeviceCaseBindingRow>()
  for (const binding of bindings) {
    bindingByIndex.set(binding.case_index, binding)
  }

  const deviceCase: Record<string, unknown> = {}
  for (let index = 0; index < cases.length; index += 1) {
    const manual = cases[index]
    const binding = bindingByIndex.get(index + 1)
    const deviceId =
      binding?.device_id?.trim() ||
      fallbackDeviceId?.trim() ||
      process.env.INFTEST_DEVICE_ID?.trim() ||
      'unknown-device'
    const key =
      cases.length === 1 ? deviceId : `${deviceId}::${manual.case_id}`
    deviceCase[key] = {
      case_id: manual.case_id,
      case_name: manual.case_name,
      case_step: manual.case_step,
      case_function_point: manual.case_function_point,
      test_scenario: manual.test_scenario,
      expected_result: manual.expected_result,
      device_id: deviceId,
      device_name: binding?.device_name ?? deviceId,
      device_type: binding?.platform ?? defaultDeviceType(),
    }
  }

  return { device_case: deviceCase }
}

export function buildScheduleInfo(
  taskId: string,
  source: string,
  bind: DeviceTaskBind,
  caseCount: number,
): Record<string, unknown> {
  return {
    source,
    task_id: taskId,
    device_task_bind: bind,
    devices: bind.devices,
    case_count: caseCount,
  }
}
