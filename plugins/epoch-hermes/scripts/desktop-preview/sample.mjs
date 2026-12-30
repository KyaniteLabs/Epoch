// What the page's REST calls answer in the preview. Sample data only: invented cards, and the
// forecast that `node dist/index.js monte-carlo-schedule --tasks <o/m/p 1/2/5 days> --iterations
// 5000 --seed 42 --distribution` produced for the first card. `posted` is the estimate posted on
// claim (P50 16h, P90 26h), so the tiles have a comparison to draw.
const CARD = { board: 'default', id: 't_ship', title: 'Ship CSV export for invoices', status: 'running', priority: 2,
  hint: { optimistic: 8, most_likely: 16, pessimistic: 40 } }
const TASKS = [
  CARD,
  { board: 'default', id: 't_guide', title: 'Write the onboarding guide', status: 'ready', priority: 1,
    hint: { optimistic: 4, most_likely: 6, pessimistic: 14 } },
  { board: 'default', id: 't_retry', title: 'Fix flaky webhook retry test', status: 'ready', priority: 0, hint: null, hint_error: null },
  { board: 'default', id: 't_limit', title: 'Raise the login rate limit', status: 'review', priority: 0, hint: null, hint_error: null },
]
const FORECAST = {
  ok: true, board: 'default', task_id: 't_ship', title: CARD.title, status: 'running', hint: CARD.hint, iterations: 5000, seed: 42,
  percentiles_days: { p10: 1.61, p50: 2.52, p80: 3.42, p90: 3.88, p95: 4.22 },
  distribution: {
    edges: [
      1.0052, 1.2047, 1.4042, 1.6037, 1.8031, 2.0026, 2.2021, 2.4016, 2.6011, 2.8005, 3, 3.1995, 3.399, 3.5984,
      3.7979, 3.9974, 4.1969, 4.3963, 4.5958, 4.7953, 4.9948,],
    counts: [
      49, 158, 280, 340, 462, 481, 442, 432, 370, 369, 285, 309, 222, 219, 170, 136, 127, 79, 54, 16,],
  },
  risks: [
  { description: "Task \"Ship CSV export for invoices\" exceeded 1.5x PERT expected in 18% of simulations", probability: 0.18, impact_days: 0.09 },
  ],
  posted: { board: 'default', p50_hours: 16, p90_hours: 26 },
}
const HISTORY = [
  { name: 'Webhook retries', p50_days: 1.5, p90_days: 2.4, actual_days: 2.0 },
  { name: 'Login rate limit', p50_days: 2.0, p90_days: 3.1, actual_days: 1.4 },
  { name: 'Billing summary email', p50_days: 1.2, p90_days: 2.0, actual_days: 2.6 },
  { name: 'Rate limiter cache', p50_days: 0.8, p90_days: 1.5, actual_days: 0.9 },
  { name: 'Audit log export', p50_days: 2.5, p90_days: 4.0, actual_days: 3.2 },
]

export function delay(state, path) {
  if (state === 'skeleton' && path.startsWith('/forecast')) return 1e9 // never lands: the placeholders stay up
  return 60
}

export function answer(state, path, resolve, reject) {
  if (path === '/tasks') {
    if (state === 'empty') return resolve({ tasks: [], errors: [], iterations: 5000 })
    if (state === 'nohint') return resolve({ tasks: TASKS.slice(2), errors: [], iterations: 5000 })
    if (state === 'error') return resolve({ tasks: TASKS, iterations: 5000, errors: [
      "ghost: kanban board 'ghost' does not exist; create it with `hermes kanban boards create ghost`"] })
    return resolve({ tasks: TASKS, errors: [], iterations: 5000 })
  }
  if (path.startsWith('/forecast')) return resolve(FORECAST)
  if (path === '/history') return resolve({ items: HISTORY })
  if (path === '/badges') return resolve({ tasks: { t_ship: FORECAST.posted, t_guide: { board: 'default', p50_hours: 6, p90_hours: 11 } } })
  reject(new Error('no answer for ' + path))
}
