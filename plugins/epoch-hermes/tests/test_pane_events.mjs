// Exercise the shipped ESM without installing React or the Desktop SDK.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { request } from 'node:http'
import test from 'node:test'
import vm from 'node:vm'

const tick = async () => { await Promise.resolve(); await Promise.resolve() }

async function harness({ badges = true, events = true, clipboard = true } = {}) {
  const handlers = new Map(), disposal = [], requests = [], navigated = [], saved = new Map(), contributions = new Map(), timers = new Map(), styles = [], copied = []
  const states = [], effects = [], pendingEffects = []
  let cursor = 0, tree, page
  const hook = init => {
    const i = cursor++
    if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
    return [states[i], value => { states[i] = typeof value === 'function' ? value(states[i]) : value }]
  }
  const effect = (fn, deps) => {
    const i = cursor++
    if (!effects[i] || deps.some((v, j) => v !== effects[i].deps[j])) {
      pendingEffects.push(() => {
        effects[i]?.drop?.()
        effects[i] = { deps, drop: fn() }
      })
    }
  }
  const react = { useState: hook, useRef: v => hook(() => ({ current: v }))[0],
    useMemo: fn => { cursor++; return fn() }, useEffect: effect, useLayoutEffect: effect }
  const jsx = (type, props) => ({ type, props })
  const host = { navigate: path => navigated.push(path) }
  if (events) host.onEvent = (name, cb) => { handlers.set(name, cb); return () => handlers.delete(name) }
  const sdk = { host, ROUTES_AREA: 'routes', SIDEBAR_NAV_AREA: 'nav',
    KANBAN_CARD_AREAS: badges ? { badges: 'badges' } : undefined }
  const ctx = {
    onDispose: fn => disposal.push(fn),
    registerMany: entries => { page = entries.find(e => e.id === 'page').render },
    register: entry => {
      contributions.set(entry.id, entry)
      return () => { if (contributions.get(entry.id) === entry) contributions.delete(entry.id) }
    }, setInterval: () => {},
    storage: { get: (key, fallback) => saved.get(key) ?? fallback, set: (key, value) => saved.set(key, value) },
    rest: path => new Promise((resolve, reject) => requests.push({ path, resolve, reject })),
  }
  let timerId = 0
  const document = { createElement: tag => { const el = { dataset: {}, textContent: '', setAttribute() {}, select() {}, remove() {} }
    if (tag === 'style') styles.push(el) // the page's one <style>, for the tests that read its CSS
    return el },
    head: { appendChild() {} }, hidden: false, body: { appendChild() {} } }
  // A Clipboard API that records what was written, or an older webview with only execCommand.
  const navigator = clipboard === 'legacy'
    ? { userAgent: 'test' }
    : { userAgent: 'test', clipboard: { writeText: async text => { copied.push(text) } } }
  if (clipboard === 'legacy') document.execCommand = () => { copied.push('legacy'); return true }
  const context = vm.createContext({ setTimeout: fn => { const id = ++timerId; timers.set(id, fn); return id },
    clearTimeout: id => timers.delete(id), document, navigator, hidden: false })
  const mod = new vm.SourceTextModule(await readFile(new URL('../desktop/plugin.js', import.meta.url), 'utf8'), { context })
  const modules = { '@hermes/plugin-sdk': sdk, react, 'react/jsx-runtime': { jsx, jsxs: jsx } }
  await mod.link(name => {
    const exports = modules[name]
    return new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [key, value] of Object.entries(exports)) this.setExport(key, value)
    }, { context })
  })
  await mod.evaluate()
  mod.namespace.default.register(ctx)
  const walk = node => !node || typeof node !== 'object' ? []
    : [node, ...[node.props?.children].flat(Infinity).flatMap(child => walk(child))]
  const render = () => {
    cursor = 0
    children.clear()
    const el = page()
    tree = el.type(el.props)
    for (const run of pendingEffects.splice(0)) run()
    return tree
  }
  const emit = (name, payload) => handlers.get(`plugin.epoch.${name}`)?.({ payload })
  // Run one component of the last rendered page (its hooks live after the page's own), once per
  // render: a second run would get fresh hook slots and read stale state.
  const children = new Map()
  const child = name => {
    if (children.has(name)) return children.get(name)
    const node = walk(tree).find(n => n.type?.name === name)
    const out = node ? node.type(node.props) : null
    const flat = out && (Array.isArray(out) ? out : [out]).flatMap(walk)
    children.set(name, flat)
    return flat
  }
  const text = nodes => nodes.filter(n => typeof n.props?.children === 'string').map(n => n.props.children)
  return { ctx, requests, navigated, emit, render, saved, handlers, contributions, styles, child, text, walk, nodes: () => walk(tree),
    copied, pure: mod.namespace.pure,
    flushTimers: () => { const pending = [...timers.values()]; timers.clear(); pending.forEach(fn => fn()) },
    unmount: () => { for (const e of effects) e?.drop?.() },
    remount: () => { states.length = 0; effects.length = 0; pendingEffects.length = 0; render() },
    dispose: () => { for (const fn of disposal) fn() } }
}

const FORECAST = { ok: true, title: 'Ship CSV export', hint: { optimistic: 8, most_likely: 16, pessimistic: 40 },
  percentiles_days: { p10: 1.6, p50: 2.1, p80: 2.9, p90: 3.4, p95: 3.9 }, iterations: 5000, seed: 42,
  distribution: { edges: [1.2, 1.6, 2, 2.4, 2.8, 3.2, 3.6, 4], counts: [60, 420, 1100, 1250, 900, 520, 250] } }

test('show opens the route before mount, replays view/card, and cleans up on unload', async () => {
  const h = await harness({ badges: false })
  h.emit('view.set', { view: 'dots', item_id: 't_b' })
  assert.deepEqual(h.navigated, ['/epoch'])
  h.render()
  h.requests.find(r => r.path === '/tasks').resolve({ tasks: [
    { board: 'default', id: 't_a', title: 'A', hint: {} },
    { board: 'default', id: 't_b', title: 'B', hint: {} },
  ] })
  await tick(); h.render()
  assert.equal(h.saved.get('chart').view, 'dots')
  assert.equal(h.nodes().find(n => n.type === 'select').props.value, 'default\u0000t_b')
  assert.ok(h.requests.some(r => r.path.includes('task_id=t_b')))
  h.unmount()
  const count = h.requests.length
  h.emit('data.updated', {})
  assert.equal(h.requests.length, count)
  h.dispose()
  assert.equal(h.handlers.size, 0)
})

test('live refresh beats old tasks, history, forecast and badge requests', async () => {
  const h = await harness()
  h.render()
  const firstTasks = h.requests.find(r => r.path === '/tasks')
  const firstHistory = h.requests.find(r => r.path === '/history')
  const firstBadges = h.requests.find(r => r.path === '/badges')
  firstTasks.resolve({ tasks: [{ board: 'default', id: 't_a', title: 'A', hint: {} }] })
  await tick(); h.render()
  const oldForecast = h.requests.find(r => r.path.startsWith('/forecast'))
  h.emit('view.set', { view: 'cdf', item_id: 't_b' })
  h.render()
  const freshTasks = h.requests.filter(r => r.path === '/tasks').at(-1)
  freshTasks.resolve({ tasks: [{ board: 'default', id: 't_b', title: 'B', hint: {} }] })
  await tick(); h.render()
  const freshForecast = h.requests.filter(r => r.path.startsWith('/forecast')).at(-1)
  freshForecast.resolve({ ok: true, percentiles_days: { p50: 1, p90: 2 }, iterations: 5000 })
  h.requests.filter(r => r.path === '/history').at(-1).resolve({ items: [{ name: 'fresh history' }] })
  h.requests.filter(r => r.path === '/badges').at(-1).resolve({ tasks: { t_b: { p50_hours: 8, p90_hours: 16 } } })
  await tick()
  oldForecast.resolve({ ok: false, error: 'stale forecast' })
  firstHistory.resolve({ items: [{ name: 'stale history' }] })
  firstBadges.resolve({ tasks: { t_b: { p50_hours: 800, p90_hours: 1600 } } })
  await tick(); h.render()
  assert.ok(h.nodes().some(n => n.props?.className === 'ep-lead'))
  assert.ok(!h.nodes().some(n => n.props?.children === 'stale forecast'))
  assert.equal(h.nodes().find(n => n.type?.name === 'History').props.items[0].name, 'fresh history')
  assert.equal(h.contributions.get('estimate').data.decorate({ id: 't_b' }).label, 'P50 1.0d · P90 2.0d')
  assert.equal(h.saved.get('chart').view, 'cdf')
  assert.equal(h.nodes().find(n => n.type === 'select').props.value, 'default\u0000t_b')

  h.emit('data.updated', {})
  h.render()
  h.flushTimers()
  const staleTasks = h.requests.filter(r => r.path === '/tasks').at(-1)
  h.emit('data.updated', {})
  h.render()
  h.flushTimers()
  const newerTasks = h.requests.filter(r => r.path === '/tasks').at(-1)
  newerTasks.resolve({ tasks: [{ board: 'default', id: 't_b', title: 'new', hint: {} }] })
  staleTasks.resolve({ tasks: [{ board: 'default', id: 't_a', title: 'stale', hint: {} }] })
  await tick(); h.render()
  assert.equal(h.nodes().find(n => n.type === 'option' && n.props.value === 'default\u0000t_b').props.children, 'new')
  h.unmount(); h.dispose()
})

test('Kanban badges use the current chart unit after settings change', async () => {
  const h = await harness()
  h.render()
  const initial = h.requests.find(r => r.path === '/badges')
  initial.resolve({ tasks: { t_b: { p50_hours: 8, p90_hours: 16 } } })
  await tick()
  const decorate = () => h.contributions.get('estimate').data.decorate({ id: 't_b' })
  assert.equal(decorate().label, 'P50 1.0d · P90 2.0d')

  h.saved.set('chart', { unit: 'hours' })
  assert.equal(decorate().label, 'P50 8.0h · P90 16.0h')

  h.emit('data.updated', {})
  h.flushTimers()
  h.requests.filter(r => r.path === '/badges').at(-1).resolve({
    tasks: { t_b: { p50_hours: 8, p90_hours: 16 } },
  })
  await tick()
  assert.equal(decorate().label, 'P50 8.0h · P90 16.0h')
  h.unmount(); h.dispose()
})

