import { access, mkdir, readFile } from 'fs/promises'
import { dirname, join } from 'path'
import { buildExecutionStatusReportFromCaseResultJson } from '../adapters/executionStatusReport.js'
import {
  SubAgentAdapter,
  terminateRunningSubAgents,
} from '../adapters/SubAgentAdapter.js'
import {
  ensureCaseExecutionQueueFromWorkspace,
  ensureFullDeviceCaseBindBackup,
  caseTracingItemFromQueueItem,
  enrichQueueWithCaseLabels,
  enrichQueueWithDeviceIds,
  loadCaseExecutionQueue,
  loadFullDeviceCaseBind,
  markCaseStatus,
  nextPendingCase,
  persistDeviceCaseBindSlice,
  readCaseQueueMode,
  runCaseWithTracing,
  saveCaseExecutionQueue,
  sliceDeviceCaseBind,
  type CaseExecutionQueue,
  type CaseQueueItem,
} from '../server/caseExecutionQueue.js'
import { legacyCaseResultPath, perCaseResultPath } from '../server/caseExecutionPaths.js'
import {
  pickRunnableCases,
  resolveMaxParallel,
} from '../server/caseExecutionScheduler.js'
import {
  isCaseResultFailure,
  loadMergedCaseResult,
  mergeCaseResults,
  saveMergedCaseResult,
  withCaseResultMergeLock,
  writeExecutionSummaryFromMerged,
  writeFinalCaseResultFromMerged,
  type MergedCaseResult,
} from '../server/caseResultMerge.js'
import {
  reportCaseQueueItemFailureWithoutResult,
  reportCaseQueueItemResult,
  reportCaseQueueItemRunning,
} from '../server/caseExecutionReporter.js'
import { getRegisteredInfTestSessionManager } from '../taskSessionRegistry.js'
import { withDeviceOccupancy } from '../server/deviceOccupancy.js'
import { buildExecutionModelExtraArgs } from '../server/planContextArtifacts.js'
import { buildExecutionAgentExtraArgs } from '../server/userInstructionStore.js'
import type { InfTestSkill, SkillInput, SkillResult } from './types.js'

async function assertReadable(
  path: string,
  code: string,
): Promise<SkillResult | null> {
  try {
    await access(path)
    return null
  } catch {
    return {
      status: 'FAILED',
      artifacts: {},
      error: {
        code,
        message: `Missing required artifact: ${path}`,
      },
    }
  }
}

function readBooleanEnv(name: string, defaultValue = false): boolean {
  const value = process.env[name]?.trim().toLowerCase()
  if (value === undefined || value === '') return defaultValue
  return value === '1' || value === 'true' || value === 'yes' || value === 'on'
}

function isTaskTerminated(taskId: string): boolean {
  const session = getRegisteredInfTestSessionManager()?.get(taskId)
  return session?.status === 'TERMINATED'
}

type InvokeExecutionOptions = {
  invoke_key?: string
  extra_args?: Record<string, string | number | boolean>
}

async function invokeExecutionAgent(
  subAgent: SubAgentAdapter,
  input: SkillInput,
  outputJson: string,
  timeoutSeconds?: number,
  options: InvokeExecutionOptions = {},
): Promise<{ success: boolean; error: string | null; artifacts: Record<string, string> }> {
  const result = await subAgent.invoke({
    agent_name: 'test_executor',
    task_id: input.task_id,
    workspace: input.workspace,
    output_json: outputJson,
    timeout_seconds: timeoutSeconds,
    adapter_script: 'scripts/inftest_real_execution_agent_adapter.py',
    invoke_key: options.invoke_key,
    trace_handle: input.trace_handle,
    extra_args: {
      ...buildExecutionAgentExtraArgs(input.workspace),
      ...buildExecutionModelExtraArgs(input.workspace),
      ...options.extra_args,
    },
  })
  return {
    success: result.success,
    error: result.error,
    artifacts: result.output?.artifacts ?? {},
  }
}

function buildQueuedFailureSkillResult(
  input: SkillInput,
  outputJson: string,
  merged: MergedCaseResult,
  error: { code: string; message: string },
  extraArtifacts: Record<string, string> = {},
): SkillResult {
  return {
    status: 'FAILED',
    artifacts: {
      execution_result: outputJson,
      ...extraArtifacts,
    },
    error,
    message: error.message,
  }
}

