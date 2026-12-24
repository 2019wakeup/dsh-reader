import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { readStore, writeStore, emptyStore, upsertDoc, storePath } from '../lib/store.js'

async function tmpWorkspace() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'reader-store-'))
}

test('returns an empty store when no file exists', async () => {
  const cwd = await tmpWorkspace()
  const store = await readStore(cwd)
  assert.deepEqual(store, emptyStore())
})

test('round-trips a concept', async () => {
  const cwd = await tmpWorkspace()
  const store = await readStore(cwd)
  store.concepts.c1 = { id: 'c1', term: '线性一致性', definition: '所有节点看到同一份历史' }
  await writeStore(cwd, store)
  const again = await readStore(cwd)
  assert.equal(again.concepts.c1.term, '线性一致性')
})

test('recovers from a corrupted store file', async () => {
  const cwd = await tmpWorkspace()
  await fs.mkdir(path.join(cwd, '.dsh-reader'), { recursive: true })
  await fs.writeFile(path.join(cwd, '.dsh-reader', 'store.json'), '{not json')
  const store = await readStore(cwd)
  assert.deepEqual(store, emptyStore())
})

test('normalizes malformed v2 data on read', async () => {
  const cwd = await tmpWorkspace()
  await fs.mkdir(path.join(cwd, '.dsh-reader'), { recursive: true })
  await fs.writeFile(
    path.join(cwd, '.dsh-reader', 'store.json'),
    JSON.stringify({
      version: 2,
      prefs: { fontSize: 'big', cardTrigger: 'bogus' },
      concepts: { c1: { id: 'c1', term: 'T' } },
      docs: { fp: { path: 'a.md', annotations: { bad: 1 }, positions: 'nope', guide: { sections: 'no' } } },
    }),
  )
  const store = await readStore(cwd)
  assert.equal(store.docs.fp.path, 'a.md')
  assert.deepEqual(store.docs.fp.annotations, [])
  assert.deepEqual(store.docs.fp.positions, {})
  assert.equal(store.prefs.fontSize, 18)
  assert.equal(store.prefs.cardTrigger, 'hover')
  assert.equal(store.prefs.translateFrom, 'auto')
  assert.equal(store.prefs.translateFromExplicit, false)
  assert.equal(store.prefs.translateTo, 'zh')
  assert.equal(store.prefs.drawerWidth, 320)
  assert.equal(store.prefs.mapWidth, 760)
})

test('clamps persisted sidebar widths to usable ranges', async () => {
  const cwd = await tmpWorkspace()
  await fs.mkdir(path.join(cwd, '.dsh-reader'), { recursive: true })
  await fs.writeFile(
    path.join(cwd, '.dsh-reader', 'store.json'),
    JSON.stringify({ version: 2, prefs: { drawerWidth: 5, mapWidth: 9999 }, concepts: {}, docs: {} }),
  )
  const store = await readStore(cwd)
  assert.equal(store.prefs.drawerWidth, 240)
  assert.equal(store.prefs.mapWidth, 1200)
})

test('recovers a corrupt store from the newest backup', async () => {
  const cwd = await tmpWorkspace()
  const first = emptyStore()
  first.concepts.a = { id: 'a', term: 'A' }
  await writeStore(cwd, first)
  const second = emptyStore()
  second.concepts.b = { id: 'b', term: 'B' }
  await writeStore(cwd, second)
  await fs.writeFile(storePath(cwd), '{broken')
  const recovered = await readStore(cwd)
  assert.ok(recovered.concepts.a, 'newest readable backup is used')
})

test('keeps pdfSpread a boolean and defaults it off', async () => {
  const cwd = await tmpWorkspace()
  await writeStore(cwd, { ...emptyStore(), prefs: { pdfSpread: true } })
  assert.equal((await readStore(cwd)).prefs.pdfSpread, true)
  await writeStore(cwd, { ...emptyStore(), prefs: { pdfSpread: 'yes' } })
  assert.equal((await readStore(cwd)).prefs.pdfSpread, false)
})

test('pdfLayout defaults to scroll and only accepts known modes', async () => {
  const cwd = await tmpWorkspace()
  assert.equal((await readStore(cwd)).prefs.pdfLayout, 'scroll')
  await writeStore(cwd, { ...emptyStore(), prefs: { pdfLayout: 'paged' } })
  assert.equal((await readStore(cwd)).prefs.pdfLayout, 'paged')
  await writeStore(cwd, { ...emptyStore(), prefs: { pdfLayout: 'wide' } })
  assert.equal((await readStore(cwd)).prefs.pdfLayout, 'scroll')
})

test('writes atomically and leaves no temp file', async () => {
  const cwd = await tmpWorkspace()
  const store = await readStore(cwd)
  upsertDoc(store, { docKey: 'fp', path: 'a.md' })
  store.docs.fp.positions = { page: 42 }
  await writeStore(cwd, store)
  const entries = await fs.readdir(path.join(cwd, '.dsh-reader'))
  assert.deepEqual(entries.sort(), ['store.json'])
})