test('Refresh refetches the selected card forecast after its hint changes', async () => {
  const h = await harness({ badges: false })
  h.render()
  h.requests.find(r => r.path === '/tasks').resolve({ tasks: [
    { board: 'default', id: 't_a', title: 'A', hint: { optimistic: 1, most_likely: 2, pessimistic: 3 } },
  ] })
  await tick(); h.render()
  h.requests.find(r => r.path.startsWith('/forecast')).resolve({ ok: true, hint: { most_likely: 2 }, percentiles_days: { p50: 0.25 }, iterations: 5000 })
  await tick(); h.render()

  h.nodes().find(n => n.type === 'button' && n.props.children === 'Refresh').props.onClick()
  h.render()
  const refreshTasks = h.requests.filter(r => r.path === '/tasks').at(-1)
  refreshTasks.resolve({ tasks: [
    { board: 'default', id: 't_a', title: 'A', hint: { optimistic: 40, most_likely: 80, pessimistic: 100 } },
  ] })
  await tick(); h.render()

  const forecasts = h.requests.filter(r => r.path.startsWith('/forecast'))
  assert.equal(forecasts.length, 3)
  forecasts.at(-1).resolve({ ok: true, hint: { optimistic: 40, most_likely: 80, pessimistic: 100 }, percentiles_days: { p50: 10 }, iterations: 5000 })
  await tick(); h.render()
  assert.ok(h.nodes().some(n => n.props?.className === 'ep-lead'))
  assert.ok(h.nodes().some(n => typeof n.props?.children === 'string' && n.props.children.includes('40/80/100h')))
  h.unmount(); h.dispose()
})

test('malformed events cannot navigate or refresh', async () => {
  const h = await harness()
  h.render()
  const count = h.requests.length
  for (const payload of [null, [], {}, { view: 'other' }, { view: 'bars', item_id: 'x'.repeat(81) },
    { view: 'bars', item_id: '/home/private' }, { view: 'bars', item_id: 't_a\n' },
    { view: 'dots', text: 'private' }]) h.emit('view.set', payload)
  h.emit('data.updated', { text: 'private' })
  assert.deepEqual(h.navigated, [])
  assert.equal(h.requests.length, count)
  h.unmount(); h.dispose()
})

test('older Desktop without events still renders', async () => {
  const h = await harness({ events: false })
  h.render()
  assert.ok(h.requests.some(r => r.path === '/tasks'))
  h.unmount(); h.dispose()
})

test('missing and ambiguous card ids do not silently focus another card', async () => {
  const h = await harness()
  h.emit('view.set', { view: 'bars', item_id: 'missing' })
  h.render()
  h.requests.find(r => r.path === '/tasks').resolve({ tasks: [{ board: 'default', id: 't_a', title: 'A', hint: {} }] })
  await tick(); h.render()
  assert.ok(h.nodes().some(n => n.props?.children === 'Requested card is not open or was not found.'))
  const selector = h.nodes().find(n => n.type === 'select')
  assert.ok(h.nodes().some(n => n.type === 'option' && n.props.value === ''))
  selector.props.onChange({ target: { value: '' } })
  h.render()
  assert.ok(!h.nodes().some(n => n.props?.children === 'Requested card is not open or was not found.'))

  const forecastCount = h.requests.filter(r => r.path.startsWith('/forecast')).length
  h.emit('view.set', { view: 'bars', item_id: 't_a' })
  h.requests.filter(r => r.path === '/tasks').at(-1).resolve({ tasks: [
    { board: 'alpha', id: 't_a', title: 'A', hint: {} }, { board: 'beta', id: 't_a', title: 'B', hint: {} },
  ] })
  await tick(); h.render()
  assert.ok(h.nodes().some(n => n.props?.children === 'Card id matches multiple boards; choose a card.'))
  assert.equal(h.requests.filter(r => r.path.startsWith('/forecast')).length, forecastCount)
  h.nodes().find(n => n.type === 'select').props.onChange({ target: { value: 'beta\u0000t_a' } })
  h.render()
  assert.ok(h.requests.some(r => r.path.includes('board=beta&task_id=t_a')))
  h.unmount(); h.dispose()
})

test('bursts of data.updated events debounce task and history reloads', async () => {
  const h = await harness({ badges: false })
  h.render()
  const initial = h.requests.length
  h.emit('data.updated', {})
  h.emit('data.updated', {})
  h.emit('data.updated', {})
  assert.equal(h.requests.length, initial)
  h.flushTimers()
  assert.equal(h.requests.length, initial + 2)
  h.unmount(); h.dispose()
})

test('an unresolved show request can be cleared when no cards are open', async () => {
  const h = await harness({ badges: false })
  h.emit('view.set', { view: 'bars', item_id: 'missing' })
  h.render()
  h.requests.find(r => r.path === '/tasks').resolve({ tasks: [] })
  await tick(); h.render()
  assert.ok(h.nodes().some(n => n.props?.children === 'Requested card is not open or was not found.'))
  const selector = h.nodes().find(n => n.type === 'select')
  assert.equal(selector.props.disabled, false)
  selector.props.onChange({ target: { value: '' } })
  h.render()
  assert.ok(h.nodes().some(n => n.props?.children === 'No open Kanban cards.'))
  h.unmount(); h.dispose()
})

test('a handled show request does not override later manual choices on remount', async () => {
  const h = await harness({ badges: false })
  const tasks = [{ board: 'default', id: 't_a', title: 'A', hint: {} },
    { board: 'default', id: 't_b', title: 'B', hint: {} }]
  h.emit('view.set', { view: 'dots', item_id: 't_b' })
  h.render()
  h.requests.find(r => r.path === '/tasks').resolve({ tasks })
  await tick(); h.render()
  h.requests.filter(r => r.path.startsWith('/forecast')).at(-1).resolve(FORECAST)
  await tick(); h.render()
  h.nodes().find(n => n.type === 'select').props.onChange({ target: { value: 'default\u0000t_a' } })
  await tick(); h.render()
  h.requests.filter(r => r.path.startsWith('/forecast')).at(-1).resolve(FORECAST)
  await tick(); h.render()
  h.nodes().find(n => n.type?.name === 'Chart').props.s.set({ view: 'bars' }) // a later manual choice
  h.unmount(); h.remount()
  h.requests.filter(r => r.path === '/tasks').at(-1).resolve({ tasks })
  await tick(); h.render()
  assert.equal(h.saved.get('chart').view, 'bars')
  assert.equal(h.nodes().find(n => n.type === 'select').props.value, 'default\u0000t_a')
  h.unmount(); h.dispose()
})

// ---------------------------------------------------------------- issue 331: the page around the forecast

const CARD = { board: 'default', id: 't_a', title: 'Ship CSV export', hint: {} }

async function loaded(h, { forecast = FORECAST, history = [], calibration } = {}) {
  h.render()
  h.requests.find(r => r.path === '/tasks').resolve({ tasks: [CARD], iterations: 5000 })
  h.requests.find(r => r.path === '/history').resolve(calibration ? { items: history, calibration_summary: calibration } : { items: history })
  await tick(); h.render()
  h.requests.filter(r => r.path.startsWith('/forecast')).at(-1).resolve(forecast)
  await tick(); h.render()
}

// Refresh, then answer the new round of requests (the forecast for the one selected card).
async function reload(h, { forecast = FORECAST, history = [], calibration } = {}) {
  h.nodes().find(n => n.type === 'button' && n.props.children === 'Refresh').props.onClick()
  h.render()
  h.requests.filter(r => r.path === '/tasks').at(-1).resolve({ tasks: [CARD], iterations: 5000 })
  h.requests.filter(r => r.path === '/history').at(-1).resolve(calibration ? { items: history, calibration_summary: calibration } : { items: history })
  await tick(); h.render()
  h.requests.filter(r => r.path.startsWith('/forecast')).at(-1).resolve(forecast)
  await tick(); h.render()
}

// Every text a node and its descendants render, in document order.
const textOf = (h, node) => {
  const out = []
  const visit = c => {
    if (typeof c === 'string' || typeof c === 'number') out.push(String(c))
    else if (Array.isArray(c)) c.forEach(visit)
    else if (c && typeof c === 'object' && c.props) visit(c.props.children)
  }
  visit(node)
  return out.join('')
}

test('the header carries the Epoch mark, wordmark and descriptor beside the card picker', async () => {
  const h = await harness({ badges: false })
  h.render()
  const of = c => h.nodes().find(n => n.props?.className === c)
  assert.equal(of('ep-word').props.children, 'Epoch')
  assert.equal(of('ep-desc').props.children, 'How long a Kanban card could take')
  assert.ok(h.nodes().some(n => n.type === 'header' && n.props.className === 'ep-head'))
  assert.ok(h.nodes().some(n => n.type?.name === 'Mark'))
  assert.equal(h.nodes().find(n => n.type === 'select').props['aria-label'], 'Kanban card')
  h.unmount(); h.dispose()
})

const ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=='
const iconRequests = h => h.requests.filter(r => r.path === '/icon.json')
// Render the page, run the header mark (its effect asks for the icon), and let that effect run.
async function askingForTheIcon(h) {
  h.render()
  h.child('Mark')
  h.render()
  return iconRequests(h)
}

