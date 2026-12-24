import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PDF_LAYOUT,
  PDF_FALLBACK_SIZE,
  pdfLayoutMode,
  pdfSizeList,
  pdfLayoutGeometry,
  pdfScrollTopForPage,
  pdfAnchorAt,
  pdfScrollTopForAnchor,
  pdfCurrentPage,
  pdfVisibleRange,
  viewportHeightOf,
} from '../src/client/pdf-layout.js'

const sizes = [
  { width: 600, height: 800 },
  { width: 600, height: 800 },
  { width: 800, height: 600 },
]
const geometry = pdfLayoutGeometry({ numPages: 3, sizes, zoom: 1 })
const viewHeight = 700

test('layout mode defaults to scroll and only explicit paged keeps the old view', () => {
  assert.equal(pdfLayoutMode({}), 'scroll')
  assert.equal(pdfLayoutMode(null), 'scroll')
  assert.equal(pdfLayoutMode({ pdfLayout: 'scroll' }), 'scroll')
  assert.equal(pdfLayoutMode({ pdfLayout: 'paged' }), 'paged')
})

test('size list fills missing pages from the fallback and sanitises bad values', () => {
  const list = pdfSizeList([{ width: 100, height: 200 }], 3)
  assert.equal(list.length, 3)
  assert.deepEqual(list[0], { width: 100, height: 200 })
  assert.deepEqual(list[1], PDF_FALLBACK_SIZE)
  assert.deepEqual(pdfSizeList([{ width: 0, height: -1 }, null], 2), [PDF_FALLBACK_SIZE, PDF_FALLBACK_SIZE])
  assert.deepEqual(pdfSizeList(undefined, 0), [])
})

test('geometry stacks sheets with gaps and side padding', () => {
  assert.equal(geometry.slots.length, 3)
  assert.equal(geometry.slots[0].top, PDF_LAYOUT.padTop)
  assert.equal(geometry.slots[0].height, 800)
  assert.equal(geometry.slots[1].top, PDF_LAYOUT.padTop + 800 + PDF_LAYOUT.gap)
  assert.equal(geometry.slots[2].height, 600)
  assert.equal(geometry.slots[2].width, 800)
  assert.equal(geometry.totalHeight, geometry.slots[2].top + 600 + PDF_LAYOUT.padBottom)
  assert.equal(pdfLayoutGeometry({ numPages: 0 }).totalHeight, PDF_LAYOUT.padTop + PDF_LAYOUT.padBottom)
})

test('zoom scales slots and their positions', () => {
  const zoomed = pdfLayoutGeometry({ numPages: 3, sizes, zoom: 2 })
  assert.equal(zoomed.slots[0].height, 1600)
  assert.equal(zoomed.slots[1].top, PDF_LAYOUT.padTop + 1600 + PDF_LAYOUT.gap)
  assert.equal(zoomed.totalHeight, zoomed.slots[2].top + 1200 + PDF_LAYOUT.padBottom)
})

test('jumping to a page scrolls its slot to the top', () => {
  assert.equal(pdfScrollTopForPage(geometry, 1), 0)
  assert.equal(pdfScrollTopForPage(geometry, 2), geometry.slots[1].top - PDF_LAYOUT.padTop)
  assert.equal(pdfScrollTopForPage(geometry, 3), geometry.slots[2].top - PDF_LAYOUT.padTop)
  assert.equal(pdfScrollTopForPage(geometry, 99), geometry.slots[2].top - PDF_LAYOUT.padTop)
  assert.equal(pdfScrollTopForPage(geometry, -3), 0)
  assert.equal(pdfScrollTopForPage({ slots: [] }, 2), 0)
})

test('anchor uses the reading line (35% down the viewport) and page fraction', () => {
  const top = 1000
  assert.deepEqual(pdfAnchorAt(geometry, top, viewHeight), {
    page: 2,
    fraction: (top + viewHeight * PDF_LAYOUT.anchorRatio - geometry.slots[1].top) / 800,
  })
  assert.equal(pdfCurrentPage(geometry, top, viewHeight), 2)
  // Deep inside the last (landscape) page.
  const nearEnd = geometry.slots[2].top + 100
  assert.deepEqual(pdfAnchorAt(geometry, nearEnd, viewHeight), { page: 3, fraction: (100 + viewHeight * PDF_LAYOUT.anchorRatio) / 600 })
  // Beyond the content: clamp to the last page bottom.
  assert.deepEqual(pdfAnchorAt(geometry, 999999, viewHeight), { page: 3, fraction: 1 })
})

test('anchor round-trips through pdfScrollTopForAnchor at the same viewport height', () => {
  for (const top of [0, 900, geometry.slots[1].top - 40, geometry.slots[2].top + 250]) {
    const anchor = pdfAnchorAt(geometry, top, viewHeight)
    const back = pdfScrollTopForAnchor(geometry, anchor, viewHeight)
    assert.ok(Math.abs(back - top) < 1e-6, `top ${top} round-tripped to ${back}`)
  }
})

test('anchor keeps the reading line after zoom', () => {
  const before = pdfScrollTopForPage(geometry, 2) + 200
  const anchor = pdfAnchorAt(geometry, before, viewHeight)
  const zoomed = pdfLayoutGeometry({ numPages: 3, sizes, zoom: 2 })
  const after = pdfScrollTopForAnchor(zoomed, anchor, viewHeight)
  assert.deepEqual(pdfAnchorAt(zoomed, after, viewHeight), anchor)
})

test('visible range covers the viewport plus overscan and always includes one page', () => {
  const nearTop = pdfVisibleRange(geometry, 0, viewHeight, 0)
  assert.equal(nearTop.start, 1)
  assert.ok(nearTop.end >= 1)
  const deep = pdfVisibleRange(geometry, geometry.slots[2].top, viewHeight, 0)
  assert.deepEqual(deep, { start: 3, end: 3 })
  const withOverscan = pdfVisibleRange(geometry, geometry.slots[1].top, viewHeight, 1)
  assert.ok(withOverscan.start <= 2)
  assert.ok(withOverscan.end >= 2)
  // Range is clamped and starts no later than the reading page.
  assert.deepEqual(pdfVisibleRange(geometry, 999999, viewHeight, 1), { start: 3, end: 3 })
  assert.deepEqual(pdfVisibleRange({ slots: [] }, 0, viewHeight, 1), { start: 1, end: 0 })
})

test('viewportHeightOf falls back to a positive height', () => {
  assert.equal(viewportHeightOf({ clientHeight: 640 }, 800), 640)
  assert.equal(viewportHeightOf({ clientHeight: 0 }, 800), 800)
  assert.equal(viewportHeightOf(null), 800)
})
