import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { apply } from '../index.js'
import { readStore } from '../lib/store.js'
import { TRANSLATE_LANGUAGES } from '../lib/translate.js'
import { blockHash } from '../lib/block-hash.js'

const SESSION = { id: 's1', header: { cwd: '' } }

function makeCtx(
  cwd,
  {
    llmText = '{"definition":"D","intuition":"I","context":"C","examples":[]}',
    llmReply,
    web,
    llmDelay = 0,
    llmStall = false,
  } = {},
) {
  const routes = []
  let calls = 0
  const ctx = {
    effect(callback) {
      callback()
      return () => {}
    },
    get(name) {
      return name === 'web' ? web : undefined
    },
    webServer: { register(route) { routes.push(route); return () => {} } },
    sessionPersistence: { stat: async (id) => (id === SESSION.id ? { header: { cwd } } : undefined) },
    workingDirectory: { defaultDirectory: cwd },
    agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    llm: {
      async resolveModelInfo(provider, model) {
        return { reasoning: { efforts: [{ id: 'off' }, { id: 'max' }, { id: 'medium' }, { id: 'low' }] }, provider, model }
      },
      async listProviders() {
        return [{ id: 'p', name: 'Provider P' }, { id: 'p2', name: 'Provider P2' }]
      },
      async listModels(provider) {
        return provider === 'p'
          ? [{ id: 'm', name: 'Model M' }]
          : [{ id: 'm2', name: 'Model M2' }]
      },
      async *stream(options) {
        calls++
        if (llmStall) {
          // A provider that stops producing chunks without ever finishing: the
          // only way out is the deadline aborting the signal.
          await new Promise((_resolve, reject) => {
            const signal = options.signal
            if (!signal) return
            if (signal.aborted) {
              reject(new Error('aborted'))
              return
            }
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        }
        if (llmDelay) await new Promise((resolve) => setTimeout(resolve, llmDelay))
        ctx.lastStream = options
        const text = typeof llmReply === 'function' ? llmReply(options) : llmText
        yield { type: 'text-delta', text }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  return { ctx, routes, calls: () => calls }
}

async function caller(routes) {
  const prefixes = routes.filter((route) => route.kind === 'prefix').sort((a, b) => b.path.length - a.path.length)
  return async (url, init = {}) => {
    const parsed = new URL('http://local' + url)
    const method = init.method || 'GET'
    const exact = routes.find((route) => route.kind === 'exact' && route.path === parsed.pathname)
    const prefix = prefixes.find((route) => parsed.pathname.startsWith(route.path))
    const route = exact || prefix
    assert.ok(route, 'registered a route for ' + parsed.pathname)
    if (typeof route.handler === 'function') {
      const request = Readable.from([Buffer.from(String(init.body || ''))])
      request.url = parsed.pathname + parsed.search
      request.method = method
      const out = { status: 0, headers: {}, chunks: [] }
      const response = {
        writeHead(status, headers) {
          out.status = status
          out.headers = headers || {}
        },
        write(chunk) {
          if (chunk) out.chunks.push(Buffer.from(chunk))
        },
        end(chunk) {
          if (chunk) out.chunks.push(Buffer.from(chunk))
        },
      }
      await route.handler(request, response)
      const text = Buffer.concat(out.chunks).toString('utf8')
      return {
        status: out.status,
        headers: { get: (key) => out.headers[key] || out.headers[key.toLowerCase()] },
        text: async () => text,
        json: async () => JSON.parse(text),
      }
    }
    return route.resource(new Request('http://local' + url, init))
  }
}

async function setup(t, options) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-host-'))
  await fs.writeFile(path.join(cwd, 'book.md'), '# Title\nhello')
  await fs.mkdir(path.join(cwd, 'sub'))
  const made = makeCtx(cwd, options)
  apply(made.ctx)
  t.after(() => fs.rm(cwd, { recursive: true, force: true }))
  return { cwd, ...made, call: await caller(made.routes) }
}

test('registers reads as resources and writes as handlers', async (t) => {
  const { routes } = await setup(t)
  assert.ok(routes.some((route) => route.kind === 'prefix' && route.path === '/dsh-reader-live/assets'))
  for (const name of ['session', 'list', 'file']) {
    assert.ok(
      routes.some((route) => route.kind === 'exact' && route.path === `/dsh-reader-live/api/${name}` && typeof route.resource === 'function'),
      `exact resource for ${name}`,
    )
  }
  for (const name of ['store', 'explain', 'extract']) {
    assert.ok(
      routes.some((route) => route.kind === 'exact' && route.path === `/dsh-reader-live/api/${name}` && typeof route.handler === 'function'),
      `exact handler for ${name}`,
    )
  }
})

test('lists directory entries for the session workspace', async (t) => {
  const { call } = await setup(t)
  const res = await call('/dsh-reader-live/api/list?sessionId=s1&dir=.')
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.ok(body.entries.some((item) => item.name === 'book.md'))
  assert.ok(body.entries.some((item) => item.name === 'sub' && item.type === 'dir'))
})

test('rejects path traversal with 403', async (t) => {
  const { call } = await setup(t)
  const res = await call('/dsh-reader-live/api/file?sessionId=s1&path=../secret.txt')
  assert.equal(res.status, 403)
})

test('serves markdown bytes with a text content type and a fingerprint', async (t) => {
  const { call } = await setup(t)
  const res = await call('/dsh-reader-live/api/file?sessionId=s1&path=book.md')
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type'), /text\/markdown/)
  assert.match(await res.text(), /Title/)
  assert.match(res.headers.get('x-doc-fingerprint'), /^[0-9a-f]{64}$/)
})

test('doc/upsert rebinds a renamed path without touching annotations', async (t) => {
  const { call } = await setup(t)
  const mutate = (body) =>
    call('/dsh-reader-live/api/mutate?sessionId=s1', { method: 'POST', body: JSON.stringify(body) })
  await mutate({ op: 'doc/upsert', docKey: 'fp', path: 'a.md' })
  await mutate({ op: 'annotation/add', docKey: 'fp', annotation: { id: 'a1', quote: 'x' } })
  const res = await mutate({ op: 'doc/upsert', docKey: 'fp', path: 'b.md' })
  const body = await res.json()
  assert.equal(body.store.docs.fp.path, 'b.md')
  assert.equal(body.store.docs.fp.annotations[0].id, 'a1')
})

test('mutates a concept and reads it back', async (t) => {
  const { call } = await setup(t)
  const concept = { id: 'c1', term: '线性一致性', definition: 'D' }
  const res = await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'concept/upsert', concept }),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.store.concepts.c1.term, '线性一致性')
  const get = await call('/dsh-reader-live/api/store?sessionId=s1')
  assert.equal((await get.json()).store.concepts.c1.id, 'c1')
})

test('deleting a concept hands its children to the level above', async (t) => {
  const { call } = await setup(t)
  const mutate = (body) =>
    call('/dsh-reader-live/api/mutate?sessionId=s1', { method: 'POST', body: JSON.stringify(body) })
  await mutate({ op: 'concept/upsert', concept: { id: 'a', term: 'A', definition: 'a' } })
  await mutate({ op: 'concept/upsert', concept: { id: 'b', term: 'B', definition: 'b', parentId: 'a' } })
  await mutate({ op: 'concept/upsert', concept: { id: 'c', term: 'C', definition: 'c', parentId: 'b' } })
  const gone = await mutate({ op: 'concept/delete', id: 'b' })
  const store = (await gone.json()).store
  assert.equal(store.concepts.b, undefined)
  // The grandchild is promoted to the deleted card's own parent, so no card is
  // left pointing at a concept that no longer exists.
  assert.equal(store.concepts.c.parentId, 'a')
  const top = await mutate({ op: 'concept/delete', id: 'a' })
  const after = (await top.json()).store
  assert.equal(after.concepts.a, undefined)
  assert.equal(after.concepts.c.parentId, null)
})

test('serializes concurrent mutations without losing one', async (t) => {
  const { call } = await setup(t)
  await Promise.all([
    call('/dsh-reader-live/api/mutate?sessionId=s1', { method: 'POST', body: JSON.stringify({ op: 'concept/upsert', concept: { id: 'a', term: 'A' } }) }),
    call('/dsh-reader-live/api/mutate?sessionId=s1', { method: 'POST', body: JSON.stringify({ op: 'concept/upsert', concept: { id: 'b', term: 'B' } }) }),
  ])
  const get = await call('/dsh-reader-live/api/store?sessionId=s1')
  const stored = (await get.json()).store.concepts
  assert.ok(stored.a)
  assert.ok(stored.b)
})

test('rejects an unknown mutation', async (t) => {
  const { call } = await setup(t)
  const res = await call('/dsh-reader-live/api/mutate?sessionId=s1', { method: 'POST', body: JSON.stringify({ op: 'nope' }) })
  assert.equal(res.status, 400)
})

test('does not serve html as html', async (t) => {
  const { cwd, call } = await setup(t)
  await fs.writeFile(path.join(cwd, 'page.html'), '<script>alert(1)</script>')
  const res = await call('/dsh-reader-live/api/file?sessionId=s1&path=page.html')
  assert.notEqual(res.headers.get('content-type'), 'text/html; charset=utf-8')
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
})

test('rejects a symlink that escapes the workspace', async (t) => {
  if (process.platform === 'win32') {
    t.skip('creating symlinks needs Developer Mode or elevation on Windows')
    return
  }
  const { cwd, call } = await setup(t)
  const outside = path.join(os.tmpdir(), `reader-outside-${process.pid}-${Date.now()}.md`)
  await fs.writeFile(outside, 'secret')
  try {
    await fs.symlink(outside, path.join(cwd, 'leak.md'))
    const res = await call('/dsh-reader-live/api/file?sessionId=s1&path=leak.md')
    assert.equal(res.status, 403)
  } finally {
    await fs.rm(outside, { force: true })
  }
})

test('lists POSIX paths and hides Windows junk files', async (t) => {
  const { cwd, call } = await setup(t)
  for (const name of ['~$draft.md', 'desktop.ini', 'Thumbs.db']) {
    await fs.writeFile(path.join(cwd, name), 'junk')
  }
  await fs.writeFile(path.join(cwd, 'sub', 'note.md'), '# note')
  await fs.writeFile(path.join(cwd, '第2章.md'), '# 2')
  await fs.writeFile(path.join(cwd, '第10章.md'), '# 10')
  const res = await call('/dsh-reader-live/api/list?sessionId=s1&dir=.')
  const body = await res.json()
  const names = body.entries.map((entry) => entry.name)
  for (const hidden of ['~$draft.md', 'desktop.ini', 'Thumbs.db']) {
    assert.ok(!names.includes(hidden), `${hidden} must not be listed`)
  }
  assert.equal(body.entries.find((entry) => entry.name === 'sub').path, 'sub')
  const ordered = names.filter((name) => name.startsWith('第'))
  assert.deepEqual(ordered, ['第2章.md', '第10章.md'])
  const nested = await call('/dsh-reader-live/api/list?sessionId=s1&dir=sub')
  const nestedBody = await nested.json()
  assert.equal(nestedBody.dir, 'sub')
  assert.equal(nestedBody.entries[0].path, 'sub/note.md')
})

test('reports a missing file without leaking the workspace path', async (t) => {
  const { cwd, call } = await setup(t)
  const res = await call('/dsh-reader-live/api/file?sessionId=s1&path=missing.md')
  assert.equal(res.status, 404)
  const body = await res.json()
  assert.equal(body.error, 'file not found')
  assert.ok(!JSON.stringify(body).includes(cwd), 'response must not contain the absolute workspace path')
})

test('explains a new concept once and reuses it afterwards', async (t) => {
  const { call, calls } = await setup(t)
  const payload = { term: '线性一致性', sentence: '它要求实时一致。', paragraph: '段落', docTitle: '书' }
  const first = await call('/dsh-reader-live/api/explain?sessionId=s1', { method: 'POST', body: JSON.stringify(payload) })
  const one = await first.json()
  assert.equal(first.status, 200)
  assert.equal(one.concept.term, '线性一致性')
  assert.equal(one.concept.definition, 'D')

  const second = await call('/dsh-reader-live/api/explain?sessionId=s1', { method: 'POST', body: JSON.stringify(payload) })
  const two = await second.json()
  assert.equal(two.concept.id, one.concept.id)
  assert.equal(calls(), 1)
})

test('a nested explanation tells the model which cards it came from', async (t) => {
  const { call, ctx } = await setup(t, {
    llmText: '{"definition":"子定义","intuition":"","context":"","examples":[]}',
  })
  const mutate = (body) =>
    call('/dsh-reader-live/api/mutate?sessionId=s1', { method: 'POST', body: JSON.stringify(body) })
  await mutate({ op: 'concept/upsert', concept: { id: 'root', term: '分布式系统', definition: '多台机器协作' } })
  await mutate({ op: 'concept/upsert', concept: { id: 'mid', term: 'CAP', definition: '三角权衡', parentId: 'root' } })
  const res = await call('/dsh-reader-live/api/explain?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ term: '分区容忍', sentence: 's', paragraph: 'p', parentId: 'mid' }),
  })
  const body = await res.json()
  assert.equal(res.status, 200)
  assert.equal(body.concept.parentId, 'mid')
  const sent = ctx.lastStream.messages[0].content[0].text
  assert.match(sent, /上层解释/)
  assert.match(sent, /1\. 分布式系统：多台机器协作/)
  assert.match(sent, /2\. CAP：三角权衡/)
  assert.match(ctx.lastStream.system, /不要重复该概念已有的定义/)
})