async function finalizeExecutionArtifacts(
  input: SkillInput,
  outputJson: string,
  merged: MergedCaseResult,
  extraArtifacts: Record<string, string>,
  options: { includeProxyTelemetry?: boolean } = {},
): Promise<SkillResult> {
  const includeProxyTelemetry = options.includeProxyTelemetry ?? true
  const caseResult = writeFinalCaseResultFromMerged(input.workspace, merged)
  const summary = writeExecutionSummaryFromMerged(input.workspace, merged)
  const missingCaseResult = await assertReadable(caseResult, 'CASE_RESULT_NOT_FOUND')
  if (missingCaseResult) return missingCaseResult
  const missingSummary = await assertReadable(summary, 'EXECUTION_SUMMARY_NOT_FOUND')
  if (missingSummary) return missingSummary

  const caseResultJson = await readFile(caseResult, 'utf8')
  const statusReport = buildExecutionStatusReportFromCaseResultJson(
    caseResultJson,
    'Execution agent completed',
  )
  return {
    status: 'SUCCESS',
    artifacts: {
      execution_result: outputJson,
      report_agent_log: caseResult,
      execution_summary: summary,
      ...extraArtifacts,
    },
    message: 'Execution agent completed',
    ...(includeProxyTelemetry
      ? {
          telemetry: {
            agent_name: 'test_executor',
            total_tokens: statusReport.total_tokens,
            output_json: statusReport.output_json,
            step_log: statusReport.step_log,
          },
        }
      : {}),
  }
}

async function finalizeQueuedExecutionResult(
  input: SkillInput,
  outputJson: string,
  currentQueue: CaseExecutionQueue,
  merged: MergedCaseResult,
  extraArtifacts: Record<string, string>,
  failFast: boolean,
): Promise<SkillResult> {
  if (merged.cases.length === 0) {
    return {
      status: 'FAILED',
      artifacts: {},
      error: {
        code: 'CASE_QUEUE_EMPTY',
        message: 'Queued execution finished without any case results',
      },
    }
  }

  const hasFailures = currentQueue.items.some(item => item.status === 'failed')
  if (hasFailures && !failFast) {
    writeFinalCaseResultFromMerged(input.workspace, merged)
    writeExecutionSummaryFromMerged(input.workspace, merged)
    return buildQueuedFailureSkillResult(
      input,
      outputJson,
      merged,
      {
        code: 'CASE_QUEUE_PARTIAL_FAILURE',
        message: 'One or more queued cases failed',
      },
      extraArtifacts,
    )
  }

  return finalizeExecutionArtifacts(
    input,
    outputJson,
    merged,
    extraArtifacts,
    { includeProxyTelemetry: false },
  )
}

async function runLegacySingleExecution(
  subAgent: SubAgentAdapter,
  input: SkillInput,
  outputJson: string,
  timeoutSeconds?: number,
): Promise<SkillResult> {
  const result = await invokeExecutionAgent(
    subAgent,
    input,
    outputJson,
    timeoutSeconds,
  )
  if (!result.success) {
    return {
      status: 'FAILED',
      artifacts: {
        execution_result: outputJson,
      },
      error: {
        code: 'EXECUTION_SKILL_FAILED',
        message: result.error ?? 'Execution agent failed',
      },
    }
  }

  const caseResult = legacyCaseResultPath(input.workspace)
  const summary = join(input.workspace, 'execution', 'results', 'summary.json')
  const missingCaseResult = await assertReadable(
    caseResult,
    'CASE_RESULT_NOT_FOUND',
  )
  if (missingCaseResult) return missingCaseResult
  const missingSummary = await assertReadable(
    summary,
    'EXECUTION_SUMMARY_NOT_FOUND',
  )
  if (missingSummary) return missingSummary

  const caseResultJson = await readFile(caseResult, 'utf8')
  const statusReport = buildExecutionStatusReportFromCaseResultJson(
    caseResultJson,
    'Execution agent completed',
  )
  return {
    status: 'SUCCESS',
    artifacts: {
      execution_result: outputJson,
      report_agent_log: caseResult,
      execution_summary: summary,
      ...result.artifacts,
    },
    message: 'Execution agent completed',
    telemetry: {
      agent_name: 'test_executor',
      total_tokens: statusReport.total_tokens,
      output_json: statusReport.output_json,
      step_log: statusReport.step_log,
    },
  }
}

type QueuedExecutionContext = {
  subAgent: SubAgentAdapter
  input: SkillInput
  outputJson: string
  timeoutSeconds?: number
  failFast: boolean
  fullBind: Record<string, unknown>
}

type SingleCaseRunOptions = {
  caseResultPath: string
  workerOutputJson: string
  invokeKey?: string
}

