// What the page's REST calls answer in the preview. Sample data only: invented cards, and
// forecasts that `node dist/index.js monte-carlo-schedule --tasks <o/m/p 1/2/5 days> --iterations
// 5000 --seed 42 --distribution` produced for the first card. `posted` is the estimate posted on
// claim (P50 16h, P90 26h), so the tiles have a comparison to draw. The queue rollup below is what
// the plugin's own `simulate_queue` (dashboard/plugin_api.py, seed 42, a 1.26x correction) produced
// for the six hinted cards at 1, 2 and 4 workers, so the picture is the real shape of the real math.
const NOW = Date.now()
const CARD = { board: 'default', id: 't_ship', title: 'Ship CSV export for invoices', status: 'running', priority: 2,
  started_at: Math.floor(NOW / 1000) - 12 * 3600 - 30 * 60, elapsed_hours: 12.5,
  hint: { optimistic: 8, most_likely: 16, pessimistic: 40 } }
const TASKS = [
  CARD,
  { board: 'default', id: 't_migrate', title: 'Migrate the billing ledger', status: 'ready', priority: 2,
    hint: { optimistic: 16, most_likely: 32, pessimistic: 80 } },
  { board: 'default', id: 't_rate', title: 'Raise the login rate limit', status: 'ready', priority: 1,
    hint: { optimistic: 4, most_likely: 8, pessimistic: 20 } },
  { board: 'default', id: 't_guide', title: 'Write the onboarding guide', status: 'review', priority: 1,
    hint: { optimistic: 4, most_likely: 6, pessimistic: 14 } },
  { board: 'default', id: 't_webhook', title: 'Harden the webhook signature check', status: 'ready', priority: 0,
    hint: { optimistic: 3, most_likely: 6, pessimistic: 12 } },
  { board: 'default', id: 't_docs', title: 'Document the export API', status: 'ready', priority: 0,
    hint: { optimistic: 2, most_likely: 3, pessimistic: 6 } },
  { board: 'default', id: 't_retry', title: 'Fix flaky retry test', status: 'ready', priority: 0, hint: null, hint_error: null },
  { board: 'default', id: 't_limit', title: 'Tighten the login limit', status: 'todo', priority: 0, hint: null, hint_error: null },
]
const FORECAST = {
  ok: true, board: 'default', task_id: 't_ship', title: CARD.title, status: 'running', hint: CARD.hint, iterations: 5000, seed: 42,
  started_at: CARD.started_at, elapsed_hours: CARD.elapsed_hours,
  percentiles_days: { p10: 1.61, p50: 2.52, p80: 3.42, p90: 3.88, p95: 4.22 },
  distribution: {
    edges: [
      1.0052, 1.2047, 1.4042, 1.6037, 1.8031, 2.0026, 2.2021, 2.4016, 2.6011, 2.8005, 3, 3.1995, 3.399, 3.5984,
      3.7979, 3.9974, 4.1969, 4.3963, 4.5958, 4.7953, 4.9948],
    counts: [
      49, 158, 280, 340, 462, 481, 442, 432, 370, 369, 285, 309, 222, 219, 170, 136, 127, 79, 54, 16],
  },
  risks: [
    { description: "Task \"Ship CSV export for invoices\" exceeded 1.5x PERT expected in 18% of simulations", probability: 0.18, impact_days: 0.09 },
  ],
  posted: { board: 'default', p50_hours: 16, p90_hours: 26 },
}
const HISTORY = [
  { name: 'Webhook retries', p50_days: 1.5, p90_days: 2.4, actual_days: 2.0, reported_at: '2026-12-18' },
  { name: 'Login rate limit', p50_days: 2.0, p90_days: 3.1, actual_days: 2.7, reported_at: '2026-12-15' },
  { name: 'Billing summary email', p50_days: 1.2, p90_days: 2.0, actual_days: 1.6, reported_at: '2026-12-12' },
  { name: 'Rate limiter cache', p50_days: 0.8, p90_days: 1.5, actual_days: 0.9, reported_at: '2026-12-10' },
  { name: 'Audit log export', p50_days: 2.5, p90_days: 4.0, actual_days: 3.2, reported_at: '2026-12-08' },
]
// Eight finished runs took a median 1.26x their likely estimate; five of the six with a P90 were inside it.
const CALIBRATION = { matched_count: 8, median_ratio: 1.26, p90_valid_count: 6, p90_hit_count: 5,
  correction_factor: 1.26, direction: 'tight' }
const COLLECTING = { matched_count: 2, median_ratio: 1.4, p90_valid_count: 2, p90_hit_count: 1,
  correction_factor: 1.0, direction: 'collecting' }
