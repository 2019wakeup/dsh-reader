let pdfjsPromise = null

function loadPdfjs() {
  if (!pdfjsPromise) pdfjsPromise = import('/dsh-reader-live/assets/pdf.min.mjs')
  return pdfjsPromise
}

function transform(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ]
}

export async function pdfPrefetch(pdf, pages) {
  const numbers = [...new Set(pages)].filter((number) => number >= 1 && number <= pdf.numPages)
  await Promise.allSettled(numbers.map((number) => pdf.doc.getPage(number)))
}

export async function pdfOpen(bytes) {
  const pdfjs = await loadPdfjs()
  pdfjs.GlobalWorkerOptions.workerSrc = '/dsh-reader-live/assets/pdf.worker.min.mjs'
  const assets = '/dsh-reader-live/assets/'
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(bytes),
    isEvalSupported: false,
    useSystemFonts: true,
    cMapUrl: assets + 'cmaps/',
    cMapPacked: true,
    standardFontDataUrl: assets + 'standard_fonts/',
    wasmUrl: assets + 'wasm/',
  }).promise
  let firstSize = null
  try {
    const first = await doc.getPage(1)
    const viewport = first.getViewport({ scale: 1 })
    firstSize = { width: viewport.width, height: viewport.height }
  } catch {
    /* page 1 missing or malformed; layout falls back to A4 */
  }
  return { pdfjs, doc, numPages: doc.numPages, firstSize }
}

const sizeCache = new WeakMap()

/**
 * Page sizes (in PDF points, scale 1) for every page. Continuous-scroll
 * layout needs the height of each slot before a page renders, so the geometry
 * is stable from the first frame instead of shifting when canvases arrive.
 * Missing/broken pages resolve to null; callers fall back to A4.
 */
export async function pdfPageSizes(pdf) {
  if (!pdf) return []
  if (sizeCache.has(pdf)) return sizeCache.get(pdf)
  const pending = (async () => {
    const list = []
    for (let number = 1; number <= pdf.numPages; number += 1) {
      try {
        const page = await pdf.doc.getPage(number)
        const viewport = page.getViewport({ scale: 1 })
        list.push({ width: viewport.width, height: viewport.height })
      } catch {
        list.push(null)
      }
    }
    return list
  })()
  sizeCache.set(pdf, pending)
  return pending
}

export async function pdfRenderPage(pdf, pageNumber, canvas, layer, scale, onTask) {
  const page = await pdf.doc.getPage(pageNumber)
  const viewport = page.getViewport({ scale })
  const dpr = Math.min(window.devicePixelRatio || 1, 3)
  canvas.width = Math.floor(viewport.width * dpr)
  canvas.height = Math.floor(viewport.height * dpr)
  canvas.style.width = viewport.width + 'px'
  canvas.style.height = viewport.height + 'px'
  const context = canvas.getContext('2d')
  const task = page.render({
    canvas,
    canvasContext: context,
    viewport,
    transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
  })
  if (onTask) onTask(task)
  await task.promise
  layer.style.width = viewport.width + 'px'
  layer.style.height = viewport.height + 'px'
  layer.innerHTML = ''
  const content = await page.getTextContent()
  for (const item of content.items) {
    if (!item.str) continue
    const tx = transform(viewport.transform, item.transform)
    const height = Math.hypot(tx[2], tx[3])
    const span = document.createElement('span')
    span.textContent = item.str
    span.style.left = tx[4] + 'px'
    span.style.top = tx[5] - height + 'px'
    span.style.fontSize = height + 'px'
    span.style.fontFamily = 'Arial, "Microsoft YaHei", sans-serif'
    layer.appendChild(span)
    const expected = (item.width || 0) * viewport.scale
    const actual = span.getBoundingClientRect().width
    if (expected > 0 && actual > 0) span.style.transform = `scaleX(${expected / actual})`
  }
  return { width: viewport.width, height: viewport.height, items: content.items.length }
}

/**
 * Resolve the 1-based page number that owns the start of a PDF selection.
 *
 * The text layer renders each page's spans inside `.rd-pdf-page[data-page]`, so
 * walking up from the selection start is enough. Returns `undefined` when the
 * node is not inside a page container (callers keep their own fallback, e.g. the
 * page currently on screen), which keeps selections from headers/footers safe.
 * @param {Range|null|undefined} range
 * @returns {number|undefined}
 */
