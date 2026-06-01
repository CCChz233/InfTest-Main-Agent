import { expect, test } from 'bun:test'
import { mergeCaseResults } from '../server/caseResultMerge.js'

test('mergeCaseResults appends unique cases by case_id', () => {
  const merged = mergeCaseResults(
    {
      task_id: 'exec-1',
      cases: [{ case_id: 'case-a', status: 'pass' }],
    },
    JSON.stringify({
      cases: [{ case_id: 'case-b', status: 'pass' }],
    }),
    'exec-1',
  )

  expect(merged.cases.map(row => row.case_id).sort()).toEqual([
    'case-a',
    'case-b',
  ])
})

test('mergeCaseResults replaces same case_id with latest slice', () => {
  const merged = mergeCaseResults(
    {
      task_id: 'exec-1',
      cases: [{ case_id: 'case-a', status: 'fail' }],
    },
    JSON.stringify({
      cases: [{ case_id: 'case-a', status: 'pass' }],
    }),
    'exec-1',
  )

  expect(merged.cases).toHaveLength(1)
  expect(merged.cases[0]?.status).toBe('pass')
})
