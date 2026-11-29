import test from 'node:test'
import assert from 'node:assert/strict'
import { glossaryToCsv, mergeGlossary, parseGlossaryImport } from '../src/client/translation/glossary-io.js'

test('parses JSON and CSV glossaries with headers and quoted commas', () => {
  const fromJson = parseGlossaryImport(JSON.stringify({ terms: [{ term: 'CAP', translation: 'CAP 定理' }] }))
  assert.equal(fromJson.terms.length, 1)
  assert.equal(fromJson.terms[0].translation, 'CAP 定理')
  const csv = 'term,translation,scope,caseSensitive,note\n"cache, hit",缓存命中,global,true,"注释, 含逗号"\n'
  const fromCsv = parseGlossaryImport(csv)
  assert.equal(fromCsv.terms.length, 1)
  assert.equal(fromCsv.terms[0].term, 'cache, hit')
  assert.equal(fromCsv.terms[0].caseSensitive, true)
  assert.equal(fromCsv.terms[0].note, '注释, 含逗号')
})

test('reports invalid rows and duplicates instead of dropping silently', () => {
  const result = parseGlossaryImport('term,translation\nA,甲\nA,乙\n,missing\n')
  assert.equal(result.terms.length, 1)
  assert.equal(result.errors.length, 2)
  assert.match(result.errors[0], /duplicate A/)
})

test('exports CSV and merges by scope+term', () => {
  const parsed = parseGlossaryImport('term,translation\nCAP,CAP 定理\n')
  const merged = mergeGlossary({ terms: [{ term: 'CAP', translation: '旧' }] }, parsed.terms)
  assert.equal(merged.terms.length, 1)
  assert.equal(merged.terms[0].translation, 'CAP 定理')
  const csv = glossaryToCsv(merged.terms)
  assert.match(csv, /CAP,CAP 定理/)
})
