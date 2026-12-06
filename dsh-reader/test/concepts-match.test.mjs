import test from 'node:test'
import assert from 'node:assert/strict'
import { parseHTML } from 'linkedom'

const { conceptMatcher, markTerms, conceptSignature, annotationSignature, conceptsForDoc, unassignedConcepts } = await import('../src/client/concepts.js')

function prepare(html) {
  const { document } = parseHTML(`<html><body>${html}</body></html>`)
  globalThis.document = document
  globalThis.NodeFilter = { SHOW_TEXT: 4 }
  return document
}

test('does not match a latin term inside a longer word', () => {
  const document = prepare('<div id="r"><p>EMAIL SYSTEM</p></div>')
  const root = document.getElementById('r')
  markTerms(root, [{ id: 'c', term: 'AI' }])
  assert.equal(root.querySelectorAll('.rd-term').length, 0)
})

test('matches latin terms at word boundaries', () => {
  const document = prepare('<div id="a"><p>AI 系统</p></div><div id="b"><p>GPT-4 发布</p></div>')
  const a = document.getElementById('a')
  const b = document.getElementById('b')
  markTerms(a, [{ id: 'c1', term: 'AI' }])
  markTerms(b, [{ id: 'c2', term: 'GPT' }])
  assert.equal(a.querySelectorAll('.rd-term').length, 1)
  assert.equal(b.querySelectorAll('.rd-term').length, 1)
})

test('matches CJK terms without boundaries', () => {
  const document = prepare('<div id="r"><p>线性一致性要求实时</p></div>')
  const root = document.getElementById('r')
  markTerms(root, [{ id: 'c', term: '线性一致性' }])
  assert.equal(root.querySelector('.rd-term').textContent, '线性一致性')
})

test('ignores single-letter latin terms', () => {
  assert.equal(conceptMatcher([{ id: 'c', term: 'A' }]), null)
})

test('includes aliases and prefers the longer term', () => {
  const document = prepare('<div id="r"><p>LC 与线性一致性</p></div>')
  const root = document.getElementById('r')
  markTerms(root, [{ id: 'c', term: '线性一致性', aliases: ['LC'] }])
  const marks = Array.from(root.querySelectorAll('.rd-term')).map((node) => node.textContent)
  assert.deepEqual(marks, ['LC', '线性一致性'])
})

test('concepts are filtered by the document they belong to', () => {
  const concepts = [
    { id: 'a', term: '甲', docPath: 'a.md' },
    { id: 'b', term: '乙', docPath: 'b.md' },
    { id: 'c', term: '丙', docPath: 'a/b.md' },
  ]
  assert.deepEqual(conceptsForDoc(concepts, 'a.md', 'fp1').map((item) => item.id), ['a'])
  assert.deepEqual(conceptsForDoc(concepts, 'a/b.md', 'fp1').map((item) => item.id), ['c'])
  assert.deepEqual(conceptsForDoc(concepts, 'c.md', 'fp1'), [])
})

test('a scoped concept never leaks into another document through an occurrence', () => {
  const concept = { id: 'a', term: '甲', docPath: 'a.md', occurrences: [{ docKey: 'fp2', quote: '甲' }] }
  assert.deepEqual(conceptsForDoc([concept], 'b.md', 'fp2'), [])
})

test('legacy records without a scope still match their own fingerprint', () => {
  const concepts = [
    { id: 'old', term: '旧', evidence: { docKey: 'fp1' } },
    { id: 'other', term: '别', occurrences: [{ docKey: 'fp2' }] },
  ]
  assert.deepEqual(conceptsForDoc(concepts, 'book.md', 'fp1').map((item) => item.id), ['old'])
  assert.deepEqual(conceptsForDoc(concepts, 'book.md', 'fp2').map((item) => item.id), ['other'])
})

test('concepts outside any document are listed separately', () => {
  const concepts = [
    { id: 'a', term: '甲', docPath: 'a.md' },
    { id: 'loose', term: '散', docPath: null },
    { id: 'unset', term: '缺' },
  ]
  assert.deepEqual(unassignedConcepts(concepts).map((item) => item.id), ['loose', 'unset'])
})
