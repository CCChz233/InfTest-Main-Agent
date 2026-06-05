import { existsSync } from 'fs'
import { dirname, resolve } from 'path'
import { fileURLToPath } from 'url'
import { resolveDeviceAgentCwd } from './deviceAgentSearch.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

export const BUNDLED_SUBAGENT_ADAPTERS = {
  test_executor: 'scripts/inftest_real_execution_agent_adapter.py',
  result_analyzer: 'scripts/inftest_real_report_agent_adapter.py',
} as const

function envBool(name: string): boolean {
  const value = process.env[name]?.trim().toLowerCase()
  return value === '1' || value === 'true' || value === 'yes' || value === 'on'
}

function usesRealDeviceScheduler(): boolean {
  return envBool('INFTEST_REAL_DEVICE_SCHEDULER') || envBool('INFTEST_REAL_ONLY')
}

/** Relative repo paths for bundled adapters required by current env. */
export function requiredBundledAdapterPaths(): string[] {
  const required: string[] = []

  if (envBool('INFTEST_REAL_ONLY')) {
    required.push(
      BUNDLED_SUBAGENT_ADAPTERS.test_executor,
      BUNDLED_SUBAGENT_ADAPTERS.result_analyzer,
    )
  }

  return [...new Set(required)]
}

export function findMissingBundledAdapters(
  paths: string[] = requiredBundledAdapterPaths(),
): string[] {
  return paths.filter(rel => !existsSync(resolve(REPO_ROOT, rel)))
}

export function assertDeviceAgentRuntime(): void {
  if (!usesRealDeviceScheduler()) return

  const cwd = resolveDeviceAgentCwd()
  if (!cwd) {
    throw new Error(
      [
        'INFTEST_REAL_DEVICE_SCHEDULER requires a device_agent install.',
        'Set INFTEST_DEVICE_AGENT_CWD to the device_agent repo root,',
        'or place device_agent next to InfTest-Main-Agent.',
      ].join(' '),
    )
  }

  const packageInit = resolve(cwd, 'device_agent', '__init__.py')
  if (!existsSync(packageInit)) {
    throw new Error(
      `device_agent package not found under ${cwd} (expected ${packageInit})`,
    )
  }
}

/**
 * Fail fast when production real-mode env expects bundled adapter scripts on disk.
 */
export function assertBundledSubagentAdapters(): void {
  assertDeviceAgentRuntime()

  const missing = findMissingBundledAdapters()
  if (missing.length === 0) return

  const lines = [
    'InfTest bundled sub-agent adapter scripts are missing on disk:',
    ...missing.map(item => `  - ${resolve(REPO_ROOT, item)}`),
    '',
    'Restore from git, e.g.:',
    '  cd /root/InfTest-Main-Agent',
    '  git checkout HEAD -- ' + missing.join(' '),
  ]
  throw new Error(lines.join('\n'))
}
