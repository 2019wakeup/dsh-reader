import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { richTextHtml } from '../src/client/richtext.js'

const dom = new JSDOM('<!doctype html><html><body></body></html>')
globalThis.document = dom.window.document
globalThis.Node = dom.window.Node
globalThis.DOMParser = dom.window.DOMParser

test('floating-card rich text renders markdown tables and keeps sanitized HTML safe', () => {
  const html = richTextHtml('**强一致**\n\n| 模型 | 特点 |\n| --- | --- |\n| 线性 | 实时 |\n\n<script>alert(1)</script>')
  assert.match(html, /<strong>强一致<\/strong>/)
  assert.match(html, /<table>/)
  assert.match(html, /线性/)
  assert.doesNotMatch(html, /<script>/)
})

test('rich text leaves TeX for the async KaTeX pass and preserves inline code', () => {
  const html = richTextHtml('公式 $x^2$ 与 `code`')
  assert.match(html, /\$x\^2\$/)
  assert.match(html, /<code>code<\/code>/)
})
