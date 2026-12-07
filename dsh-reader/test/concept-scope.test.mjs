import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import React from 'react'

const here = path.dirname(fileURLToPath(import.meta.url))
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost' })
const win = dom.window

globalThis.window = win
globalThis.document = win.document
Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true })
globalThis.HTMLElement = win.HTMLElement
globalThis.Node = win.Node
globalThis.NodeFilter = win.NodeFilter
globalThis.MutationObserver = win.MutationObserver
globalThis.getComputedStyle = win.getComputedStyle
globalThis.requestAnimationFrame = (callback) => setTimeout(callback, 0)
globalThis.cancelAnimationFrame = (id) => clearTimeout(id)
globalThis.DOMParser = win.DOMParser
if (win.Range) {
  win.Range.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 })
  win.Range.prototype.getClientRects = () => []
}

const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms))

function json(value) {
  return Promise.resolve({
    ok: true,
    status: 200,
    json: async () => value,
    arrayBuffer: async () => new TextEncoder().encode('').buffer,
    headers: { get: () => null },
  })
}

let store

const DOC_A = '# A 文档\n\n这一段出现甲，同时也提到乙，但乙属于另一本书。\n'
const DOC_B = '# B 文档\n\n这一段出现乙，顺带说一句甲。\n'

function conceptA() {
  return {
    id: 'a',
    term: '甲',
    definition: '甲在 A 书里的意思',
    docPath: 'a.md',
    depth: 'full',
    source: 'agent',
    status: 'ready',
    evidence: { docKey: 'aaa' },
    createdAt: 1,
    updatedAt: 1,
    occurrences: [{ docKey: 'aaa', chapter: 0, quote: '甲', occurrence: 0 }],
  }
}

function conceptB() {
  return {
    id: 'b',
    term: '乙',
    definition: '乙在 B 书里的意思',
    docPath: 'b.md',
    depth: 'full',
    source: 'agent',
    status: 'ready',
    evidence: { docKey: 'bbb' },
    createdAt: 2,
    updatedAt: 2,
    occurrences: [{ docKey: 'bbb', chapter: 0, quote: '乙', occurrence: 0 }],
  }
}

function resetStore(extra = {}) {
  store = {
    version: 2,
    prefs: {},
    concepts: { a: conceptA(), b: conceptB(), ...extra },
    docs: {
      aaa: { path: 'a.md', size: 0, mtime: 0, positions: {}, annotations: [] },
      bbb: { path: 'b.md', size: 0, mtime: 0, positions: {}, annotations: [] },
    },
  }
}

let revision = 0
function snapshot() {
  revision += 1
  return JSON.parse(JSON.stringify({ ...store, revision }))
}

const ENTRIES = [
  { name: 'a.md', type: 'file', path: 'a.md' },
  { name: 'b.md', type: 'file', path: 'b.md' },
]

let explainRequests = []

globalThis.fetch = async (url, init = {}) => {
  const target = String(url)
  if (target.includes('/api/list')) return json({ cwd: '/w', dir: '.', entries: ENTRIES })
  if (target.includes('/api/models')) return json({ current: { provider: 'p', model: 'm' }, providers: [] })
  if (target.includes('/api/explain')) {
    const body = JSON.parse(init.body || '{}')
    explainRequests.push(body)
    const id = body.docPath === 'a.md' ? 'a' : 'b'
    if (store.concepts[id]) {
      store.concepts[id] = { ...store.concepts[id], depth: 'full', definition: '深入后的定义' }
    }
    revision += 1
    return json({
      concept: store.concepts[id],
      store: JSON.parse(JSON.stringify({ ...store, revision })),
    })
  }
  if (target.includes('/api/store') && !target.includes('/api/mutate')) {
    revision += 1
    return json({ store: JSON.parse(JSON.stringify({ ...store, revision })) })
  }
  if (target.includes('/api/file')) {
    const rel = decodeURIComponent((target.match(/[?&]path=([^&]*)/) || [])[1] || '')
    const a = rel === 'a.md'
    const bytes = new TextEncoder().encode(a ? DOC_A : DOC_B).buffer
    return {
      ok: true,
      status: 200,
      json: async () => ({}),
      arrayBuffer: async () => bytes,
      headers: { get: (name) => (name === 'x-doc-fingerprint' ? (a ? 'aaa' : 'bbb') : null) },
    }
  }
  if (target.includes('/api/mutate')) return json({ store: snapshot() })
  return json({})
}


function applyOp(op) {
  if (op && op.op === 'prefs/set') store.prefs = { ...store.prefs, ...op.prefs }
}

function loadBundle() {
  const code = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')
  let entry = null
  win.__ModuleLoader__ = {
    load(registration) {
      entry = registration
    },
  }
  new Function('window', code)(win)
  const mod = entry.factory((name) => {
    if (name === 'react') return React
    throw new Error('unexpected module ' + name)
  })
  let component = null
  mod.apply({
    slots: {
      inject(_key, callback) {
        callback()
      },
      register(_options, registered) {
        component = registered
        return () => {}
      },
    },
  })
  return component
}

class Boundary extends React.Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }
  static getDerivedStateFromError(error) {
    return { error }
  }
  render() {
    if (this.state.error) {
      return React.createElement('pre', { id: 'err' }, String(this.state.error.stack || this.state.error))
    }
    return this.props.children
  }
}

const waitFor = async (read, timeoutMs = 3000) => {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = read()
    if (value) return value
    await tick(25)
  }
  return read()
}