test('asking again about the card that raised the current one steps back instead', async (t) => {
  const { call, calls } = await setup(t)
  const mutate = (body) =>
    call('/dsh-reader-live/api/mutate?sessionId=s1', { method: 'POST', body: JSON.stringify(body) })
  await mutate({ op: 'concept/upsert', concept: { id: 'a', term: '甲', definition: '甲的说明' } })
  await mutate({ op: 'concept/upsert', concept: { id: 'b', term: '乙', definition: '乙说的是甲', parentId: 'a' } })
  const before = calls()
  const res = await call('/dsh-reader-live/api/explain?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ term: '甲', sentence: 's', paragraph: 'p', parentId: 'b' }),
  })
  const body = await res.json()
  assert.equal(res.status, 200)
  assert.equal(body.route, 'ancestor')
  assert.equal(body.ancestor, true)
  assert.equal(body.concept.id, 'a')
  assert.equal(calls(), before, 'no model call for a term that is already explained above')
})

test('a cyclic parent chain does not hang the ancestor walk', async (t) => {
  const { call } = await setup(t)
  const mutate = (body) =>
    call('/dsh-reader-live/api/mutate?sessionId=s1', { method: 'POST', body: JSON.stringify(body) })
  await mutate({ op: 'concept/upsert', concept: { id: 'a', term: '甲', parentId: 'b' } })
  await mutate({ op: 'concept/upsert', concept: { id: 'b', term: '乙', parentId: 'a' } })
  const res = await call('/dsh-reader-live/api/explain?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ term: '丙', sentence: 's', paragraph: 'p', parentId: 'a' }),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.concept.term, '丙')
  assert.equal(body.concept.parentId, 'a')
})

test('explain keeps concepts that already existed', async (t) => {
  const { call } = await setup(t)
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'concept/upsert', concept: { id: 'c0', term: '已有概念' } }),
  })
  const res = await call('/dsh-reader-live/api/explain?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ term: '新概念', sentence: 's', paragraph: 'p' }),
  })
  const body = await res.json()
  assert.ok(body.store, 'explain returns the authoritative store')
  assert.ok(body.store.concepts.c0, 'pre-existing concept survives')
  assert.ok(Object.values(body.store.concepts).some((item) => item.term === '新概念'))
})

test('two explains running together both persist', async (t) => {
  const { call } = await setup(t)
  const explain = (term) =>
    call('/dsh-reader-live/api/explain?sessionId=s1', {
      method: 'POST',
      body: JSON.stringify({ term, sentence: 's', paragraph: 'p' }),
    })
  await Promise.all([explain('并发甲'), explain('并发乙')])
  const get = await call('/dsh-reader-live/api/store?sessionId=s1')
  const terms = Object.values((await get.json()).store.concepts).map((item) => item.term)
  assert.ok(terms.includes('并发甲'), 'first concurrent concept persisted')
  assert.ok(terms.includes('并发乙'), 'second concurrent concept persisted')
})

test('explain stores the first occurrence and dedupes repeats', async (t) => {
  const { call } = await setup(t)
  const mutate = (body) =>
    call('/dsh-reader-live/api/mutate?sessionId=s1', { method: 'POST', body: JSON.stringify(body) })
  await mutate({ op: 'doc/upsert', docKey: 'fp1', path: 'a.md' })
  const payload = { term: 'occ-a', sentence: 's', paragraph: 'p', docKey: 'fp1', chapter: 0, quote: 'occ-a', occurrence: 0 }
  const first = await call('/dsh-reader-live/api/explain?sessionId=s1', { method: 'POST', body: JSON.stringify(payload) })
  const one = await first.json()
  assert.equal(one.concept.occurrences.length, 1)
  const second = await call('/dsh-reader-live/api/explain?sessionId=s1', { method: 'POST', body: JSON.stringify(payload) })
  const two = await second.json()
  assert.equal(two.concept.occurrences.length, 1)
})

test('occurrences on different pdf pages are kept separately', async (t) => {
  const { call } = await setup(t)
  const mutate = (body) =>
    call('/dsh-reader-live/api/mutate?sessionId=s1', { method: 'POST', body: JSON.stringify(body) })
  await mutate({ op: 'doc/upsert', docKey: 'fp1', path: 'a.pdf' })
  const post = (page) =>
    call('/dsh-reader-live/api/explain?sessionId=s1', {
      method: 'POST',
      body: JSON.stringify({ term: 'page-term', sentence: 's', paragraph: 'p', docKey: 'fp1', chapter: 0, page, quote: 'page-term', occurrence: 0 }),
    })
  await post(12)
  const second = await post(87)
  const body = await second.json()
  assert.equal(body.concept.occurrences.length, 2)
  assert.deepEqual(body.concept.occurrences.map((item) => item.page), [12, 87])
})

