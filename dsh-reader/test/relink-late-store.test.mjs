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
globalThis.localStorage = win.localStorage
if (win.Range) {
  win.Range.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 })
  win.Range.prototype.getClientRects = () => []
}

const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (read, timeoutMs = 4000) => {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = read()
    if (value) return value
    await tick(25)
  }
  return read()
}

function json(value) {
  return Promise.resolve({
    ok: true,
    status: 200,
    json: async () => value,
    arrayBuffer: async () => new TextEncoder().encode('').buffer,
    headers: { get: () => null },
  })
}

const DOC = '# Title\n\n线性一致性是最强的一致性模型之一，这一段落足够长以便选中其中的词条。\n'
const CURRENT = 'f'.repeat(64)
const OLDER = 'a'.repeat(64)
const OLDEST = 'b'.repeat(64)

let store
let mutatePosts
let storeDelay

function resetStore() {
  store = {
    version: 2,
    revision: 7,
    prefs: {},
    concepts: {},
    docs: {
      [CURRENT]: { path: 'book.md', size: DOC.length, mtime: 0, annotations: [], positions: {} },
      [OLDER]: {
        path: 'book.md',
        size: DOC.length,
        mtime: 0,
        annotations: [
          { id: 'a2', kind: 'text', chapter: 0, quote: '线性一致性', occurrence: 0, color: '#f2c94c', createdAt: 300 },
        ],
        positions: {},
      },
      [OLDEST]: {
        path: 'book.md',
        size: DOC.length,
        mtime: 0,
        annotations: [
          { id: 'a1', kind: 'text', chapter: 0, quote: '一致性模型', occurrence: 0, color: '#f2c94c', createdAt: 100 },
          { id: 'a3', kind: 'text', chapter: 0, quote: '这一段落', occurrence: 0, color: '#6fcf97', createdAt: 200 },
        ],
        positions: {},
      },
      shell: { path: 'book.md', size: 0, mtime: 0, annotations: [], positions: {} },
    },
  }
  mutatePosts = []
  storeDelay = 0
}

function applyMutation(body) {
  if (body.op === 'doc/relink') {
    const target = store.docs[body.toKey] || { path: 'book.md', annotations: [], positions: {} }
    const seen = new Set(target.annotations.map((item) => item.id))
    for (const fromKey of body.fromKeys || []) {
      const source = store.docs[fromKey]
      if (!source) continue
      for (const annotation of source.annotations || []) {
        if (seen.has(annotation.id)) continue
        seen.add(annotation.id)
        target.annotations.push(annotation)
      }
      delete store.docs[fromKey]
    }
    for (const [docKey, doc] of Object.entries(store.docs)) {
      if (docKey === body.toKey || doc.path !== target.path) continue
      if ((doc.annotations || []).length || doc.guide) continue
      delete store.docs[docKey]
    }
    store.docs[body.toKey] = target
    store.revision += 1
  }
  return store
}

globalThis.fetch = async (url, init = {}) => {
  const target = String(url)
  if (target.includes('/api/list')) {
    return json({ cwd: '/w', dir: '.', entries: [{ name: 'book.md', type: 'file', path: 'book.md' }] })
  }
  if (target.includes('/api/models')) {
    return json({ current: { provider: 'p', model: 'm' }, providers: [] })
  }
  if (target.includes('/api/file')) {
    const bytes = new TextEncoder().encode(DOC).buffer
    return {
      ok: true,
      status: 200,
      json: async () => ({}),
      arrayBuffer: async () => bytes,
      headers: { get: (name) => (name === 'x-doc-fingerprint' ? CURRENT : null) },
    }
  }
  if (target.includes('/api/mutate')) {
    const body = JSON.parse(init.body || '{}')
    mutatePosts.push(body)
    return json({ store: applyMutation(body) })
  }
  if (target.includes('/api/store')) {
    if (storeDelay > 0) await new Promise((resolve) => setTimeout(resolve, storeDelay))
    return json({ store })
  }
  return json({})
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

async function mountRestored(t, options = {}) {
  resetStore()
  storeDelay = options.storeDelay || 0
  win.localStorage.setItem(
    'dsh-reader:view:s1',
    JSON.stringify({ path: 'book.md', name: 'book.md', chapter: 0, page: 1, scrollTop: 0, drawer: null }),
  )
  Object.defineProperty(win.navigator, 'language', { value: 'zh-CN', configurable: true })
  Object.defineProperty(win.navigator, 'languages', { value: ['zh-CN'], configurable: true })
  const component = loadBundle()
  const { createRoot } = await import('react-dom/client')
  const container = document.getElementById('app')
  const root = createRoot(container)
  t.after(() => {
    win.localStorage.clear()
    try {
      root.unmount()
    } catch {
      /* already unmounted */
    }
  })
  root.render(React.createElement(Boundary, null, React.createElement(component, { sessionId: 's1' })))
  const prose = await waitFor(() => container.querySelector('.rd-prose'))
  assert.ok(prose, 'restored document rendered: ' + (container.querySelector('#err')?.textContent || '').slice(0, 600))
  return container
}

test('a restored document still offers to migrate annotations once the store arrives', async (t) => {
  // The store is deliberately slower than the file list, which is the order the
  // host produces in practice and the order that used to lose the offer.
  const container = await mountRestored(t, { storeDelay: 300 })
  const banner = await waitFor(() => container.querySelector('.rd-relink'))
  assert.ok(banner, 'relink offer appears after the late store arrives')
  assert.match(banner.textContent, /\(3\)/)
})

test('migrating from the banner merges every stale version', async (t) => {
  const container = await mountRestored(t)
  const banner = await waitFor(() => container.querySelector('.rd-relink'))
  assert.ok(banner, 'relink offer rendered')
  const button = banner.querySelector('.rd-btn')
  button.dispatchEvent(new win.MouseEvent('click', { bubbles: true }))
  await tick(120)
  const relink = mutatePosts.filter((body) => body.op === 'doc/relink')
  assert.equal(relink.length, 1)
  assert.equal(relink[0].toKey, CURRENT)
  assert.deepEqual(relink[0].fromKeys, [OLDER, OLDEST])
  assert.equal(container.querySelector('.rd-relink'), null, 'banner closes after the merge')
  const ids = store.docs[CURRENT].annotations.map((annotation) => annotation.id).sort()
  assert.deepEqual(ids, ['a1', 'a2', 'a3'])
  assert.equal(store.docs[OLDER], undefined)
  assert.equal(store.docs[OLDEST], undefined)
  assert.equal(store.docs.shell, undefined)
})

test('dismissing the banner keeps the offer away for that document', async (t) => {
  const container = await mountRestored(t)
  const banner = await waitFor(() => container.querySelector('.rd-relink'))
  const dismiss = banner.querySelectorAll('.rd-btn')[1]
  dismiss.dispatchEvent(new win.MouseEvent('click', { bubbles: true }))
  await tick(120)
  assert.equal(container.querySelector('.rd-relink'), null)
  // A later store write must not resurrect the offer the reader declined.
  const reopened = container.querySelector('.rd-toolbar button')
  if (reopened) reopened.dispatchEvent(new win.MouseEvent('click', { bubbles: true }))
  await tick(200)
  assert.equal(container.querySelector('.rd-relink'), null)
})