async function mountReader(t) {
  Object.defineProperty(win.navigator, 'language', { value: 'zh-CN', configurable: true })
  Object.defineProperty(win.navigator, 'languages', { value: ['zh-CN'], configurable: true })
  const component = loadBundle()
  const { createRoot } = await import('react-dom/client')
  const container = document.getElementById('app')
  const root = createRoot(container)
  t.after(() => {
    try {
      root.unmount()
    } catch {
      /* already unmounted */
    }
  })
  root.render(React.createElement(Boundary, null, React.createElement(component, { sessionId: 's1' })))
  await waitFor(() => container.querySelector('.rd-entry'))
  return container
}

function click(node) {
  node.dispatchEvent(new win.MouseEvent('click', { bubbles: true }))
}

async function openFile(container, name) {
  const entry = await waitFor(() =>
    Array.from(container.querySelectorAll('.rd-entry')).find((node) => node.textContent.includes(name)),
  )
  assert.ok(entry, 'library row for ' + name + ': ' + (container.querySelector('#err')?.textContent || '').slice(0, 600))
  click(entry)
  await waitFor(() => container.querySelector('.rd-prose') || container.querySelector('#err'))
  await tick(60)
  return container
}

async function backToLibrary(container) {
  const back = Array.from(container.querySelectorAll('.rd-toolbar button')).find((button) => button.textContent === '←')
  assert.ok(back, 'back button present')
  click(back)
  await waitFor(() => container.querySelector('.rd-entry'))
  await tick(40)
}

async function openDrawer(container) {
  const tab = Array.from(container.querySelectorAll('.rd-toolbar button')).find((button) =>
    ['概念', 'Concepts'].includes(button.textContent),
  )
  assert.ok(tab, 'concepts tab present')
  click(tab)
  await tick(60)
}

function markedTerms(container) {
  return Array.from(container.querySelectorAll('.rd-prose .rd-term')).map((node) => node.textContent)
}

function drawerRows(container) {
  return Array.from(container.querySelectorAll('[data-concept-id]')).map((node) => node.getAttribute('data-concept-id'))
}

test('a term is only highlighted in the document it was explained in', async (t) => {
  resetStore()
  const container = await mountReader(t)

  await openFile(container, 'a.md')
  assert.deepEqual(markedTerms(container), ['甲'], 'only A book marks 甲')
  await backToLibrary(container)

  await openFile(container, 'b.md')
  assert.deepEqual(markedTerms(container), ['乙'], 'only B book marks 乙')
})

test('the concepts drawer only lists the open document', async (t) => {
  resetStore()
  const container = await mountReader(t)

  await openFile(container, 'a.md')
  await openDrawer(container)
  assert.deepEqual(drawerRows(container), ['a'], 'A book lists its own card only')
  const docButton = container.querySelector('[data-scope="doc"]')
  assert.ok(docButton && docButton.textContent.includes('(1)'), 'current document holds one card')
  const title = container.querySelector('.rd-drawer-head span')?.textContent || ''
  assert.equal(title.trim(), '概念 · 1', 'the title counts the open document, not every book')
  assert.equal(container.querySelector('[data-scope="orphan"]'), null, 'nothing to show as unassigned')
  await backToLibrary(container)

  await openFile(container, 'b.md')
  await openDrawer(container)
  assert.deepEqual(drawerRows(container), ['b'], 'B book lists its own card only')
})

test('cards that belong to no document are listed in their own tab', async (t) => {
  resetStore({
    loose: {
      id: 'loose',
      term: '散',
      definition: '从工具栏解释，不属于任何文档',
      depth: 'full',
      source: 'agent',
      status: 'ready',
      docPath: null,
      createdAt: 3,
      updatedAt: 3,
      occurrences: [],
    },
  })
  const container = await mountReader(t)
  await openFile(container, 'a.md')
  await openDrawer(container)
  assert.deepEqual(drawerRows(container), ['a'], 'the unassigned card does not join the document list')

  const orphan = container.querySelector('[data-scope="orphan"]')
  assert.ok(orphan && orphan.textContent.includes('(1)'), 'unassigned tab counts the loose card')
  click(orphan)
  await tick(60)
  assert.deepEqual(drawerRows(container), ['loose'], 'the loose card is reachable from its own tab')
  const title = container.querySelector('.rd-drawer-head span')?.textContent || ''
  assert.equal(title.trim(), '概念 · 1', 'the title follows the unassigned tab')
})

test('deepening a card keeps it in its document instead of creating an unassigned copy', async (t) => {
  explainRequests = []
  resetStore({ a: { ...conceptA(), depth: 'quick', definition: '快速定义' } })
  const container = await mountReader(t)
  await openFile(container, 'a.md')

  const term = await waitFor(() => container.querySelector('.rd-prose .rd-term'))
  assert.ok(term, 'the scoped term is marked')
  term.dispatchEvent(new win.MouseEvent('mouseover', { bubbles: true }))
  const card = await waitFor(() => container.querySelector('.rd-card'))
  assert.ok(card, 'hovering a term opens its card')

  const deepen = Array.from(card.querySelectorAll('button')).find((button) => button.textContent === '深入解释')
  assert.ok(deepen, 'the quick card offers a deepen action')
  click(deepen)
  await waitFor(() => explainRequests.length > 0)
  await tick(60)

  assert.equal(explainRequests.length, 1, 'one deepen request')
  assert.equal(explainRequests[0].docPath, 'a.md', 'the request carries the card document')
  assert.equal(explainRequests[0].depth, 'full')
  assert.equal(store.concepts.a.depth, 'full', 'the original card is upgraded')
  assert.equal(store.concepts.a.definition, '深入后的定义')
  assert.equal(store.concepts.orphan, undefined, 'no unassigned duplicate was created')
  assert.match(container.querySelector('.rd-card').textContent, /深入后的定义/)
})