test('a second document keeps its own card and its own occurrence', async (t) => {
  const { call } = await setup(t)
  const mutate = (body) =>
    call('/dsh-reader-live/api/mutate?sessionId=s1', { method: 'POST', body: JSON.stringify(body) })
  await mutate({ op: 'doc/upsert', docKey: 'fp1', path: 'a.md' })
  await mutate({ op: 'doc/upsert', docKey: 'fp2', path: 'b.md' })
  const post = (docKey) =>
    call('/dsh-reader-live/api/explain?sessionId=s1', {
      method: 'POST',
      body: JSON.stringify({ term: 'occ-b', sentence: 's', paragraph: 'p', docKey, chapter: 0, quote: 'occ-b', occurrence: 0 }),
    })
  const first = await (await post('fp1')).json()
  const second = await (await post('fp2')).json()
  assert.equal(first.concept.occurrences.length, 1)
  assert.equal(second.concept.occurrences.length, 1)
  assert.equal(second.concept.docPath, 'b.md')
})

test('rejects an occurrence for a docKey that is not in the store', async (t) => {
  const { call } = await setup(t)
  const res = await call('/dsh-reader-live/api/explain?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ term: 'occ-c', sentence: 's', paragraph: 'p', docKey: 'nope', chapter: 0, quote: 'occ-c', occurrence: 0 }),
  })
  assert.equal(res.status, 400)
})

test('prefs/set stores validated preferences', async (t) => {
  const { call } = await setup(t)
  const res = await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'prefs/set', prefs: { fontSize: 20, hoverDelay: 220, cardTrigger: 'click' } }),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.store.prefs.fontSize, 20)
  assert.equal(body.store.prefs.hoverDelay, 220)
  assert.equal(body.store.prefs.cardTrigger, 'click')
  assert.equal(body.store.prefs.lineHeight, 1.85, 'untouched prefs keep their defaults')
})

test('prefs/set rejects values outside the allowed range', async (t) => {
  const { call } = await setup(t)
  const res = await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'prefs/set', prefs: { fontSize: 99 } }),
  })
  assert.equal(res.status, 400)
})

test('extract turns the selection into bare LaTeX with reasoning off', async (t) => {
  const { call, ctx } = await setup(t, { llmText: '```latex\n\\frac{a}{b}\n```' })
  const res = await call('/dsh-reader-live/api/extract?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({
      text: 'a/b',
      line: 'x = a/b + c',
      before: 'where',
      after: 'is defined',
      docTitle: 'Paper',
    }),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.latex, '\\frac{a}{b}')
  assert.equal(body.effort, 'off')
  assert.equal(ctx.lastStream.reasoningEffort, 'off')
  assert.match(ctx.lastStream.system, /公式转录器/)
  assert.match(ctx.lastStream.messages[0].content[0].text, /a\/b/)
  assert.match(ctx.lastStream.messages[0].content[0].text, /x = a\/b \+ c/)
})

test('extract rejects an empty selection', async (t) => {
  const { call } = await setup(t)
  const res = await call('/dsh-reader-live/api/extract?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ text: '   ' }),
  })
  assert.equal(res.status, 400)
})

test('guide generates section summaries and reuses unchanged chapters', async (t) => {
  const llmReply = (options) =>
    options.system.includes('synopsis')
      ? '{"synopsis":"全书主旨","questions":["q1","q2","q3"]}'
      : '{"summary":"章节摘要","keyPoints":["k1","k2"]}'
  const { call } = await setup(t, { llmReply })
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'doc/upsert', docKey: 'fp1', path: 'a.md' }),
  })
  const base = {
    docKey: 'fp1',
    title: '书',
    sections: [
      { id: 's1', title: '一', level: 1, text: 'aaa' },
      { id: 's2', title: '二', level: 1, text: 'bbb' },
    ],
  }
  const post = (payload) =>
    call('/dsh-reader-live/api/guide?sessionId=s1', { method: 'POST', body: JSON.stringify(payload) })

  const first = await (await post(base)).json()
  assert.equal(first.generated, 2)
  assert.equal(first.reused, 0)
  assert.equal(first.guide.synopsis, '全书主旨')
  assert.equal(first.guide.sections.length, 2)

  const second = await (await post(base)).json()
  assert.equal(second.generated, 0)
  assert.equal(second.reused, 2)
  assert.equal(second.guide.synopsis, '全书主旨')

  const changed = { ...base, sections: [base.sections[0], { ...base.sections[1], text: 'ccc' }] }
  const third = await (await post(changed)).json()
  assert.equal(third.generated, 1)
  assert.equal(third.reused, 1)
})

test('guide streams progress events and a done event', async (t) => {
  const llmReply = (options) =>
    options.system.includes('synopsis')
      ? '{"synopsis":"主旨","questions":["q1"]}'
      : '{"summary":"摘要","keyPoints":[]}'
  const { call } = await setup(t, { llmReply })
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'doc/upsert', docKey: 'fp1', path: 'a.md' }),
  })
  const res = await call('/dsh-reader-live/api/guide?sessionId=s1&stream=1', {
    method: 'POST',
    body: JSON.stringify({
      docKey: 'fp1',
      title: '书',
      sections: [
        { id: 's1', title: '一', text: 'aaa' },
        { id: 's2', title: '二', text: 'bbb' },
      ],
    }),
  })
  const events = (await res.text())
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(events.filter((event) => event.type === 'progress').length, 2)
  const done = events.find((event) => event.type === 'done')
  assert.ok(done && done.guide.sections.length === 2)
})

test('guide builds part summaries for long books and reuses them', async (t) => {
  const llmReply = (options) => {
    if (options.system.includes('篇章')) return '{"summary":"篇章摘要","keyPoints":["要点"]}'
    if (options.system.includes('全书')) return '{"synopsis":"全书主旨","questions":["q1","q2","q3"]}'
    return '{"summary":"段摘要","keyPoints":[]}'
  }
  const { call, calls } = await setup(t, { llmReply })
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'doc/upsert', docKey: 'fp1', path: 'long.md' }),
  })
  const payload = {
    docKey: 'fp1',
    title: '长书',
    sections: [
      { id: 's1', title: '一', text: 'a', page: 3 },
      { id: 's2', title: '二', text: 'b', page: 11, chapter: 2 },
      { id: 's3', title: '三', text: 'c', page: 20 },
      { id: 's4', title: '四', text: 'd', page: 30 },
    ],
    parts: [
      { id: 'pt1', title: '篇一', sectionIds: ['s1', 's2'] },
      { id: 'pt2', title: '篇二', sectionIds: ['s3', 's4'] },
    ],
  }
  const run = () =>
    call('/dsh-reader-live/api/guide?sessionId=s1&stream=1', {
      method: 'POST',
      body: JSON.stringify(payload),
    })
  const first = await run()
  const events = (await first.text()).trim().split('\n').map((line) => JSON.parse(line))
  const done = events.find((event) => event.type === 'done')
  if (!done) console.error('GUIDE EVENTS:', JSON.stringify(events).slice(0, 800))
  assert.equal(done.guide.parts.length, 2)
  assert.equal(done.guide.parts[0].summary, '篇章摘要')
  assert.equal(done.guide.sections[0].page, 3, 'page survives for guide jumps')
  assert.equal(done.guide.sections[1].chapter, 2, 'chapter survives for epub jumps')
  assert.equal(done.partsGenerated, 2)
  assert.equal(events.filter((event) => event.phase === 'part').length, 2)

  const before = calls()
  const second = await run()
  const secondDone = (await second.text()).trim().split('\n').map((line) => JSON.parse(line)).find((event) => event.type === 'done')
  assert.equal(secondDone.partsGenerated, 0)
  assert.equal(secondDone.reused, 4)
  assert.equal(secondDone.guide.sections[0].page, 3, 'cached summary keeps its page')
  assert.equal(calls(), before, 'a fully cached guide makes no model calls')
})

test('single-section parts reuse the section summary without another call', async (t) => {
  const seen = []
  const llmReply = (options) => {
    seen.push(options.system)
    if (options.system.includes('全书')) return '{"synopsis":"主旨","questions":[]}'
    return '{"summary":"段摘要","keyPoints":["k"]}'
  }
  const { call, calls } = await setup(t, { llmReply })
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'doc/upsert', docKey: 'fp1', path: 'a.md' }),
  })
  const payload = {
    docKey: 'fp1',
    title: '书',
    sections: [
      { id: 's1', title: '一', text: 'a' },
      { id: 's2', title: '二', text: 'b' },
    ],
    parts: [
      { id: 'p1', title: '篇一', sectionIds: ['s1'] },
      { id: 'p2', title: '篇二', sectionIds: ['s2'] },
    ],
  }
  const run = () =>
    call('/dsh-reader-live/api/guide?sessionId=s1&stream=1', {
      method: 'POST',
      body: JSON.stringify(payload),
    })
  const events = (await (await run()).text()).trim().split('\n').map((line) => JSON.parse(line))
  const done = events.find((event) => event.type === 'done')
  assert.equal(done.partsGenerated, 0)
  assert.equal(done.guide.parts.length, 2)
  assert.equal(done.guide.parts[0].summary, '段摘要')
  assert.equal(done.guide.parts[0].title, '篇一')
  assert.equal(calls(), 3, 'two section summaries plus one overview')
  assert.equal(seen.filter((system) => system.includes('篇章')).length, 0, 'no part-level calls')

  const before = calls()
  await run()
  assert.equal(calls(), before, 'a cached guide makes no model calls')
})

test('guide rejects a part that references an unknown section', async (t) => {
  const { call } = await setup(t)
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'doc/upsert', docKey: 'fp1', path: 'a.md' }),
  })
  const res = await call('/dsh-reader-live/api/guide?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({
      docKey: 'fp1',
      sections: [{ id: 's1', title: '一', text: 'a' }],
      parts: [{ id: 'p1', title: '篇', sectionIds: ['missing'] }],
    }),
  })
  assert.equal(res.status, 400)
})

