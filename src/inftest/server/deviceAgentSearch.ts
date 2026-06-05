import { existsSync, mkdirSync, readFileSync } from 'fs'
import { dirname, join, resolve } from 'path'
import { fileURLToPath } from 'url'
import { logEvent } from '../observability/logger.js'
import { readJsonFile } from './planContextArtifacts.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

const PROXY_ENV_KEYS = [
  'INFTEST_PROXY_BASE_URL',
  'PROXY_URL',
  'CMD_EXECUTOR_AGENT_URL',
] as const

export type DeviceAgentSearchResult = {
  deviceIds: string[]
  availableOutputPath: string
  exitCode: number
  stdout: string
  stderr: string
  durationMs: number
}

export class DeviceAgentSearchError extends Error {
  readonly code: string
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string

  constructor(input: {
    code: string
    message: string
    exitCode: number
    stdout: string
    stderr: string
  }) {
    super(input.message)
    this.name = 'DeviceAgentSearchError'
    this.code = input.code
    this.exitCode = input.exitCode
    this.stdout = input.stdout
    this.stderr = input.stderr
  }
}

function readBooleanEnv(name: string): boolean {
  const value = process.env[name]?.trim().toLowerCase()
  return value === '1' || value === 'true' || value === 'yes' || value === 'on'
}

export function resolveDeviceAgentCwd(): string | null {
  const explicit = process.env.INFTEST_DEVICE_AGENT_CWD?.trim()
  if (explicit) {
    return resolve(explicit)
  }
  const siblingDeviceAgent = resolve(REPO_ROOT, '..', 'device_agent')
  if (existsSync(join(siblingDeviceAgent, 'device_agent'))) {
    return siblingDeviceAgent
  }
  const siblingExecuteAgent = resolve(REPO_ROOT, '..', 'inftest_execute_agent')
  if (existsSync(join(siblingExecuteAgent, 'device_agent'))) {
    return siblingExecuteAgent
  }
  return null
}

export function normalizeProxyUrl(raw: string | undefined | null): string {
  const trimmed = raw?.trim().replace(/\/+$/, '') ?? ''
  if (!trimmed) return ''
  if (!trimmed.includes('://')) {
    return `http://${trimmed}`
  }
  return trimmed
}

export function resolveProxyUrl(): string {
  for (const key of PROXY_ENV_KEYS) {
    const normalized = normalizeProxyUrl(process.env[key])
    if (normalized) return normalized
  }
  throw new DeviceAgentSearchError({
    code: 'PROXY_URL_MISSING',
    message:
      'Device search requires proxy URL: set INFTEST_PROXY_BASE_URL, PROXY_URL, or CMD_EXECUTOR_AGENT_URL',
    exitCode: 2,
    stdout: '',
    stderr: '',
  })
}

function parseJsonRecord(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    for (const line of trimmed.split('\n').reverse()) {
      const candidate = line.trim()
      if (!candidate.startsWith('{')) continue
      try {
        const parsed = JSON.parse(candidate) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
      } catch {
        continue
      }
    }
    return null
  }
}

export function buildDeviceSearchPayload(workspace: string): Record<string, unknown> {
  const payload: Record<string, unknown> = {}

  const taskDetail = readJsonFile<Record<string, unknown>>(
    join(workspace, 'input', 'task_detail.json'),
  )
  if (taskDetail) {
    for (const key of ['user_id', 'project_id', 'plan_id'] as const) {
      const value = taskDetail[key]
      if (typeof value === 'string' && value.trim()) {
        payload[key] = value.trim()
      }
    }
  }

  const envPayload = process.env.INFTEST_DEVICE_SEARCH_PAYLOAD?.trim()
  if (envPayload) {
    const parsed = parseJsonRecord(envPayload)
    if (parsed) Object.assign(payload, parsed)
  }

  return payload
}

export function readAvailableDeviceIds(path: string): string[] {
  if (!existsSync(path)) {
    throw new Error(`available devices file not found: ${path}`)
  }
  const raw = readFileSync(path, 'utf8')
  const parsed = JSON.parse(raw) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('available_devices.json must be a JSON object')
  }
  const devices = (parsed as Record<string, unknown>).devices
  if (!Array.isArray(devices)) {
    throw new Error('available_devices.json missing devices array')
  }
  const ids: string[] = []
  const seen = new Set<string>()
  for (const item of devices) {
    const deviceId = String(item).trim()
    if (!deviceId || seen.has(deviceId)) continue
    seen.add(deviceId)
    ids.push(deviceId)
  }
  return ids
}

