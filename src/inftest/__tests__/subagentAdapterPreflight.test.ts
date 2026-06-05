import { expect, test } from 'bun:test'
import {
  BUNDLED_SUBAGENT_ADAPTERS,
  findMissingBundledAdapters,
  requiredBundledAdapterPaths,
} from '../server/subagentAdapterPreflight.js'

const envSnapshot = { ...process.env }

test('requiredBundledAdapterPaths includes execution and report adapters when REAL_ONLY=1', () => {
  process.env = {
    ...envSnapshot,
    INFTEST_REAL_ONLY: '1',
    INFTEST_REAL_DEVICE_SCHEDULER: '1',
    INFTEST_DEVICE_AGENT_CWD: '/root/device_agent',
  }
  const paths = requiredBundledAdapterPaths()
  expect(paths).not.toContain('scripts/inftest_real_device_scheduler_adapter.py')
  expect(paths).toContain(BUNDLED_SUBAGENT_ADAPTERS.test_executor)
  expect(paths).toContain(BUNDLED_SUBAGENT_ADAPTERS.result_analyzer)
  process.env = { ...envSnapshot }
})

test('requiredBundledAdapterPaths is empty when REAL_ONLY is off', () => {
  process.env = {
    ...envSnapshot,
    INFTEST_REAL_ONLY: '0',
    INFTEST_REAL_DEVICE_SCHEDULER: '0',
  }
  const paths = requiredBundledAdapterPaths()
  expect(paths).toEqual([])
  process.env = { ...envSnapshot }
})

test('findMissingBundledAdapters returns empty for existing bundled scripts', () => {
  const missing = findMissingBundledAdapters([
    BUNDLED_SUBAGENT_ADAPTERS.test_executor,
    BUNDLED_SUBAGENT_ADAPTERS.result_analyzer,
  ])
  expect(missing).toEqual([])
})
