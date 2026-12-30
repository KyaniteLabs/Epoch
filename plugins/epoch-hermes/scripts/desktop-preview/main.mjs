// Mounts the shipped page with a stand-in ctx, then measures the layout for render.mjs.
import { createRoot } from 'react-dom/client'
import plugin from '../../desktop/plugin.js'
import { answer, delay } from './sample.mjs'

const q = new URLSearchParams(location.search)
const state = q.get('state') || 'data'
document.documentElement.classList.add(q.get('theme') === 'dark' ? 'dark' : 'light')
// A page that fails says so in the same element, instead of reporting nothing.
for (const type of ['error', 'unhandledrejection']) window.addEventListener(type, e => {
  document.getElementById('metrics').textContent = JSON.stringify({ error: String(e.message || e.reason) })
})

const saved = {}
let page
const ctx = {
  onDispose() {}, setInterval() {},
  storage: { get: (k, d) => saved[k] ?? d, set: (k, v) => { saved[k] = v } },
  registerMany: entries => { page = entries.find(e => e.id === 'page') },
  register: () => () => {},
  rest: path => new Promise((resolve, reject) => setTimeout(() => answer(state, path, resolve, reject), delay(state, path))),
}
plugin.register(ctx)
createRoot(document.getElementById('host')).render(page.render())

const rect = el => el.getBoundingClientRect()
const tick = () => new Promise(r => setTimeout(r, 50))
function barContrast(chart) {
  const band = chart?.querySelector('.ep-chart-band')
  if (!band) return null
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 1
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  const luminance = () => {
    const rgb = [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3).map(value => {
      const c = value / 255
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]
  }
  function paint(colour) {
    ctx.fillStyle = colour
    ctx.fillRect(0, 0, 1, 1)
  }
  const bandBox = rect(band)
  const ratios = { 'in-range': [], tail: [] }
  for (const bar of chart.querySelectorAll('rect[data-range]')) {
    const box = rect(bar)
    if (!box.height) continue
    const shaded = box.left < bandBox.right && box.right > bandBox.left
    const unshaded = box.left < bandBox.left || box.right > bandBox.right
    for (const onBand of [false, true]) {
      if (onBand ? !shaded : !unshaded) continue
      ctx.clearRect(0, 0, 1, 1)
      paint(getComputedStyle(document.body).backgroundColor)
      paint(getComputedStyle(chart.closest('.ep-card')).backgroundColor)
      if (onBand) paint(getComputedStyle(band).fill)
      const bg = luminance()
      paint(getComputedStyle(bar).fill)
      const fg = luminance()
      ratios[bar.dataset.range].push((Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05))
    }
  }
  return Object.fromEntries(Object.entries(ratios).map(([range, values]) => [range, values.length ? Math.min(...values) : null]))
}

async function measure() {
  // No requestAnimationFrame here: a page that is only dumped produces no display frames.
  await Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 2500))])
  await new Promise(r => setTimeout(r, 900)) // REST answers, the forecast, ResizeObserver
  if (state === 'settings') document.querySelector('button[aria-label="Chart settings"]')?.click()
  await tick(); await tick()
  const ep = document.querySelector('.ep'), body = document.querySelector('.ep-body')
  const rows = body ? [...body.querySelectorAll(':scope > *, :scope > .ep-duo')].map(rect) : []
  const chart = document.querySelector('.ep-chart')
  const out = {
    state, theme: document.documentElement.className,
    viewport: [innerWidth, innerHeight],
    scrolls: ep ? ep.scrollHeight > ep.clientHeight : null,      // content taller than the pane
    overflowX: ep ? ep.scrollWidth > ep.clientWidth : null,
    // Space between the bottom of the last row and the pane's padding: ~0 when the page fills the pane.
    voidBelow: rows.length && ep ? Math.round(ep.clientHeight - (Math.max(...rows.map(r => r.bottom)) - rect(ep).top)) - 22 : null,
    barContrast: state === 'data' ? barContrast(chart) : null,
    chartBox: chart ? [Math.round(rect(chart).width), Math.round(rect(chart).height)] : null,
    // The third row of the page grid: the chart, or its placeholder.
    chartRow: body?.children[2] ? Math.round(rect(body.children[2]).height) : null,
    tilesBox: (el => el ? Math.round(rect(el).height) : null)(document.querySelector('.ep-q')),
    fonts: [...document.fonts].filter(f => f.status === 'loaded').map(f => `${f.family} ${f.weight}`).sort(),
    settingsOpen: !!document.querySelector('#ep-chart-settings'),
    popScroll: (el => el ? el.scrollHeight - el.clientHeight : null)(document.querySelector('#ep-chart-settings')),
    settingsToggle: !!document.querySelector('button[aria-label="Chart settings"]'),
    emptyTitle: document.querySelector('.ep-empty b')?.textContent ?? null,
    hintShown: [...document.querySelectorAll('.ep-hintcode')].some(c => c.textContent === 'epoch: 2/4/10h'),
    alerts: document.querySelectorAll('.ep-alert').length,
    retry: [...document.querySelectorAll('.ep-alert button')].some(b => b.textContent === 'Retry'),
    tiles: document.querySelectorAll('.ep-q [role=listitem]').length,
    skeleton: document.querySelectorAll('.sk-bar').length,
    ink: document.body.innerText.trim().length,
    nodes: document.querySelectorAll('.ep *').length,
  }
  document.getElementById('metrics').textContent = JSON.stringify(out)
}
measure()
