import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { getDefaultInfTestWorkspaceRoot } from '../adapters/WorkspaceManager.js'
import {
  caseExecutionCoordinateDone,
  clearDeviceSchedulingArtifacts,
  initCaseExecutionQueue,
  markCaseStatus,
} from '../server/caseExecutionQueue.js'
import { resolveCaseExecutionStartStage } from '../server/taskExecutionService.js'

const taskIds: string[] = []

afterEach(() => {
  for (const taskId of taskIds.splice(0)) {
    rmSync(join(getDefaultInfTestWorkspaceRoot(), taskId), {
      recursive: true,
      force: true,
    })
  }
})

function taskWorkspace(taskId: string): string {
  taskIds.push(taskId)
  return join(getDefaultInfTestWorkspaceRoot(), taskId)
}

function writeStaleBind(workspace: string): void {
  const dir = join(workspace, 'device_scheduling')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'device_case_bind.json'),
    `${JSON.stringify({
      device_case: {
        'dev-old::case-1': { case_id: 'case-1', device_id: 'dev-old' },
      },
    })}\n`,
    'utf8',
  )
  writeFileSync(
    join(dir, 'device_case_bind.full.json'),
    `${JSON.stringify({
      device_case: {
        'dev-old::case-1': { case_id: 'case-1', device_id: 'dev-old' },
      },
    })}\n`,
    'utf8',
  )
  writeFileSync(
    join(dir, 'schedule_info.json'),
    `${JSON.stringify({ source: 'stale', devices: [{ device_id: 'dev-old' }] })}\n`,
    'utf8',
  )
}

test('clearDeviceSchedulingArtifacts removes COORDINATE outputs', () => {
  const workspace = taskWorkspace('exec-clear-bind-001')
  mkdirSync(workspace, { recursive: true })
  writeStaleBind(workspace)
  writeFileSync(
    join(workspace, 'device_scheduling', 'device_bindings.json'),
    '{}\n',
    'utf8',
  )
  writeFileSync(
    join(workspace, 'device_scheduling', 'devices_input.json'),
    '[{"device_id":"dev-input"}]\n',
    'utf8',
  )

  clearDeviceSchedulingArtifacts(workspace)

  expect(existsSync(join(workspace, 'device_scheduling', 'device_case_bind.json'))).toBe(
    false,
  )
  expect(
    existsSync(join(workspace, 'device_scheduling', 'device_case_bind.full.json')),
  ).toBe(false)
  expect(existsSync(join(workspace, 'device_scheduling', 'schedule_info.json'))).toBe(
    false,
  )
  expect(existsSync(join(workspace, 'device_scheduling', 'devices_input.json'))).toBe(
    true,
  )
})

test('resolveCaseExecutionStartStage returns COORDINATE after publish clears bind', () => {
  const taskId = 'exec-publish-coord-001'
  const workspace = taskWorkspace(taskId)
  mkdirSync(workspace, { recursive: true })
  writeStaleBind(workspace)
  clearDeviceSchedulingArtifacts(workspace)
  initCaseExecutionQueue(workspace, taskId, ['case-1', 'case-2'])

  expect(caseExecutionCoordinateDone(workspace)).toBe(false)
  expect(resolveCaseExecutionStartStage(taskId)).toBe('COORDINATE')
})

test('resolveCaseExecutionStartStage skips COORDINATE on service restart resume', () => {
  const taskId = 'exec-restart-resume-001'
  const workspace = taskWorkspace(taskId)
  mkdirSync(join(workspace, 'execution'), { recursive: true })
  writeStaleBind(workspace)
  let queue = initCaseExecutionQueue(workspace, taskId, ['case-1', 'case-2'])
  queue = markCaseStatus(queue, 'case-1', 'running')
  writeFileSync(
    join(workspace, 'execution', 'case_queue.json'),
    `${JSON.stringify(queue, null, 2)}\n`,
    'utf8',
  )

  expect(caseExecutionCoordinateDone(workspace)).toBe(true)
  expect(resolveCaseExecutionStartStage(taskId)).toBe('EXECUTING')

  const reloaded = JSON.parse(
    readFileSync(join(workspace, 'execution', 'case_queue.json'), 'utf8'),
  ) as { items: Array<{ case_id: string; status: string }> }
  expect(reloaded.items.find(item => item.case_id === 'case-1')?.status).toBe('pending')
})