test('guide fails instead of storing blank sections', async (t) => {
  const { call } = await setup(t, { llmReply: () => '' })
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'doc/upsert', docKey: 'fp1', path: 'a.md' }),
  })
  const res = await call('/dsh-reader-live/api/guide?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ docKey: 'fp1', sections: [{ id: 's1', title: '一', text: 'x' }] }),
  })
  assert.equal(res.status, 502)
  const store = (await (await call('/dsh-reader-live/api/store?sessionId=s1')).json()).store
  assert.equal(store.docs.fp1.guide, undefined)
})

test('guide rejects an unknown document', async (t) => {
  const { call } = await setup(t)
  const res = await call('/dsh-reader-live/api/guide?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ docKey: 'nope', sections: [{ id: 's', text: 'x' }] }),
  })
  assert.equal(res.status, 400)
})

test('ask answers and caches the Q&A on the concept', async (t) => {
  const { call } = await setup(t, { llmReply: () => '这是回答。' })
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'concept/upsert', concept: { id: 'c1', term: 'T', definition: 'D' } }),
  })
  const ask = (question) =>
    call('/dsh-reader-live/api/concept/ask?sessionId=s1', {
      method: 'POST',
      body: JSON.stringify({ conceptId: 'c1', question }),
    })
  const first = await (await ask('为什么？')).json()
  assert.equal(first.answer, '这是回答。')
  assert.equal(first.store.concepts.c1.qa.length, 1)
  const second = await (await ask('再问一次')).json()
  assert.equal(second.store.concepts.c1.qa.length, 2)
})

test('ask gives the model the related concept definitions', async (t) => {
  let captured = ''
  const llmReply = (options) => {
    captured = options.messages[0].content[0].text
    return '回答'
  }
  const { call } = await setup(t, { llmReply })
  const mutate = (body) =>
    call('/dsh-reader-live/api/mutate?sessionId=s1', { method: 'POST', body: JSON.stringify(body) })
  await mutate({ op: 'concept/upsert', concept: { id: 'c1', term: '甲', related: ['乙'] } })
  await mutate({ op: 'concept/upsert', concept: { id: 'c2', term: '乙', definition: '乙的定义' } })
  await call('/dsh-reader-live/api/concept/ask?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ conceptId: 'c1', question: '甲乙关系？' }),
  })
  assert.match(captured, /乙的定义/)
})

test('ask resolves related concepts only inside the card document', async (t) => {
  let captured = ''
  const llmReply = (options) => {
    captured = options.messages[0].content[0].text
    return '回答'
  }
  const { call } = await setup(t, { llmReply })
  const mutate = (body) =>
    call('/dsh-reader-live/api/mutate?sessionId=s1', { method: 'POST', body: JSON.stringify(body) })
  await mutate({
    op: 'concept/upsert',
    concept: { id: 'c1', term: '甲', docPath: 'a.md', related: ['乙'] },
  })
  // The other book's 乙 is inserted first so the old global lookup would pick it.
  await mutate({
    op: 'concept/upsert',
    concept: { id: 'other', term: '乙', docPath: 'b.md', definition: '乙书里的乙' },
  })
  await mutate({
    op: 'concept/upsert',
    concept: { id: 'same', term: '乙', docPath: 'a.md', definition: '甲书里的乙' },
  })
  await call('/dsh-reader-live/api/concept/ask?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ conceptId: 'c1', question: '甲乙关系？' }),
  })
  assert.match(captured, /甲书里的乙/)
  assert.doesNotMatch(captured, /乙书里的乙/)
})

test('records outbound explain and ask requests for transparency', async (t) => {
  const { call } = await setup(t)
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'doc/upsert', docKey: 'fp1', path: 'a.md' }),
  })
  await call('/dsh-reader-live/api/explain?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ term: '一致性', sentence: 's', paragraph: 'p', docKey: 'fp1', chapter: 0, quote: '一致性', occurrence: 0 }),
  })
  const store = (await (await call('/dsh-reader-live/api/store?sessionId=s1')).json()).store
  assert.equal(store.debug.lastSent[0].kind, 'explain')
  assert.equal(store.debug.lastSent[0].preview, '一致性')
})

test('follow-up can use general knowledge and optional web search', async (t) => {
  let captured = ''
  const web = {
    calls: [],
    async searchReady(provider) {
      this.readyProvider = provider
      return true
    },
    async search(request) {
      this.calls.push(request)
      return {
        content: '网络摘要内容',
        sources: [{ title: '来源一', url: 'https://example.com/a', snippet: '片段' }],
        truncated: false,
      }
    },
  }
  const { call } = await setup(t, {
    web,
    llmReply: (options) => {
      captured = `${options.system || ''}\n${options.messages[0].content[0].text}`
      return '按三层回答'
    },
  })
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'concept/upsert', concept: { id: 'c1', term: '线性一致性' } }),
  })
  const res = await (await call('/dsh-reader-live/api/concept/ask?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ conceptId: 'c1', question: '它和最终一致性有什么差别？', web: true }),
  })).json()
  assert.equal(res.web.used, true)
  assert.equal(res.web.sources[0].url, 'https://example.com/a')
  assert.equal(res.store.concepts.c1.qa[0].web.sources.length, 1)
  assert.match(captured, /通用知识/)
  assert.match(captured, /联网结果/)
  assert.match(captured, /网络摘要内容/)
  assert.equal(web.calls.length, 1)
  assert.match(web.calls[0].query, /线性一致性/)
})

test('follow-up falls back when web search is unavailable', async (t) => {
  const { call } = await setup(t)
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'concept/upsert', concept: { id: 'c1', term: 'T' } }),
  })
  const res = await (await call('/dsh-reader-live/api/concept/ask?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ conceptId: 'c1', question: 'q', web: true }),
  })).json()
  assert.equal(res.web.used, false)
  assert.ok(res.web.error)
  assert.ok(res.answer.length > 0)
})

test('lists providers and their models for the settings picker', async (t) => {
  const { call } = await setup(t)
  const body = await (await call('/dsh-reader-live/api/models?sessionId=s1')).json()
  assert.equal(body.current.provider, 'p')
  assert.equal(body.providers.length, 2)
  assert.equal(body.providers[0].models[0].id, 'm')
  assert.equal(body.providers[1].models[0].id, 'm2')
})

test('uses the plugin model preference for explanations', async (t) => {
  const { call, ctx } = await setup(t)
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'prefs/set', prefs: { model: { provider: 'p2', model: 'm2' } } }),
  })
  await call('/dsh-reader-live/api/explain?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ term: 'T', sentence: 's', paragraph: 'p' }),
  })
  assert.equal(ctx.lastStream.provider, 'p2')
  assert.equal(ctx.lastStream.model, 'm2')
})

test('rejects an invalid model preference', async (t) => {
  const { call } = await setup(t)
  const res = await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'prefs/set', prefs: { model: { provider: '', model: 'm' } } }),
  })
  assert.equal(res.status, 400)
})

test('concurrent explanations of one term share a model call', async (t) => {
  const { call, calls } = await setup(t, { llmDelay: 20 })
  const mutate = (body) =>
    call('/dsh-reader-live/api/mutate?sessionId=s1', { method: 'POST', body: JSON.stringify(body) })
  await mutate({ op: 'doc/upsert', docKey: 'fp1', path: 'a.md' })
  const explain = (chapter) =>
    call('/dsh-reader-live/api/explain?sessionId=s1', {
      method: 'POST',
      body: JSON.stringify({
        term: '同词',
        sentence: 's',
        paragraph: 'p',
        docKey: 'fp1',
        docPath: 'a.md',
        chapter,
        quote: '同词',
        occurrence: 0,
      }),
    })
  const [first, second] = await Promise.all([explain(0), explain(1)])
  assert.equal((await first.json()).concept.term, '同词')
  assert.equal((await second.json()).concept.term, '同词')
  assert.equal(calls(), 1, 'one model call for both readers')
  const store = (await (await call('/dsh-reader-live/api/store?sessionId=s1')).json()).store
  const concepts = Object.values(store.concepts).filter((concept) => concept.term === '同词')
  assert.equal(concepts.length, 1)
  assert.equal(concepts[0].occurrences.length, 2)
})

test('the same term in another document gets its own card', async (t) => {
  const { call, calls } = await setup(t)
  const mutate = (body) =>
    call('/dsh-reader-live/api/mutate?sessionId=s1', { method: 'POST', body: JSON.stringify(body) })
  await mutate({ op: 'doc/upsert', docKey: 'fp1', path: 'a.md' })
  await mutate({ op: 'doc/upsert', docKey: 'fp2', path: 'b.md' })
  const explain = (docKey, sentence, paragraph) =>
    call('/dsh-reader-live/api/explain?sessionId=s1', {
      method: 'POST',
      body: JSON.stringify({
        term: '同词',
        sentence,
        paragraph,
        docKey,
        chapter: 0,
        quote: '同词',
        occurrence: 0,
      }),
    })
  const first = await (await explain('fp1', '甲书的句子', '甲书的段落')).json()
  assert.equal(first.concept.docPath, 'a.md')
  const before = calls()
  const second = await (await explain('fp2', '乙书的句子', '乙书的段落')).json()
  assert.notEqual(second.concept.id, first.concept.id, 'another book is another card')
  assert.equal(second.concept.docPath, 'b.md')
  assert.equal(calls(), before + 1, 'the second book is explained again')

  const store = (await (await call('/dsh-reader-live/api/store?sessionId=s1')).json()).store
  const concepts = Object.values(store.concepts).filter((concept) => concept.term === '同词')
  assert.equal(concepts.length, 2)
  assert.deepEqual(concepts.map((concept) => concept.docPath).sort(), ['a.md', 'b.md'])
  assert.deepEqual(concepts.map((concept) => concept.occurrences.length), [1, 1])

  // Re-asking inside the first book still reuses that book's card.
  const thirdCalls = calls()
  const third = await (await explain('fp1', '甲书另一句', '甲书另一段')).json()
  assert.equal(third.concept.id, first.concept.id)
  assert.equal(calls(), thirdCalls, 'a known document is cached')
})