test('the brand mark is the real icon.png, asked for once a session as a data URL, never a drawn hourglass', async () => {
  const h = await harness({ badges: false })
  const source = await readFile(new URL('../desktop/plugin.js', import.meta.url), 'utf8')
  assert.ok(!source.includes('M6 3h12M6 21h12'), 'the drawn hourglass is gone')
  h.render()
  // While it loads, the slot keeps its size and draws nothing.
  const slot = h.child('Mark')
  assert.deepEqual(slot.map(n => n.type), ['span'])
  assert.equal(slot[0].props.className, 'ep-mark')
  assert.equal(slot[0].props['aria-hidden'], true)
  h.render()
  const ask = iconRequests(h)
  assert.equal(ask.length, 1)
  assert.deepEqual(h.requests.filter(r => r.path.startsWith('/icon')).map(r => r.path), ['/icon.json'])
  ask[0].resolve({ src: ICON, media_type: 'image/png' })
  await tick(); await tick(); h.render()
  const mark = h.child('Mark')
  const img = mark.find(n => n.type === 'img')
  assert.ok(img, 'the mark is an image')
  assert.equal(img.props.src, ICON)
  assert.equal(img.props.alt, '') // the wordmark beside it names the plugin
  assert.equal(img.props.className, 'ep-mark')
  assert.ok(!mark.some(n => n.type === 'svg'))
  // Its size is the stylesheet's, by context: 28px in the header, 48px in an empty panel.
  const css = h.styles[0].textContent
  assert.match(css, /\.ep-mark\{[^}]*object-fit:cover/)
  assert.match(css, /\.ep-brand \.ep-mark\{width:28px;height:28px;border-radius:6px\}/)
  assert.match(css, /\.ep-empty \.ep-mark\{width:48px;height:48px;border-radius:10px/)
  // A remount shows it at once and asks for nothing.
  h.remount()
  assert.equal(h.child('Mark').find(n => n.type === 'img')?.props.src, ICON)
  assert.equal(iconRequests(h).length, 1)
  h.unmount(); h.dispose()
})

test('the empty panel and the header share one request for the mark', async () => {
  const h = await harness({ badges: false })
  h.render()
  h.requests.find(r => r.path === '/tasks').resolve({ tasks: [] })
  h.requests.find(r => r.path === '/history').resolve({ items: [] })
  await tick(); await tick(); h.render()
  const marks = () => h.nodes().filter(n => n.type?.name === 'Mark')
  assert.equal(marks().length, 2) // the header's and the empty panel's
  // The harness runs a child on request: the first through child(), the second by hand after it,
  // so each keeps its own hook slots.
  const runBoth = () => { const first = h.child('Mark'); return [first, h.walk(marks()[1].type(marks()[1].props))] }
  assert.deepEqual(runBoth().map(m => m.map(n => n.type)), [['span'], ['span']])
  h.render()
  assert.equal(iconRequests(h).length, 1)
  iconRequests(h)[0].resolve({ src: ICON, media_type: 'image/png' })
  await tick(); await tick(); h.render()
  assert.deepEqual(runBoth().map(m => m.find(n => n.type === 'img')?.props.src), [ICON, ICON])
  assert.equal(iconRequests(h).length, 1)
  h.unmount(); h.dispose()
})

test('a mark that cannot be had leaves the wordmark alone, and is asked for again on the next mount', async () => {
  const h = await harness({ badges: false })
  const [ask] = await askingForTheIcon(h)
  ask.reject(new Error('404: Not Found'))
  await tick(); await tick(); h.render()
  assert.equal(h.child('Mark'), null) // nothing drawn, so no broken image
  assert.ok(h.nodes().some(n => n.props?.className === 'ep-word'))
  h.remount()
  const asks = await askingForTheIcon(h)
  assert.equal(asks.length, 2)
  // An answer that is not a PNG data URL counts as a failure too.
  asks[1].resolve({ src: 'https://example.invalid/icon.png', media_type: 'image/png' })
  await tick(); await tick(); h.render()
  assert.equal(h.child('Mark'), null)
  h.unmount(); h.dispose()
})

test('a mark whose image will not decode is dropped rather than shown broken', async () => {
  const h = await harness({ badges: false })
  const [ask] = await askingForTheIcon(h)
  ask.resolve({ src: 'data:image/png;base64,AAAA', media_type: 'image/png' })
  await tick(); await tick(); h.render()
  const img = h.child('Mark').find(n => n.type === 'img')
  assert.ok(img)
  img.props.onError()
  h.render()
  assert.equal(h.child('Mark'), null)
  h.unmount(); h.dispose()
})

test('with data the chart row takes the height that is left, so the page fills the pane', async () => {
  const h = await harness({ badges: false })
  // Four rows: the chart takes the height left under the forecast and the tiles; the two cards
  // under it are bounded, so a long list inside them scrolls instead of the page.
  assert.match(h.styles[0].textContent, /\.ep-body\{[^}]*grid-template-rows:auto auto minmax\(240px,1fr\) minmax\(150px,29%\);/)
  await loaded(h)
  const body = h.nodes().find(n => n.props?.className === 'ep-body')
  assert.equal(body.props.className, 'ep-body')
  const [hero, tiles, chart, duo] = body.props.children
  assert.equal(hero.props.className, 'ep-hero')
  assert.equal(tiles.type.name, 'Tiles')
  assert.equal(chart.type.name, 'Chart')
  assert.equal(duo.props.className, 'ep-duo')
  assert.ok(h.nodes().some(n => n.props?.className === 'ep-lead'))
  h.unmount(); h.dispose()
})

test('the spread ribbon cuts the simulated runs at P10, P50, P90 and P95', async () => {
  const h = await harness({ badges: false })
  await loaded(h)
  const ribbon = h.child('Ribbon')
  assert.equal(ribbon.filter(n => n.type === 'polygon').length, 5)
  assert.equal(ribbon.filter(n => n.type === 'line' && n.props.strokeWidth === 1.5).length, 50) // one tick per 2% of runs
  const labels = ribbon.filter(n => n.type === 'text').map(n => n.props.children)
  for (const key of ['0d', 'P10 1.6d', 'P50 2.1d', 'P90 3.4d', 'P95 3.9d']) assert.ok(labels.includes(key), key)
  assert.match(ribbon.find(n => n.type === 'svg').props['aria-label'], /4 in 10 land between P50 2\.1d and P90 3\.4d/)
  h.unmount(); h.dispose()
})

function tileNotes(h, posted, hist, overrides = {}) {
  const n = h.nodes().find(x => x.type?.name === 'Tiles')
  return h.walk(n.type({ ...n.props, posted, hist, ...overrides })).filter(x => x.type === 'em')
    .map(x => [x.props.className, x.props.children])
}

test('tiles compare the spread with the estimate posted on claim, then with recorded runs', async () => {
  const h = await harness({ badges: false })
  await loaded(h)
  // Posted on claim: P50 12h, P90 27.2h. The live P50 is 0.6d later; the live P90 is unchanged.
  const posted = { board: 'default', p50_hours: 12, p90_hours: 27.2 }
  assert.deepEqual(tileNotes(h, posted, []).slice(0, 4), [[undefined, '1 run in 10 finishes sooner'], ['up', '+0.6d since the 1.5d posted on claim'],
    [undefined, '4 runs in 5 finish by here'], [undefined, 'Same as the 3.4d posted on claim']])
  // Recorded runs answer for P90 first: 2 of 3 finished within their own P90.
  const runs = [{ p50_days: 1, p90_days: 2, actual_days: 1.5 }, { p50_days: 2, p90_days: 4, actual_days: 5 },
    { p50_days: 3, p90_days: 6, actual_days: 4 }]
  assert.ok(tileNotes(h, posted, runs)[3][1].startsWith('2 of 3 recorded runs finished within their P90'))
  assert.equal(tileNotes(h, posted, runs)[3][0], 'up')
  // No posted estimate: the reference class speaks for P50 (actual/P50 ratios 1.33, 1.5 and 2.5).
  assert.equal(tileNotes(h, null, runs)[1][1], 'Recorded runs took a median 1.5× their P50')
  h.unmount(); h.dispose()
})

test('P50 history averages the two middle ratios for an even sample', async () => {
  const h = await harness({ badges: false })
  await loaded(h)
  const runs = [0.5, 0.5, 1.5, 1.5].map(actual_days => ({ p50_days: 1, actual_days }))
  assert.equal(tileNotes(h, null, runs)[1][1], 'Recorded runs took a median 1.0× their P50')
  h.unmount(); h.dispose()
})

test('P90 history uses only runs with a finite positive P90 estimate', async () => {
  const h = await harness({ badges: false })
  await loaded(h)
  const missing = [undefined, null, NaN, Infinity].map(p90_days => ({ p50_days: 1, p90_days, actual_days: 2 }))
  assert.equal(tileNotes(h, null, missing)[3][1], '9 runs in 10 finish by here')
  const valid = [1, 2, 3].map(p90_days => ({ p90_days, actual_days: 2 }))
  assert.equal(tileNotes(h, null, [...missing, ...valid])[3][1], '2 of 3 recorded runs finished within their P90')
  h.unmount(); h.dispose()
})

test('the P90 and P50 tiles count the runs the diagnosis counts, however many rows are shown', async () => {
  const h = await harness({ badges: false })
  await loaded(h)
  // Five rows shown, every one inside its P90; the ledger holds eight runs, six with a P90, one of them late.
  const rows = [{ p50_days: 1.5, p90_days: 2.4, actual_days: 2 }, { p50_days: 2, p90_days: 3.1, actual_days: 2.7 },
    { p50_days: 1.2, p90_days: 2, actual_days: 1.6 }, { p50_days: 0.8, p90_days: 1.5, actual_days: 0.9 },
    { p50_days: 2.5, p90_days: 4, actual_days: 3.2 }]
  const ledger = { matched_count: 8, median_ratio: 1.26, p90_valid_count: 6, p90_hit_count: 5,
    correction_factor: 1.26, direction: 'tight' }
  const notes = tileNotes(h, null, rows, { calibration: ledger })
  assert.deepEqual(notes[3], [undefined, '5 of 6 recorded runs finished within their P90'])
  assert.deepEqual(notes[1], ['up', 'Recorded runs took a median 1.26× their P50'])
  const diagnosis = h.pure.calibrationLine(ledger).text
  assert.match(diagnosis, /took 1\.26× your likely estimate \(5\/6 inside P90\)/)
  // A late share of the ledger tints the tile, as the rows did.
  assert.equal(tileNotes(h, null, rows, { calibration: { ...ledger, p90_hit_count: 4 } })[3][0], 'up')
  // Below the gate the diagnosis abstains, and so do the tiles: the rows shown do not stand in for it.
  const collecting = { matched_count: 2, median_ratio: 1.4, p90_valid_count: 2, p90_hit_count: 1,
    correction_factor: 1, direction: 'collecting' }
  assert.deepEqual(tileNotes(h, null, rows, { calibration: collecting }).map(n => n[1]),
    ['1 run in 10 finishes sooner', '1 run in 2 finishes sooner', '4 runs in 5 finish by here',
      '9 runs in 10 finish by here', '19 runs in 20 finish by here'])
  // Without a diagnosis (an older backend) the rows shown still answer.
  assert.ok(tileNotes(h, null, rows)[3][1].startsWith('5 of 5 recorded runs'))
  // And the page hands the tiles the same diagnosis it prints under the chart.
  await reload(h, { history: rows, calibration: ledger })
  const tiles = h.nodes().find(n => n.type?.name === 'Tiles')
  assert.equal(tiles.props.calibration, ledger)
  assert.equal(tiles.props.hist, rows)
  assert.equal(h.nodes().find(n => n.type?.name === 'History').props.calibration, ledger)
  assert.match(textOf(h, h.child('History').find(n => n.props?.className === 'ep-calnote up')), /\(5\/6 inside P90\)/)
  h.unmount(); h.dispose()
})

test('history plots P50 and actual when P90 is missing or invalid', async () => {
  const h = await harness({ badges: false })
  await loaded(h, { history: [
    { name: 'P50 only', p50_days: 1, actual_days: 3 },
    { name: 'Invalid P90', p50_days: 1, p90_days: -2, actual_days: 3 },
    { name: 'Late run', p50_days: 1, p90_days: 2, actual_days: 3 },
  ] })
  const plots = h.child('History').filter(n => n.type === 'svg')
  assert.equal(plots.length, 3)
  for (const plot of plots.slice(0, 2)) {
    const nodes = h.walk(plot)
    assert.equal(plot.props['aria-label'], 'P50 1.0d, actual 3.0d')
    assert.equal(nodes.find(n => n.type === 'circle').props.fill, 'var(--ui-text-primary)')
    assert.equal(nodes.filter(n => n.type === 'line').length, 2)
    assert.ok(!nodes.some(n => n.type === 'rect'))
  }
  assert.equal(plots[2].props['aria-label'], 'P50 1.0d, P90 2.0d, actual 3.0d')
  assert.equal(h.walk(plots[2]).find(n => n.type === 'circle').props.fill, 'var(--ui-red)')
  h.unmount(); h.dispose()
})

test('posted comparisons agree with the displayed hours or days', async () => {
  const h = await harness({ badges: false })
  await loaded(h)
  const n = h.nodes().find(x => x.type?.name === 'Tiles')
  const Q = { ...n.props.Q, p50: 8.3 / 8, p90: 16.3 / 8 }
  const posted = { p50_hours: 8, p90_hours: 16 }
  const hours = tileNotes(h, posted, [], { Q, s: { ...n.props.s, unit: 'hours' } })
  assert.equal(hours[1][1], '+0.3h since the 8.0h posted on claim')
  assert.equal(hours[3][1], '+0.3h since the 16.0h posted on claim')
  assert.equal(tileNotes(h, posted, [], { Q })[1][1], 'Same as the 1.0d posted on claim')
  h.unmount(); h.dispose()
})

test('a capped picker announces the returned and total card counts', async () => {
  const h = await harness({ badges: false })
  h.render()
  h.requests.find(r => r.path === '/tasks').resolve({ tasks: [CARD], truncated: true, total_count: 203 })
  await tick(); h.render()
  const status = h.nodes().find(n => n.props?.className === 'ep-count')
  assert.equal(status.props.role, 'status')
  assert.equal(status.props.children, 'Showing 1 of 203 open cards · 1 shown have a hint')
  h.unmount(); h.dispose()
})

test('chart settings open from a control on the chart and never appear on the empty page', async () => {
  const h = await harness({ badges: false })
  h.render()
  h.requests.find(r => r.path === '/tasks').resolve({ tasks: [] })
  await tick(); h.render()
  assert.ok(h.nodes().some(n => n.props?.children === 'No open Kanban cards.'))
  assert.ok(!h.nodes().some(n => n.type?.name === 'Chart'))
  h.nodes().find(n => n.type === 'button' && n.props.children === 'Refresh').props.onClick()
  h.render()
  h.requests.filter(r => r.path === '/tasks').at(-1).resolve({ tasks: [CARD], iterations: 5000 })
  h.requests.filter(r => r.path === '/history').at(-1).resolve({ items: [] })
  await tick(); h.render()
  h.requests.filter(r => r.path.startsWith('/forecast')).at(-1).resolve(FORECAST)
  await tick(); h.render()
  const toggle = () => h.child('Chart').find(n => n.type === 'button' && n.props['aria-label'] === 'Chart settings')
  assert.equal(toggle().props['aria-expanded'], false)
  assert.ok(!h.child('Chart').some(n => n.type?.name === 'Settings'))
  toggle().props.onClick(); h.render()
  assert.equal(toggle().props['aria-expanded'], true)
  assert.ok(h.child('Chart').some(n => n.type?.name === 'Settings'))
  toggle().props.onClick(); h.render()
  assert.equal(toggle().props['aria-expanded'], false)
  h.unmount(); h.dispose()
})

test('the empty page makes the hint syntax the next action', async () => {
  const h = await harness({ badges: false })
  h.render()
  h.requests.find(r => r.path === '/tasks').resolve({ tasks: [] })
  await tick(); h.render()
  assert.equal(h.child('HintCard').find(n => n.type === 'code').props.children, 'epoch: 2/4/10h')
  assert.ok(h.nodes().some(n => n.type === 'button' && n.props.children === 'Check again'))
  h.unmount(); h.dispose()
})

test('a board that cannot be read shows its cause, the fix and a retry', async () => {
  const h = await harness({ badges: false })
  h.render()
  const why = 'ops: database is locked'
  h.requests.find(r => r.path === '/tasks').resolve({ tasks: [CARD], errors: [why] })
  await tick(); h.render()
  const panel = h.nodes().find(n => n.type?.name === 'ErrorPanel')
  assert.equal(panel.props.cause, why)
  assert.match(panel.props.fix, /Retry in a moment/)
  panel.props.onRetry(); h.render()
  assert.equal(h.requests.filter(r => r.path === '/tasks').length, 2)
  h.unmount(); h.dispose()
})

test('an unreachable backend shows a fix and a retry instead of a bare error line', async () => {
  const h = await harness({ badges: false })
  h.render()
  h.requests.find(r => r.path === '/tasks').reject(new Error('plugin backend not loaded'))
  await tick(); h.render()
  const panel = h.nodes().find(n => n.type?.name === 'ErrorPanel')
  assert.equal(panel.props.title, 'Could not reach the Epoch backend.')
  assert.equal(panel.props.cause, 'plugin backend not loaded')
  assert.match(panel.props.fix, /Capabilities -> Plugins/)
  panel.props.onRetry(); h.render()
  assert.equal(h.requests.filter(r => r.path === '/tasks').length, 2)
  h.unmount(); h.dispose()
})

test('a failed forecast names the cause and retries the run', async () => {
  const h = await harness({ badges: false })
  h.render()
  h.requests.find(r => r.path === '/tasks').resolve({ tasks: [CARD] })
  await tick(); h.render()
  h.requests.filter(r => r.path.startsWith('/forecast')).at(-1).resolve({ ok: false, hint: {}, error: 'exited 2: kaboom' })
  await tick(); h.render()
  const panel = h.nodes().find(n => n.type?.name === 'ErrorPanel')
  assert.equal(panel.props.title, 'Epoch could not run the forecast.')
  assert.equal(panel.props.cause, 'exited 2: kaboom')
  assert.match(panel.props.fix, /epoch_command/)
  panel.props.onRetry(); h.render()
  assert.equal(h.requests.filter(r => r.path.startsWith('/forecast')).length, 2)
  h.unmount(); h.dispose()
})

test('a forecast read error gives Kanban retry guidance', async () => {
  const h = await harness({ badges: false })
  const cause = 'default / t_a: database is locked'
  await loaded(h, { forecast: { ok: false, errors: [cause] } })
  const panel = h.nodes().find(n => n.type?.name === 'ErrorPanel')
  assert.equal(panel.props.title, 'Could not read the Kanban card.')
  assert.equal(panel.props.cause, cause)
  assert.match(panel.props.fix, /Retry in a moment/)
  panel.props.onRetry(); h.render()
  assert.equal(h.requests.filter(r => r.path.startsWith('/forecast')).length, 2)
  h.unmount(); h.dispose()
})

test('loading placeholders match the loaded layout and say what is running', async () => {
  const h = await harness({ badges: false })
  h.render()
  h.requests.find(r => r.path === '/tasks').resolve({ tasks: [CARD], iterations: 5000 })
  h.requests.find(r => r.path === '/history').resolve({ items: [] })
  await tick(); h.render()
  const sk = h.child('Skeleton')
  const of = c => sk.filter(n => n.props?.className === c)
  for (const c of ['ep-hero', 'ep-lead', 'ep-q', 'ep-duo']) assert.equal(of(c).length, 1, c)
  assert.equal(of('ep-card').length, 3) // the chart and the two cards under it
  assert.equal(of('ep-q')[0].props.children.length, 5)
  assert.ok(h.text(sk).includes('Running 5,000 simulations…'))
  h.unmount(); h.dispose()
})

test('both typefaces ship inside the page and land on headline, numbers, units and axes', async () => {
  const h = await harness({ badges: false })
  const css = h.styles[0].textContent
  const faces = [...css.matchAll(/@font-face\{font-family:'([^']+)';font-weight:(\d+);font-display:swap;src:url\(data:font\/woff2;base64,([A-Za-z0-9+/=]+)\)/g)]
  assert.deepEqual(faces.map(m => [m[1], m[2]]), [['Epoch Display', '700'], ['Epoch Mono', '400']])
  for (const [, family, , data] of faces) // [whole match, family, weight, base64]
    assert.equal(Buffer.from(data, 'base64').subarray(0, 4).toString('latin1'), 'wOF2', family)
  assert.ok(!/https?:\/\/[^)'"]*\.(?:woff2?|ttf)/.test(css)) // nothing is fetched
  assert.match(css, /\.ep-word\{font:700 17px\/1 var\(--ep-display\)/) // the wordmark
  assert.match(css, /\.ep-lead h2 b\{font:700 23px\/1 var\(--ep-display\)/) // the headline numbers
  assert.match(css, /\.ep-q \.v\{font:700 22px\/1\.1 var\(--ep-display\)/) // the percentile numbers
  assert.match(css, /\.ep-q \.v i\{font:400 12px var\(--ep-mono\)/) // units
  assert.match(css, /\.ep-chart text\{font-family:var\(--ep-mono\)/) // axes
  assert.match(css, /\.ep-ribbon text\{font-family:var\(--ep-mono\)/)
  h.unmount(); h.dispose()
})

// ---------------------------------------------------------------- the decision engine

const TOTAL = FORECAST.distribution.counts.reduce((a, b) => a + b, 0) // 4500 runs

test('conditionalRemaining: mid-flight, in the tail and past every run, never NaN or Infinity', async () => {
  const h = await harness({ badges: false })
  const { pure } = h
  const d = { edges: [0, 1, 2], counts: [50, 50] } // a hand-checkable histogram: 0 to 2 days
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`)
  const mid = pure.conditionalRemaining(d, 4) // 0.5d: half of the first bin has burnt
  assert.equal(mid.overrun, false)
  near(mid.survival, 0.75)
  near(mid.remaining_days.p50, 0.75) // CDF(e) + 0.5 * S = 0.625 -> 1.25d, less the 0.5d already spent
  near(mid.remaining_days.p90, 1.35) // 0.25 + 0.9 * 0.75 = 0.925 -> 1.85d
  near(mid.remaining_days.p95, 1.425)
  assert.equal(mid.past_p50, false)
  assert.equal(mid.past_p90, false)
  const tail = pure.conditionalRemaining(d, 15) // 1.875d: past both P50 and P90, 6.25% of runs still going
  assert.equal(tail.overrun, false)
  near(tail.survival, 0.0625)
  near(tail.remaining_days.p50, 0.0625)
  near(tail.remaining_days.p90, 0.1125)
  assert.equal(tail.past_p50, true)
  assert.equal(tail.past_p90, true)
  const over = pure.conditionalRemaining(d, 20) // 2.5d: past every simulated run
  assert.equal(over.overrun, true)
  assert.equal(over.survival, 0)
  near(over.exceeded_p95_by, 0.6) // P95 of the histogram is 1.9d
  assert.equal(over.remaining_days, undefined)
  assert.equal(pure.conditionalRemaining(d, 16).overrun, true) // exactly at the last edge: nothing is left
  for (const r of [mid, tail, over]) for (const v of Object.values(r)) {
    if (typeof v === 'number') assert.ok(Number.isFinite(v))
  }
  assert.equal(Object.values(over).some(v => v === null || Number.isNaN(v)), false)
  // Nothing spent yet, or a nonsensical stamp: the forecast stands, as itself.
  const zero = pure.conditionalRemaining(d, 0)
  assert.deepEqual([zero.overrun, zero.elapsed_days, zero.survival, zero.remaining_days], [false, 0, 1, null])
  assert.equal(pure.conditionalRemaining(d, NaN).overrun, false)
  assert.equal(pure.conditionalRemaining(d, -5).elapsed_days, 0)
  assert.equal(pure.conditionalRemaining(d, undefined).remaining_days, null)
  h.unmount(); h.dispose()
})

test('probabilityDoneBy: 0 at the start, 1 at the end, linear inside a bin', async () => {
  const h = await harness({ badges: false })
  const { pure } = h
  const tiny = { edges: [0, 1, 2], counts: [50, 50] }
  assert.equal(pure.probabilityDoneBy(tiny, 0), 0)
  assert.equal(pure.probabilityDoneBy(tiny, -1), 0)
  assert.equal(pure.probabilityDoneBy(tiny, NaN), 0)
  assert.equal(pure.probabilityDoneBy(tiny, 0.5), 0.25)
  assert.equal(pure.probabilityDoneBy(tiny, 1), 0.5)
  assert.equal(pure.probabilityDoneBy(tiny, 1.5), 0.75)
  assert.equal(pure.probabilityDoneBy(tiny, 2), 1)
  assert.equal(pure.probabilityDoneBy(tiny, 99), 1)
  assert.equal(pure.probabilityDoneBy(tiny, Infinity), 1)
  const d = FORECAST.distribution
  // At every edge the CDF equals the runs below it, and at the chart's P50 it reads one half.
  d.edges.slice(1).forEach((edge, i) => {
    assert.equal(pure.probabilityDoneBy(d, edge), d.counts.slice(0, i + 1).reduce((a, b) => a + b, 0) / TOTAL)
  })
  assert.equal(pure.probabilityDoneBy(d, pure.quantileFromBins(d, 0.5, TOTAL)), 0.5)
  assert.ok(Math.abs(pure.probabilityDoneBy(d, 3) - 3280 / 4500) < 1e-12) // 2830 runs below 2.8d plus half of the 900 in 2.8 to 3.2
  for (let t = -1; t < 6; t += 0.05) assert.ok(pure.probabilityDoneBy(d, t) >= 0 && pure.probabilityDoneBy(d, t) <= 1)
  h.unmount(); h.dispose()
})

test('a running card shows where it is now and what is left of its forecast', async () => {
  const h = await harness({ badges: false })
  const burn = () => (h.child('BurnLine') || []).find(n => n.props?.className === 'ep-burn')
  await loaded(h, { forecast: { ...FORECAST, elapsed_hours: 12.5, started_at: 1760000000 } })
  assert.equal(burn().props['data-burn'], 'remaining')
  const cond = h.pure.conditionalRemaining(FORECAST.distribution, 12.5)
  assert.equal(cond.past_p50, false) // 12.5h is 1.6d: before the 2.1d median
  assert.equal(textOf(h, burn()),
    `NOWRunning 1.6d so far · likely ${cond.remaining_days.p50.toFixed(1)}d left · 9 in 10 finish within ${cond.remaining_days.p90.toFixed(1)}d more`)
  const chart = h.child('Chart')
  assert.equal(chart.find(n => n.props?.['data-marker'] === 'now').props.stroke, 'var(--ui-red)') // the one red line on the chart
  assert.ok(chart.filter(n => n.type === 'text').map(n => n.props.children).includes('NOW 1.6d'))
  assert.match(chart.find(n => n.type === 'svg').props['aria-label'], / NOW 1\.6d\./)
  // Once past every simulated run the same line says so, with the overrun, instead of a dead number.
  await reload(h, { forecast: { ...FORECAST, elapsed_hours: 100 } })
  assert.equal(burn().props['data-burn'], 'overrun')
  const p95 = h.pure.quantileFromBins(FORECAST.distribution, 0.95, TOTAL)
  assert.equal(textOf(h, burn()), `NOWRunning 12.5d — past all simulated runs (+${(12.5 - p95).toFixed(1)}d past P95); inspect blockers or re-estimate.`)
  assert.ok(h.child('Chart').filter(n => n.type === 'text').map(n => n.props.children).includes('NOW 12.5d+')) // pinned to the edge
  // In hours the same card reads the brief's way.
  h.nodes().find(n => n.type?.name === 'Chart').props.s.set({ unit: 'hours' }); h.render()
  assert.equal(textOf(h, burn()), `NOWRunning 100h — past all simulated runs (+${((100 - p95 * 8)).toFixed(1)}h past P95); inspect blockers or re-estimate.`)
  // A card that is not running shows no line at all.
  h.nodes().find(n => n.type?.name === 'Chart').props.s.set({ unit: 'days' })
  await reload(h)
  assert.equal(burn(), undefined)
  assert.equal(h.child('Chart').some(n => n.props?.['data-marker'] === 'now'), false)
  h.unmount(); h.dispose()
})

test('the deadline cursor is a keyboard slider, and it costs no request', async () => {
  const h = await harness({ badges: false })
  await loaded(h)
  const slider = () => h.child('Chart').find(n => n.props?.role === 'slider')
  const pill = () => h.child('Chart').find(n => typeof n.props?.className === 'string' && n.props.className.startsWith('ep-pill'))
  const readout = () => [...[].concat(pill().props.children)].map(n => [n.props.className, n.props.children])
  const chance = v => Math.round(h.pure.probabilityDoneBy(FORECAST.distribution, v) * 100)
  const before = h.requests.length
  const s0 = slider()
  assert.equal(s0.type, 'div')
  assert.equal(s0.props.tabIndex, 0)
  assert.equal(s0.props['aria-label'], 'Deadline cursor')
  assert.equal(s0.props['aria-orientation'], 'horizontal')
  assert.equal(s0.props['aria-valuemin'], 1) // the chart runs from 1 to 4 days
  assert.equal(s0.props['aria-valuemax'], 4)
  assert.equal(s0.props['aria-valuenow'], undefined) // no deadline yet
  assert.equal(pill().props.className, 'ep-pill off')
  const press = (key, shiftKey = false) => {
    let prevented = false
    slider().props.onKeyDown({ key, shiftKey, preventDefault() { prevented = true } })
    h.render()
    return prevented
  }
  // A fresh cursor starts at P50 (2.1d); an arrow steps a tenth of a day, Shift+Arrow a whole day.
  assert.equal(press('ArrowRight'), true)
  assert.equal(slider().props['aria-valuenow'], 2.2)
  assert.equal(slider().props['aria-valuetext'], `2.2 days, ${chance(2.2)}% chance done`)
  assert.deepEqual(readout(), [['ontime', `By 2.2d: ${chance(2.2)}% chance done`], ['risk', `${100 - chance(2.2)}% overrun risk`]])
  assert.equal(pill().props.role, 'status')
  press('ArrowRight')
  assert.equal(slider().props['aria-valuenow'], 2.3)
  press('ArrowRight', true)
  assert.equal(slider().props['aria-valuenow'], 3.3)
  press('ArrowLeft')
  assert.equal(slider().props['aria-valuenow'], 3.2)
  press('ArrowLeft', true)
  assert.equal(slider().props['aria-valuenow'], 2.2)
  press('End') // the last edge: every run is done
  assert.equal(slider().props['aria-valuenow'], 4)
  assert.deepEqual(readout(), [['ontime', 'By 4.0d: 100% chance done']])
  press('Home') // the first edge: none is
  assert.equal(slider().props['aria-valuenow'], 1)
  assert.deepEqual(readout(), [['ontime', 'By 1.0d: 0% chance done'], ['risk', '100% overrun risk']])
  press('Escape') // Escape clears
  assert.equal(slider().props['aria-valuenow'], undefined)
  assert.equal(pill().props.className, 'ep-pill off')
  press('End'); press('Delete') // so does Delete
  assert.equal(slider().props['aria-valuenow'], undefined)
  press('End')
  assert.equal(press('Tab'), false) // other keys pass through, unswallowed
  assert.equal(slider().props['aria-valuenow'], 4)
  h.child('Chart').find(n => n.type === 'button' && n.props['aria-label'] === 'Clear deadline cursor').props.onClick(); h.render()
  assert.equal(slider().props['aria-valuenow'], undefined) // and so does the Clear button
  assert.equal(h.child('Chart').some(n => n.props['aria-label'] === 'Clear deadline cursor'), false)
  // In hours the same keys step by whole hours (the chart is 8h to 32h), never by a whole day.
  h.nodes().find(n => n.type?.name === 'Chart').props.s.set({ unit: 'hours' }); h.render()
  press('ArrowRight')
  assert.equal(slider().props['aria-valuenow'], 18) // a fresh cursor sits at P50, 16.8h rounded to 17h, then one hour on
  assert.equal(slider().props['aria-valuetext'], `18.0 hours, ${chance(18 / 8)}% chance done`)
  press('ArrowRight', true)
  assert.equal(slider().props['aria-valuenow'], 28) // Shift steps ten hours
  h.nodes().find(n => n.type?.name === 'Chart').props.s.set({ unit: 'days' }); h.render()
  // The pointer places and drags it: a click at 3.0d, a drag to 3.5d, and release ends the drag.
  const svg = () => h.child('Chart').find(n => n.type === 'svg')
  let captured = 0
  const pointer = days => ({ clientX: 40 + ((days - 1) / 3) * (720 - 40 - 16), pointerId: 7,
    currentTarget: { getBoundingClientRect: () => ({ left: 0, width: 720 }), setPointerCapture() { captured++ } } })
  svg().props.onPointerDown(pointer(3.02)); h.render()
  assert.equal(captured, 1)
  assert.equal(slider().props['aria-valuenow'], 3)
  assert.deepEqual(readout(), [['ontime', 'By 3.0d: 73% chance done'], ['risk', '27% overrun risk']])
  svg().props.onPointerMove(pointer(3.49)); h.render()
  assert.equal(slider().props['aria-valuenow'], 3.5)
  svg().props.onPointerUp(); h.render()
  svg().props.onPointerMove(pointer(2.4)); h.render()
  assert.equal(slider().props['aria-valuenow'], 3.5) // released: moving changes nothing
  svg().props.onPointerDown({ ...pointer(4.4), currentTarget: { ...pointer(4.4).currentTarget, setPointerCapture() { throw new Error('no such pointer') } } })
  h.render()
  assert.equal(slider().props['aria-valuenow'], 4) // past the edge it pins there; capture is a nicety, not a requirement
  // The chart draws the cursor and tints the overrun side; the curve view adds the point on the curve.
  const drawn = h.child('Chart')
  const line = drawn.find(n => n.props?.['data-marker'] === 'deadline')
  assert.equal(line.props.x1, line.props.x2)
  assert.equal(line.props.stroke, 'var(--ui-text-primary)')
  assert.equal(drawn.find(n => n.props?.['data-under'] === 'overrun').props.x, line.props.x1)
  assert.match(svg().props['aria-label'], / By 4\.0d: 100% chance done, 0% overrun risk\./)
  h.nodes().find(n => n.type?.name === 'Chart').props.s.set({ view: 'cdf' }); h.render()
  assert.ok(h.child('Chart').some(n => n.props?.className === 'ep-deadline-dot'))
  assert.equal(h.requests.length, before) // all of it on the page: zero extra backend calls
  h.unmount(); h.dispose()
})

const CAL = { matched_count: 8, median_ratio: 1.26, p90_valid_count: 6, p90_hit_count: 5, correction_factor: 1.26, direction: 'tight' }
const HISTORY = [{ name: 'Webhook retries', p50_days: 1.5, p90_days: 2.4, actual_days: 2.0 }]
const TASKS = [
  { board: 'default', id: 't_ship', title: 'Ship CSV export for invoices', status: 'running', hint: { optimistic: 8, most_likely: 16, pessimistic: 40 } },
  { board: 'default', id: 't_guide', title: 'Write the onboarding guide', status: 'ready', hint: { optimistic: 4, most_likely: 6, pessimistic: 14 } },
  { board: 'default', id: 't_bare', title: 'Fix flaky webhook retry test', status: 'ready', hint: null, hint_error: null },
]
const ROLLUP = {
  ok: true, board: 'default', workers: 1, statuses: ['ready', 'running'], total_cards: 3, total_count: 3, truncated: false,
  estimated_cards: 2, unhinted_cards: 1, unhinted_list: [{ id: 't_bare', title: 'Fix flaky webhook retry test', status: 'ready' }],
  calibration_factor: 1.26, calibration_summary: CAL,
  p10: 1.4, p50: 2.9, p80: 4.1, p90: 4.8, p95: 5.6,
  histogram: { edges: [0.6, 0.9, 1.2, 1.5, 1.8, 2.1, 2.4, 2.7, 3, 3.3, 3.6, 3.9, 4.2, 4.5, 4.8, 5.1, 5.4, 5.7, 6, 6.3, 6.6],
    counts: [2, 14, 60, 190, 380, 520, 560, 480, 330, 210, 120, 60, 30, 14, 8, 4, 2, 1, 1, 0] },
  drivers: [
    { id: 't_ship', title: 'Ship CSV export for invoices', board: 'default', status: 'running', risk_share_pct: 81.2, p50: 2.5, p90: 3.9, spread: 1.4 },
    { id: 't_guide', title: 'Write the onboarding guide', board: 'default', status: 'ready', risk_share_pct: 18.8, p50: 0.7, p90: 1.1, spread: 0.4 },
  ],
  iterations: 3000, seed: 42, errors: [],
}
// Arrays born inside the page's realm: copied out, so a strict comparison is by value.
const mode = h => [...h.nodes().find(n => n.props?.['aria-label'] === 'Mode').props.children].map(b => [b.props.children, b.props['aria-pressed']])
const headline = h => textOf(h, h.nodes().find(n => n.props?.className === 'ep-lead'))
const rollups = h => h.requests.filter(r => r.path.startsWith('/rollup'))
const workers = h => h.nodes().find(n => n.type === 'select' && n.props['aria-label'] === 'Parallel workers')
const answer = (h, response) => { rollups(h).at(-1).resolve(response); return tick().then(() => h.render()) }

async function openRollup(h, response = ROLLUP) {
  h.render()
  const refresh = h.nodes().find(n => n.type === 'button' && n.props.children === 'Refresh')
  if (refresh) { refresh.props.onClick(); h.render() } // a fresh round of reads, as a person would
  h.requests.filter(r => r.path === '/tasks').at(-1).resolve({ tasks: TASKS, boards: ['default', 'ops'], errors: [], iterations: 5000 })
  h.requests.filter(r => r.path === '/history').at(-1).resolve({ items: HISTORY, calibration_summary: CAL })
  await tick(); h.render()
  h.requests.filter(r => r.path.startsWith('/forecast')).at(-1).resolve(FORECAST)
  await tick(); h.render()
  h.nodes().find(n => n.props?.['aria-label'] === 'Mode').props.children[1].props.onClick(); h.render()
  await answer(h, response)
}

test('Queue Rollup reads a board, follows the worker count, and a driver opens its card', async () => {
  const h = await harness({ badges: false })
  h.render()
  h.requests.find(r => r.path === '/tasks').resolve({ tasks: TASKS, boards: ['default', 'ops'], errors: [], iterations: 5000 })
  h.requests.find(r => r.path === '/history').resolve({ items: HISTORY, calibration_summary: CAL })
  await tick(); h.render()
  assert.equal(rollups(h).length, 0) // nothing is simulated until the mode opens
  assert.deepEqual(mode(h), [['Card', true], ['Queue Rollup', false]]) // the switch sits in the header
  h.nodes().find(n => n.props?.['aria-label'] === 'Mode').props.children[1].props.onClick(); h.render()
  assert.deepEqual(rollups(h).map(r => r.path), ['/rollup?board=default&workers=1'])
  assert.ok(h.text(h.child('Skeleton')).includes('Simulating the queue…')) // an unanswered request leaves placeholders up
  await answer(h, ROLLUP)
  assert.ok(headline(h).includes('2 hinted cards finish in 2.9 days (P50) · 4.8 days (P90) with 1 worker.'))
  assert.ok(headline(h).includes('PERT Monte Carlo over 2 hints · 3,000 runs · seed 42 · 8-hour days · 1.26× calibration from 8 recorded runs'))
  const warned = h.nodes().find(n => n.props?.className === 'ep-chip ep-chip--warn')
  assert.equal(warned.props.role, 'status')
  assert.equal(warned.props.children, '1 card has no hint · not counted')
  const body = h.nodes().find(n => n.props?.className === 'ep-body')
  assert.deepEqual([...body.props.children].map(n => n.type.name || n.props.className), ['ep-hero', 'Tiles', 'Chart', 'ep-duo']) // a card's four rows
  assert.equal(body.props.children[2].props.scope, 'queue')
  assert.equal(body.props.children[2].props.title, 'default queue')
  assert.deepEqual([...h.nodes()].filter(n => n.type === 'option' && ['default', 'ops'].includes(n.props.value)).map(n => n.props.value), ['default', 'ops'])
  assert.equal(workers(h).props.value, '1')
  assert.deepEqual([...h.nodes()].filter(n => n.type === 'option' && /^[1-8] worker/.test(n.props.children)).map(n => n.props.value), ['1', '2', '3', '4', '5', '6', '7', '8'])
  assert.equal(h.nodes().some(n => n.type === 'select' && n.props['aria-label'] === 'Kanban card'), false) // one picker at a time
  // Drivers are ranked bars, and clicking one opens that card in Card mode.
  const rows = [...h.child('Drivers')].filter(n => n.type === 'button')
  assert.deepEqual(rows.map(b => b.props.children[0].props.children), ['81%', '19%'])
  assert.deepEqual(rows.map(b => b.props.children[1].props.children), ['Ship CSV export for invoices', 'Write the onboarding guide'])
  assert.equal(rows[0].props.children[2].props.children, 'P50 2.5d · P90 3.9d')
  assert.equal(rows[0].props.children[1].props.className, 'ep-driver-title') // one line: title, then its range
  assert.equal(rows[0].props.children[3].props.className, 'ep-meter')
  assert.equal(rows[0].props.children[3].props.children.props.style.width, '81.2%') // the bar under the title is its share
  assert.equal(h.child('History').find(n => n.props?.className === 'ep-calnote up').props.children,
    'Past 8 runs took 1.26× your likely estimate (5/6 inside P90) — Queue Rollup applies a 1.26× correction')
  const askedBefore = h.requests.filter(r => r.path.startsWith('/forecast')).length
  rows[1].props.onClick(); h.render()
  assert.deepEqual(mode(h), [['Card', true], ['Queue Rollup', false]])
  assert.equal(rollups(h).length, 1) // leaving the mode asks for nothing more
  assert.equal(h.requests.filter(r => r.path.startsWith('/forecast')).at(-1).path, '/forecast?board=default&task_id=t_guide')
  assert.equal(h.requests.filter(r => r.path.startsWith('/forecast')).length, askedBefore + 1)
  assert.equal(h.nodes().find(n => n.type === 'select').props.value, 'default\u0000t_guide')
  // Back to the queue: the worker count and the board each ask again, and the headline follows.
  h.nodes().find(n => n.props?.['aria-label'] === 'Mode').props.children[1].props.onClick(); h.render()
  await answer(h, ROLLUP)
  workers(h).props.onChange({ target: { value: '4' } }); h.render()
  assert.equal(rollups(h).at(-1).path, '/rollup?board=default&workers=4')
  await answer(h, { ...ROLLUP, workers: 4, p50: 1.3, p90: 2.2 })
  assert.ok(headline(h).includes('2 hinted cards finish in 1.3 days (P50) · 2.2 days (P90) with 4 workers.'))
  assert.equal(workers(h).props.value, '4')
  // The board picker keeps its own width beside the worker count; the card picker stays wide for titles.
  const board = h.nodes().find(n => n.type === 'select' && n.props['aria-label'] === 'Board')
  assert.equal(board.props.className, 'ep-select ep-board')
  assert.match(h.styles[0].textContent, /\.ep-board\{max-width:240px\}/)
  assert.match(h.styles[0].textContent, /\.ep-select\{[^}]*max-width:440px/)
  board.props.onChange({ target: { value: 'ops' } }); h.render()
  assert.equal(rollups(h).at(-1).path, '/rollup?board=ops&workers=4')
  const saved = h.saved.get('rollup') // the choice persists
  assert.deepEqual([saved.mode, saved.board, saved.workers], ['queue', 'ops', 4])
  await answer(h, { ...ROLLUP, board: 'ops', workers: 4 })
  // The chart settings popover drops the one-card badge preview in this mode.
  h.child('Chart').find(n => n.type === 'button' && n.props['aria-label'] === 'Chart settings').props.onClick(); h.render()
  const settings = h.child('Chart').find(n => n.type?.name === 'Settings')
  const legends = h.walk(settings.type(settings.props)).filter(n => n.type === 'legend').map(n => n.props.children)
  assert.ok(legends.includes('Units') && !legends.includes('On the Kanban card'))
  // The deadline cursor answers for the queue's own histogram.
  h.child('Chart').find(n => n.props?.role === 'slider').props.onKeyDown({ key: 'ArrowRight', preventDefault() {} }); h.render()
  const slider = h.child('Chart').find(n => n.props?.role === 'slider')
  assert.equal(slider.props['aria-valuenow'], 3.2) // a fresh cursor sits at its P50 (2.9d on a 0.2d step is 3.0d), then one step on
  assert.ok(h.child('Chart').find(n => typeof n.props?.className === 'string' && n.props.className.startsWith('ep-pill')).props.children[0].props.children.endsWith('% chance done'))
  // A card the agent asks for answers in Card mode, whatever the page was showing.
  h.emit('view.set', { view: 'bars', item_id: 't_ship' }); h.render()
  assert.equal(mode(h)[0][1], true)
  assert.equal(h.requests.filter(r => r.path.startsWith('/forecast')).at(-1).path, '/forecast?board=default&task_id=t_ship')
  h.unmount(); h.dispose()
})

test('Queue Rollup says when a board has nothing to roll up, when it is capped, and when it cannot be read', async () => {
  const h = await harness({ badges: false })
  await openRollup(h, { ...ROLLUP, estimated_cards: 0, unhinted_cards: 3, total_cards: 3, histogram: null, drivers: [], p10: null })
  const empty = h.nodes().find(n => n.props?.className === 'ep-empty')
  assert.equal(empty.props.role, 'status')
  // One unit for the whole triple: the parser refuses a per-number mix such as 30m/2h/1d.
  assert.deepEqual([...h.child('HintCard')].filter(n => n.type === 'code').map(n => n.props.children), ['epoch: 2/4/10h', 'epoch: 30/120/480m', 'epoch: 1/2/3d'])
  assert.ok(textOf(h, h.child('HintCard')).includes('with one unit for all three'))
  assert.equal(h.walk(empty).find(n => n.type === 'b').props.children, 'No open cards on this board carry a hint.')
  assert.ok(textOf(h, empty).includes('3 open cards have no hint'))
  assert.equal(h.nodes().some(n => n.type?.name === 'Chart'), false)
  // A capped board names how much of it was simulated.
  await openRollup(h, { ...ROLLUP, truncated: true, total_cards: 240, total_count: 240 })
  assert.equal(h.nodes().find(n => n.props?.className === 'ep-chip' && n.props.role === 'status').props.children, 'Showing 3 of 240 open cards')
  // A board Hermes has not initialized: the cause and the fix, then Retry.
  await openRollup(h, { ok: false, error: 'no such board' })
  let panel = h.nodes().find(n => n.type?.name === 'ErrorPanel')
  assert.equal(panel.props.title, 'Could not roll up this board.')
  assert.equal(panel.props.cause, 'no such board')
  assert.match(panel.props.fix, /creates a board the first time/)
  const before = rollups(h).length
  panel.props.onRetry(); h.render()
  assert.equal(rollups(h).length, before + 1)
  rollups(h).at(-1).reject(new Error('plugin backend not loaded'))
  await tick(); h.render()
  panel = h.nodes().find(n => n.type?.name === 'ErrorPanel')
  assert.equal(panel.props.cause, 'plugin backend not loaded')
  assert.match(textOf(h, panel.props.fix), /hermes kanban list/)
  // A read error from the backend itself carries its message.
  await openRollup(h, { ok: false, errors: ['ops: database is locked'] })
  panel = h.nodes().find(n => n.type?.name === 'ErrorPanel')
  assert.equal(panel.props.cause, 'ops: database is locked')
  assert.match(panel.props.fix, /Retry in a moment/)
  h.unmount(); h.dispose()
})

test('a slow rollup never lands over a newer one, and card text stays text', async () => {
  const h = await harness({ badges: false })
  h.render()
  h.requests.find(r => r.path === '/tasks').resolve({ tasks: TASKS, boards: ['default'], errors: [], iterations: 5000 })
  h.requests.find(r => r.path === '/history').resolve({ items: [] })
  await tick(); h.render()
  h.nodes().find(n => n.props?.['aria-label'] === 'Mode').props.children[1].props.onClick(); h.render()
  const slow = rollups(h).at(-1)
  workers(h).props.onChange({ target: { value: '2' } }); h.render()
  const fast = rollups(h).at(-1)
  fast.resolve({ ...ROLLUP, workers: 2, p50: 1.6, p90: 2.7 }); await tick(); h.render()
  slow.resolve(ROLLUP); await tick(); h.render()
  assert.ok(headline(h).includes('with 2 workers.'))
  assert.ok(!headline(h).includes('with 1 worker.'))
  // Titles from the board render as text, wherever they land: no element is ever made from them.
  h.nodes().find(n => n.props?.['aria-label'] === 'Mode').props.children[0].props.onClick(); h.render()
  await openRollup(h, { ...ROLLUP, board: '<img src=x onerror=alert(1)>',
    drivers: [{ id: 't_x', title: '<script>alert(1)</script>', board: 'default', status: 'ready', risk_share_pct: 100, p50: 1, p90: 2, spread: 1 }] })
  assert.ok(![...h.nodes(), ...h.child('Drivers')].some(n => ['img', 'script', 'iframe'].includes(n.type)))
  assert.ok(h.child('Drivers').some(n => n.props?.children === '<script>alert(1)</script>'))
  assert.ok(h.nodes().some(n => n.type?.name === 'Chart' && n.props.title === '<img src=x onerror=alert(1)> queue'))
  h.unmount(); h.dispose()
})

test('the mode, board and worker count persist, and nonsense in storage falls back to defaults', async () => {
  const h = await harness({ badges: false })
  h.saved.set('rollup', { mode: 'queue', board: 'ops', workers: 4, junk: true })
  h.render()
  assert.equal(rollups(h)[0].path, '/rollup?board=ops&workers=4')
  assert.deepEqual(mode(h), [['Card', false], ['Queue Rollup', true]])
  h.unmount(); h.dispose()
  const g = await harness({ badges: false })
  g.saved.set('rollup', { mode: 'weird', board: 5, workers: 99 })
  g.render()
  assert.deepEqual(mode(g), [['Card', true], ['Queue Rollup', false]])
  assert.equal(g.requests.some(r => r.path.startsWith('/rollup')), false)
  g.unmount(); g.dispose()
})

test('a card with no hint gets a reference-class chip to copy, or a starter template, never a dead end', async () => {
  const h = await harness({ badges: false })
  h.render()
  h.requests.find(r => r.path === '/tasks').resolve({ tasks: [TASKS[2]], iterations: 5000 })
  h.requests.find(r => r.path === '/history').resolve({ items: HISTORY, calibration_summary: CAL })
  await tick(); h.render()
  assert.equal(h.requests.some(r => r.path.startsWith('/forecast')), false) // the page auto-selects a hinted card
  h.nodes().find(n => n.type === 'select').props.onChange({ target: { value: 'default\u0000t_bare' } })
  h.render()
  h.requests.filter(r => r.path.startsWith('/forecast')).at(-1).resolve({ ok: false, title: 'Fix flaky webhook retry test', hint: null, hint_error: null,
    error: 'This card has no three-point hint. Add `epoch: 2/4/10h` to its title or body.',
    reference_class: { count: 6, optimistic: 5, most_likely: 10, pessimistic: 20 }, calibration_summary: CAL })
  await tick(); h.render()
  const panel = () => (h.child('HintPanel') || [])[0] // the panel's root div
  const copyChip = () => { h.render(); const node = h.walk(panel()).find(n => n.type?.name === 'CopyChip'); return h.walk(node.type(node.props)) }
  assert.ok(panel(), 'no error panel for a card that merely lacks a hint')
  assert.equal(h.nodes().some(n => n.type?.name === 'ErrorPanel'), false)
  assert.ok(textOf(h, panel()).includes('Reference-class estimate (from 6 completed runs)'))
  assert.equal(copyChip().find(n => n.type === 'code').props.children, 'epoch: 5/10/20h')
  assert.equal(h.pure.hintText({ optimistic: 2.5, most_likely: 4, pessimistic: 10.25 }), 'epoch: 2.5/4/10.25h')
  // Copy is a button: it works by keyboard, and it says what it did.
  let out = copyChip()
  const button = out.find(n => n.type === 'button')
  assert.equal(button.props.type, 'button')
  assert.equal(button.props['aria-label'], 'Copy reference-class hint epoch: 5/10/20h')
  assert.equal(button.props.children, 'Copy')
  await button.props.onClick()
  await tick()
  out = copyChip()
  assert.equal(out.find(n => n.type === 'button').props.children, 'Copied')
  assert.equal(out.find(n => n.props?.role === 'status').props.children, 'Copied to clipboard')
  assert.deepEqual(h.copied, ['epoch: 5/10/20h'])
  h.flushTimers()
  out = copyChip()
  assert.equal(out.find(n => n.type === 'button').props.children, 'Copy') // the feedback fades
  // Under the gate: a starter template, also one click away.
  h.nodes().find(n => n.type === 'button' && n.props.children === 'Refresh').props.onClick(); h.render()
  h.requests.filter(r => r.path === '/tasks').at(-1).resolve({ tasks: [TASKS[2]], iterations: 5000 })
  h.requests.filter(r => r.path === '/history').at(-1).resolve({ items: [], calibration_summary: { matched_count: 2, median_ratio: 1.4,
    p90_valid_count: 2, p90_hit_count: 1, correction_factor: 1, direction: 'collecting' } })
  await tick(); h.render()
  h.requests.filter(r => r.path.startsWith('/forecast')).at(-1).resolve({ ok: false, title: 'Fix flaky webhook retry test', hint: null, hint_error: null,
    error: 'This card has no three-point hint.', reference_class: null })
  await tick(); h.render()
  assert.ok(textOf(h, panel()).includes('Starter hint'))
  assert.equal(copyChip().find(n => n.type === 'code').props.children, 'epoch: 2/4/10h')
  assert.equal(h.walk(panel()).find(n => n.props?.className === 'ep-calnote').props.children, 'Collecting baseline (2/3 runs recorded) — 1.00× correction')
  h.unmount(); h.dispose()
  // A webview without the Clipboard API still copies, through a selected field.
  const g = await harness({ badges: false, clipboard: 'legacy' })
  g.render()
  g.requests.find(r => r.path === '/tasks').resolve({ tasks: [TASKS[2]], iterations: 5000 })
  g.requests.find(r => r.path === '/history').resolve({ items: [] })
  await tick(); g.render()
  g.nodes().find(n => n.type === 'select').props.onChange({ target: { value: 'default\u0000t_bare' } })
  g.render()
  g.requests.filter(r => r.path.startsWith('/forecast')).at(-1).resolve({ ok: false, hint: null, hint_error: null, error: 'no hint', reference_class: null })
  await tick(); g.render()
  const node = g.walk((g.child('HintPanel') || [])[0]).find(n => n.type?.name === 'CopyChip') // the panel's own chip
  const out2 = g.walk(node.type(node.props))
  await out2.find(n => n.type === 'button').props.onClick()
  await tick()
  assert.deepEqual(g.copied, ['legacy'])
  g.unmount(); g.dispose()
})

test('a card whose hint the parser refused is told which hint and why, never that it has none', async () => {
  const refused = "malformed hint 'epoch: 30m/2h/1d' (expected e.g. 'epoch: 2/4/10h')"
  for (const [title, problem] of [['Fix the importer epoch: 30m/2h/1d', refused],
    ['Ship it epoch: 10/4/2h', "hint 'epoch: 10/4/2h': need optimistic <= most_likely <= pessimistic, got 10/4/2"]]) {
    const h = await harness({ badges: false })
    h.render()
    h.requests.find(r => r.path === '/tasks').resolve({ tasks: [
      { board: 'default', id: 't_bad', title, status: 'ready', hint: null, hint_error: problem }, TASKS[2]], iterations: 5000 })
    h.requests.find(r => r.path === '/history').resolve({ items: [], calibration_summary: CAL })
    await tick(); h.render()
    // The picker separates a refused hint from no hint at all.
    const labels = h.nodes().filter(n => n.type === 'option').map(n => n.props.children)
    assert.ok(labels.includes(`${title}  (invalid hint)`), labels)
    assert.ok(labels.includes(`${TASKS[2].title}  (no hint)`), labels)
    h.nodes().find(n => n.type === 'select' && n.props['aria-label'] === 'Kanban card').props.onChange({ target: { value: 'default\u0000t_bad' } })
    h.render()
    // The backend's generic "no hint" sentence rides along; the page must not show it.
    h.requests.filter(r => r.path.startsWith('/forecast')).at(-1).resolve({ ok: false, title, hint: null, hint_error: problem,
      error: 'This card has no three-point hint. Add `epoch: 2/4/10h` to its title or body.', reference_class: { count: 6, optimistic: 5, most_likely: 10, pessimistic: 20 } })
    await tick(); h.render()
    const alert = h.nodes().find(n => n.type?.name === 'ErrorPanel')
    assert.ok(alert, 'the refused hint is reported')
    assert.equal(alert.props.title, 'This card\'s hint is not a valid three-point estimate.')
    assert.equal(alert.props.cause, problem)
    assert.equal(alert.props.fix, 'Correct the hint in the card\'s title or body, then retry.')
    const text = textOf(h, h.child('ErrorPanel')) // the alert as it renders
    assert.ok(text.includes(problem))
    assert.equal(text.includes('has no three-point hint'), false)
    assert.equal(text.includes('has no estimate hint yet'), false)
    assert.equal(h.nodes().some(n => n.type?.name === 'HintPanel'), false)
    h.unmount(); h.dispose()
  }
})

test('a board that could not be read is reported, and is not also announced as empty', async () => {
  const h = await harness({ badges: false })
  h.render()
  h.requests.find(r => r.path === '/tasks').resolve({ tasks: [], errors: ['default: database is locked'], iterations: 5000 })
  h.requests.find(r => r.path === '/history').resolve({ items: [], calibration_summary: CAL })
  await tick(); h.render()
  const alert = h.nodes().find(n => n.type?.name === 'ErrorPanel')
  assert.equal(alert.props.title, 'A board could not be read.')
  assert.equal(alert.props.cause, 'default: database is locked')
  assert.equal(alert.props.fix, 'Another process is writing to the board. Retry in a moment.')
  // A board that did not answer is not an empty one: no branded panel, no advice to add a hint.
  assert.equal(h.nodes().some(n => n.props?.className === 'ep-empty'), false)
  assert.equal(h.nodes().some(n => n.type?.name === 'HintCard'), false)
  assert.equal(textOf(h, h.nodes()).includes('No open Kanban cards.'), false)
  // Nothing else was readable, so the one alert is the page (inside the body), not a strip over a blank pane.
  const placed = () => { const nodes = h.nodes(); return { alerts: nodes.filter(n => n.type?.name === 'ErrorPanel').length,
    alert: nodes.findIndex(n => n.type?.name === 'ErrorPanel'), body: nodes.findIndex(n => typeof n.props?.className === 'string' && n.props.className.startsWith('ep-body')) } }
  let p = placed()
  assert.equal(p.alerts, 1)
  assert.ok(p.body >= 0 && p.alert > p.body, 'the alert sits inside the body')
  // Retry asks again, and a board that answers with nothing on it is an empty board again.
  alert.props.onRetry(); h.render()
  h.requests.filter(r => r.path === '/tasks').at(-1).resolve({ tasks: [], errors: [], iterations: 5000 })
  h.requests.filter(r => r.path === '/history').at(-1).resolve({ items: [] })
  await tick(); h.render()
  assert.equal(h.nodes().some(n => n.props?.className === 'ep-empty'), true)
  assert.ok(textOf(h, h.nodes()).includes('No open Kanban cards.'))
  assert.equal(h.nodes().some(n => n.type?.name === 'ErrorPanel'), false)
  // While another board did answer, the same alert is a strip above that board's cards: still exactly one.
  h.nodes().find(n => n.type === 'button' && n.props.children === 'Refresh').props.onClick(); h.render()
  h.requests.filter(r => r.path === '/tasks').at(-1).resolve({ tasks: [TASKS[0]], errors: ['ops: database is locked'], iterations: 5000 })
  h.requests.filter(r => r.path === '/history').at(-1).resolve({ items: [] })
  await tick(); h.render()
  h.requests.filter(r => r.path.startsWith('/forecast')).at(-1).resolve(FORECAST)
  await tick(); h.render()
  p = placed()
  assert.equal(p.alerts, 1)
  assert.ok(p.alert >= 0 && p.alert < p.body, 'the alert sits above the cards')
  assert.equal(h.nodes().find(n => n.type?.name === 'ErrorPanel').props.cause, 'ops: database is locked')
  assert.ok(h.nodes().some(n => n.props?.className === 'ep-lead'), 'the readable board still renders')
  h.unmount(); h.dispose()
})

test('the calibration diagnosis reads plainly at 0, 2 and 8 runs, with or without P90s', async () => {
  const h = await harness({ badges: false })
  const line = c => h.pure.calibrationLine(c)
  assert.equal(line({ matched_count: 0, median_ratio: null, p90_valid_count: 0, p90_hit_count: 0, correction_factor: 1, direction: 'collecting' }).text,
    'Collecting baseline (0/3 runs recorded) — 1.00× correction')
  assert.equal(line({ matched_count: 2, median_ratio: 1.4, p90_valid_count: 2, p90_hit_count: 1, correction_factor: 1, direction: 'collecting' }).text,
    'Collecting baseline (2/3 runs recorded) — 1.00× correction')
  const tight = line(CAL)
  assert.equal(tight.text, 'Past 8 runs took 1.26× your likely estimate (5/6 inside P90) — Queue Rollup applies a 1.26× correction')
  assert.equal(tight.tone, 'up')
  assert.equal(line({ ...CAL, p90_valid_count: 0, p90_hit_count: 0 }).text, 'Past 8 runs took 1.26× your likely estimate — Queue Rollup applies a 1.26× correction')
  assert.equal(line({ ...CAL, matched_count: 5, median_ratio: 0.81, p90_valid_count: 5, p90_hit_count: 5, correction_factor: 0.81, direction: 'wide' }).text,
    'Past 5 runs took 0.81× your likely estimate (5/5 inside P90) — Queue Rollup applies a 0.81× correction')
  const calibrated = line({ ...CAL, matched_count: 9, median_ratio: 1.04, p90_valid_count: 9, p90_hit_count: 8, correction_factor: 1.04, direction: 'calibrated' })
  assert.equal(calibrated.text, 'Past 9 runs took 1.04× your likely estimate (8/9 inside P90) — estimates are calibrated, 1.04× correction')
  assert.equal(calibrated.tone, '')
  assert.equal(line(null), null)
  assert.equal(line('nope'), null)
  // It heads the Estimate-vs-actual card, in the tone of its direction.
  await loaded(h, { history: HISTORY, calibration: CAL })
  assert.equal(h.child('History').find(n => n.props?.className === 'ep-calnote up').props.children, tight.text)
  assert.equal(h.child('History').filter(n => n.type === 'svg').length, 1) // the rows are still there under it
  await reload(h, { history: [], calibration: { ...CAL, direction: 'wide', median_ratio: 0.8, correction_factor: 0.8 } })
  assert.equal(h.child('History').find(n => n.props?.className === 'ep-calnote down').props.children,
    'Past 8 runs took 0.80× your likely estimate (5/6 inside P90) — Queue Rollup applies a 0.80× correction')
  await reload(h) // no summary from an older backend: nothing is invented
  assert.equal(h.child('History').some(n => n.props?.className === 'ep-calnote'), false)
  h.unmount(); h.dispose()
})

test('the preview server serves its allowlist, GET only, and the icon as image/png', async () => {
  const { serve } = await import('../scripts/desktop-preview/render.mjs')
  const server = await serve()
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const icon = await fetch(`${base}/icon.png`)
    assert.equal(icon.status, 200)
    assert.match(icon.headers.get('content-type'), /^image\/png/)
    assert.deepEqual(Buffer.from(await icon.arrayBuffer()), await readFile(new URL('../icon.png', import.meta.url)))
    for (const path of ['/desktop/plugin.js', '/scripts/desktop-preview/index.html', '/scripts/desktop-preview/main.mjs',
      '/scripts/desktop-preview/sample.mjs', '/scripts/desktop-preview/sdk.mjs']) {
      const r = await fetch(base + path)
      assert.equal(r.status, 200, path)
      assert.ok(r.headers.get('content-type'), path)
    }
    // Not on the list: the backend, the manifest, a directory, a look-alike name, a normalized climb.
    for (const path of ['/dashboard/plugin_api.py', '/plugin.yaml', '/icon.png/', '/icon', '/icon.pngx', '/icon.png/../../plugin.yaml']) {
      assert.equal((await fetch(base + path)).status, 404, path)
    }
    // A write is not served, even to an allowed path.
    assert.equal((await fetch(`${base}/icon.png`, { method: 'POST', body: 'x' })).status, 404)
    // A raw dot-segment path, which fetch would have normalized away, is refused before it reaches disk.
    const raw = await new Promise((ok, fail) => {
      const req = request({ host: '127.0.0.1', port: server.address().port, path: '/icon.png/..%2f..%2fplugin.yaml' }, res => {
        res.resume()
        res.on('end', () => ok(res.statusCode))
      })
      req.on('error', fail)
      req.end()
    })
    assert.equal(raw, 404)
  } finally {
    server.closeAllConnections()
    await new Promise(ok => server.close(ok))
  }
})
