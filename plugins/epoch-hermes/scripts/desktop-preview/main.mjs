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
// States that need a choice already made: the queue opens in Queue Rollup with two workers, and
// the unhinted state selects a card that has no hint.
if (state === 'rollup') saved.rollup = { mode: 'queue', board: 'default', workers: 2 }
if (state === 'unhinted') saved.selected = 'default\u0000t_retry'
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

// --- contrast ------------------------------------------------------------------------------------
const canvas = document.createElement('canvas')
canvas.width = canvas.height = 1
const c2d = canvas.getContext('2d', { willReadFrequently: true })
function paint(colour) {
  // Computed styles may hand back CSS Color 4 strings (oklab(...) for a color-mix). Chromium's
  // canvas takes them; anything it would reject is converted to plain sRGBA first.
  const rgba = toRgba(colour)
  c2d.fillStyle = rgba ? `rgba(${rgba.slice(0, 3).map(v => Math.round(v * 255)).join(', ')}, ${rgba[3]})` : colour
  c2d.fillRect(0, 0, 1, 1)
}
function toRgba(colour) {
  const s = String(colour).trim()
  const alpha = (part, scale) => part == null ? 1 : parseFloat(part) / (part.endsWith('%') ? scale : 1)
  let m = s.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)$/)
  if (m) return [m[1] / 255, m[2] / 255, m[3] / 255, alpha(m[4], 1)]
  m = s.match(/^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/)
  if (m) return [+m[1], +m[2], +m[3], alpha(m[4], 100)]
  m = s.match(/^oklab\(\s*([\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/)
  if (m) {
    const [L, a, b] = [+m[1], +m[2], +m[3]]
    const l_ = L + 0.3963377774 * a + 0.2158037573 * b, m_ = L - 0.1055613458 * a - 0.0638541728 * b, s_ = L - 0.0894841775 * a - 1.2914855480 * b
    const l = l_ ** 3, mm = m_ ** 3, ss = s_ ** 3
    const lin = [4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * ss, -1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * ss,
      -0.0041960863 * l - 0.7034186147 * mm + 1.7076147010 * ss]
    const enc = lin.map(v => { v = Math.min(1, Math.max(0, v)); return v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055 })
    return [...enc, alpha(m[4], 100)]
  }
  return null
}
function luminance() {
  const rgb = [...c2d.getImageData(0, 0, 1, 1).data].slice(0, 3).map(value => {
    const c = value / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]
}
// WCAG contrast of a foreground against layers of background, painted bottom to top.
function contrast(fg, layers) {
  c2d.clearRect(0, 0, 1, 1)
  for (const layer of layers) paint(layer)
  const bg = luminance()
  paint(fg)
  const front = luminance()
  return (Math.max(front, bg) + 0.05) / (Math.min(front, bg) + 0.05)
}
const body = () => getComputedStyle(document.body).backgroundColor
const card = el => getComputedStyle(el.closest('.ep-card')).backgroundColor
const overlap = (a, b) => a.left < b.right && a.right > b.left
// Everything the chart paints under a shape at this horizontal span: the P50-P90 band and the overrun tint.
function underlays(chart, box) {
  if (!box) return []
  return [...chart.querySelectorAll('rect.ep-chart-band, rect.ep-under')]
    .map(el => ({ box: rect(el), fill: getComputedStyle(el).fill }))
    .filter(u => overlap(u.box, box)).map(u => u.fill)
}
// The least contrast of the histogram bars against whatever sits under them, in and out of the band.
function barContrast(chart) {
  if (!chart?.querySelector('rect[data-range]')) return null
  const base = [body(), card(chart)]
  const ratios = { 'in-range': [], tail: [] }
  for (const bar of chart.querySelectorAll('rect[data-range]')) {
    const box = rect(bar)
    if (!box.height) continue
    const under = [...base, ...underlays(chart, box)]
    ratios[bar.dataset.range].push(contrast(getComputedStyle(bar).fill, under))
  }
  return Object.fromEntries(Object.entries(ratios).map(([range, values]) => [range, values.length ? Math.min(...values) : null]))
}
// A line, a label, a chip or a pill segment against what it sits on.
function least(pairs) {
  const values = pairs.filter(Boolean).map(([fg, layers]) => contrast(fg, layers))
  return values.length ? Math.min(...values) : null
}
function markerContrast(chart) {
  if (!chart) return { now: null, deadline: null, pill: null }
  const base = [body(), card(chart)]
  const line = selector => {
    const el = chart.querySelector(selector)
    return el ? [getComputedStyle(el).stroke, [...base, ...underlays(chart, rect(el))]] : null
  }
  const text = selector => {
    const el = chart.querySelector(selector)
    return el ? [getComputedStyle(el).fill, [...base, ...underlays(chart, rect(el))]] : null
  }
  const shape = selector => {
    const el = chart.querySelector(selector)
    return el ? [getComputedStyle(el).fill, [...base, ...underlays(chart, rect(el))]] : null
  }
  const chip = document.querySelector('.ep-nowchip')
  const pill = document.querySelector('.ep-pill span')
  return {
    now: least([line('line.ep-now'), text('text.now'), chip ? [getComputedStyle(chip).color, [getComputedStyle(chip).backgroundColor]] : null]),
    deadline: least([line('line.ep-deadline'), shape('path.ep-deadline-handle'), text('[data-marker=deadline-label]')]),
    pill: pill ? Math.min(...[...document.querySelectorAll('.ep-pill span')].map(span => contrast(getComputedStyle(span).color, [...base, getComputedStyle(span).backgroundColor]))) : null,
  }
}
function driverContrast() {
  const bars = [...document.querySelectorAll('.ep-driver .ep-meter i')]
  return bars.length ? Math.min(...bars.map(bar => contrast(getComputedStyle(bar).backgroundColor, [body(), card(bar)]))) : null
}

// --- the deadline cursor -------------------------------------------------------------------------
// Places the cursor the way a pointer would: a real pointerdown on the chart at the x for `days`.
function placeDeadline(days, lo, hi) {
  const svg = document.querySelector('.ep-chart svg')
  if (!svg) return false
  const bb = rect(svg)
  const width = Math.round(bb.width)
  const x = 40 + ((days - lo) / (hi - lo)) * (width - 40 - 16)
  svg.dispatchEvent(new PointerEvent('pointerdown', { clientX: bb.left + x, clientY: bb.top + 120, pointerId: 1, bubbles: true }))
  svg.dispatchEvent(new PointerEvent('pointerup', { clientX: bb.left + x, clientY: bb.top + 120, pointerId: 1, bubbles: true }))
  return true
}

async function measure() {
  // No requestAnimationFrame here: a page that is only dumped produces no display frames.
  await Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 2500))])
  await new Promise(r => setTimeout(r, 900)) // REST answers, the forecast, ResizeObserver
  // The deadline cursor is a pointer gesture on the chart: 3.0 days on the card, 7.0 on the queue.
  if (state === 'data' || state === 'error' || state === 'settings') placeDeadline(3, 1, 5)
  if (state === 'rollup') placeDeadline(7, 2, 12)
  await tick()
  if (state === 'settings') document.querySelector('button[aria-label="Chart settings"]')?.click()
  await tick(); await tick()
  const ep = document.querySelector('.ep'), body2 = document.querySelector('.ep-body')
  const rows = body2 ? [...body2.querySelectorAll(':scope > *, :scope > .ep-duo')].map(rect) : []
  const chart = document.querySelector('.ep-chart')
  const withChart = ['data', 'error', 'settings', 'rollup'].includes(state)
  const text = selector => document.querySelector(selector)?.textContent ?? null
  const out = {
    state, theme: document.documentElement.className,
    viewport: [innerWidth, innerHeight],
    scrolls: ep ? ep.scrollHeight > ep.clientHeight : null,      // content taller than the pane
    overflowX: ep ? ep.scrollWidth > ep.clientWidth : null,
    // Space between the bottom of the last row and the pane's padding: ~0 when the page fills the pane.
    voidBelow: rows.length && ep ? Math.round(ep.clientHeight - (Math.max(...rows.map(r => r.bottom)) - rect(ep).top)) - 20 : null,
    barContrast: withChart ? barContrast(chart) : null,
    ...markerContrast(withChart ? chart : null),
    driverContrast: driverContrast(),
    chartBox: chart ? [Math.round(rect(chart).width), Math.round(rect(chart).height)] : null,
    // The third row of the page grid: the chart, or its placeholder.
    chartRow: body2?.children[2] ? Math.round(rect(body2.children[2]).height) : null,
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
    // The decision engine.
    burnLine: text('.ep-burn'),
    nowMarker: !!chart?.querySelector('line.ep-now'),
    deadlineMarker: !!chart?.querySelector('line.ep-deadline'),
    slider: (el => el ? ['slider', el.getAttribute('aria-label'), el.getAttribute('aria-valuenow'), el.tabIndex] : null)(chart?.querySelector('[role=slider]')),
    pillText: text('.ep-pill'),
    calibration: text('.ep-calnote'),
    modeSwitch: (el => el ? [...el.querySelectorAll('button')].map(b => `${b.textContent}:${b.getAttribute('aria-pressed')}`) : null)(document.querySelector('.ep-mode')),
    cardPicker: !!document.querySelector('select[aria-label="Kanban card"]'),
    workers: document.querySelector('select[aria-label="Parallel workers"]')?.value ?? null,
    headline: text('.ep-lead h2'),
    warnChip: text('.ep-chip--warn'),
    drivers: document.querySelectorAll('.ep-driver').length,
    driverPcts: [...document.querySelectorAll('.ep-driver-pct')].map(el => el.textContent),
    // Every brand mark, as the width at which it rendered when it is a decoded image; 0 otherwise.
    marks: [...document.querySelectorAll('.ep-mark')].map(el =>
      el.tagName === 'IMG' && el.complete && el.naturalWidth > 0 ? Math.round(rect(el).width) : 0),
    board: (el => el ? [Math.round(rect(el).width), Math.round(rect(el).height)] : null)(document.querySelector('select[aria-label="Board"]')),
    tileNotes: [...document.querySelectorAll('.ep-q em')].map(el => el.textContent),
    chip: document.querySelector('.ep-hintpanel code')?.textContent ?? null,
    copyButton: document.querySelector('.ep-hintpanel button')?.textContent ?? null,
    panelTitle: document.querySelector('.ep-hintpanel h2')?.textContent ?? null,
  }
  document.getElementById('metrics').textContent = JSON.stringify(out)
}
measure()
