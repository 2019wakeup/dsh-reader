import test from 'node:test'
import assert from 'node:assert/strict'
import { relinkPlan, staleDocFor, staleDocsFor } from '../src/client/relink.js'

test('finds a stale entry with annotations on the same path', () => {
  const result = staleDocFor(
    { old: { path: 'a.md', annotations: [{ id: '1' }, { id: '2' }] }, new: { path: 'a.md', annotations: [] } },
    'a.md',
    'new',
  )
  assert.deepEqual(result, { fromKey: 'old', count: 2 })
})

test('ignores the current key, other paths and empty entries', () => {
  assert.equal(staleDocFor({ new: { path: 'a.md', annotations: [{ id: '1' }] } }, 'a.md', 'new'), null)
  assert.equal(staleDocFor({ old: { path: 'b.md', annotations: [{ id: '1' }] } }, 'a.md', 'new'), null)
  assert.equal(staleDocFor({ old: { path: 'a.md', annotations: [] } }, 'a.md', 'new'), null)
})

test('offers every stale version, newest annotation first', () => {
  const docs = {
    oldest: { path: 'a.md', annotations: [{ id: '1', createdAt: 100 }] },
    newest: { path: 'a.md', annotations: [{ id: '2', createdAt: 300 }, { id: '3', createdAt: 200 }] },
    current: { path: 'a.md', annotations: [] },
    other: { path: 'b.md', annotations: [{ id: '4', createdAt: 400 }] },
  }
  assert.deepEqual(staleDocsFor(docs, 'a.md', 'current'), [
    { fromKey: 'newest', count: 2, at: 300 },
    { fromKey: 'oldest', count: 1, at: 100 },
  ])
  const plan = relinkPlan(docs, 'a.md', 'current')
  assert.equal(plan.count, 3)
  assert.deepEqual(plan.entries.map((entry) => entry.fromKey), ['newest', 'oldest'])
  assert.deepEqual(staleDocFor(docs, 'a.md', 'current'), { fromKey: 'newest', count: 2 })
})

test('entries without timestamps keep their order after dated ones', () => {
  const docs = {
    first: { path: 'a.md', annotations: [{ id: '1' }] },
    second: { path: 'a.md', annotations: [{ id: '2' }] },
  }
  assert.deepEqual(staleDocsFor(docs, 'a.md', 'current').map((entry) => entry.fromKey), ['first', 'second'])
})
