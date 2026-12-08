import test from 'node:test'
import assert from 'node:assert/strict'
import { buildExtractPrompt, parseLatex, snippetAround } from '../lib/extract.js'

test('parseLatex strips fences, delimiters and outer environments', () => {
  assert.equal(parseLatex('```latex\n\\frac{a}{b}\n```'), '\\frac{a}{b}')
  assert.equal(parseLatex('$$x^2$$'), 'x^2')
  assert.equal(parseLatex('$x^2$'), 'x^2')
  assert.equal(parseLatex('\\[ x^2 \\]'), 'x^2')
  assert.equal(parseLatex('\\(x^2\\)'), 'x^2')
  assert.equal(parseLatex('\\begin{equation}x^2\\end{equation}'), 'x^2')
  assert.equal(parseLatex('\\begin{equation*}x^2\\end{equation*}'), 'x^2')
  assert.equal(parseLatex('LaTeX: x^2'), 'x^2')
  assert.equal(parseLatex('“x^2”'), 'x^2')
  assert.equal(parseLatex(''), '')
})

test('parseLatex keeps environments that belong to the formula body', () => {
  assert.equal(
    parseLatex('\\begin{matrix}a & b \\\\ c & d\\end{matrix}'),
    '\\begin{matrix}a & b \\\\ c & d\\end{matrix}',
  )
  assert.equal(
    parseLatex('\\begin{cases}x & x>0\\\\ -x & x\\le 0\\end{cases}'),
    '\\begin{cases}x & x>0\\\\ -x & x\\le 0\\end{cases}',
  )
})

test('extract prompt carries the selection, its line and both context sides', () => {
  const { system, user } = buildExtractPrompt({
    text: 'L = \\sum_{i=1}^n',
    line: 'where L = \\sum_{i=1}^n \\|x_i\\|^2',
    before: 'the objective is defined as',
    after: 'and is minimized by SGD',
    docTitle: 'A Paper',
  })
  assert.match(system, /公式转录器/)
  assert.match(system, /只输出公式本体/)
  assert.match(system, /matrix/)
  assert.match(system, /补全/)
  assert.match(user, /A Paper/)
  assert.match(user, /L = \\sum_\{i=1\}\^n/)
  assert.match(user, /where L/)
  assert.match(user, /the objective is defined as/)
  assert.match(user, /and is minimized by SGD/)
})

test('extract prompt marks missing context instead of leaving it blank', () => {
  const { user } = buildExtractPrompt({ text: 'x' })
  assert.match(user, /（无）/)
})

test('snippetAround slices the page text around the selection', () => {
  assert.deepEqual(snippetAround('a b c d e', 'c d'), { before: 'a b', after: 'e' })
  assert.deepEqual(snippetAround('a\nb  c\td e', 'c d'), { before: 'a b', after: 'e' })
  assert.deepEqual(snippetAround('a b c', 'zzz'), { before: '', after: '' })
  assert.deepEqual(snippetAround('', 'x'), { before: '', after: '' })
  const long = `${'p'.repeat(50)} TARGET ${'q'.repeat(50)}`
  const { before, after } = snippetAround(long, 'TARGET', 10)
  assert.equal(before, 'p'.repeat(9))
  assert.equal(after, 'q'.repeat(9))
})