type QueueSync = {
  get: () => CaseExecutionQueue
  set: (mutator: (queue: CaseExecutionQueue) => CaseExecutionQueue) => Promise<void>
}

function createSerialQueueSync(
  workspace: string,
  initialQueue: CaseExecutionQueue,
  onUpdate: (queue: CaseExecutionQueue) => void,
): QueueSync {
  let currentQueue = initialQueue
  return {
    get: () => currentQueue,
    set: async mutator => {
      currentQueue = mutator(currentQueue)
      saveCaseExecutionQueue(workspace, currentQueue)
      onUpdate(currentQueue)
    },
  }
}

function createParallelQueueSync(
  workspace: string,
  initialQueue: CaseExecutionQueue,
  onUpdate: (queue: CaseExecutionQueue) => void,
): QueueSync {
  let currentQueue = initialQueue
  let chain: Promise<void> = Promise.resolve()
  return {
    get: () => currentQueue,
    set: async mutator => {
      const run = chain.then(() => {
        currentQueue = mutator(currentQueue)
        saveCaseExecutionQueue(workspace, currentQueue)
        onUpdate(currentQueue)
      })
      chain = run.then(
        () => undefined,
        () => undefined,
      )
      await run
    },
  }
}

async function runSingleQueuedCase(
  ctx: QueuedExecutionContext,
  item: CaseQueueItem,
  queueSync: QueueSync,
  getMerged: () => MergedCaseResult,
  setMerged: (merged: MergedCaseResult) => void,
  options: SingleCaseRunOptions,
): Promise<SingleCaseRunOutcome> {
  const { subAgent, input, timeoutSeconds, failFast, fullBind } = ctx
  const extraArtifacts: Record<string, string> = {}
  const caseId = item.case_id
  const caseStartedAtMs = Date.now()

  const slice = sliceDeviceCaseBind(fullBind, caseId)
  if (!slice) {
    await queueSync.set(queue => markCaseStatus(queue, caseId, 'failed'))
    await reportCaseQueueItemRunning({
      task_id: input.task_id,
      case_id: caseId,
      started_at_ms: caseStartedAtMs,
    })
    await reportCaseQueueItemFailureWithoutResult({
      task_id: input.task_id,
      case_id: caseId,
      merged: getMerged(),
      started_at_ms: caseStartedAtMs,
      ended_at_ms: Date.now(),
    })
    return { failed: true, failFastStop: failFast, extraArtifacts }
  }

  await queueSync.set(queue => markCaseStatus(queue, caseId, 'running'))
  persistDeviceCaseBindSlice(input.workspace, slice)

  await reportCaseQueueItemRunning({
    task_id: input.task_id,
    case_id: caseId,
    started_at_ms: caseStartedAtMs,
  })

  const outcome = await runCaseWithTracing(
    input.trace_handle ?? null,
    caseTracingItemFromQueueItem(item),
    async () => {
      const invokeResult = await invokeExecutionAgent(
        subAgent,
        input,
        options.workerOutputJson,
        timeoutSeconds,
        {
          invoke_key: options.invokeKey,
          extra_args: { case_result_path: options.caseResultPath },
        },
      )
      Object.assign(extraArtifacts, invokeResult.artifacts)

      if (!invokeResult.success) {
        await queueSync.set(queue => markCaseStatus(queue, caseId, 'failed'))
        await reportCaseQueueItemResult({
          task_id: input.task_id,
          case_id: caseId,
          case_status: 'fail',
          case_result_json: JSON.stringify({
            task_id: input.task_id,
            cases: [
              {
                case_id: caseId,
                status: 'fail',
                error: invokeResult.error ?? 'Execution agent failed',
              },
            ],
          }),
          started_at_ms: caseStartedAtMs,
          ended_at_ms: Date.now(),
        })
        return {
          failed: true,
          failFastStop: failFast,
          extraArtifacts,
        } satisfies SingleCaseRunOutcome
      }

      let sliceRaw: string
      try {
        sliceRaw = await readFile(options.caseResultPath, 'utf8')
      } catch {
        await queueSync.set(queue => markCaseStatus(queue, caseId, 'failed'))
        await reportCaseQueueItemFailureWithoutResult({
          task_id: input.task_id,
          case_id: caseId,
          merged: getMerged(),
          started_at_ms: caseStartedAtMs,
          ended_at_ms: Date.now(),
        })
        return {
          failed: true,
          failFastStop: failFast,
          extraArtifacts,
        } satisfies SingleCaseRunOutcome
      }

      await withCaseResultMergeLock(async () => {
        const nextMerged = mergeCaseResults(getMerged(), sliceRaw, input.task_id)
        setMerged(nextMerged)
        saveMergedCaseResult(input.workspace, nextMerged)
      })

      const failed = isCaseResultFailure(JSON.parse(sliceRaw) as unknown)
      await queueSync.set(queue =>
        markCaseStatus(queue, caseId, failed ? 'failed' : 'done'),
      )
      await reportCaseQueueItemResult({
        task_id: input.task_id,
        case_id: caseId,
        case_status: failed ? 'fail' : 'pass',
        case_result_json: sliceRaw,
        started_at_ms: caseStartedAtMs,
        ended_at_ms: Date.now(),
      })

      if (failed && failFast) {
        writeFinalCaseResultFromMerged(input.workspace, getMerged())
        writeExecutionSummaryFromMerged(input.workspace, getMerged())
      }

      return {
        failed,
        failFastStop: failed && failFast,
        extraArtifacts,
      } satisfies SingleCaseRunOutcome
    },
  )

  return outcome
}

