// Pages with cross-domain iframes (microfrontends): every frame has its own tracker and origin, the
// top page records them all. Each check compares what the replay shows with what the page shows.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildReplay, buildTracker } from '../lib/build.mjs'
import { launch, captureWorkerMessages } from '../lib/browser.mjs'
import { resolveTargets } from '../lib/targets.mjs'
import { REPLAY_HTML, serve } from '../lib/server.mjs'
import { progress, saveResults, table } from '../lib/report.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const START = (opts) => `
  const { default: Tracker } = await import('/' + new URLSearchParams(location.search).get('t') + '/tracker.js')
  window.tracker = new Tracker({
    projectKey: 'k', ingestPoint: 'http://localhost:' + location.port + '/ingest', __DISABLE_SECURE_MODE: true,
    inlineCss: 0, network: { disabled: true }, nextObserver: true, ${opts}
  })`

const PARENT = `<!doctype html><body><div id="top"></div><div id="app"></div><script type="module">${START(
  `forceSingleTab: true, crossdomain: { enabled: true }`,
)}
  window.ready = true</script>`

// the heading identifies the page load and changes all the time
const CHILD = `<!doctype html><body><h1></h1><div id="app"></div><script type="module">
  const q = new URLSearchParams(location.search)
  const id = q.get('name') + '-' + Math.random().toString(36).slice(2, 7)
  let n = 0
  const tick = () => { document.querySelector('h1').textContent = id + '-' + n++ }
  tick()
  window.timer = setInterval(tick, 100)
  if (q.get('inner')) {
    const f = document.createElement('iframe')
    f.src = q.get('inner')
    document.getElementById('app').append(f)
  }
  if (!q.has('untracked')) {${START(`crossdomain: { enabled: true, parentDomain: '*' }`)}
    window.tracker.start()
  }</script>`

const WRAP = `<!doctype html><body><script>
  const f = document.createElement('iframe')
  f.src = new URLSearchParams(location.search).get('src')
  document.body.append(f)</script>`

const HEADING = /"(\w+-[a-z0-9]+-\d+)"/g

async function openPage(browser, port, t) {
  const ctx = await browser.newContext()
  await ctx.addInitScript(captureWorkerMessages)
  const page = await ctx.newPage()
  const starts = []
  page.on('request', (r) => {
    if (r.url().endsWith('/v1/web/start') && r.method() === 'POST') starts.push(r.postDataJSON())
  })
  await page.goto(`http://localhost:${port}/parent?t=${t}`)
  await page.waitForFunction(() => window.ready)
  const url = (name, params = {}) => `http://${name}.localhost:${port}/child?${new URLSearchParams({ t, name, ...params })}`
  return {
    page,
    starts,
    url,
    start: () => page.evaluate(() => window.tracker.start().then(() => {})),
    stop: () => page.evaluate(() => window.tracker.stop()),
    add: (name, { params, attrs = {}, src, shadow } = {}) =>
      page.evaluate(
        ([name, src, attrs, shadow]) => {
          const f = document.createElement('iframe')
          f.id = name
          for (const [k, v] of Object.entries(attrs)) f.setAttribute(k, v)
          f.src = src
          const host = document.createElement('div')
          document.getElementById('app').append(host)
          ;(shadow ? host.attachShadow({ mode: 'open' }) : host).append(f)
        },
        [name, src ?? url(name, params), attrs, !!shadow],
      ),
    remove: (selector) => page.evaluate((s) => document.querySelectorAll(s).forEach((f) => f.remove()), selector),
    go: (name, src) => page.evaluate(([n, s]) => (document.getElementById(n).src = s), [name, src]),
    frame: async (name) => (await page.$(`#${name}`)).contentFrame(),
    /** headings missing from the replay, and ones it shows but the page doesn't */
    async diff() {
      const frames = page.frames().filter((f) => f !== page.mainFrame())
      for (const f of frames) await f.evaluate(() => clearInterval(window.timer))
      await sleep(400)
      const want = []
      for (const f of frames) want.push(...(await f.evaluate(() => [...document.querySelectorAll('h1')].map((h) => h.textContent))))
      const tuples = await page.evaluate(() => window.__msgs)
      const replay = await ctx.newPage()
      await replay.goto(`http://localhost:${port}/replay.html`)
      const html = await replay.evaluate((t) => window.replay(t), tuples)
      const got = [...html.matchAll(HEADING)].map((m) => m[1])
      const missing = want.filter((h) => !got.includes(h))
      const extra = got.filter((h) => !want.includes(h))
      return missing.length || extra.length ? { missing, extra } : null
    },
    close: () => ctx.close(),
  }
}

