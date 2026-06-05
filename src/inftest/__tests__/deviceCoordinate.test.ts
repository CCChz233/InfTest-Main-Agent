import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  buildDeviceSearchPayload,
  normalizeProxyUrl,
  readAvailableDeviceIds,
  resolveProxyUrl,
} from '../server/deviceAgentSearch.js'
import {
  bindDevicesLocally,
  buildDeviceBindingsPayload,
  buildDeviceCaseBindArtifact,
  deviceIdsToScheduledDevices,
} from '../server/deviceCaseBinding.js'
import type { ManualCase } from '../skills/staticArtifacts.js'

const envSnapshot = { ...process.env }

test('normalizeProxyUrl adds http scheme and trims trailing slash', () => {
  expect(normalizeProxyUrl('172.31.1.79:5050/')).toBe('http://172.31.1.79:5050')
  expect(normalizeProxyUrl('http://proxy:5050')).toBe('http://proxy:5050')
})

test('resolveProxyUrl prefers INFTEST_PROXY_BASE_URL', () => {
  process.env = {
    ...envSnapshot,
    INFTEST_PROXY_BASE_URL: 'http://proxy-primary:5050',
    PROXY_URL: 'http://proxy-secondary:5050',
  }
  expect(resolveProxyUrl()).toBe('http://proxy-primary:5050')
  process.env = { ...envSnapshot }
})

test('buildDeviceSearchPayload merges env payload and task_detail', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'inftest-device-search-'))
  const inputDir = join(workspace, 'input')
  mkdirSync(inputDir, { recursive: true })
  writeFileSync(
    join(inputDir, 'task_detail.json'),
    `${JSON.stringify({ user_id: 'u001', project_id: 'xh', plan_id: 'plan-1' }, null, 2)}\n`,
    'utf8',
  )
  process.env = {
    ...envSnapshot,
    INFTEST_DEVICE_SEARCH_PAYLOAD: '{"user_id":"override"}',
  }
  expect(buildDeviceSearchPayload(workspace)).toEqual({
    user_id: 'override',
    project_id: 'xh',
    plan_id: 'plan-1',
  })
  process.env = { ...envSnapshot }
})

test('readAvailableDeviceIds deduplicates device ids', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'inftest-available-devices-'))
  const path = join(workspace, 'available_devices.json')
  writeFileSync(
    path,
    `${JSON.stringify({ devices: ['dev-a', 'dev-b', 'dev-a'] }, null, 2)}\n`,
    'utf8',
  )
  expect(readAvailableDeviceIds(path)).toEqual(['dev-a', 'dev-b'])
})

test('bindDevicesLocally round-robins cases across devices', () => {
  const devices = deviceIdsToScheduledDevices(['dev-a', 'dev-b'])
  const bind = bindDevicesLocally('task-1', 3, devices, 'device_agent_search')
  expect(bind.case_bindings.map(row => row.device_id)).toEqual([
    'dev-a',
    'dev-b',
    'dev-a',
  ])
})

test('buildDeviceCaseBindArtifact uses composite keys for multi-case bind', () => {
  const cases: ManualCase[] = [
    {
      case_id: 'case-a',
      case_name: 'Case A',
      test_type: 'functional',
      case_function_point: 'fp',
      test_scenario: 'scenario',
      case_step: ['step 1'],
      expected_result: ['ok'],
    },
    {
      case_id: 'case-b',
      case_name: 'Case B',
      test_type: 'functional',
      case_function_point: 'fp',
      test_scenario: 'scenario',
      case_step: ['step 1'],
      expected_result: ['ok'],
    },
  ]
  const devices = deviceIdsToScheduledDevices(['dev-a'])
  const bind = bindDevicesLocally('task-1', cases.length, devices, 'device_agent_search')
  const payload = buildDeviceBindingsPayload('task-1', bind, cases)
  const artifact = buildDeviceCaseBindArtifact(cases, payload.bindings)
  expect(Object.keys(artifact.device_case)).toEqual([
    'dev-a::case-a',
    'dev-a::case-b',
  ])
})