type SingleCaseRunOutcome = {
  failed: boolean
  failFastStop: boolean
  extraArtifacts: Record<string, string>
}

async function runQueuedExecutionSerial(
  ctx: QueuedExecutionContext,
  queue: CaseExecutionQueue,
): Promise<SkillResult> {
  const { input, outputJson, failFast } = ctx
  let currentQueue = queue
  let merged = loadMergedCaseResult(input.workspace) ?? {
    task_id: input.task_id,
    cases: [],
  }
  const extraArtifacts: Record<string, string> = {}
  const caseResultPath = legacyCaseResultPath(input.workspace)
  const queueSync = createSerialQueueSync(input.workspace, queue, q => {
    currentQueue = q
  })

  while (true) {
    if (isTaskTerminated(input.task_id)) {
      terminateRunningSubAgents(input.task_id, 'test_executor')
      return {
        status: 'FAILED',
        artifacts: {},
        error: {
          code: 'EXECUTION_TERMINATED',
          message: 'Task terminated during queued case execution',
        },
      }
    }

    const pending = nextPendingCase(currentQueue)
    if (!pending) break

    const outcome = await runSingleQueuedCase(
      ctx,
      pending,
      queueSync,
      () => merged,
      nextMerged => {
        merged = nextMerged
      },
      {
        caseResultPath,
        workerOutputJson: outputJson,
      },
    )
    Object.assign(extraArtifacts, outcome.extraArtifacts)

    if (outcome.failFastStop) {
      return buildQueuedFailureSkillResult(
        input,
        outputJson,
        merged,
        {
          code: 'CASE_EXECUTION_FAILED',
          message: `Case ${pending.case_id} failed during queued execution`,
        },
        extraArtifacts,
      )
    }
  }

  return finalizeQueuedExecutionResult(
    input,
    outputJson,
    currentQueue,
    merged,
    extraArtifacts,
    failFast,
  )
}