test('routes simple explanations through the quick prompt and low effort', async (t) => {
  let system = ''
  const llmReply = (options) => {
    system = options.system
    return '{"definition":"快速定义","intuition":"快速直觉","examples":["例子"]}'
  }
  const { call, ctx } = await setup(t, { llmReply })
  const body = await (await call('/dsh-reader-live/api/explain?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ term: 'quick-term', sentence: 's', paragraph: 'p' }),
  })).json()
  assert.equal(body.route, 'quick')
  assert.equal(body.concept.depth, 'quick')
  assert.match(system, /只需要快速理解/)
  assert.equal(ctx.lastStream.reasoningEffort, 'low')
  // 260 was too small once the model spends part of the budget before emitting
  // the JSON; the quick path now budgets like the guide's single calls.
  assert.ok(ctx.lastStream.maxTokens >= 900)
  assert.ok(ctx.lastStream.maxTokens <= 1_000)
})

test('upgrades a quick concept to a full explanation on demand', async (t) => {
  const llmReply = (options) =>
    options.system.includes('只需要快速理解')
      ? '{"definition":"快速定义","intuition":"快速直觉"}'
      : '{"definition":"完整定义","intuition":"完整直觉","context":"完整语境","examples":["完整例子"]}'
  const { call } = await setup(t, { llmReply })
  const explain = (depth) =>
    call('/dsh-reader-live/api/explain?sessionId=s1', {
      method: 'POST',
      body: JSON.stringify({ term: '升级词', sentence: 's', paragraph: 'p', depth }),
    })
  const quick = await (await explain('quick')).json()
  assert.equal(quick.route, 'quick')
  const full = await (await explain('full')).json()
  assert.equal(full.route, 'full')
  assert.equal(full.upgraded, true)
  assert.equal(full.concept.depth, 'full')
  assert.equal(full.concept.definition, '完整定义')
  assert.equal(full.concept.context, '完整语境')
})

test('a cached concept returns without a model call', async (t) => {
  const { call, calls } = await setup(t)
  const explain = () =>
    call('/dsh-reader-live/api/explain?sessionId=s1', {
      method: 'POST',
      body: JSON.stringify({ term: 'cached-term', sentence: 's', paragraph: 'p' }),
    })
  await explain()
  const before = calls()
  const second = await (await explain()).json()
  assert.equal(second.route, 'cached')
  assert.equal(calls(), before)
})

test('translates segments in one batch and caches them per document', async (t) => {
  const llmReply = (options) => {
    if (!options.system.includes('专业翻译')) return '{"definition":"D"}'
    const ids = [...options.messages[0].content[0].text.matchAll(/\[([^\]]+)\]/g)].map((match) => match[1])
    return JSON.stringify({ translations: Object.fromEntries(ids.map((id) => [id, `T:${id}`])) })
  }
  const { call, calls } = await setup(t, { llmReply })
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'doc/upsert', docKey: 'fp1', path: 'a.md' }),
  })
  const translate = (segments) =>
    call('/dsh-reader-live/api/translate?sessionId=s1', {
      method: 'POST',
      body: JSON.stringify({ docKey: 'fp1', target: 'en', segments }),
    })
  const segments = [
    { id: 'h1', text: '你好' },
    { id: 'h2', text: '世界' },
  ]
  const before = calls()
  const first = await (await translate(segments)).json()
  assert.equal(first.generated, 2)
  assert.equal(first.cached, 0)
  assert.equal(first.translations.h1, 'T:h1')
  assert.equal(calls(), before + 1, 'one batch call for both segments')
  const store = (await (await call('/dsh-reader-live/api/store?sessionId=s1')).json()).store
  const persisted = store.docs.fp1.translations.en
  assert.equal(Object.keys(persisted).length, 2)

  const second = await (await translate(segments)).json()
  assert.equal(second.generated, 0)
  assert.equal(second.cached, 2)
  assert.equal(calls(), before + 1, 'cached translation makes no model call')
})

test('a partial translation reports missing ids and persists only successes', async (t) => {
  const llmReply = (options) => {
    if (!options.system.includes('专业翻译')) return '{"definition":"D"}'
    return JSON.stringify({ translations: { h1: 'T:h1' } })
  }
  const { call } = await setup(t, { llmReply })
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'doc/upsert', docKey: 'fp1', path: 'a.md' }),
  })
  const res = await call('/dsh-reader-live/api/translate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({
      docKey: 'fp1',
      target: 'en',
      segments: [
        { id: 'h1', text: '你好' },
        { id: 'h2', text: '世界' },
      ],
    }),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.generated, 1)
  assert.equal(body.translations.h1, 'T:h1')
  assert.deepEqual(body.failed.map((item) => item.id), ['h2'])
  assert.equal(body.failed[0].code, 'missing')
  const store = (await (await call('/dsh-reader-live/api/store?sessionId=s1')).json()).store
  assert.equal(Object.keys(store.docs.fp1.translations.en).length, 1)
})

test('a selection translation carrying a docKey is cached for the next call', async (t) => {
  const llmReply = (options) => {
    if (!options.system.includes('专业翻译')) return '{"definition":"D"}'
    return JSON.stringify({ translations: { sel: '选段译文' } })
  }
  const { call } = await setup(t, { llmReply })
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'doc/upsert', docKey: 'fp-sel', path: 'a.md' }),
  })
  const translate = () =>
    call('/dsh-reader-live/api/translate?sessionId=s1', {
      method: 'POST',
      body: JSON.stringify({
        docKey: 'fp-sel',
        target: 'zh',
        segments: [{ id: 'sel', text: 'selection text' }],
      }),
    })
  const first = await (await translate()).json()
  const second = await (await translate()).json()
  assert.equal(first.translations.sel, '选段译文')
  assert.equal(first.generated, 1)
  assert.equal(second.cached, 1)
  const store = (await (await call('/dsh-reader-live/api/store?sessionId=s1')).json()).store
  assert.ok(Object.keys(store.docs['fp-sel'].translations.zh).length >= 1)
})

test('a prompt version change invalidates the cache and records metadata', async (t) => {
  const llmReply = (options) => {
    if (!options.system.includes('专业翻译')) return '{"definition":"D"}'
    return '{"translations":{"h1":"T:h1"}}'
  }
  const { call } = await setup(t, { llmReply })
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'doc/upsert', docKey: 'fp-cache', path: 'a.md' }),
  })
  const translate = (promptVersion) =>
    call('/dsh-reader-live/api/translate?sessionId=s1', {
      method: 'POST',
      body: JSON.stringify({
        docKey: 'fp-cache',
        target: 'zh',
        from: 'en',
        promptVersion,
        segments: [{ id: 'h1', text: 'hello world' }],
      }),
    })
  assert.equal((await (await translate(2)).json()).generated, 1)
  assert.equal((await (await translate(3)).json()).generated, 1, 'new prompt version misses')
  const cached = await (await translate(3)).json()
  assert.equal(cached.cached, 1)
  const store = (await (await call('/dsh-reader-live/api/store?sessionId=s1')).json()).store
  const meta = store.docs['fp-cache'].translationMeta.zh
  assert.ok(Object.values(meta).some((entry) => entry.prompt === 3))
  assert.equal(Object.keys(store.docs['fp-cache'].translations.zh).length, 2)
})

test('a legacy plain-hash translation is returned as stale', async (t) => {
  const { cwd, call } = await setup(t)
  await fs.mkdir(path.join(cwd, '.dsh-reader'), { recursive: true })
  await fs.writeFile(
    path.join(cwd, '.dsh-reader/store.json'),
    JSON.stringify({
      version: 2,
      prefs: {},
      concepts: {},
      docs: { fp1: { path: 'a.md', translations: { zh: { [blockHash('hello world')]: '旧译文' } } } },
    }),
  )
  const res = await call('/dsh-reader-live/api/translate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({
      docKey: 'fp1',
      target: 'zh',
      from: 'en',
      promptVersion: 2,
      segments: [{ id: 'h1', text: 'hello world' }],
    }),
  })
  const body = await res.json()
  assert.equal(body.generated, 0)
  assert.equal(body.translations.h1, '旧译文')
  assert.deepEqual(body.stale, ['h1'])
})

