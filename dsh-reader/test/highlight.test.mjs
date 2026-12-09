import test from 'node:test'
import assert from 'node:assert/strict'
import { highlightCode } from '../src/client/highlight.js'

test('highlights keywords, numbers, strings and comments', () => {
  const html = highlightCode('const answer = 42 // note\nconst name = "reader"', 'js')
  assert.match(html, /rd-tk-key">const</)
  assert.match(html, /rd-tk-num">42</)
  assert.match(html, /rd-tk-com">\/\/ note</)
  assert.match(html, /rd-tk-str">&quot;reader&quot;</)
})

test('highlights python comments and decorators', () => {
  const html = highlightCode('@decorator\ndef run(x):\n    return x  # done', 'python')
  assert.match(html, /rd-tk-attr">@decorator</)
  assert.match(html, /rd-tk-key">def</)
  assert.match(html, /rd-tk-com"># done</)
})

test('highlights html tags, attributes and strings without leaking markup', () => {
  const html = highlightCode('<a href="/x" onclick="y()">go</a>', 'html')
  assert.doesNotMatch(html, /<a /)
  assert.match(html, /rd-tk-tag">a</)
  assert.match(html, /rd-tk-attr">href</)
  assert.match(html, /rd-tk-str">&quot;\/x&quot;</)
})

test('highlights json keys separately from values', () => {
  const html = highlightCode('{"name": "reader", "ok": true}', 'json')
  assert.match(html, /rd-tk-attr">&quot;name&quot;</)
  assert.match(html, /rd-tk-str">&quot;reader&quot;/)
  assert.match(html, /rd-tk-lit">true</)
})

test('highlights diff additions and removals', () => {
  const html = highlightCode('@@ -1 +1 @@\n-old\n+new', 'diff')
  assert.match(html, /rd-tk-meta">@@/)
  assert.match(html, /rd-tk-del">-old</)
  assert.match(html, /rd-tk-add">\+new</)
})

test('leaves unknown languages escaped and plain', () => {
  const html = highlightCode('if (a < b) return', 'brainfuck')
  assert.equal(html, 'if (a &lt; b) return')
  assert.doesNotMatch(html, /rd-tk-/)
})

test('never emits raw angle brackets or scripts from source', () => {
  const html = highlightCode('<script>alert(1)</script>', 'html')
  assert.doesNotMatch(html, /<script>/)
  assert.match(html, /&lt;/)
})
