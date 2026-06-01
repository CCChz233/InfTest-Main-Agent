import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import {
  caseQueuePath,
  clearDeviceSchedulingArtifacts,
  enrichQueueWithDeviceIds,
  initCaseExecutionQueue,
  loadCaseExecutionQueue,
  markCaseStatus,
  nextPendingCase,
  readCaseQueueMode,
  resetRunningCasesToPending,
  sliceDeviceCaseBind,
} from '../server/caseExecutionQueue.js'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

function makeWorkspace(): string {
  const root = join('/tmp', `inftest-case-queue-${Date.now()}-${Math.random()}`)
  mkdirSync(root, { recursive: true })
  roots.push(root)
  return root
}

test('initCaseExecutionQueue writes pending items in order', () => {
  const workspace = makeWorkspace()
  const queue = initCaseExecutionQueue(workspace, 'exec-001', [
    'case-a',
    'case-b',
    'case-c',
  ])

  expect(queue.items).toHaveLength(3)
  expect(queue.items.map(item => item.status)).toEqual([
    'pending',
    'pending',
    'pending',
  ])
  expect(queue.mode).toBe('serial')
  expect(existsSync(caseQueuePath(workspace))).toBe(true)
  expect(loadCaseExecutionQueue(workspace)?.exec_id).toBe('exec-001')
})

test('nextPendingCase and markCaseStatus advance queue state', () => {
  const workspace = makeWorkspace()
  let queue = initCaseExecutionQueue(workspace, 'exec-002', ['case-1', 'case-2'])
  const first = nextPendingCase(queue)
  expect(first?.case_id).toBe('case-1')
  queue = markCaseStatus(queue, 'case-1', 'running')
  queue = markCaseStatus(queue, 'case-1', 'done')
  saveQueue(workspace, queue)
  expect(nextPendingCase(queue)?.case_id).toBe('case-2')
})

function saveQueue(
  workspace: string,
  queue: ReturnType<typeof initCaseExecutionQueue>,
): void {
  writeFileSync(
    caseQueuePath(workspace),
    `${JSON.stringify(queue, null, 2)}\n`,
    'utf8',
  )
}

test('resetRunningCasesToPending supports restart resume', () => {
  const workspace = makeWorkspace()
  let queue = initCaseExecutionQueue(workspace, 'exec-003', ['case-1'])
  queue = markCaseStatus(queue, 'case-1', 'running')
  queue = resetRunningCasesToPending(queue)
  expect(queue.items[0]?.status).toBe('pending')
})

test('sliceDeviceCaseBind keeps one case entry from multi-case bind', () => {
  const fullBind = {
    device_case: {
      'dev-1::case-a': {
        case_id: 'case-a',
        case_name: 'Case A',
        device_id: 'dev-1',
      },
      'dev-1::case-b': {
        case_id: 'case-b',
        case_name: 'Case B',
        device_id: 'dev-1',
      },
    },
  }
  const slice = sliceDeviceCaseBind(fullBind, 'case-b')
  expect(slice).not.toBeNull()
  const deviceCase = slice?.device_case as Record<string, unknown>
  expect(Object.keys(deviceCase)).toEqual(['dev-1'])
  expect((deviceCase['dev-1'] as Record<string, unknown>).case_id).toBe('case-b')
})

test('loadCaseExecutionQueue reads persisted file', () => {
  const workspace = makeWorkspace()
  initCaseExecutionQueue(workspace, 'exec-004', ['case-x'])
  const raw = JSON.parse(readFileSync(caseQueuePath(workspace), 'utf8')) as {
    exec_id: string
  }
  expect(raw.exec_id).toBe('exec-004')
})

test('initCaseExecutionQueue honors device_parallel mode from env', () => {
  process.env.INFTEST_CASE_QUEUE_MODE = 'device_parallel'
  const workspace = makeWorkspace()
  const queue = initCaseExecutionQueue(workspace, 'exec-005', ['case-a'])
  expect(queue.mode).toBe('device_parallel')
  delete process.env.INFTEST_CASE_QUEUE_MODE
})

test('loadCaseExecutionQueue defaults missing mode to serial', () => {
  const workspace = makeWorkspace()
  mkdirSync(join(workspace, 'execution'), { recursive: true })
  writeFileSync(
    caseQueuePath(workspace),
    `${JSON.stringify({
      exec_id: 'exec-006',
      items: [{ case_id: 'case-a', order: 0, status: 'pending' }],
      cursor: 0,
      updated_at: new Date().toISOString(),
    })}\n`,
    'utf8',
  )
  expect(loadCaseExecutionQueue(workspace)?.mode).toBe('serial')
})

test('clearDeviceSchedulingArtifacts removes bind files only', () => {
  const workspace = makeWorkspace()
  mkdirSync(join(workspace, 'device_scheduling'), { recursive: true })
  writeFileSync(join(workspace, 'device_scheduling', 'device_case_bind.json'), '{}\n', 'utf8')
  clearDeviceSchedulingArtifacts(workspace)
  expect(existsSync(join(workspace, 'device_scheduling', 'device_case_bind.json'))).toBe(
    false,
  )
})

test('enrichQueueWithDeviceIds attaches device_id from bind file', () => {
  const workspace = makeWorkspace()
  mkdirSync(join(workspace, 'device_scheduling'), { recursive: true })
  writeFileSync(
    join(workspace, 'device_scheduling', 'device_case_bind.json'),
    `${JSON.stringify({
      device_case: {
        'dev-9::case-a': { case_id: 'case-a', device_id: 'dev-9' },
      },
    })}\n`,
    'utf8',
  )
  let queue = initCaseExecutionQueue(workspace, 'exec-007', ['case-a'])
  queue = enrichQueueWithDeviceIds(
    queue,
    JSON.parse(
      readFileSync(
        join(workspace, 'device_scheduling', 'device_case_bind.json'),
        'utf8',
      ),
    ) as Record<string, unknown>,
  )
  expect(queue.items[0]?.device_id).toBe('dev-9')
  expect(readCaseQueueMode()).toBe('serial')
})
