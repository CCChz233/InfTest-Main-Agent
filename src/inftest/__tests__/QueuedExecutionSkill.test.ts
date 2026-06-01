import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { ProxyClient } from '../adapters/ProxyClient.js'
import { registerInfTestSessionManager } from '../taskSessionRegistry.js'
import { TaskSessionManager } from '../TaskSessionManager.js'
import {
  initCaseExecutionQueue,
  readCaseQueueMode,
  resolveDeviceCaseBindMapKey,
  sliceDeviceCaseBind,
} from '../server/caseExecutionQueue.js'
import { perCaseResultPath } from '../server/caseExecutionPaths.js'
import { ExecutionSkill } from '../skills/ExecutionSkill.js'
import type { InvokeSubAgentInput, InvokeSubAgentOutput } from '../adapters/SubAgentAdapter.js'
import type { SkillInput } from '../skills/types.js'
import type { TaskUpdate } from '../schemas/update.js'

const roots: string[] = []
let invokeCount = 0
let proxyUpdates: TaskUpdate[] = []
let originalReportTaskUpdate: ProxyClient['reportTaskUpdate']

function installProxyCapture(): void {
  proxyUpdates = []
  originalReportTaskUpdate = ProxyClient.prototype.reportTaskUpdate
  ProxyClient.prototype.reportTaskUpdate = async function mockReportTaskUpdate(
    update: TaskUpdate,
  ) {
    proxyUpdates.push(update)
    return {
      accepted: true as const,
      event_id: update.event_id,
      exec_id: update.exec_id ?? update.task_id,
      task_id: update.task_id,
    }
  }
}

function restoreProxyCapture(): void {
  if (originalReportTaskUpdate) {
    ProxyClient.prototype.reportTaskUpdate = originalReportTaskUpdate
  }
  proxyUpdates = []
}

function makeQueuedWorkspace(
  taskId: string,
  caseIds: string[],
): string {
  const workspace = join('/tmp', `inftest-queued-exec-${Date.now()}-${Math.random()}`)
  roots.push(workspace)
  mkdirSync(join(workspace, 'device_scheduling'), { recursive: true })
  const deviceCase: Record<string, unknown> = {}
  for (const caseId of caseIds) {
    deviceCase[`dev-1::${caseId}`] = {
      case_id: caseId,
      case_name: caseId,
      device_id: 'dev-1',
    }
  }
  writeFileSync(
    join(workspace, 'device_scheduling', 'device_case_bind.json'),
    `${JSON.stringify({ device_case: deviceCase })}\n`,
    'utf8',
  )
  initCaseExecutionQueue(workspace, taskId, caseIds)
  return workspace
}

class MockSubAgentAdapter {
  async invoke(input: InvokeSubAgentInput): Promise<InvokeSubAgentOutput> {
    invokeCount += 1
    const caseId = resolveCaseIdFromInvoke(input)
    writePassCaseResult(input, caseId)
    const resultsDir = join(input.workspace, 'execution', 'results')
    mkdirSync(resultsDir, { recursive: true })
    writeFileSync(
      join(resultsDir, 'summary.json'),
      `${JSON.stringify({ task_id: input.task_id, total: 1, passed: 1, failed: 0 })}\n`,
      'utf8',
    )
    return {
      success: true,
      agent_name: 'test_executor',
      output_json: input.output_json,
      exit_code: 0,
      stdout_log: '',
      stderr_log: '',
      duration_ms: 1,
      error: null,
    }
  }
}