test('translation/clear removes the cache for one language but keeps overrides by default', async (t) => {
  const llmReply = () => '{"translations":{"h1":"T:h1"}}'
  const { call } = await setup(t, { llmReply })
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'doc/upsert', docKey: 'fp-clear', path: 'a.md' }),
  })
  await call('/dsh-reader-live/api/translate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ docKey: 'fp-clear', target: 'zh', from: 'en', segments: [{ id: 'h1', text: 'hello' }] }),
  })
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'translation/override', docKey: 'fp-clear', lang: 'zh', contentHash: blockHash('hello'), text: '用户改译' }),
  })
  const cleared = await (await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'translation/clear', docKey: 'fp-clear', lang: 'zh' }),
  })).json()
  assert.equal(cleared.store.docs['fp-clear'].translations?.zh, undefined)
  assert.equal(cleared.store.docs['fp-clear'].translationOverrides.zh[blockHash('hello')].text, '用户改译')
  const overridden = await (await call('/dsh-reader-live/api/translate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ docKey: 'fp-clear', target: 'zh', from: 'en', segments: [{ id: 'h1', text: 'hello' }] }),
  })).json()
  assert.equal(overridden.translations.h1, '用户改译')
  assert.equal(overridden.generated, 0)
})

test('a stored glossary term is injected into the translation prompt', async (t) => {
  let seenUser = ''
  const llmReply = (options) => {
    seenUser = options.messages[0].content[0].text
    return '{"translations":{"h1":"CAP 定理很难。"}}'
  }
  const { call } = await setup(t, { llmReply })
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({
      op: 'glossary/upsert',
      term: { term: 'CAP', translation: 'CAP 定理', scope: 'global' },
    }),
  })
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'doc/upsert', docKey: 'fp-gloss', path: 'a.md' }),
  })
  const res = await call('/dsh-reader-live/api/translate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({
      docKey: 'fp-gloss',
      target: 'zh',
      from: 'en',
      context: { title: '论文', chapter: '引言' },
      segments: [{ id: 'h1', text: 'CAP is hard.' }],
    }),
  })
  assert.equal(res.status, 200)
  assert.match(seenUser, /CAP => CAP 定理/)
  assert.match(seenUser, /chapter: 引言/)
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({
      op: 'glossary/upsert',
      term: { term: 'CAP', translation: 'CAP 定理（新版）', scope: 'global' },
    }),
  })
  const again = await (await call('/dsh-reader-live/api/translate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({
      docKey: 'fp-gloss',
      target: 'zh',
      from: 'en',
      context: { title: '论文', chapter: '引言' },
      segments: [{ id: 'h1', text: 'CAP is hard.' }],
    }),
  })).json()
  assert.equal(again.generated, 1, 'changed glossary invalidates the cache')
  assert.match(seenUser, /CAP => CAP 定理（新版）/)
})

test('the eval judge route is gated and scores 1-5', async (t) => {
  const previous = process.env.DSH_READER_EVAL
  process.env.DSH_READER_EVAL = '1'
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_READER_EVAL
    else process.env.DSH_READER_EVAL = previous
  })
  const llmReply = (options) => {
    if (options.system.includes('bilingual translation reviewer')) {
      return '{"adequacy":5,"fluency":4,"terminology":5,"structure":"pass","reason":"ok"}'
    }
    return '{"definition":"D"}'
  }
  const { call } = await setup(t, { llmReply })
  const res = await call('/dsh-reader-live/api/eval/judge?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({
      items: [{ id: 'x', source: 'CAP is hard.', reference: 'CAP 定理很难。', candidate: 'CAP 很难。', target: 'zh' }],
    }),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.scores.length, 1)
  assert.equal(body.scores[0].adequacy, 5)
  assert.equal(body.scores[0].structure, 'pass')
})

test('the eval judge route is hidden unless DSH_READER_EVAL=1', async (t) => {
  const previous = process.env.DSH_READER_EVAL
  delete process.env.DSH_READER_EVAL
  t.after(() => {
    if (previous !== undefined) process.env.DSH_READER_EVAL = previous
  })
  const { call } = await setup(t)
  const res = await call('/dsh-reader-live/api/eval/judge?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ items: [{ id: 'x', source: 'a', candidate: 'b' }] }),
  })
  assert.equal(res.status, 404)
})

test('rejects a translation request with an unknown target', async (t) => {
  const { call } = await setup(t)
  const res = await call('/dsh-reader-live/api/translate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ target: 'xx', segments: [{ id: 'a', text: 'hi' }] }),
  })
  assert.equal(res.status, 400)
})

test('rejects a translation request with an unknown source', async (t) => {
  const { call } = await setup(t)
  const res = await call('/dsh-reader-live/api/translate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ from: 'xx', target: 'zh', segments: [{ id: 'a', text: 'hi' }] }),
  })
  assert.equal(res.status, 400)
})

test('prefs/set stores every target language and auto as the source', async (t) => {
  const { call } = await setup(t)
  for (const translateTo of TRANSLATE_LANGUAGES) {
    const res = await call('/dsh-reader-live/api/mutate?sessionId=s1', {
      method: 'POST',
      body: JSON.stringify({ op: 'prefs/set', prefs: { translateTo } }),
    })
    assert.equal(res.status, 200, translateTo)
    const store = (await (await call('/dsh-reader-live/api/store?sessionId=s1')).json()).store
    assert.equal(store.prefs.translateTo, translateTo)
  }
  const res = await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'prefs/set', prefs: { translateFrom: 'auto' } }),
  })
  assert.equal(res.status, 200)
  const store = (await (await call('/dsh-reader-live/api/store?sessionId=s1')).json()).store
  assert.equal(store.prefs.translateFrom, 'auto')
  assert.equal(store.prefs.translateTo, TRANSLATE_LANGUAGES.at(-1))
})

test('prefs/set marks a chosen source language as explicit', async (t) => {
  const { call } = await setup(t)
  const res = await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'prefs/set', prefs: { translateFrom: 'fr' } }),
  })
  assert.equal(res.status, 200)
  const store = (await (await call('/dsh-reader-live/api/store?sessionId=s1')).json()).store
  assert.equal(store.prefs.translateFrom, 'fr')
  assert.equal(store.prefs.translateFromExplicit, true)
})

test('prefs/set rejects a language outside the shared table', async (t) => {
  const { call } = await setup(t)
  const bad = [
    { translateTo: 'xx' },
    { translateFrom: 'xx' },
    { translateFrom: 'zh-CN' },
  ]
  for (const prefs of bad) {
    const res = await call('/dsh-reader-live/api/mutate?sessionId=s1', {
      method: 'POST',
      body: JSON.stringify({ op: 'prefs/set', prefs }),
    })
    assert.equal(res.status, 400, JSON.stringify(prefs))
  }
})

test('a translation already in the target language is skipped without a call', async (t) => {
  const { call, calls } = await setup(t)
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'doc/upsert', docKey: 'fp1', path: 'a.md' }),
  })
  const before = calls()
  const res = await call('/dsh-reader-live/api/translate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ docKey: 'fp1', target: 'zh', segments: [{ id: 'h1', text: '分布式系统的一致性模型要求所有副本看到同一份历史。' }] }),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.skipped, true)
  assert.equal(body.detected, 'zh')
  assert.equal(body.generated, 0)
  assert.equal(calls(), before, 'no model call for a skip')
  const store = (await (await call('/dsh-reader-live/api/store?sessionId=s1')).json()).store
  assert.equal(store.docs.fp1.translations?.zh, undefined, 'a skip stores nothing')
})

test('force translates text that already looks like the target', async (t) => {
  const llmReply = (options) => {
    if (!options.system.includes('专业翻译')) return '{"definition":"D"}'
    const ids = [...options.messages[0].content[0].text.matchAll(/\[([^\]]+)\]/g)].map((match) => match[1])
    return JSON.stringify({ translations: Object.fromEntries(ids.map((id) => [id, `T:${id}`])) })
  }
  const { call, calls } = await setup(t, { llmReply })
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'doc/upsert', docKey: 'fp1', path: 'a.md' }),
  })
  const before = calls()
  const res = await call('/dsh-reader-live/api/translate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({
      docKey: 'fp1',
      target: 'zh',
      force: true,
      segments: [{ id: 'h1', text: '分布式系统的一致性模型要求所有副本看到同一份历史。' }],
    }),
  })
  const body = await res.json()
  assert.equal(body.skipped, undefined)
  assert.equal(body.generated, 1)
  assert.equal(body.detected, 'zh')
  assert.equal(calls(), before + 1)
})

test('a legacy store from disk surfaces auto through the store route', async (t) => {
  const { cwd, call } = await setup(t)
  await fs.mkdir(path.join(cwd, '.dsh-reader'), { recursive: true })
  await fs.writeFile(
    path.join(cwd, '.dsh-reader', 'store.json'),
    JSON.stringify({ version: 2, prefs: { translateFrom: 'en', translateTo: 'de' }, concepts: {}, docs: {} }),
  )
  const store = (await (await call('/dsh-reader-live/api/store?sessionId=s1')).json()).store
  assert.equal(store.prefs.translateFrom, 'auto')
  assert.equal(store.prefs.translateFromExplicit, false)
  assert.equal(store.prefs.translateTo, 'de')
})

test('keeps at most ten sent entries', async (t) => {
  const { call } = await setup(t)
  for (let index = 0; index < 12; index += 1) {
    await call('/dsh-reader-live/api/explain?sessionId=s1', {
      method: 'POST',
      body: JSON.stringify({ term: `T${index}`, sentence: 's', paragraph: 'p' }),
    })
  }
  const store = (await (await call('/dsh-reader-live/api/store?sessionId=s1')).json()).store
  assert.equal(store.debug.lastSent.length, 10)
  assert.equal(store.debug.lastSent[9].preview, 'T11')
})