export function pdfPageFromRange(range) {
  const start = range && range.startContainer
  if (!start) return undefined
  const element = start.nodeType === 1 ? start : start.parentElement
  const container = element && typeof element.closest === 'function' ? element.closest('.rd-pdf-page') : null
  const page = Number(container && container.dataset ? container.dataset.page : NaN)
  return Number.isFinite(page) && page > 0 ? page : undefined
}

const lineCache = new WeakMap()

function pageNumberLimit(pdf) {
  return Number(pdf?.numPages || pdf?.doc?.numPages || 1)
}

function normalizeRepeatedText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100)
}

async function linesForPage(pdf, pageNumber) {
  let cache = lineCache.get(pdf)
  if (!cache) {
    cache = new Map()
    lineCache.set(pdf, cache)
  }
  if (cache.has(pageNumber)) return cache.get(pageNumber)
  const page = await pdf.doc.getPage(pageNumber)
  const content = await page.getTextContent()
  const viewport = typeof page.getViewport === 'function' ? page.getViewport({ scale: 1 }) : null
  const width = Number(viewport?.width) || 612
  const height = Number(viewport?.height) || 792
  const items = []
  for (const item of content.items || []) {
    const str = String(item.str || '')
    if (!str.trim() || !Array.isArray(item.transform)) continue
    const size = Math.hypot(item.transform[2], item.transform[3]) || 10
    const x = Number(item.transform[4]) || 0
    const y = Number(item.transform[5]) || 0
    const w = Math.abs(Number(item.width) || str.length * size * 0.55)
    items.push({ x, y, size, w, str })
  }
  // Detect a two-column page from the start-x clusters before grouping lines.
  // A normal single line has many small word gaps; a column break is a wide
  // gap with at least three items on each side.
  const starts = [...new Set(items.map((item) => item.x))].sort((left, right) => left - right)
  let splitX = null
  for (let index = 0; index < starts.length - 1; index += 1) {
    const gap = starts[index + 1] - starts[index]
    if (gap <= width * 0.25) continue
    const leftLines = new Set(items.filter((item) => item.x < starts[index + 1]).map((item) => Math.round(item.y))).size
    const rightLines = new Set(items.filter((item) => item.x >= starts[index + 1]).map((item) => Math.round(item.y))).size
    if (leftLines >= 3 && rightLines >= 3) {
      splitX = (starts[index] + starts[index + 1]) / 2
      break
    }
  }
  const lines = []
  for (const item of items) {
    const side = splitX === null ? 0 : item.x < splitX ? -1 : 1
    let line = lines.find(
      (candidate) =>
        candidate.side === side && Math.abs(candidate.y - item.y) <= Math.max(2, item.size * 0.35),
    )
    if (!line) {
      line = { y: item.y, height: item.size, top: item.y + item.size, bottom: item.y, side, items: [] }
      lines.push(line)
    }
    line.items.push(item)
    line.height = Math.max(line.height, item.size)
    line.top = Math.max(line.top, item.y + item.size)
    line.bottom = Math.min(line.bottom, item.y)
  }
  lines.sort((left, right) => right.y - left.y)
  for (const line of lines) {
    const lineItems = line.items.sort((left, right) => left.x - right.x)
    line.text = lineItems.map((item) => item.str).join(' ').replace(/\s+/g, ' ').trim()
    line.x = lineItems[0]?.x || 0
    line.x1 = Math.max(...lineItems.map((item) => item.x + item.w))
    line.width = Math.max(0, line.x1 - line.x)
  }
  const value = { lines: lines.filter((line) => line.text), width, height }
  cache.set(pageNumber, value)
  return value
}

async function repeatedHeaderFooter(pdf, pageNumber, height) {
  const first = Math.max(1, pageNumber - 2)
  const last = Math.min(pageNumberLimit(pdf), pageNumber + 2)
  if (last - first + 1 < 3) return new Set()
  const counts = new Map()
  for (let number = first; number <= last; number += 1) {
    let lines = []
    try {
      ;({ lines } = await linesForPage(pdf, number))
    } catch {
      // A damaged/encrypted neighboring page must not block the current page.
      continue
    }
    for (const line of lines) {
      const top = line.y > height * 0.85
      const bottom = line.top < height * 0.15
      if (!top && !bottom) continue
      const key = normalizeRepeatedText(line.text)
      if (key) counts.set(key, (counts.get(key) || 0) + 1)
    }
  }
  return new Set([...counts.entries()].filter(([, count]) => count >= 3).map(([key]) => key))
}