async function runQueuedExecutionParallel(
  ctx: QueuedExecutionContext,
  queue: CaseExecutionQueue,
): Promise<SkillResult> {
  const { input, outputJson, failFast } = ctx
  let currentQueue = queue
  let merged = loadMergedCaseResult(input.workspace) ?? {
    task_id: input.task_id,
    cases: [],
  }
  const extraArtifacts: Record<string, string> = {}
  const deviceInFlight = new Map<string, string>()
  const runningTasks = new Map<string, Promise<void>>()
  const maxParallel = resolveMaxParallel(input.workspace, ctx.fullBind)
  let stopPicking = false
  const queueSync = createParallelQueueSync(input.workspace, queue, q => {
    currentQueue = q
  })

  while (true) {
    if (isTaskTerminated(input.task_id)) {
      terminateRunningSubAgents(input.task_id, 'test_executor')
      if (runningTasks.size > 0) {
        await Promise.all(runningTasks.values())
      }
      return {
        status: 'FAILED',
        artifacts: {},
        error: {
          code: 'EXECUTION_TERMINATED',
          message: 'Task terminated during queued case execution',
        },
      }
    }

    const hasPending = currentQueue.items.some(item => item.status === 'pending')
    if (!hasPending && runningTasks.size === 0) {
      break
    }

    const batch = pickRunnableCases(
      currentQueue,
      deviceInFlight,
      maxParallel,
      stopPicking,
    )

    for (const item of batch) {
      const deviceId = item.device_id?.trim()
      if (!deviceId) continue

      deviceInFlight.set(deviceId, item.case_id)
      const caseResultPath = perCaseResultPath(input.workspace, item.case_id)
      const workerOutputJson = join(
        input.workspace,
        'execution',
        'cases',
        item.case_id,
        'result.json',
      )
      await mkdir(dirname(workerOutputJson), { recursive: true })
      await mkdir(dirname(caseResultPath), { recursive: true })

      const task = (async () => {
        try {
          const outcome = await runSingleQueuedCase(
            ctx,
            item,
            queueSync,
            () => merged,
            nextMerged => {
              merged = nextMerged
            },
            {
              caseResultPath,
              workerOutputJson,
              invokeKey: item.case_id,
            },
          )
          Object.assign(extraArtifacts, outcome.extraArtifacts)
          if (outcome.failFastStop) {
            stopPicking = true
          }
        } finally {
          deviceInFlight.delete(deviceId)
          runningTasks.delete(item.case_id)
        }
      })()
      runningTasks.set(item.case_id, task)
    }

    if (batch.length === 0 && runningTasks.size > 0) {
      await Promise.race(runningTasks.values())
      continue
    }
    if (batch.length === 0 && (stopPicking || !hasPending)) {
      break
    }
  }

  if (runningTasks.size > 0) {
    await Promise.all(runningTasks.values())
  }

  if (stopPicking && failFast) {
    const failedCase = currentQueue.items.find(item => item.status === 'failed')
    return buildQueuedFailureSkillResult(
      input,
      outputJson,
      merged,
      {
        code: 'CASE_EXECUTION_FAILED',
        message: failedCase
          ? `Case ${failedCase.case_id} failed during queued execution`
          : 'Queued parallel execution failed',
      },
      extraArtifacts,
    )
  }

  return finalizeQueuedExecutionResult(
    input,
    outputJson,
    currentQueue,
    merged,
    extraArtifacts,
    failFast,
  )
}

async function runQueuedExecution(
  subAgent: SubAgentAdapter,
  input: SkillInput,
  outputJson: string,
  queue: CaseExecutionQueue,
  timeoutSeconds?: number,
): Promise<SkillResult> {
  const failFast = readBooleanEnv('INFTEST_CASE_QUEUE_FAIL_FAST', false)
  const fullBind = loadFullDeviceCaseBind(input.workspace)
  if (!fullBind) {
    return {
      status: 'FAILED',
      artifacts: {},
      error: {
        code: 'DEVICE_CASE_BIND_MISSING',
        message: 'Missing device_case_bind.json before queued execution',
      },
    }
  }

  ensureFullDeviceCaseBindBackup(input.workspace)
  const mode = queue.mode ?? readCaseQueueMode()
  let enrichedQueue = enrichQueueWithCaseLabels(input.workspace, queue)
  enrichedQueue = enrichQueueWithDeviceIds(enrichedQueue, fullBind)
  enrichedQueue = { ...enrichedQueue, mode }
  saveCaseExecutionQueue(input.workspace, enrichedQueue)

  const ctx: QueuedExecutionContext = {
    subAgent,
    input,
    outputJson,
    timeoutSeconds,
    failFast,
    fullBind,
  }

  if (mode === 'device_parallel') {
    return runQueuedExecutionParallel(ctx, enrichedQueue)
  }
  return runQueuedExecutionSerial(ctx, enrichedQueue)
}

export class ExecutionSkill implements InfTestSkill {
  readonly name = 'ExecutionSkill'
  readonly stage = 'EXECUTING' as const

  constructor(
    private readonly subAgent = new SubAgentAdapter(),
    private readonly timeoutSeconds?: number,
  ) {}

  async run(input: SkillInput): Promise<SkillResult> {
    return withDeviceOccupancy(input, async () => {
      const outputJson = join(input.workspace, 'execution', 'result.json')
      if (readBooleanEnv('INFTEST_EXECUTION_LEGACY')) {
        return runLegacySingleExecution(
          this.subAgent,
          input,
          outputJson,
          this.timeoutSeconds,
        )
      }

      let queue = loadCaseExecutionQueue(input.workspace)
      if (!queue) {
        queue = ensureCaseExecutionQueueFromWorkspace(
          input.workspace,
          input.task_id,
        )
      }
      if (!queue) {
        return runLegacySingleExecution(
          this.subAgent,
          input,
          outputJson,
          this.timeoutSeconds,
        )
      }
      return runQueuedExecution(
        this.subAgent,
        input,
        outputJson,
        queue,
        this.timeoutSeconds,
      )
    })
  }
}
