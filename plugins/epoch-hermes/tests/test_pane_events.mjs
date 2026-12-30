// Exercise the shipped ESM without installing React or the Desktop SDK.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

const tick = async () => { await Promise.resolve(); await Promise.resolve() }

async function harness({ badges = true, events = true } = {}) {
  const handlers = new Map(), disposal = [], requests = [], navigated = [], saved = new Map(), contributions = new Map(), timers = new Map(), styles = []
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
  const context = vm.createContext({ setTimeout: fn => { const id = ++timerId; timers.set(id, fn); return id },
    clearTimeout: id => timers.delete(id), document: { createElement: () => { const el = { dataset: {}, textContent: '', remove() {} }; styles.push(el); return el },
    head: { appendChild() {} }, hidden: false } })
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

async function loaded(h, { forecast = FORECAST, history = [] } = {}) {
  h.render()
  h.requests.find(r => r.path === '/tasks').resolve({ tasks: [CARD], iterations: 5000 })
  h.requests.find(r => r.path === '/history').resolve({ items: history })
  await tick(); h.render()
  h.requests.filter(r => r.path.startsWith('/forecast')).at(-1).resolve(forecast)
  await tick(); h.render()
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

test('with data the chart row takes the height that is left, so the page fills the pane', async () => {
  const h = await harness({ badges: false })
  assert.match(h.styles[0].textContent, /\.ep-body\{[^}]*grid-template-rows:auto auto minmax\(240px,1fr\) auto;/)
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
