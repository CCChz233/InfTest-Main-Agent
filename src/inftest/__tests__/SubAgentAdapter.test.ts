import { afterEach, expect, test } from 'bun:test'
import {
  clearRunningSubAgentsForTest,
  getRunningSubAgentKeys,
  registerRunningSubAgentForTest,
  terminateRunningSubAgents,
} from '../adapters/SubAgentAdapter.js'

afterEach(() => {
  clearRunningSubAgentsForTest()
})

test('terminateRunningSubAgents kills all test_executor invoke keys', () => {
  const killed: string[] = []
  registerRunningSubAgentForTest('task-1:test_executor', {
    kill: signal => {
      killed.push(`legacy:${signal}`)
    },
  })
  registerRunningSubAgentForTest('task-1:test_executor:case-a', {
    kill: signal => {
      killed.push(`case-a:${signal}`)
    },
  })
  registerRunningSubAgentForTest('task-1:test_executor:case-b', {
    kill: signal => {
      killed.push(`case-b:${signal}`)
    },
  })
  registerRunningSubAgentForTest('task-1:device_scheduler', {
    kill: () => {
      killed.push('device_scheduler')
    },
  })
  registerRunningSubAgentForTest('task-2:test_executor:case-x', {
    kill: () => {
      killed.push('other-task')
    },
  })

  const terminated = terminateRunningSubAgents('task-1', 'test_executor')
  expect(terminated.sort()).toEqual([
    'task-1:test_executor',
    'task-1:test_executor:case-a',
    'task-1:test_executor:case-b',
  ])
  expect(killed).toEqual([
    'legacy:SIGTERM',
    'case-a:SIGTERM',
    'case-b:SIGTERM',
  ])
  expect(getRunningSubAgentKeys('task-1')).toEqual(['task-1:device_scheduler'])
})
