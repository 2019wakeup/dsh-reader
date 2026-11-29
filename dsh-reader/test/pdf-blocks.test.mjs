import test from 'node:test'
import assert from 'node:assert/strict'
import { pdfPageBlocks } from '../src/client/pdf.js'

function fakePdf(items) {
  return {
    doc: {
      async getPage() {
        return { async getTextContent() { return { items } } }
      },
    },
  }
}

const item = (str, x, y, size = 12) => ({ str, transform: [1, 0, 0, size, x, y] })

test('groups adjacent lines into paragraphs and drops tiny blocks', async () => {
  const blocks = await pdfPageBlocks(
    fakePdf([
      item('这是第一段的第一行', 60, 800),
      item('这是第一段的第二行', 60, 786),
      item('12', 500, 740),
      item('这是第二段，和上面隔开了一段距离。', 60, 740),
    ]),
    3,
  )
  assert.equal(blocks.length, 2)
  assert.match(blocks[0].text, /第一段的第一行 这是第一段的第二行/)
  assert.equal(blocks[0].id, 'pg3-0')
  assert.match(blocks[1].text, /第二段/)
})

test('orders items on a line by x position', () => {
  return pdfPageBlocks(
    fakePdf([
      item('世界', 200, 800),
      item('你好', 60, 800),
      item('下一行内容比较长一些。', 60, 786),
    ]),
    1,
  ).then((blocks) => {
    assert.match(blocks[0].text, /^你好 世界/)
  })
})

function pagedPdf(pages, width = 612, height = 792) {
  return {
    numPages: pages.length,
    doc: {
      async getPage(number) {
        return {
          getViewport: () => ({ width, height }),
          async getTextContent() {
            return { items: pages[number - 1] || [] }
          },
        }
      },
    },
  }
}

test('reads two columns left-to-right without interleaving', async () => {
  const left = ['左列第一行有足够长的正文内容。', '左列第二行有足够长的正文内容。', '左列第三行有足够长的正文内容。']
  const right = ['右列第一行有足够长的正文内容。', '右列第二行有足够长的正文内容。', '右列第三行有足够长的正文内容。']
  const blocks = await pdfPageBlocks(
    pagedPdf([
      [
        ...left.map((text, index) => item(text, 60, 700 - index * 14)),
        ...right.map((text, index) => item(text, 340, 700 - index * 14)),
      ],
    ]),
    1,
  )
  assert.equal(blocks.length, 2)
  assert.match(blocks[0].text, /左列第一行有足够长的正文内容。 左列第二行/)
  assert.match(blocks[1].text, /右列第一行有足够长的正文内容。 右列第二行/)
})

test('filters running headers/footers repeated on three nearby pages', async () => {
  const pages = [1, 2, 3].map((page) => [
    item('Running Header', 60, 800),
    item(`Body paragraph on page ${page} long enough.`, 60, 600),
    item(String(page), 300, 20),
  ])
  const blocks = await pdfPageBlocks(pagedPdf(pages), 2)
  assert.equal(blocks.length, 1)
  assert.match(blocks[0].text, /Body paragraph on page 2/)
})

test('joins a hyphenated word across lines and carries bbox', async () => {
  const blocks = await pdfPageBlocks(
    pagedPdf([
      [
        item('inter-', 60, 700, 12),
        item('national standards are useful.', 60, 686, 12),
      ],
    ]),
    1,
  )
  assert.equal(blocks.length, 1)
  assert.match(blocks[0].text, /^international standards/)
  assert.ok(blocks[0].bbox)
  assert.ok(blocks[0].bbox.x >= 0 && blocks[0].bbox.x <= 1)
  assert.ok(blocks[0].bbox.y >= 0 && blocks[0].bbox.y <= 1)
  assert.ok(blocks[0].bbox.w > 0 && blocks[0].bbox.h > 0)
})

test('a damaged neighboring page does not block the current page', async () => {
  const pdf = {
    numPages: 4,
    doc: {
      async getPage(number) {
        if (number === 1) throw new Error('encrypted neighbor')
        return {
          getViewport: () => ({ width: 612, height: 792 }),
          async getTextContent() {
            return { items: number === 3 ? [item('current page body long enough.', 60, 600)] : [] }
          },
        }
      },
    },
  }
  const blocks = await pdfPageBlocks(pdf, 3)
  assert.equal(blocks.length, 1)
  assert.match(blocks[0].text, /current page body/)
})