test('ask rejects an unknown concept and an empty question', async (t) => {
  const { call } = await setup(t)
  const post = (body) =>
    call('/dsh-reader-live/api/concept/ask?sessionId=s1', { method: 'POST', body: JSON.stringify(body) })
  assert.equal((await post({ conceptId: 'nope', question: 'q' })).status, 400)
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'concept/upsert', concept: { id: 'c1', term: 'T' } }),
  })
  assert.equal((await post({ conceptId: 'c1', question: '  ' })).status, 400)
})

test('exports the store as a downloadable json document', async (t) => {
  const { call } = await setup(t)
  const res = await call('/dsh-reader-live/api/export?sessionId=s1')
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-disposition'), /attachment/)
  const body = await res.json()
  assert.equal(body.version, 2)
  assert.ok(body.store)
})

test('import replaces the store and keeps a backup', async (t) => {
  const { call, cwd } = await setup(t)
  const seeded = await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'concept/upsert', concept: { id: 'old', term: '旧' } }),
  })
  assert.equal(seeded.status, 200)
  const incoming = { version: 2, prefs: {}, concepts: { fresh: { id: 'fresh', term: '新' } }, docs: {} }
  const res = await call('/dsh-reader-live/api/import?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ store: incoming }),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.ok(body.store.concepts.fresh)
  assert.ok(!body.store.concepts.old)
  const backups = await fs.readdir(path.join(cwd, '.dsh-reader', 'backups'))
  assert.ok(backups.length >= 1)
})

test('import rejects a malformed store', async (t) => {
  const { call } = await setup(t)
  const res = await call('/dsh-reader-live/api/import?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ store: { version: 1 } }),
  })
  assert.equal(res.status, 400)
})

test('a re-edited document gains one usage note instead of a second card', async (t) => {
  const llmReply = (options) =>
    options.system.includes('具体怎么用') ? '{"note":"改版后偏实现"}' : '{"definition":"D"}'
  const { call, calls } = await setup(t, { llmReply })
  const mutate = (body) =>
    call('/dsh-reader-live/api/mutate?sessionId=s1', { method: 'POST', body: JSON.stringify(body) })
  await mutate({ op: 'doc/upsert', docKey: 'fp1', path: 'a.md' })
  await mutate({ op: 'doc/upsert', docKey: 'fp3', path: 'a.md' })
  await mutate({
    op: 'concept/upsert',
    concept: { id: 'c1', term: 'T', definition: 'D', depth: 'full', docPath: 'a.md', evidence: { docKey: 'fp1' } },
  })
  const explain = (docKey, sentence) =>
    call('/dsh-reader-live/api/explain?sessionId=s1', {
      method: 'POST',
      body: JSON.stringify({ term: 'T', sentence, docTitle: '书', docKey, quote: 'T', occurrence: 0, depth: 'full' }),
    })
  const before = calls()
  const first = await (await explain('fp3', '同一本书改版后的句子')).json()
  assert.equal(first.concept.id, 'c1', 'the card stays with the file, not with the fingerprint')
  assert.equal(first.concept.docPath, 'a.md')
  assert.equal(first.concept.contexts.length, 1)
  assert.equal(first.concept.contexts[0].note, '改版后偏实现')
  assert.equal(calls(), before + 1)

  const again = calls()
  const second = await (await explain('fp3', '同一版本的另一句')).json()
  assert.equal(second.concept.contexts.length, 1, 'no duplicate note for the same book')
  assert.equal(calls(), again, 'no extra model call for a known version')
})

test('editing a card keeps the document it belongs to', async (t) => {
  const { call } = await setup(t)
  const mutate = (body) =>
    call('/dsh-reader-live/api/mutate?sessionId=s1', { method: 'POST', body: JSON.stringify(body) })
  await mutate({ op: 'doc/upsert', docKey: 'fp1', path: 'a.md' })
  const created = await (await call('/dsh-reader-live/api/explain?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ term: '固定词', sentence: 's', paragraph: 'p', docKey: 'fp1', docPath: 'a.md', quote: '固定词', occurrence: 0 }),
  })).json()
  assert.equal(created.concept.docPath, 'a.md')
  await mutate({ op: 'concept/upsert', concept: { id: created.concept.id, term: '固定词', definition: '改过的定义' } })
  const store = (await (await call('/dsh-reader-live/api/store?sessionId=s1')).json()).store
  assert.equal(store.concepts[created.concept.id].docPath, 'a.md', 'an edit cannot move the card')
  assert.equal(store.concepts[created.concept.id].definition, '改过的定义')
})

test('cards from two documents cannot be merged', async (t) => {
  const { call } = await setup(t)
  const mutate = (body) =>
    call('/dsh-reader-live/api/mutate?sessionId=s1', { method: 'POST', body: JSON.stringify(body) })
  await mutate({ op: 'concept/upsert', concept: { id: 'left', term: '甲词', docPath: 'a.md' } })
  await mutate({ op: 'concept/upsert', concept: { id: 'right', term: '乙词', docPath: 'b.md' } })
  const res = await mutate({ op: 'concept/merge', fromId: 'left', toId: 'right' })
  assert.equal(res.status, 400)
  assert.match((await res.json()).error, /different documents/)
})

test('an explanation outside any document never joins a document card', async (t) => {
  const { call } = await setup(t)
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'doc/upsert', docKey: 'fp1', path: 'a.md' }),
  })
  const explain = (body) =>
    call('/dsh-reader-live/api/explain?sessionId=s1', {
      method: 'POST',
      body: JSON.stringify({ term: '漂浮词', sentence: 's', paragraph: 'p', ...body }),
    })
  const floating = await (await explain({})).json()
  assert.equal(floating.concept.docPath, null)
  const inDoc = await (await explain({ docKey: 'fp1', docPath: 'a.md', quote: '漂浮词', occurrence: 0 })).json()
  assert.notEqual(inDoc.concept.id, floating.concept.id)
  assert.equal(inDoc.concept.docPath, 'a.md')
})

test('import joins the write queue so a concurrent mutation cannot drop it', async (t) => {
  const { call } = await setup(t)
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'doc/upsert', docKey: 'fp', path: 'a.md' }),
  })
  const incoming = { version: 2, prefs: {}, concepts: { fresh: { id: 'fresh', term: '新' } }, docs: {} }
  await Promise.all([
    call('/dsh-reader-live/api/import?sessionId=s1', { method: 'POST', body: JSON.stringify({ store: incoming }) }),
    call('/dsh-reader-live/api/mutate?sessionId=s1', {
      method: 'POST',
      body: JSON.stringify({ op: 'position/set', docKey: 'fp', position: { page: 1 } }),
    }),
  ])
  const store = (await (await call('/dsh-reader-live/api/store?sessionId=s1')).json()).store
  assert.ok(store.concepts.fresh, 'imported concept survives a concurrent write')
})

test('lists backups and restores the newest one', async (t) => {
  const { call } = await setup(t)
  const mutate = (body) =>
    call('/dsh-reader-live/api/mutate?sessionId=s1', { method: 'POST', body: JSON.stringify(body) })
  await mutate({ op: 'concept/upsert', concept: { id: 'old', term: '旧' } })
  await mutate({ op: 'concept/upsert', concept: { id: 'new', term: '新' } })
  const list = await (await call('/dsh-reader-live/api/backups?sessionId=s1')).json()
  assert.ok(list.backups.length >= 1)
  const restored = await (await call('/dsh-reader-live/api/restore?sessionId=s1', { method: 'POST', body: '{}' })).json()
  assert.ok(restored.store, 'restore returns a store')
  assert.ok(restored.name, 'restore reports the snapshot')
})

test('every mutation advances the store revision', async (t) => {
  const { call } = await setup(t)
  const mutate = (body) =>
    call('/dsh-reader-live/api/mutate?sessionId=s1', { method: 'POST', body: JSON.stringify(body) })
  const first = await (await mutate({ op: 'concept/upsert', concept: { id: 'a', term: 'A' } })).json()
  const second = await (await mutate({ op: 'concept/upsert', concept: { id: 'b', term: 'B' } })).json()
  assert.equal(second.store.revision, first.store.revision + 1)
})

test('concept/merge folds the source into the target and deletes it', async (t) => {
  const { call } = await setup(t)
  const mutate = (body) =>
    call('/dsh-reader-live/api/mutate?sessionId=s1', { method: 'POST', body: JSON.stringify(body) })
  await mutate({ op: 'doc/upsert', docKey: 'fp1', path: 'a.md' })
  await mutate({
    op: 'concept/upsert',
    concept: { id: 'src', term: 'LC', aliases: ['linear'], occurrences: [{ docKey: 'fp1', quote: 'LC', chapter: 0, occurrence: 0 }], qa: [{ q: 'q', a: 'a' }] },
  })
  await mutate({ op: 'concept/upsert', concept: { id: 'dst', term: '线性一致性', occurrences: [] } })
  const res = await mutate({ op: 'concept/merge', fromId: 'src', toId: 'dst' })
  const store = (await res.json()).store
  assert.ok(store.concepts.dst)
  assert.ok(!store.concepts.src)
  assert.ok(store.concepts.dst.aliases.includes('LC'))
  assert.equal(store.concepts.dst.occurrences.length, 1)
  assert.equal(store.concepts.dst.qa.length, 1)
})

