import { afterEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { ProxyClient } from '../adapters/ProxyClient.js'
import {
  resolveDeviceIdsForWorkspace,
  resolveDeviceOccupancyContext,
  resolvePlanIdForWorkspace,
  withDeviceOccupancy,
} from '../server/deviceOccupancy.js'
import type { SkillInput } from '../skills/types.js'
import type { TaskSession } from '../schemas/session.js'

const roots: string[] = []

async function makeWorkspace(): Promise<string> {
  const tempRoot = join(process.cwd(), '.inftest-workspace', 'tmp-tests')
  await mkdir(tempRoot, { recursive: true })
  const workspace = await mkdtemp(join(tempRoot, 'device-occupancy-'))
  roots.push(workspace)
  return workspace
}

async function writePrereqs(
  workspace: string,
  taskId: string,
  options: {
    planId?: string
    scheduleDevices?: string[]
    bindDevices?: Array<{ deviceId: string; caseId: string }>
  } = {},
): Promise<void> {
  const planId = options.planId ?? 'plan-occupancy-001'
  await mkdir(join(workspace, 'input'), { recursive: true })
  await mkdir(join(workspace, 'device_scheduling'), { recursive: true })
  await writeFile(
    join(workspace, 'input', 'task_detail.json'),
    `${JSON.stringify(
      {
        exec_id: taskId,
        task_id: taskId,
        plan_id: planId,
        task_target: 'test target',
        task_config: {
          enable_case_generation: true,
          enable_device_manager: true,
          enable_test_execution: true,
          enable_result_analysis: true,
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  if (options.scheduleDevices) {
    await writeFile(
      join(workspace, 'device_scheduling', 'schedule_info.json'),
      `${JSON.stringify(
        {
          devices: options.scheduleDevices.map(device_id => ({ device_id })),
          case_count: 1,
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
  }
  if (options.bindDevices) {
    const deviceCase: Record<string, unknown> = {}
    for (const row of options.bindDevices) {
      deviceCase[`${row.deviceId}::${row.caseId}`] = {
        case_id: row.caseId,
        device_id: row.deviceId,
      }
    }
    await writeFile(
      join(workspace, 'device_scheduling', 'device_case_bind.json'),
      `${JSON.stringify({ device_case: deviceCase }, null, 2)}\n`,
      'utf8',
    )
  }
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true })
  }
})

test('resolvePlanIdForWorkspace prefers task_detail over plan.json', async () => {
  const workspace = await makeWorkspace()
  await writePrereqs(workspace, 'exec-plan-001', { planId: 'plan-from-detail' })
  await writeFile(
    join(workspace, 'plan.json'),
    `${JSON.stringify({ plan_id: 'plan-from-json' }, null, 2)}\n`,
    'utf8',
  )
  expect(resolvePlanIdForWorkspace(workspace)).toBe('plan-from-detail')
})

test('resolveDeviceIdsForWorkspace prefers schedule_info over bind', async () => {
  const workspace = await makeWorkspace()
  await writePrereqs(workspace, 'exec-dev-001', {
    scheduleDevices: ['dev-schedule'],
    bindDevices: [{ deviceId: 'dev-bind', caseId: 'case-1' }],
  })
  expect(resolveDeviceIdsForWorkspace(workspace)).toEqual(['dev-schedule'])
})

test('resolveDeviceIdsForWorkspace falls back to device_case_bind', async () => {
  const workspace = await makeWorkspace()
  await writePrereqs(workspace, 'exec-dev-002', {
    bindDevices: [
      { deviceId: 'dev-a', caseId: 'case-1' },
      { deviceId: 'dev-b', caseId: 'case-2' },
    ],
  })
  expect(resolveDeviceIdsForWorkspace(workspace).sort()).toEqual(['dev-a', 'dev-b'])
})

test('withDeviceOccupancy fails when plan_id missing', async () => {
  const workspace = await makeWorkspace()
  await mkdir(join(workspace, 'device_scheduling'), { recursive: true })
  await writeFile(
    join(workspace, 'device_scheduling', 'device_case_bind.json'),
    `${JSON.stringify(
      {
        device_case: {
          'dev-1::case-1': { case_id: 'case-1', device_id: 'dev-1' },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  const input: SkillInput = {
    task_id: 'exec-missing-plan',
    workspace,
    session: {} as TaskSession,
  }
  const result = await withDeviceOccupancy(input, async () => ({
    status: 'SUCCESS',
    artifacts: {},
  }))
  expect(result.status).toBe('FAILED')
  expect(result.error?.code).toBe('DEVICE_OCCUPANCY_CONTEXT_MISSING')
})

test('withDeviceOccupancy occupy failure blocks execute', async () => {
  const workspace = await makeWorkspace()
  await writePrereqs(workspace, 'exec-occupy-fail', {
    bindDevices: [{ deviceId: 'dev-1', caseId: 'case-1' }],
  })
  let executed = false
  const proxy = {
    async reportDevicesOccupy() {
      throw new Error('occupy rejected')
    },
    async reportDevicesReleases() {
      throw new Error('should not release')
    },
  } as unknown as ProxyClient

  const result = await withDeviceOccupancy(
    { task_id: 'exec-occupy-fail', workspace, session: {} as TaskSession },
    async () => {
      executed = true
      return { status: 'SUCCESS', artifacts: {} }
    },
    proxy,
  )

  expect(result.status).toBe('FAILED')
  expect(result.error?.code).toBe('DEVICE_OCCUPY_FAILED')
  expect(executed).toBe(false)
})

test('withDeviceOccupancy releases after execute even when release fails', async () => {
  const workspace = await makeWorkspace()
  await writePrereqs(workspace, 'exec-release-fail', {
    bindDevices: [{ deviceId: 'dev-1', caseId: 'case-1' }],
  })
  const calls: string[] = []
  const proxy = {
    async reportDevicesOccupy() {
      calls.push('occupy')
    },
    async reportDevicesReleases() {
      calls.push('release')
      throw new Error('release failed')
    },
  } as unknown as ProxyClient

  const result = await withDeviceOccupancy(
    { task_id: 'exec-release-fail', workspace, session: {} as TaskSession },
    async () => {
      calls.push('execute')
      return { status: 'SUCCESS', artifacts: {}, message: 'done' }
    },
    proxy,
  )

  expect(result.status).toBe('SUCCESS')
  expect(calls).toEqual(['occupy', 'execute', 'release', 'release', 'release'])
})

test('resolveDeviceOccupancyContext returns full payload', async () => {
  const workspace = await makeWorkspace()
  await writePrereqs(workspace, 'exec-ctx-001', {
    planId: 'plan-ctx',
    scheduleDevices: ['SM001'],
  })
  expect(resolveDeviceOccupancyContext(workspace, 'exec-ctx-001')).toEqual({
    exec_id: 'exec-ctx-001',
    plan_id: 'plan-ctx',
    device_ids: ['SM001'],
  })
})