function exitCodeToErrorCode(exitCode: number): string {
  switch (exitCode) {
    case 2:
      return 'DEVICE_AGENT_CONFIG_ERROR'
    case 3:
      return 'DEVICE_AGENT_PROXY_HTTP_ERROR'
    case 4:
      return 'DEVICE_AGENT_NETWORK_ERROR'
    case 5:
      return 'DEVICE_AGENT_NO_AVAILABLE'
    default:
      return 'DEVICE_AGENT_SEARCH_FAILED'
  }
}

function buildSearchArgv(input: {
  pythonBin: string
  proxyUrl: string
  payload: Record<string, unknown>
  availableOutputPath: string
  failIfEmpty: boolean
}): string[] {
  const argv = [
    input.pythonBin,
    '-m',
    'device_agent',
    'search',
    '--proxy-url',
    input.proxyUrl,
    '--payload',
    JSON.stringify(input.payload),
    '--available-output',
    input.availableOutputPath,
  ]
  if (input.failIfEmpty) {
    argv.push('--fail-if-empty')
  }
  return argv
}

export async function runDeviceAgentSearch(input: {
  workspace: string
  maxDevices: number
  failIfEmpty?: boolean
  cwd?: string | null
}): Promise<DeviceAgentSearchResult> {
  const agentCwd = input.cwd ?? resolveDeviceAgentCwd()
  if (!agentCwd) {
    throw new DeviceAgentSearchError({
      code: 'DEVICE_AGENT_CWD_MISSING',
      message:
        'Set INFTEST_DEVICE_AGENT_CWD to the device_agent repo root, or place device_agent next to InfTest-Main-Agent.',
      exitCode: 2,
      stdout: '',
      stderr: '',
    })
  }

  const proxyUrl = resolveProxyUrl()
  const payload = buildDeviceSearchPayload(input.workspace)
  const schedulingDir = join(input.workspace, 'device_scheduling')
  mkdirSync(schedulingDir, { recursive: true })
  const availableOutputPath = join(schedulingDir, 'available_devices.json')

  const pythonBin = process.env.INFTEST_DEVICE_AGENT_PYTHON?.trim() || 'python3'
  const failIfEmpty =
    input.failIfEmpty ??
    (readBooleanEnv('INFTEST_REAL_ONLY') || readBooleanEnv('INFTEST_REAL_DEVICE_SCHEDULER'))
  const argv = buildSearchArgv({
    pythonBin,
    proxyUrl,
    payload,
    availableOutputPath,
    failIfEmpty,
  })

  const timeoutSec = Number(process.env.INFTEST_DEVICE_AGENT_TIMEOUT_SEC ?? '300')
  const timeoutMs =
    Number.isFinite(timeoutSec) && timeoutSec > 0 ? timeoutSec * 1000 : 300_000

  const env = { ...process.env }
  const pythonPath = agentCwd
  env.PYTHONPATH = env.PYTHONPATH
    ? `${pythonPath}${process.platform === 'win32' ? ';' : ':'}${env.PYTHONPATH}`
    : pythonPath

  const startedAt = Date.now()
  logEvent('info', 'device_agent.search.start', {
    workspace: input.workspace,
    cwd: agentCwd,
    proxy_url: proxyUrl,
    available_output: availableOutputPath,
    cmd: argv.join(' '),
  })

  const proc = Bun.spawn(argv, {
    cwd: agentCwd,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })

  let timedOut = false
  const timeout = setTimeout(() => {
    timedOut = true
    proc.kill('SIGTERM')
  }, timeoutMs)

  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    const durationMs = Date.now() - startedAt
    const resolvedExit = timedOut ? 124 : exitCode

    if (resolvedExit !== 0) {
      const parsed = parseJsonRecord(stdout)
      const message =
        (typeof parsed?.error === 'string' && parsed.error.trim()) ||
        stderr.trim() ||
        stdout.trim() ||
        `device_agent search exited with code ${resolvedExit}`
      throw new DeviceAgentSearchError({
        code: timedOut ? 'DEVICE_AGENT_SEARCH_TIMEOUT' : exitCodeToErrorCode(resolvedExit),
        message,
        exitCode: resolvedExit,
        stdout,
        stderr,
      })
    }

    let deviceIds = readAvailableDeviceIds(availableOutputPath)
    if (input.maxDevices > 0) {
      deviceIds = deviceIds.slice(0, input.maxDevices)
    }
    if (deviceIds.length === 0) {
      throw new DeviceAgentSearchError({
        code: 'DEVICE_AGENT_NO_AVAILABLE',
        message: 'device_agent search returned no available devices',
        exitCode: 5,
        stdout,
        stderr,
      })
    }

    logEvent('info', 'device_agent.search.finish', {
      workspace: input.workspace,
      device_count: deviceIds.length,
      duration_ms: durationMs,
    })

    return {
      deviceIds,
      availableOutputPath,
      exitCode: resolvedExit,
      stdout,
      stderr,
      durationMs,
    }
  } finally {
    clearTimeout(timeout)
  }
}