test('doc/relink moves annotations from a stale fingerprint', async (t) => {
  const { call } = await setup(t)
  const mutate = (body) =>
    call('/dsh-reader-live/api/mutate?sessionId=s1', { method: 'POST', body: JSON.stringify(body) })
  await mutate({ op: 'doc/upsert', docKey: 'old', path: 'a.md' })
  await mutate({ op: 'doc/upsert', docKey: 'new', path: 'a.md' })
  await mutate({ op: 'annotation/add', docKey: 'old', annotation: { id: 'a1', quote: 'x' } })
  const res = await mutate({ op: 'doc/relink', fromKey: 'old', toKey: 'new' })
  const store = (await res.json()).store
  assert.equal(store.docs.new.annotations[0].id, 'a1')
  assert.equal(store.docs.old, undefined)
})

test('doc/relink merges every stale version and drops the empty shells', async (t) => {
  const { call, cwd } = await setup(t)
  const mutate = (body) =>
    call('/dsh-reader-live/api/mutate?sessionId=s1', { method: 'POST', body: JSON.stringify(body) })
  await mutate({ op: 'doc/upsert', docKey: 'v1', path: 'a.md' })
  await mutate({ op: 'doc/upsert', docKey: 'v2', path: 'a.md' })
  await mutate({ op: 'doc/upsert', docKey: 'v3', path: 'a.md' })
  await mutate({ op: 'doc/upsert', docKey: 'shell', path: 'a.md' })
  await mutate({ op: 'doc/upsert', docKey: 'elsewhere', path: 'b.md' })
  await mutate({ op: 'annotation/add', docKey: 'v1', annotation: { id: 'a1', quote: 'x', createdAt: 100 } })
  await mutate({ op: 'annotation/add', docKey: 'v2', annotation: { id: 'a2', quote: 'y', createdAt: 300 } })
  await mutate({ op: 'annotation/add', docKey: 'v2', annotation: { id: 'a3', quote: 'z', createdAt: 200 } })
  // The same id in two versions must not be duplicated in the target.
  await mutate({ op: 'annotation/add', docKey: 'v1', annotation: { id: 'a2', quote: 'dup', createdAt: 50 } })
  const res = await mutate({ op: 'doc/relink', fromKeys: ['v2', 'v1'], toKey: 'v3' })
  const store = (await res.json()).store
  assert.deepEqual(
    store.docs.v3.annotations.map((annotation) => annotation.id),
    ['a2', 'a3', 'a1'],
  )
  assert.equal(store.docs.v1, undefined)
  assert.equal(store.docs.v2, undefined)
  assert.equal(store.docs.shell, undefined, 'empty same-path shell is pruned')
  assert.ok(store.docs.elsewhere, 'entries for another path are untouched')
  assert.equal(store.revision > 0, true)

  // A later read from disk keeps the merged result.
  const onDisk = JSON.parse(await fs.readFile(path.join(cwd, '.dsh-reader/store.json'), 'utf8'))
  assert.equal(onDisk.docs.v3.annotations.length, 3)
  assert.equal(onDisk.docs.shell, undefined)
})

test('doc/relink keeps a guide that only the stale entry had', async (t) => {
  const { call, cwd } = await setup(t)
  await fs.mkdir(path.join(cwd, '.dsh-reader'), { recursive: true })
  await fs.writeFile(
    path.join(cwd, '.dsh-reader/store.json'),
    JSON.stringify({
      version: 2,
      revision: 1,
      prefs: {},
      docs: {
        old: { path: 'a.md', size: 1, mtime: 0, annotations: [{ id: 'a1', quote: 'x' }], positions: {}, guide: { parts: [] } },
        current: { path: 'a.md', size: 2, mtime: 0, annotations: [], positions: {} },
        shell: { path: 'a.md', size: 0, mtime: 0, annotations: [], positions: {} },
      },
      concepts: {},
      debug: { lastSent: [], lastError: null, errors: [] },
    }),
  )
  const mutate = (body) =>
    call('/dsh-reader-live/api/mutate?sessionId=s1', { method: 'POST', body: JSON.stringify(body) })
  const store = (await (await mutate({ op: 'doc/relink', fromKey: 'old', toKey: 'current' })).json()).store
  assert.equal(store.docs.current.annotations[0].id, 'a1')
  assert.ok(store.docs.current.guide, 'guide survives the relink')
  assert.equal(store.docs.shell, undefined, 'empty shell without a guide is pruned')
})

test('doc/relink rejects a request without a known source', async (t) => {
  const { call } = await setup(t)
  const res = await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'doc/relink', fromKeys: ['nope'], toKey: 'current' }),
  })
  assert.equal(res.status, 400)
})

test('persists the pdf spread preference', async (t) => {
  const { call } = await setup(t)
  const res = await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'prefs/set', prefs: { pdfSpread: true } }),
  })
  const body = await res.json()
  assert.equal(body.store.prefs.pdfSpread, true)
})

test('returns 400 when the session cannot be resolved', async (t) => {
  const { call } = await setup(t)
  const res = await call('/dsh-reader-live/api/list?sessionId=nope&dir=.')
  assert.equal(res.status, 400)
})

test('a stalled explanation is aborted and reported instead of spinning forever', async (t) => {
  const previous = process.env.DSH_READER_EXPLAIN_TIMEOUT_MS
  process.env.DSH_READER_EXPLAIN_TIMEOUT_MS = '60'
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_READER_EXPLAIN_TIMEOUT_MS
    else process.env.DSH_READER_EXPLAIN_TIMEOUT_MS = previous
  })
  const { call, cwd } = await setup(t, { llmStall: true })
  const res = await call('/dsh-reader-live/api/explain?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ term: '停滞词', depth: 'quick' }),
  })
  assert.equal(res.status, 504)
  const body = await res.json()
  assert.match(body.error, /did not answer within 60ms/)
  const store = await readStore(cwd)
  assert.equal(Object.keys(store.concepts).length, 0, 'nothing half-written')
  assert.equal(store.debug.lastError.route, 'explain')
  assert.equal(store.debug.lastError.status, 504)
  assert.equal(store.debug.lastError.term, '停滞词')
  assert.equal(store.debug.errors.length, 1)

  // The single-flight entry is released, so the retry fails the same fast way
  // instead of joining a promise that can never settle.
  const retry = await call('/dsh-reader-live/api/explain?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ term: '停滞词', depth: 'quick' }),
  })
  assert.equal(retry.status, 504)
  assert.equal((await readStore(cwd)).debug.errors.length, 2)
})

test('a finished explanation is still stored with the explanations last-sent trace', async (t) => {
  const { call, cwd } = await setup(t)
  const res = await call('/dsh-reader-live/api/explain?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ term: '正常词', depth: 'quick' }),
  })
  assert.equal(res.status, 200)
  const store = await readStore(cwd)
  assert.equal(store.debug.lastError, null, 'a success leaves no failure breadcrumb')
  assert.equal(store.debug.errors.length, 0)
})

test('translation stats increment and reset', async (t) => {
  const llmReply = () => '{"translations":{"h1":"译文"}}'
  const { call } = await setup(t, { llmReply })
  await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'doc/upsert', docKey: 'fp-stats', path: 'a.md' }),
  })
  await call('/dsh-reader-live/api/translate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ docKey: 'fp-stats', target: 'zh', from: 'en', segments: [{ id: 'h1', text: 'hello' }] }),
  })
  const store = (await (await call('/dsh-reader-live/api/store?sessionId=s1')).json()).store
  assert.equal(store.translationStats.requests, 1)
  assert.equal(store.translationStats.generated, 1)
  assert.equal(store.translationStats.blocks, 1)
  const reset = await (await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'translation/stats/reset' }),
  })).json()
  assert.equal(reset.store.translationStats.requests, 0)
})

test('translation/clear without docKey clears every doc but keeps overrides', async (t) => {
  const { cwd, call } = await setup(t)
  await fs.mkdir(path.join(cwd, '.dsh-reader'), { recursive: true })
  await fs.writeFile(
    path.join(cwd, '.dsh-reader/store.json'),
    JSON.stringify({
      version: 2,
      prefs: {},
      concepts: {},
      docs: {
        a: { path: 'a.md', translations: { zh: { h1: 'A' } }, translationOverrides: { zh: { h1: { text: '用户', at: 1 } } } },
        b: { path: 'b.md', translations: { en: { h2: 'B' } } },
      },
    }),
  )
  const result = await (await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({ op: 'translation/clear' }),
  })).json()
  assert.deepEqual(result.store.docs.a.translations, {})
  assert.deepEqual(result.store.docs.b.translations, {})
  assert.equal(result.store.docs.a.translationOverrides.zh.h1.text, '用户')
})

test('feedback and glossary import mutations persist normalized data', async (t) => {
  const { call } = await setup(t)
  const feedback = await (await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({
      op: 'translation/feedback',
      docKey: 'fp1',
      lang: 'zh',
      contentHash: 'h1',
      category: 'term',
      note: '术语不对',
    }),
  })).json()
  assert.equal(feedback.store.translationFeedback.length, 1)
  assert.equal(feedback.store.translationFeedback[0].category, 'term')
  const imported = await (await call('/dsh-reader-live/api/mutate?sessionId=s1', {
    method: 'POST',
    body: JSON.stringify({
      op: 'glossary/import',
      terms: [
        { term: 'CAP', translation: 'CAP 定理', scope: 'global' },
        { term: 'CAP', translation: '重复', scope: 'global' },
      ],
    }),
  })).json()
  assert.equal(imported.store.glossary.terms.length, 1)
  assert.equal(imported.store.glossary.terms[0].translation, '重复')
})
