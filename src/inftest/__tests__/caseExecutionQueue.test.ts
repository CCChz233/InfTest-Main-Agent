import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import {
  caseQueuePath,
  clearDeviceSchedulingArtifacts,
  ensureCaseExecutionQueueFromWorkspace,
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
  expect(queue.items[0]?.case_id).toBe('case-a')
  expect(queue.mode).toBe('serial')
  expect(existsSync(caseQueuePath(workspace))).toBe(true)
  expect(loadCaseExecutionQueue(workspace)?.exec_id).toBe('exec-001')
})

test('ensureCaseExecutionQueueFromWorkspace builds queue from test_cases.json', () => {
  const workspace = makeWorkspace()
  mkdirSync(join(workspace, 'case_generation'), { recursive: true })
  writeFileSync(
    join(workspace, 'case_generation', 'test_cases.json'),
    JSON.stringify({
      cases: [
        {
          case_id: 'auto-case-1',
          title: '自动队列用例 1',
          conditions: '',
          steps: [{ step_id: '1', action: 'a', expected: 'e' }],
        },
        {
          case_id: 'auto-case-2',
          title: '自动队列用例 2',
          conditions: '',
          steps: [{ step_id: '1', action: 'b', expected: 'e' }],
        },
      ],
    }),
    'utf8',
  )

  const queue = ensureCaseExecutionQueueFromWorkspace(workspace, 'exec-auto')
  expect(queue).not.toBeNull()
  expect(queue!.items).toHaveLength(2)
  expect(queue!.items[0]).toMatchObject({
    case_id: 'auto-case-1',
    case_name: '自动队列用例 1',
    status: 'pending',
  })
  expect(existsSync(caseQueuePath(workspace))).toBe(true)
})

test('ensureCaseExecutionQueueFromWorkspace does not overwrite existing queue', () => {
  const workspace = makeWorkspace()
  mkdirSync(join(workspace, 'case_generation'), { recursive: true })
  writeFileSync(
    join(workspace, 'case_generation', 'test_cases.json'),
    JSON.stringify({
      cases: [
        {
          case_id: 'case-x',
          title: 'X',
          conditions: '',
          steps: [{ step_id: '1', action: 'a', expected: 'e' }],
        },
      ],
    }),
    'utf8',
  )
  let queue = initCaseExecutionQueue(workspace, 'exec-preserve', [
    { case_id: 'case-x', case_code: 'TC-X', case_name: 'Published' },
  ])
  queue = markCaseStatus(queue, 'case-x', 'done')
  saveQueue(workspace, queue)

  const ensured = ensureCaseExecutionQueueFromWorkspace(workspace, 'exec-preserve')
  expect(ensured?.items[0]).toMatchObject({
    case_id: 'case-x',
    case_code: 'TC-X',
    case_name: 'Published',
    status: 'done',
  })
})

test('ensureCaseExecutionQueueFromWorkspace returns null without runnable cases', () => {
  const workspace = makeWorkspace()
  expect(ensureCaseExecutionQueueFromWorkspace(workspace, 'exec-empty')).toBeNull()
})

test('initCaseExecutionQueue persists case_code and case_name on items', () => {
  const workspace = makeWorkspace()
  mkdirSync(join(workspace, 'case_generation'), { recursive: true })
  writeFileSync(
    join(workspace, 'case_generation', 'test_cases.json'),
    JSON.stringify({
      cases: [
        {
          case_id: 'case-a',
          title: '用例 A',
          conditions: '',
          steps: [{ step_id: '1', action: 'a', expected: 'e' }],
        },
      ],
    }),
    'utf8',
  )
  const queue = initCaseExecutionQueue(workspace, 'exec-labels', [
    { case_id: 'case-a', case_code: 'TC-A', case_name: '用例 A' },
  ])
  expect(queue.items[0]).toMatchObject({
    case_id: 'case-a',
    case_code: 'TC-A',
    case_name: '用例 A',
  })
  const reloaded = loadCaseExecutionQueue(workspace)
  expect(reloaded?.items[0]).toMatchObject({
    case_code: 'TC-A',
    case_name: '用例 A',
  })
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
