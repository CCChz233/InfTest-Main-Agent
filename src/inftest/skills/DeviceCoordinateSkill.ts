import { existsSync, mkdirSync } from 'fs'
import { access } from 'fs/promises'
import { join } from 'path'
import { buildSubAgentStepLog } from '../adapters/SubAgentAdapter.js'
import { WorkspaceManager } from '../adapters/WorkspaceManager.js'
import { logEvent } from '../observability/logger.js'
import { readCaseQueueMode } from '../server/caseExecutionQueue.js'
import { readExecutableCasesFromTestCases } from '../server/casePublishArtifacts.js'
import {
  DeviceAgentSearchError,
  resolveDeviceAgentCwd,
  runDeviceAgentSearch,
} from '../server/deviceAgentSearch.js'
import {
  bindDevicesLocally,
  buildDeviceBindingsPayload,
  buildDeviceCaseBindArtifact,
  buildScheduleInfo,
  deviceIdsToScheduledDevices,
  resolveMaxScheduleDeviceNum,
} from '../server/deviceCaseBinding.js'
import { loadPlanConfig } from '../server/planContextArtifacts.js'
import {
  buildDeviceCaseBindArtifactForCases,
  buildManualCases,
} from './staticArtifacts.js'
import type { InfTestSkill, SkillInput, SkillResult } from './types.js'

function resolveDeviceId(configuredDeviceId?: string): string {
  if (configuredDeviceId) return configuredDeviceId
  if (process.env.INFTEST_MOCK_DEVICE === '1') {
    return process.env.INFTEST_MOCK_DEVICE_ID ?? 'mock-device-001'
  }
  return process.env.INFTEST_DEVICE_ID ?? 'SM02G4061977180'
}

function readBooleanEnv(name: string): boolean {
  const value = process.env[name]?.trim().toLowerCase()
  return value === '1' || value === 'true' || value === 'yes' || value === 'on'
}

function shouldUseRealDeviceScheduler(): boolean {
  return readBooleanEnv('INFTEST_REAL_DEVICE_SCHEDULER')
}