function isHeaderFooter(line, height, repeated) {
  const top = line.y > height * 0.85
  const bottom = line.top < height * 0.15
  if (!top && !bottom) return false
  if (/^\d+$/.test(line.text.trim())) return true
  return repeated.has(normalizeRepeatedText(line.text))
}

function columnGroups(lines, width) {
  const bucket = Math.max(8, width * 0.04)
  const clusters = new Map()
  for (const line of lines) {
    if (line.width > width * 0.85) continue
    const key = Math.round(line.x / bucket)
    const entry = clusters.get(key) || { x: key * bucket, count: 0, chars: 0 }
    entry.count += 1
    entry.chars += line.text.length
    clusters.set(key, entry)
  }
  const ordered = [...clusters.values()].sort((left, right) => left.x - right.x)
  const substantial = (entry) => entry.count >= 3 && entry.chars >= 30
  const leftCluster = ordered.find((entry) => substantial(entry) && entry.x < width * 0.4)
  const rightCluster = ordered.find((entry) => substantial(entry) && entry.x > width * 0.4)
  if (!leftCluster || !rightCluster || rightCluster.x - leftCluster.x < width * 0.25) return [lines]
  const split = (leftCluster.x + rightCluster.x) / 2
  const full = []
  const left = []
  const right = []
  for (const line of lines) {
    if (line.width > width * 0.85) full.push(line)
    else if (line.x >= split) right.push(line)
    else left.push(line)
  }
  if (left.length < 3 || right.length < 3) return [lines]
  return [full, left, right]
}

function mergeLines(lines) {
  const sorted = [...lines].sort((left, right) => right.y - left.y)
  const paragraphs = []
  let current = null
  for (const line of sorted) {
    if (!current) {
      current = { text: line.text, lastY: line.y, top: line.top, bottom: line.y, x: line.x, x1: line.x1 }
      continue
    }
    if (current.lastY - line.y > line.height * 1.8) {
      paragraphs.push(current)
      current = { text: line.text, lastY: line.y, top: line.top, bottom: line.y, x: line.x, x1: line.x1 }
      continue
    }
    if (current.text.endsWith('-') && /^[a-z\u00e0-\u00ff]/i.test(line.text)) {
      current.text = current.text.slice(0, -1) + line.text
    } else {
      current.text = `${current.text} ${line.text}`
    }
    current.lastY = line.y
    current.top = Math.max(current.top, line.top)
    current.bottom = Math.min(current.bottom, line.y)
    current.x = Math.min(current.x, line.x)
    current.x1 = Math.max(current.x1, line.x1)
  }
  if (current) paragraphs.push(current)
  return paragraphs
}

/**
 * Group one PDF page's text items into paragraph-ish blocks for translation.
 *
 * Dense PDF pages include columns, repeated running headers/footers and
 * hyphenated line ends. Merge per column, filter only lines repeated on three
 * nearby pages, and carry a normalized bbox so the drawer can locate a block.
 * @returns {Promise<Array<{id: string, text: string, bbox?: {x:number,y:number,w:number,h:number}}>>}
 */
export async function pdfPageBlocks(pdf, pageNumber) {
  const { lines, width, height } = await linesForPage(pdf, pageNumber)
  const repeated = await repeatedHeaderFooter(pdf, pageNumber, height)
  const kept = lines.filter((line) => !isHeaderFooter(line, height, repeated))
  const blocks = []
  for (const group of columnGroups(kept, width)) {
    for (const paragraph of mergeLines(group)) {
      const text = paragraph.text.replace(/\s+/g, ' ').trim()
      if (text.length < 8) continue
      blocks.push({
        text,
        bbox: {
          x: Math.max(0, paragraph.x / width),
          y: Math.max(0, (height - paragraph.top) / height),
          w: Math.min(1, Math.max(0, (paragraph.x1 - paragraph.x) / width)),
          h: Math.min(1, Math.max(0, (paragraph.top - paragraph.bottom) / height)),
        },
      })
    }
  }
  return blocks.map((block, index) => ({ id: `pg${pageNumber}-${index}`, ...block }))
}
