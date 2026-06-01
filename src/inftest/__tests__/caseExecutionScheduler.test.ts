import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import {
  enrichQueueWithDeviceIds,
  initCaseExecutionQueue,
  readCaseQueueMode,
  resolveDeviceIdForCase,
} from '../server/caseExecutionQueue.js'
import {
  pickRunnableCases,
  resolveMaxParallel,
} from '../server/caseExecutionScheduler.js'

const roots: string[] = []

afterEach(() => {
  delete process.env.INFTEST_CASE_QUEUE_MODE
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

function makeWorkspace(): string {
  const root = join('/tmp', `inftest-scheduler-${Date.now()}-${Math.random()}`)
  mkdirSync(root, { recursive: true })
  roots.push(root)
  return root
}

const fullBind = {
  device_case: {
    'dev-1::case-a': { case_id: 'case-a', device_id: 'dev-1' },
    'dev-2::case-b': { case_id: 'case-b', device_id: 'dev-2' },
    'dev-1::case-c': { case_id: 'case-c', device_id: 'dev-1' },
  },
}

test('readCaseQueueMode defaults to serial', () => {
  expect(readCaseQueueMode()).toBe('serial')
})

test('readCaseQueueMode accepts device_parallel', () => {
  process.env.INFTEST_CASE_QUEUE_MODE = 'device_parallel'
  expect(readCaseQueueMode()).toBe('device_parallel')
})

test('resolveDeviceIdForCase reads bind slice device_id', () => {
  expect(resolveDeviceIdForCase(fullBind, 'case-b')).toBe('dev-2')
})

test('enrichQueueWithDeviceIds fills device_id on queue items', () => {
  const workspace = makeWorkspace()
  const queue = initCaseExecutionQueue(workspace, 'exec-001', [
    'case-a',
    'case-b',
    'case-c',
  ])
  const enriched = enrichQueueWithDeviceIds(queue, fullBind)
  expect(enriched.items.map(item => item.device_id)).toEqual([
    'dev-1',
    'dev-2',
    'dev-1',
  ])
})

test('resolveMaxParallel uses device count and plan_config limits', () => {
  const workspace = makeWorkspace()
  mkdirSync(join(workspace, 'input'), { recursive: true })
  writeFileSync(
    join(workspace, 'input', 'plan_config.json'),
    `${JSON.stringify({
      device_schedule_info: { max_schedule_device_num: 1 },
      case_execution_info: { max_concurrency: 3 },
      included_worker_nums: 5,
    })}\n`,
    'utf8',
  )
  expect(resolveMaxParallel(workspace, fullBind)).toBe(1)
})

test('pickRunnableCases respects device occupancy and maxParallel', () => {
  const workspace = makeWorkspace()
  let queue = initCaseExecutionQueue(workspace, 'exec-002', [
    'case-a',
    'case-b',
    'case-c',
  ])
  queue = enrichQueueWithDeviceIds(queue, fullBind)
  const deviceInFlight = new Map<string, string>([['dev-1', 'case-a']])
  const picked = pickRunnableCases(queue, deviceInFlight, 2, false)
  expect(picked.map(item => item.case_id)).toEqual(['case-b'])
})

test('pickRunnableCases returns empty when fail-fast stopPicking', () => {
  const workspace = makeWorkspace()
  let queue = initCaseExecutionQueue(workspace, 'exec-003', ['case-a', 'case-b'])
  queue = enrichQueueWithDeviceIds(queue, fullBind)
  const picked = pickRunnableCases(queue, new Map(), 2, true)
  expect(picked).toEqual([])
})
