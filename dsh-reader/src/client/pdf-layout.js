/**
 * Geometry helpers for the two PDF layouts:
 *
 *  - "paged": the original single page / two-page spread view.
 *  - "scroll": every page lives in one vertical column (A4-ish slots), with
 *    virtualization on top. This module only computes numbers; React handles
 *    rendering and DOM measuring. Keeping the math pure makes the scroll
 *    behaviour (current page, zoom anchor, restore position) testable without
 *    a browser.
 */

export const PDF_LAYOUT = {
  gap: 14,
  padTop: 22,
  padBottom: 60,
  /** Where in the viewport we consider the "reading line". */
  anchorRatio: 0.35,
}

/** A4 in PDF points; used until real page sizes are known. */
export const PDF_FALLBACK_SIZE = { width: 595.28, height: 841.89 }

export function pdfLayoutMode(prefs) {
  return prefs && prefs.pdfLayout === 'paged' ? 'paged' : 'scroll'
}

/** Normalize an array of page sizes into exactly numPages entries. */
export function pdfSizeList(sizes, numPages, fallback = PDF_FALLBACK_SIZE) {
  const count = Math.max(0, Math.floor(Number(numPages) || 0))
  const list = new Array(count)
  const base = fallback || PDF_FALLBACK_SIZE
  for (let index = 0; index < count; index += 1) {
    const size = sizes && sizes[index]
    const width = Number(size && size.width)
    const height = Number(size && size.height)
    list[index] = {
      width: width > 0 ? width : base.width,
      height: height > 0 ? height : base.height,
    }
  }
  return list
}

/**
 * Lay out all pages vertically at `zoom`.
 * @param {{numPages:number, sizes?:Array<{width:number,height:number}>, zoom?:number}} input
 * @returns {{slots:Array<{page:number,top:number,height:number,width:number}>, totalHeight:number}}
 */
export function pdfLayoutGeometry(input) {
  const numPages = Math.max(0, Math.floor(Number(input && input.numPages) || 0))
  const zoom = Number(input && input.zoom) > 0 ? Number(input.zoom) : 1
  const sizes = pdfSizeList(input && input.sizes, numPages)
  const slots = []
  let top = PDF_LAYOUT.padTop
  for (let index = 0; index < numPages; index += 1) {
    const size = sizes[index]
    const width = size.width * zoom
    const height = size.height * zoom
    slots.push({ page: index + 1, top, height, width })
    top += height + PDF_LAYOUT.gap
  }
  const totalHeight = Math.max(
    PDF_LAYOUT.padTop + PDF_LAYOUT.padBottom,
    top - PDF_LAYOUT.gap + PDF_LAYOUT.padBottom,
  )
  return { slots, totalHeight }
}

function pdfClamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

/** Scroll offset that puts the top of `pageNumber` at the top of the viewport. */
export function pdfScrollTopForPage(geometry, pageNumber) {
  const slots = (geometry && geometry.slots) || []
  if (!slots.length) return 0
  const index = pdfClamp(Math.round(Number(pageNumber) || 1) - 1, 0, slots.length - 1)
  if (index === 0) return 0
  return Math.max(0, slots[index].top - PDF_LAYOUT.padTop)
}

/**
 * The page whose slot owns the viewport reading line and the fraction down
 * that page where the line sits (0..1).
 * @returns {{page:number, fraction:number}}
 */
export function pdfAnchorAt(geometry, scrollTop, viewportHeight) {
  const slots = (geometry && geometry.slots) || []
  if (!slots.length) return { page: 1, fraction: 0 }
  const top = Math.max(0, Number(scrollTop) || 0)
  const view = Math.max(1, Number(viewportHeight) || 0)
  const line = top + view * PDF_LAYOUT.anchorRatio
  for (let index = 0; index < slots.length; index += 1) {
    const slot = slots[index]
    if (line < slot.top + slot.height) {
      const fraction = slot.height > 0 ? pdfClamp((line - slot.top) / slot.height, 0, 1) : 0
      return { page: slot.page, fraction }
    }
  }
  const last = slots[slots.length - 1]
  return { page: last.page, fraction: 1 }
}

/**
 * Scroll offset that puts an anchor (page + fraction) back on the viewport
 * reading line. Used for zoom and for restoring a saved position.
 */
export function pdfScrollTopForAnchor(geometry, anchor, viewportHeight, ratio = PDF_LAYOUT.anchorRatio) {
  const slots = (geometry && geometry.slots) || []
  if (!slots.length) return 0
  const page = pdfClamp(Math.round(Number(anchor && anchor.page) || 1), 1, slots.length)
  const slot = slots[page - 1]
  const fraction = pdfClamp(Number(anchor && anchor.fraction) || 0, 0, 1)
  const view = Math.max(1, Number(viewportHeight) || 0)
  return Math.max(0, slot.top + slot.height * fraction - view * ratio)
}

/** Page number at the reading line (convenience wrapper). */
export function pdfCurrentPage(geometry, scrollTop, viewportHeight) {
  return pdfAnchorAt(geometry, scrollTop, viewportHeight).page
}

/**
 * Inclusive page range intersecting the viewport extended by `overscan`
 * viewport heights on both sides.
 * @returns {{start:number, end:number}}
 */
export function pdfVisibleRange(geometry, scrollTop, viewportHeight, overscan = 1) {
  const slots = (geometry && geometry.slots) || []
  if (!slots.length) return { start: 1, end: 0 }
  const top = Math.max(0, Number(scrollTop) || 0)
  const view = Math.max(1, Number(viewportHeight) || 0)
  const margin = view * Math.max(0, Number(overscan) || 0)
  const from = top - margin
  const to = top + view + margin
  let start = slots.length
  let end = 1
  for (const slot of slots) {
    const bottom = slot.top + slot.height
    if (bottom < from || slot.top > to) continue
    if (slot.page < start) start = slot.page
    if (slot.page > end) end = slot.page
  }
  if (start > end) {
    const page = pdfAnchorAt(geometry, top, view).page
    start = page
    end = page
  }
  return { start, end }
}

/** Viewport height for layout math (falls back when the DOM reports 0). */
export function viewportHeightOf(scroller, fallback = 800) {
  const height = scroller && Number(scroller.clientHeight)
  return height > 0 ? height : fallback
}