afterEach(() => {
  invokeCount = 0
  restoreProxyCapture()
  delete process.env.INFTEST_CASE_QUEUE_FAIL_FAST
  delete process.env.INFTEST_CASE_QUEUE_MODE
  TaskSessionManager.clearAll()
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

function resolveCaseIdFromInvoke(input: InvokeSubAgentInput): string {
  const fromKey = input.invoke_key?.trim()
  if (fromKey) return fromKey
  const caseResultPath = input.extra_args?.case_result_path
  if (typeof caseResultPath === 'string' && caseResultPath.includes('/cases/')) {
    const parts = caseResultPath.split('/')
    const casesIndex = parts.indexOf('cases')
    if (casesIndex >= 0 && parts[casesIndex + 1]) {
      return parts[casesIndex + 1]!
    }
  }
  return invokeCount === 1 ? 'case-a' : invokeCount === 2 ? 'case-b' : 'case-c'
}

function writePassCaseResult(
  input: InvokeSubAgentInput,
  caseId: string,
): void {
  const caseResultPath =
    typeof input.extra_args?.case_result_path === 'string'
      ? input.extra_args.case_result_path
      : join(input.workspace, 'execution', 'results', 'case_result.json')
  mkdirSync(join(caseResultPath, '..'), { recursive: true })
  writeFileSync(
    caseResultPath,
    `${JSON.stringify({
      task_id: input.task_id,
      cases: [
        {
          case_id: caseId,
          case_name: caseId,
          status: 'pass',
          token_consumption: { total: { total_tokens: 1 } },
        },
      ],
    })}\n`,
    'utf8',
  )
}

function makeParallelQueuedWorkspace(
  taskId: string,
  caseIds: Array<{ caseId: string; deviceId: string }>,
): string {
  const workspace = join('/tmp', `inftest-parallel-exec-${Date.now()}-${Math.random()}`)
  roots.push(workspace)
  mkdirSync(join(workspace, 'device_scheduling'), { recursive: true })
  const deviceCase: Record<string, unknown> = {}
  for (const { caseId, deviceId } of caseIds) {
    deviceCase[`${deviceId}::${caseId}`] = {
      case_id: caseId,
      case_name: caseId,
      device_id: deviceId,
    }
  }
  writeFileSync(
    join(workspace, 'device_scheduling', 'device_case_bind.json'),
    `${JSON.stringify({ device_case: deviceCase })}\n`,
    'utf8',
  )
  process.env.INFTEST_CASE_QUEUE_MODE = 'device_parallel'
  initCaseExecutionQueue(workspace, taskId, caseIds.map(row => row.caseId), 'device_parallel')
  return workspace
}

function makeSkillInput(workspace: string, taskId: string): SkillInput {
  return {
    task_id: taskId,
    workspace,
    session: {
      task_id: taskId,
      runner: 'stateful',
      status: 'RUNNING',
      current_stage: 'EXECUTING',
      previous_stage: 'COORDINATE',
      active_skill: 'ExecutionSkill',
      blocking_reason: null,
      stage_history: [],
      workspace,
      started_at: new Date().toISOString(),
      finished_at: null,
      last_error: null,
      run_fake_e2e_invoked: false,
      artifacts: {},
    },
  }
}

test('ExecutionSkill invokes sub-agent once per queued case and merges case_result', async () => {
  installProxyCapture()
  const workspace = makeQueuedWorkspace('exec-queue-001', ['case-a', 'case-b', 'case-c'])

  const manager = new TaskSessionManager()
  manager.start('exec-queue-001', 'stateful')
  registerInfTestSessionManager(manager)

  const skill = new ExecutionSkill(new MockSubAgentAdapter() as never)
  const result = await skill.run(makeSkillInput(workspace, 'exec-queue-001'))

  expect(result.status).toBe('SUCCESS')
  expect(invokeCount).toBe(3)
  expect(proxyUpdates.length).toBe(6)
  expect(
    proxyUpdates.filter(update => update.task_status === 'RUNNING').length,
  ).toBe(3)
  expect(
    proxyUpdates.filter(update => update.task_status === 'SUCCESS').length,
  ).toBe(3)
  const finalCaseResult = JSON.parse(
    readFileSync(join(workspace, 'execution', 'results', 'case_result.json'), 'utf8'),
  ) as { cases: Array<{ case_id: string }> }
  expect(finalCaseResult.cases.map(row => row.case_id).sort()).toEqual([
    'case-a',
    'case-b',
    'case-c',
  ])
})

test('ExecutionSkill writes single-case bind slice before each invoke', async () => {
  const workspace = join('/tmp', `inftest-queued-bind-${Date.now()}`)
  roots.push(workspace)
  mkdirSync(join(workspace, 'device_scheduling'), { recursive: true })
  const fullBind = {
    device_case: {
      'dev-1::case-a': { case_id: 'case-a', device_id: 'dev-1' },
      'dev-1::case-b': { case_id: 'case-b', device_id: 'dev-1' },
    },
  }
  writeFileSync(
    join(workspace, 'device_scheduling', 'device_case_bind.json'),
    `${JSON.stringify(fullBind)}\n`,
    'utf8',
  )
  initCaseExecutionQueue(workspace, 'exec-bind-001', ['case-a', 'case-b'])

  const observedBindSizes: number[] = []
  class BindObservingSubAgent extends MockSubAgentAdapter {
    override async invoke(input: InvokeSubAgentInput): Promise<InvokeSubAgentOutput> {
      const bind = JSON.parse(
        readFileSync(
          join(input.workspace, 'device_scheduling', 'device_case_bind.json'),
          'utf8',
        ),
      ) as { device_case: Record<string, unknown> }
      observedBindSizes.push(Object.keys(bind.device_case).length)
      return super.invoke(input)
    }
  }

  registerInfTestSessionManager(new TaskSessionManager())
  const skill = new ExecutionSkill(new BindObservingSubAgent() as never)
  await skill.run(makeSkillInput(workspace, 'exec-bind-001'))

  expect(observedBindSizes).toEqual([1, 1])
})

test('ExecutionSkill bind slice uses pure device_id map key for run_API', async () => {
  const fullBind = {
    device_case: {
      'SM02G4061977180::case-a': {
        case_id: 'case-a',
        device_id: 'SM02G4061977180',
        case_step: ['step-a'],
      },
    },
  }
  const slice = sliceDeviceCaseBind(fullBind, 'case-a')
  const deviceCase = slice?.device_case as Record<string, unknown>
  expect(Object.keys(deviceCase)).toEqual(['SM02G4061977180'])
  expect(resolveDeviceCaseBindMapKey('SM02G4061977180::case-a', fullBind.device_case[
    'SM02G4061977180::case-a'
  ] as Record<string, unknown>)).toBe('SM02G4061977180')
})

test('ExecutionSkill continue-on-fail runs all cases and reports each to proxy', async () => {
  installProxyCapture()
  const workspace = makeQueuedWorkspace('exec-continue-001', ['case-a', 'case-b', 'case-c'])

  class FailSecondSubAgent extends MockSubAgentAdapter {
    override async invoke(input: InvokeSubAgentInput): Promise<InvokeSubAgentOutput> {
      invokeCount += 1
      const caseId = resolveCaseIdFromInvoke(input)
      const status = invokeCount === 2 ? 'fail' : 'pass'
      const caseResultPath =
        typeof input.extra_args?.case_result_path === 'string'
          ? input.extra_args.case_result_path
          : join(input.workspace, 'execution', 'results', 'case_result.json')
      mkdirSync(join(caseResultPath, '..'), { recursive: true })
      writeFileSync(
        caseResultPath,
        `${JSON.stringify({
          task_id: input.task_id,
          cases: [{ case_id: caseId, case_name: caseId, status }],
        })}\n`,
        'utf8',
      )
      return {
        success: true,
        agent_name: 'test_executor',
        output_json: input.output_json,
        exit_code: 0,
        stdout_log: '',
        stderr_log: '',
        duration_ms: 1,
        error: null,
      }
    }
  }

  registerInfTestSessionManager(new TaskSessionManager())
  const skill = new ExecutionSkill(new FailSecondSubAgent() as never)
  const result = await skill.run(makeSkillInput(workspace, 'exec-continue-001'))

  expect(result.status).toBe('FAILED')
  expect(invokeCount).toBe(3)
  expect(proxyUpdates.length).toBe(6)
  expect(
    proxyUpdates.filter(update => update.task_status === 'RUNNING').length,
  ).toBe(3)
  expect(
    proxyUpdates.filter(update => update.proxy_status === 'SUCCESS').length,
  ).toBe(2)
  expect(
    proxyUpdates.filter(update => update.proxy_status === 'FAILED').length,
  ).toBe(1)
  expect(proxyUpdates[3]?.step_log).toBe('Case case-b failed')
})

test('ExecutionSkill device_parallel overlaps invokes across devices', async () => {
  installProxyCapture()
  const workspace = makeParallelQueuedWorkspace('exec-parallel-001', [
    { caseId: 'case-a', deviceId: 'dev-1' },
    { caseId: 'case-b', deviceId: 'dev-2' },
    { caseId: 'case-c', deviceId: 'dev-1' },
  ])

  const invokeWindows: Array<{ caseId: string; start: number; end: number }> = []

  class DelayedParallelSubAgent extends MockSubAgentAdapter {
    override async invoke(input: InvokeSubAgentInput): Promise<InvokeSubAgentOutput> {
      const caseId = resolveCaseIdFromInvoke(input)
      const start = Date.now()
      await new Promise(resolve => setTimeout(resolve, 40))
      invokeCount += 1
      writePassCaseResult(input, caseId)
      invokeWindows.push({ caseId, start, end: Date.now() })
      return {
        success: true,
        agent_name: 'test_executor',
        output_json: input.output_json,
        exit_code: 0,
        stdout_log: '',
        stderr_log: '',
        duration_ms: 40,
        error: null,
      }
    }
  }

  registerInfTestSessionManager(new TaskSessionManager())
  const skill = new ExecutionSkill(new DelayedParallelSubAgent() as never)
  const result = await skill.run(makeSkillInput(workspace, 'exec-parallel-001'))

  expect(result.status).toBe('SUCCESS')
  expect(invokeCount).toBe(3)
  expect(proxyUpdates.length).toBe(6)
  expect(readCaseQueueMode()).toBe('device_parallel')

  const firstBatch = invokeWindows.filter(row =>
    ['case-a', 'case-b'].includes(row.caseId),
  )
  expect(firstBatch).toHaveLength(2)
  const overlap = firstBatch[0]!.start < firstBatch[1]!.end &&
    firstBatch[1]!.start < firstBatch[0]!.end
  expect(overlap).toBe(true)

  expect(
    existsSync(perCaseResultPath(workspace, 'case-a')),
  ).toBe(true)
  const finalCaseResult = JSON.parse(
    readFileSync(join(workspace, 'execution', 'results', 'case_result.json'), 'utf8'),
  ) as { cases: Array<{ case_id: string }> }
  expect(finalCaseResult.cases.map(row => row.case_id).sort()).toEqual([
    'case-a',
    'case-b',
    'case-c',
  ])
})

test('ExecutionSkill device_parallel fail-fast stops picking new workers', async () => {
  installProxyCapture()
  const workspace = makeParallelQueuedWorkspace('exec-parallel-fail-001', [
    { caseId: 'case-a', deviceId: 'dev-1' },
    { caseId: 'case-b', deviceId: 'dev-2' },
    { caseId: 'case-c', deviceId: 'dev-1' },
  ])

  class FailOneParallelSubAgent extends MockSubAgentAdapter {
    override async invoke(input: InvokeSubAgentInput): Promise<InvokeSubAgentOutput> {
      invokeCount += 1
      const caseId = resolveCaseIdFromInvoke(input)
      const status = caseId === 'case-a' ? 'fail' : 'pass'
      const caseResultPath =
        typeof input.extra_args?.case_result_path === 'string'
          ? input.extra_args.case_result_path
          : join(input.workspace, 'execution', 'results', 'case_result.json')
      mkdirSync(join(caseResultPath, '..'), { recursive: true })
      writeFileSync(
        caseResultPath,
        `${JSON.stringify({
          cases: [{ case_id: caseId, status }],
        })}\n`,
        'utf8',
      )
      return {
        success: true,
        agent_name: 'test_executor',
        output_json: input.output_json,
        exit_code: 0,
        stdout_log: '',
        stderr_log: '',
        duration_ms: 1,
        error: null,
      }
    }
  }

  process.env.INFTEST_CASE_QUEUE_FAIL_FAST = '1'
  registerInfTestSessionManager(new TaskSessionManager())
  const skill = new ExecutionSkill(new FailOneParallelSubAgent() as never)
  const result = await skill.run(makeSkillInput(workspace, 'exec-parallel-fail-001'))

  expect(result.status).toBe('FAILED')
  expect(invokeCount).toBeLessThanOrEqual(2)
})

test('ExecutionSkill fail-fast stops queue after failed case', async () => {
  installProxyCapture()
  const workspace = makeQueuedWorkspace('exec-fail-001', ['case-a', 'case-b'])

  class FailSecondSubAgent extends MockSubAgentAdapter {
    override async invoke(input: InvokeSubAgentInput): Promise<InvokeSubAgentOutput> {
      invokeCount += 1
      const caseId = resolveCaseIdFromInvoke(input)
      const status = invokeCount === 1 ? 'pass' : 'fail'
      const caseResultPath =
        typeof input.extra_args?.case_result_path === 'string'
          ? input.extra_args.case_result_path
          : join(input.workspace, 'execution', 'results', 'case_result.json')
      mkdirSync(join(caseResultPath, '..'), { recursive: true })
      writeFileSync(
        caseResultPath,
        `${JSON.stringify({
          cases: [{ case_id: caseId, status }],
        })}\n`,
        'utf8',
      )
      return {
        success: true,
        agent_name: 'test_executor',
        output_json: input.output_json,
        exit_code: 0,
        stdout_log: '',
        stderr_log: '',
        duration_ms: 1,
        error: null,
      }
    }
  }

  process.env.INFTEST_CASE_QUEUE_FAIL_FAST = '1'
  registerInfTestSessionManager(new TaskSessionManager())
  const skill = new ExecutionSkill(new FailSecondSubAgent() as never)
  const result = await skill.run(makeSkillInput(workspace, 'exec-fail-001'))

  expect(result.status).toBe('FAILED')
  expect(invokeCount).toBe(2)
  expect(proxyUpdates.length).toBe(4)
  expect(
    proxyUpdates.filter(update => update.task_status === 'RUNNING').length,
  ).toBe(2)
  expect(
    proxyUpdates.filter(update => update.proxy_status === 'SUCCESS').length,
  ).toBe(1)
  expect(
    proxyUpdates.filter(update => update.proxy_status === 'FAILED').length,
  ).toBe(1)
})