function isStrictRealMode(): boolean {
  return readBooleanEnv('INFTEST_REAL_ONLY')
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function loadExecutableCases(
  workspace: string,
  taskId: string,
): Promise<ReturnType<typeof buildManualCases>> {
  const testCasesPath = join(workspace, 'case_generation', 'test_cases.json')
  if (!(await pathExists(testCasesPath))) {
    return buildManualCases(taskId)
  }
  const payload = JSON.parse(await Bun.file(testCasesPath).text()) as unknown
  const cases = readExecutableCasesFromTestCases(payload)
  return cases.length > 0 ? cases : buildManualCases(taskId)
}

export class DeviceCoordinateSkill implements InfTestSkill {
  readonly name = 'DeviceCoordinateSkill'
  readonly stage = 'COORDINATE' as const

  constructor(
    private readonly workspaceManager = new WorkspaceManager(),
    private readonly deviceId?: string,
  ) {}

  private async runRealDeviceScheduler(input: SkillInput): Promise<SkillResult> {
    const schedulingDir = join(input.workspace, 'device_scheduling')
    mkdirSync(schedulingDir, { recursive: true })

    const canonicalBindPath = join(schedulingDir, 'device_case_bind.json')
    const canonicalBindingsPath = join(schedulingDir, 'device_bindings.json')
    const canonicalResultPath = join(schedulingDir, 'result.json')
    const scheduleInfoPath = join(schedulingDir, 'schedule_info.json')
    const subagentOutputPath = join(schedulingDir, 'subagent_output.json')

    const planConfig = loadPlanConfig(input.workspace)
    const maxParallel = resolveMaxScheduleDeviceNum(input.workspace, planConfig)
    const cases = await loadExecutableCases(input.workspace, input.task_id)

    if (cases.length === 0) {
      return {
        status: 'FAILED',
        artifacts: {},
        error: {
          code: 'MISSING_TEST_CASES',
          message: 'No executable cases found in case_generation/test_cases.json',
        },
      }
    }

    if (!resolveDeviceAgentCwd()) {
      return {
        status: 'FAILED',
        artifacts: {},
        error: {
          code: 'DEVICE_AGENT_CWD_MISSING',
          message:
            'Set INFTEST_DEVICE_AGENT_CWD to the device_agent repo root, or place device_agent next to InfTest-Main-Agent.',
        },
      }
    }

    const startedAt = Date.now()
    try {
      const search = await runDeviceAgentSearch({
        workspace: input.workspace,
        maxDevices: maxParallel,
        failIfEmpty: isStrictRealMode() || shouldUseRealDeviceScheduler(),
      })

      const source = 'device_agent_search'
      const devices = deviceIdsToScheduledDevices(search.deviceIds)
      const bind = bindDevicesLocally(input.task_id, cases.length, devices, source)
      const bindingsPayload = buildDeviceBindingsPayload(input.task_id, bind, cases)
      const caseBindPayload = buildDeviceCaseBindArtifact(
        cases,
        bindingsPayload.bindings,
      )
      const scheduleInfo = buildScheduleInfo(
        input.task_id,
        source,
        bind,
        cases.length,
      )

      await this.workspaceManager.writeJson(
        input.workspace,
        'device_scheduling/device_bindings.json',
        bindingsPayload,
      )
      await this.workspaceManager.writeJson(
        input.workspace,
        'device_scheduling/device_case_bind.json',
        caseBindPayload,
      )
      await this.workspaceManager.writeJson(
        input.workspace,
        'device_scheduling/schedule_info.json',
        scheduleInfo,
      )

      const durationMs = Date.now() - startedAt
      const subagentOutput = {
        success: true,
        agent_name: 'device_scheduler',
        status: 'SUCCESS',
        task_id: input.task_id,
        artifacts: {
          device_bindings: canonicalBindingsPath,
          device_case_bind: canonicalBindPath,
          device_scheduling_info: scheduleInfoPath,
          available_devices: search.availableOutputPath,
        },
        metrics: {
          duration_ms: durationMs,
          case_count: cases.length,
          device_count: devices.length,
          search_duration_ms: search.durationMs,
        },
        error: null,
      }
      await this.workspaceManager.writeJson(
        input.workspace,
        'device_scheduling/subagent_output.json',
        subagentOutput,
      )
      await this.workspaceManager.writeJson(
        input.workspace,
        'device_scheduling/result.json',
        {
          success: true,
          source: 'device_agent_search',
          agent_name: 'device_scheduler',
          task_id: input.task_id,
          subagent_output: subagentOutput,
          device_case_bind: canonicalBindPath,
          device_bindings: canonicalBindingsPath,
          schedule_info: scheduleInfoPath,
          available_devices: search.availableOutputPath,
        },
      )

      const deviceIds = new Set(devices.map(device => device.device_id))
      logEvent('info', 'coordinate.schedule.complete', {
        task_id: input.task_id,
        device_count: deviceIds.size,
        case_count: cases.length,
        distinct_device_ids: [...deviceIds],
        queue_mode: readCaseQueueMode(),
        source,
      })

      const stepLog = buildSubAgentStepLog(search.stdout, search.stderr)
      return {
        status: 'SUCCESS',
        artifacts: {
          device_scheduling_result: canonicalResultPath,
          device_case_bind: canonicalBindPath,
          device_bindings: canonicalBindingsPath,
          subagent_device_scheduler_result: subagentOutputPath,
        },
        message: 'Generated device bindings from device_agent search',
        telemetry: {
          agent_name: 'device_scheduler',
          total_tokens: 0,
          output_json: JSON.stringify(subagentOutput),
          step_log: stepLog,
        },
      }
    } catch (error) {
      const durationMs = Date.now() - startedAt
      const isSearchError = error instanceof DeviceAgentSearchError
      const code = isSearchError ? error.code : 'DEVICE_SCHEDULING_FAILED'
      const message = error instanceof Error ? error.message : String(error)
      const stdout = isSearchError ? error.stdout : ''
      const stderr = isSearchError ? error.stderr : ''

      const failedOutput = {
        success: false,
        agent_name: 'device_scheduler',
        status: 'FAILED',
        task_id: input.task_id,
        artifacts: {},
        metrics: { duration_ms: durationMs },
        error: { code, message },
      }
      if (existsSync(schedulingDir)) {
        await this.workspaceManager.writeJson(
          input.workspace,
          'device_scheduling/subagent_output.json',
          failedOutput,
        )
      }

      return {
        status: 'FAILED',
        artifacts: {},
        error: { code, message },
        telemetry: {
          agent_name: 'device_scheduler',
          output_json: JSON.stringify(failedOutput),
          step_log: buildSubAgentStepLog(stdout, stderr),
        },
      }
    }
  }

  async run(input: SkillInput): Promise<SkillResult> {
    if (isStrictRealMode() && !shouldUseRealDeviceScheduler()) {
      return {
        status: 'FAILED',
        artifacts: {},
        error: {
          code: 'REAL_DEVICE_SCHEDULER_COMMAND_MISSING',
          message:
            'Strict real mode requires INFTEST_REAL_DEVICE_SCHEDULER=1 for device_agent search.',
        },
      }
    }

    if (shouldUseRealDeviceScheduler()) {
      return this.runRealDeviceScheduler(input)
    }

    if (isStrictRealMode()) {
      return {
        status: 'FAILED',
        artifacts: {},
        error: {
          code: 'REAL_DEVICE_SCHEDULING_REQUIRED',
          message:
            'Strict real mode is enabled, but real device scheduling is unavailable. Set INFTEST_REAL_DEVICE_SCHEDULER=1.',
        },
      }
    }

    const resolvedDevice = resolveDeviceId(this.deviceId)
    const cases = await loadExecutableCases(input.workspace, input.task_id)
    const bind = buildDeviceCaseBindArtifactForCases(resolvedDevice, cases)
    const bindPath = await this.workspaceManager.writeJson(
      input.workspace,
      'device_scheduling/device_case_bind.json',
      bind,
    )
    const bindingsPath = await this.workspaceManager.writeJson(
      input.workspace,
      'device_scheduling/device_bindings.json',
      bind,
    )
    const resultPath = await this.workspaceManager.writeJson(
      input.workspace,
      'device_scheduling/result.json',
      {
        success: true,
        source: 'local_static_bind',
        device_count: 1,
        case_count: cases.length,
      },
    )
    return {
      status: 'SUCCESS',
      artifacts: {
        device_scheduling_result: resultPath,
        device_case_bind: bindPath,
        device_bindings: bindingsPath,
      },
      message: 'Device case binding generated (local static bind)',
    }
  }
}