test('keeps the failure breadcrumb across a read/write cycle', async () => {
  const cwd = await tmpWorkspace()
  const store = await readStore(cwd)
  assert.equal(store.debug.lastError, null)
  assert.deepEqual(store.debug.errors, [])
  store.debug.lastError = {
    at: 1_700_000_000_000,
    route: 'explain',
    term: '超时词',
    depth: 'quick',
    status: 504,
    message: 'model did not answer within 90000ms',
  }
  store.debug.errors = [store.debug.lastError]
  await writeStore(cwd, store)
  const reread = await readStore(cwd)
  assert.equal(reread.debug.lastError.status, 504)
  assert.equal(reread.debug.lastError.term, '超时词')
  assert.equal(reread.debug.errors.length, 1)
})

test('drops junk failure entries instead of leaking them into the store', async () => {
  const cwd = await tmpWorkspace()
  await writeStore(cwd, {
    ...emptyStore(),
    debug: { lastSent: [], lastError: 'boom', errors: [null, 3, { message: 'x'.repeat(999) }] },
  })
  const store = await readStore(cwd)
  assert.equal(store.debug.errors.length, 1)
  assert.equal(store.debug.errors[0].message.length, 300)
  assert.equal(store.debug.lastError.message.length, 300)
})

test('round-trips translation metadata and user overrides', async () => {
  const cwd = await tmpWorkspace()
  const store = await readStore(cwd)
  store.docs.fp1 = {
    path: 'a.md',
    size: 1,
    mtime: 1,
    annotations: [],
    positions: {},
    translations: { zh: { 'v2:zh:en:2:none:h1': '译文' } },
    translationMeta: {
      zh: { 'v2:zh:en:2:none:h1': { at: 7, model: 'p/m', prompt: 2, glossary: 'none', from: 'en', chars: 2 } },
    },
    translationOverrides: { zh: { h1: { text: '用户改译', at: 8 } } },
  }
  await writeStore(cwd, store)
  const again = await readStore(cwd)
  assert.deepEqual(again.docs.fp1.translations, store.docs.fp1.translations)
  assert.deepEqual(again.docs.fp1.translationMeta, store.docs.fp1.translationMeta)
  assert.deepEqual(again.docs.fp1.translationOverrides, store.docs.fp1.translationOverrides)
})

test('round-trips translation stats, feedback and new prefs', async () => {
  const cwd = await tmpWorkspace()
  const store = await readStore(cwd)
  store.prefs.pdfPrefetch = false
  store.prefs.staleBadge = false
  store.translationStats = { requests: 3, blocks: 4, chars: 120, cacheHits: 2, generated: 2, failed: 1, totalMs: 900, updatedAt: 5 }
  store.translationFeedback = [{ id: 'f1', docKey: 'd', lang: 'zh', contentHash: 'h', category: 'term', note: 'n', at: 7 }]
  await writeStore(cwd, store)
  const again = await readStore(cwd)
  assert.equal(again.prefs.pdfPrefetch, false)
  assert.equal(again.prefs.staleBadge, false)
  assert.deepEqual(again.translationStats, store.translationStats)
  assert.deepEqual(again.translationFeedback, store.translationFeedback)
})

test('concepts remember the document they were explained in', async () => {
  const cwd = await tmpWorkspace()
  const raw = {
    version: 2,
    revision: 3,
    prefs: {},
    docs: {
      fp1: { path: 'a\\b.md' },
      fp2: { path: 'b.md' },
    },
    concepts: {
      fromEvidence: { id: 'fromEvidence', term: '甲', evidence: { docKey: 'fp1' } },
      fromOccurrence: { id: 'fromOccurrence', term: '乙', occurrences: [{ docKey: 'fp2', quote: '乙' }] },
      explicit: { id: 'explicit', term: '丙', docPath: 'c.md', evidence: { docKey: 'fp2' } },
      unknown: { id: 'unknown', term: '丁', evidence: { docKey: 'nope' } },
      loose: { id: 'loose', term: '戊' },
    },
  }
  await fs.mkdir(path.join(cwd, '.dsh-reader'), { recursive: true })
  await fs.writeFile(storePath(cwd), JSON.stringify(raw))

  const store = await readStore(cwd)
  assert.equal(store.concepts.fromEvidence.docPath, 'a/b.md', 'derived from the evidence fingerprint')
  assert.equal(store.concepts.fromOccurrence.docPath, 'b.md', 'derived from the first occurrence')
  assert.equal(store.concepts.explicit.docPath, 'c.md', 'an explicit scope wins')
  assert.equal(store.concepts.unknown.docPath, null, 'a deleted document leaves the card unassigned')
  assert.equal(store.concepts.loose.docPath, null, 'no scope information stays unassigned')
  assert.equal(store.concepts.fromEvidence.term, '甲', 'other fields survive normalization')
})