const CHECKS = {
  async 'several frames, added and removed'(x) {
    await x.start()
    await x.add('keep')
    for (let i = 0; i < 8; i++) {
      await x.add(`m${i}`)
      await sleep(i % 2 ? 300 : 60)
      if (i > 1) await x.remove(`#m${i - 2}`)
    }
    await sleep(1500)
    return x.diff()
  },
  async 'navigation, also faster than the handshake'(x) {
    await x.start()
    await x.add('a')
    await x.add('b')
    await sleep(1000)
    for (let i = 0; i < 6; i++) {
      await x.go('a', x.url(i % 2 ? 'a' : 'other', { i }))
      await sleep([40, 150, 300][i % 3])
    }
    await x.go('b', x.url('b', { i: 1 }))
    await sleep(2000)
    return x.diff()
  },
  async 'children start in the session of the page'(x) {
    await x.start()
    await x.add('a')
    await sleep(1500)
    const tokens = x.starts.map((s) => s.token)
    return tokens.length === 2 && tokens[1] === 'tok' ? null : { tokens }
  },
  async 'page tracker started 32 s after the frame'(x) {
    await x.add('a')
    await sleep(32_000)
    await x.start()
    await sleep(6500)
    return x.diff()
  },
  async 'frames inside two different frames'(x) {
    await x.start()
    for (const n of ['a', 'b']) await x.add(n, { params: { inner: x.url(`${n}in`) } })
    await sleep(3500)
    return x.diff()
  },
  async 'more frames over time than there are id blocks'(x) {
    await x.start()
    await x.add('keep')
    for (let round = 0; round < 5; round++) {
      await Promise.all(Array.from({ length: 27 }, (_, i) => x.add(`r${round}x${i}`)))
      await sleep(4000)
      await x.remove('iframe:not(#keep)')
    }
    for (const n of ['a', 'b']) await x.add(n)
    await sleep(3000)
    return x.diff()
  },
  async 'page tracker restarts, also while a frame is starting'(x) {
    await x.start()
    await x.add('a')
    await sleep(1200)
    await x.add('b')
    for (const wait of [200, 120, 1500]) {
      await x.page.evaluate(() => document.getElementById('top').append(document.createElement('p')))
      await x.stop()
      await x.start()
      await sleep(wait)
    }
    await sleep(2500)
    return x.diff()
  },
  async 'a frame restarts its own tracker'(x) {
    await x.start()
    await x.add('a')
    await sleep(1200)
    const f = await x.frame('a')
    await f.evaluate(() => window.tracker.stop())
    await f.evaluate(() => window.tracker.start().then(() => {}))
    await sleep(1500)
    return x.diff()
  },
  async 'frames in a shadow root and in a same-origin iframe'(x) {
    await x.start()
    await x.add('a', { shadow: true })
    await x.add('wrap', { src: `http://localhost:${new URL(x.page.url()).port}/wrap?src=${encodeURIComponent(x.url('b'))}` })
    await sleep(2500)
    return x.diff()
  },
  async 'a same-origin iframe with its own tracker and a cross-domain frame'(x) {
    await x.start()
    const src = x.url('a', { inner: x.url('b') }).replace('//a.localhost', '//localhost')
    await x.add('a', { src })
    await sleep(8000)
    const starts = x.starts.length
    return starts === 3 ? null : { starts }
  },
  async 'frames hidden before the page tracker restarts'(x) {
    await x.start()
    await x.add('a', { shadow: true })
    await x.add('wrap', { src: `http://localhost:${new URL(x.page.url()).port}/wrap?src=${encodeURIComponent(x.url('b'))}` })
    await sleep(2000)
    await x.page.evaluate(() => {
      for (const host of document.getElementById('app').children) host.setAttribute('data-openreplay-hidden', '')
    })
    await x.stop()
    const from = await x.page.evaluate(() => window.__msgs.length)
    await x.start()
    await sleep(3000)
    const texts = await x.page.evaluate((from) => JSON.stringify(window.__msgs.slice(from)), from)
    const recorded = texts.match(HEADING)?.length ?? 0
    return recorded ? { recorded } : null
  },
  async 'a sandboxed frame without storage'(x) {
    await x.start()
    await x.add('a', { attrs: { sandbox: 'allow-scripts' } })
    await sleep(2000)
    return x.diff()
  },
  async 'a frame that moves on to an untracked page'(x) {
    await x.start()
    await x.add('a')
    await sleep(1200)
    await x.go('a', x.url('a', { untracked: 1 }))
    await sleep(6500)
    const d = await x.diff()
    return d?.extra.length ? d : null
  },
  async 'a click counts once, where it was made'(x) {
    await x.start()
    await x.page.evaluate(() => (document.getElementById('top').style.height = '1500px'))
    await x.add('a', { attrs: { style: 'width:400px;height:300px;border:0' } })
    await sleep(1200)
    await x.page.evaluate(() => scrollTo(0, 1200))
    const box = await (await x.page.$('#a')).boundingBox()
    await x.page.mouse.click(box.x + 40, box.y + 30)
    await sleep(400)
    return x.page.evaluate(() => {
      const clicks = window.__msgs.filter((m) => m[0] === 68).map((m) => [m[5], m[6]])
      const { left, top } = document.getElementById('a').getBoundingClientRect()
      const { scrollWidth, scrollHeight } = document.documentElement
      const want = [((left + 40 + scrollX) / scrollWidth) * 1e4, ((top + 30 + scrollY) / scrollHeight) * 1e4]
      const ok = clicks.length === 1 && clicks[0].every((v, i) => Math.abs(v - want[i]) < 20)
      return ok ? null : { clicks, want }
    })
  },
}