const NO_HINT = 'This card has no three-point hint. Add `epoch: 2/4/10h` to its title or body.'
const DRIVERS = {
  t_migrate: { title: 'Migrate the billing ledger', status: 'ready', p50: 5.7197, p90: 8.4469 },
  t_ship: { title: CARD.title, status: 'running', p50: 1.3177, p90: 2.6057 },
  t_rate: { title: 'Raise the login rate limit', status: 'ready', p50: 1.4236, p90: 2.094 },
  t_guide: { title: 'Write the onboarding guide', status: 'review', p50: 1.0728, p90: 1.5007 },
  t_webhook: { title: 'Harden the webhook signature check', status: 'ready', p50: 0.9943, p90: 1.382 },
  t_docs: { title: 'Document the export API', status: 'ready', p50: 0.5173, p90: 0.6842 },
}
const ROLLUPS = {
  1: { p10: 8.8118, p50: 11.2744, p80: 13.2076, p90: 14.3025, p95: 15.1052,
    edges: [5.4033, 6.1142, 6.8251, 7.5359, 8.2468, 8.9577, 9.6686, 10.3795, 11.0904, 11.8013, 12.5122, 13.223, 13.9339, 14.6448, 15.3557, 16.0666, 16.7775, 17.4884, 18.1992, 18.9101, 19.621],
    counts: [1, 7, 37, 104, 191, 278, 340, 433, 374, 361, 279, 219, 138, 110, 70, 33, 14, 7, 1, 3],
    shares: { t_migrate: 75.0, t_ship: 16.5, t_rate: 4.5, t_guide: 2.0, t_webhook: 1.7, t_docs: 0.3 } },
  2: { p10: 4.6245, p50: 6.0416, p80: 7.5102, p90: 8.4536, p95: 9.239,
    edges: [2.7565, 3.2152, 3.674, 4.1327, 4.5915, 5.0503, 5.509, 5.9678, 6.4265, 6.8853, 7.3441, 7.8028, 8.2616, 8.7204, 9.1791, 9.6379, 10.0966, 10.5554, 11.0142, 11.4729, 11.9317],
    counts: [1, 15, 87, 182, 326, 380, 451, 356, 284, 250, 181, 151, 92, 84, 63, 42, 27, 15, 6, 7],
    shares: { t_migrate: 89.2, t_ship: 7.0, t_rate: 1.6, t_guide: 1.1, t_webhook: 0.9, t_docs: 0.2 } },
  4: { p10: 3.6678, p50: 5.7197, p80: 7.4781, p90: 8.4469, p95: 9.239,
    edges: [2.5845, 3.0518, 3.5192, 3.9865, 4.4539, 4.9213, 5.3886, 5.856, 6.3233, 6.7907, 7.2581, 7.7254, 8.1928, 8.6601, 9.1275, 9.5949, 10.0622, 10.5296, 10.997, 11.4643, 11.9317],
    counts: [62, 163, 242, 245, 313, 265, 286, 271, 251, 219, 186, 147, 96, 87, 67, 43, 26, 18, 5, 8],
    shares: { t_migrate: 99.3, t_webhook: 0.4, t_guide: 0.2, t_ship: 0.0, t_rate: 0.0, t_docs: 0.0 } },
}
// Worker counts without a run of their own answer with the nearest one that has.
const rollupFor = workers => ROLLUPS[[1, 2, 4].reduce((best, n) => Math.abs(n - workers) < Math.abs(best - workers) ? n : best, 1)]

export function delay(state, path) {
  if (state === 'skeleton' && path.startsWith('/forecast')) return 1e9 // never lands: the placeholders stay up
  return 60
}

// The one answer built from a file: the real icon.png, read the way dashboard/plugin_api.py reads
// it (the same bytes, handed to the page as a data URL), so the preview shows the shipped artwork.
async function icon() {
  const blob = await fetch('/icon.png').then(r => r.blob())
  const src = await new Promise((ok, fail) => {
    const reader = new FileReader()
    reader.onload = () => ok(reader.result)
    reader.onerror = () => fail(reader.error)
    reader.readAsDataURL(blob)
  })
  return { src, media_type: 'image/png' }
}

export function answer(state, path, resolve, reject) {
  const [route, query] = path.split('?')
  if (route === '/icon.json') return icon().then(resolve, reject)
  if (route === '/tasks') {
    const common = { boards: ['default', 'ops'], errors: [], iterations: 5000 }
    if (state === 'empty') return resolve({ ...common, tasks: [] })
    if (state === 'nohint') return resolve({ ...common, tasks: TASKS.slice(6) })
    if (state === 'error') return resolve({ ...common, tasks: TASKS, errors: ['ops: database is locked'] })
    return resolve({ ...common, tasks: TASKS })
  }
  if (route === '/rollup') {
    const workers = Number(new URLSearchParams(query).get('workers')) || 1
    const r = rollupFor(workers)
    return resolve({ ok: true, board: 'default', workers, statuses: ['ready', 'review', 'running'], total_cards: 8, total_count: 8,
      truncated: false, estimated_cards: 6, unhinted_cards: 2,
      unhinted_list: TASKS.slice(6).map(t => ({ id: t.id, title: t.title, status: t.status })),
      calibration_factor: 1.26, calibration_summary: CALIBRATION,
      p10: r.p10, p50: r.p50, p80: r.p80, p90: r.p90, p95: r.p95, histogram: { edges: r.edges, counts: r.counts },
      drivers: Object.entries(r.shares).map(([id, share]) => ({ id, board: 'default', risk_share_pct: share, ...DRIVERS[id] })),
      iterations: 3000, seed: 42, errors: [] })
  }
  if (route === '/forecast') {
    const id = new URLSearchParams(query).get('task_id')
    if (id === 't_retry') return resolve({ ok: false, board: 'default', task_id: id, title: 'Fix flaky retry test', status: 'ready',
      started_at: null, elapsed_hours: null, hint: null, hint_error: null, error: NO_HINT,
      reference_class: { count: 8, optimistic: 5, most_likely: 10, pessimistic: 20 }, calibration_summary: CALIBRATION })
    if (id === 't_limit') return resolve({ ok: false, board: 'default', task_id: id, title: 'Tighten the login limit', status: 'todo',
      started_at: null, elapsed_hours: null, hint: null, hint_error: null, error: NO_HINT, reference_class: null, calibration_summary: COLLECTING })
    return resolve(FORECAST)
  }
  if (route === '/history') return resolve({ items: HISTORY, calibration_summary: CALIBRATION })
  if (route === '/badges') return resolve({ tasks: { t_ship: FORECAST.posted, t_guide: { board: 'default', p50_hours: 6, p90_hours: 11 } } })
  reject(new Error('no answer for ' + path))
}