export async function runCrossdomain(args) {
  const targets = resolveTargets(args)
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'or-crossdomain-'))
  await buildReplay(out)
  const routes = {
    '/replay.js': path.join(out, 'replay.js'),
    '/replay.html': { body: REPLAY_HTML },
    '/parent': { body: PARENT },
    '/child': { body: CHILD },
    '/wrap': { body: WRAP },
  }
  for (const t of targets) {
    routes[`/${t.id}/tracker.js`] = buildTracker(t.workspace, { force: t.id === 'w' && !args.flags['no-build'] })
  }
  const { base, close } = await serve(routes)
  const browser = await launch()
  const names = Object.keys(CHECKS).filter((n) => !args.rest.length || args.rest.some((f) => n.includes(f)))
  const queue = names.flatMap((name) => targets.map((t) => ({ name, t })))
  const results = Object.fromEntries(names.map((n) => [n, {}]))
  const tick = progress(queue.length)
  const worker = async () => {
    for (let job; (job = queue.shift()); ) {
      const { name, t } = job
      const x = await openPage(browser, new URL(base).port, t.id)
      results[name][t.label] = await CHECKS[name](x).catch((e) => ({ error: String(e).slice(0, 300) }))
      await x.close()
      tick(`${name} ${t.label}`, results[name][t.label] ? 'FAIL' : 'OK')
    }
  }
  try {
    await Promise.all(Array.from({ length: 4 }, worker))
  } finally {
    await browser.close()
    await close()
    fs.rmSync(out, { recursive: true, force: true })
  }
  table(
    ['check', ...targets.map((t) => t.label)],
    names.map((n) => [n, ...targets.map((t) => (results[n][t.label] ? 'FAIL' : 'OK'))]),
  )
  const failed = names.filter((n) => results[n].work)
  for (const n of failed) console.log(`\n${n}\n  ${JSON.stringify(results[n].work)}`)
  saveResults('crossdomain', results)
  return args.flags.strict && failed.length ? 1 : 0
}
