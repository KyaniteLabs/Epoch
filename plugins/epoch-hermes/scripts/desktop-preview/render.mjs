#!/usr/bin/env node
// Renders the Hermes Desktop page headlessly (isolated Chrome profile, no window) and measures
// its layout. Writes the docs screenshots and exits 1 when a check fails.
//
//   node plugins/epoch-hermes/scripts/desktop-preview/render.mjs            # screenshots + checks
//   node plugins/epoch-hermes/scripts/desktop-preview/render.mjs --no-shots # checks only
//
// CHROME=/path/to/chrome overrides the browser. Needs the network once for React from esm.sh.
// The file server (`serve`) is also imported by tests/test_pane_events.mjs, so `main` runs only
// when this file is the entry point.
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PLUGIN = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const VIEWPORT = [1440, 900]
// Headless Chrome keeps 87px of browser UI that is never drawn when a page is only dumped; a
// screenshot has no such strip. Add it back for measuring so both see the viewport the issue names.
const WINDOW = extra => [VIEWPORT[0], VIEWPORT[1] + (extra.some(a => a.startsWith('--screenshot')) ? 0 : 87)]
// [theme, state, screenshot file]
const SHOTS = [['light', 'data', 'desktop-light.png'], ['dark', 'data', 'desktop-dark.png'], ['light', 'empty', 'desktop-empty.png'],
  ['dark', 'rollup', 'desktop-rollup-dark.png']]
// Every state that is measured. A check is a function of the page's metrics.
const STATES = [...SHOTS.map(([theme, state]) => ({ theme, state })), { theme: 'light', state: 'rollup' }, { theme: 'dark', state: 'empty' },
  { theme: 'light', state: 'error' }, { theme: 'dark', state: 'skeleton' }, { theme: 'light', state: 'settings' },
  { theme: 'light', state: 'nohint' }, { theme: 'dark', state: 'nohint' }, { theme: 'dark', state: 'unhinted' }, { theme: 'light', state: 'unhinted' }]
const EVERY = m => [
  ['fills a 1440x900 pane without scrolling', m.viewport[0] === VIEWPORT[0] && m.viewport[1] === VIEWPORT[1] && m.scrolls === false],
  ['no horizontal overflow', m.overflowX === false],
  ['both bundled faces loaded', m.fonts.includes('Epoch Display 700') && m.fonts.includes('Epoch Mono 400')],
  ['not blank', m.ink > 120 && m.nodes > 25],
  // 28px in the header, 48px in an empty panel, and 0 for any mark that is not a decoded image.
  ['every brand mark is the decoded icon.png at its size', m.marks?.length >= 1 && m.marks.every((w, i) => w === (i === 0 ? 28 : 48))],
]
// The marks the decision engine draws must all clear the 3:1 non-text threshold, on every theme.
const DECISION = [
  ['in-range bars meet 3:1 contrast, band and overrun tint included', m => m.barContrast?.['in-range'] >= 3],
  ['tail bars meet 3:1 contrast, band and overrun tint included', m => m.barContrast?.tail >= 3],
  ['the deadline cursor, handle and label meet 3:1 contrast', m => m.deadline >= 3],
  ['the readout pill text meets 3:1 on both shades', m => m.pill >= 3],
  ['the deadline cursor is a keyboard slider with a value', m => m.slider?.[0] === 'slider' && m.slider[1] === 'Deadline cursor' && m.slider[2] != null && m.slider[3] === 0],
]
const CHECKS = {
  data: m => [...EVERY(m), ...DECISION, ['the NOW line, its label and chip meet 3:1 contrast', m => m.now >= 3],
    ['no dead space under the last row', m.voidBelow <= 8], ['the chart takes the leftover height', m.chartBox && m.chartBox[1] >= 240],
    ['five percentile tiles', m.tiles === 5], ['settings closed until asked for', m.settingsToggle === true && m.settingsOpen === false],
    ['tile row height', m.tilesBox >= 70 && m.tilesBox <= 130],
    ['the running card shows its NOW line and what is left', m.nowMarker === true && /^NOW ?Running 1\.6d so far · likely [\d.]+d left/.test(m.burnLine || '')],
    ['the deadline readout names both chances', /By 3\.0d: \d+% chance done/.test(m.pillText || '') && /\d+% overrun risk/.test(m.pillText || '')],
    ['the calibration diagnosis heads Estimate vs actual', /^Past 8 runs took 1\.26× your likely estimate \(5\/6 inside P90\) — Queue Rollup applies a 1\.26× correction$/.test(m.calibration || '')],
    ['the P90 tile counts the same runs as the diagnosis', m.tileNotes?.[3] === '5 of 6 recorded runs finished within their P90']],
  rollup: m => [...EVERY(m), ...DECISION, ['no dead space under the last row', m.voidBelow <= 8], ['the chart takes the leftover height', m.chartBox && m.chartBox[1] >= 240],
    ['the mode switch sits in the header, on Queue Rollup', m.modeSwitch?.join('|') === 'Card:false|Queue Rollup:true'],
    ['a board and a worker count replace the card picker', m.cardPicker === false && m.workers === '2'],
    ['the board picker keeps to its own width', m.board != null && m.board[0] > 0 && m.board[0] <= 240],
    ['the headline counts the hinted cards and the workers', /^6 hinted cards finish in 6\.0 days \(P50\) · 8\.5 days \(P90\) with 2 workers\.$/.test(m.headline || '')],
    ['unhinted cards are counted, not simulated', m.warnChip === '2 cards have no hint · not counted'],
    ['six ranked schedule-risk drivers, widest card first', m.drivers === 6 && m.driverPcts?.[0] === '89%' && m.driverContrast >= 3],
    ['driver bars meet 3:1 contrast', m.driverContrast >= 3],
    ['no card-mode chips in the header', m.burnLine === null],
    ['the deadline readout answers for the queue', /By 7\.0d: \d+% chance done/.test(m.pillText || '')]],
  empty: m => [...EVERY(m), ['branded empty panel with the hint and the artwork', m.emptyTitle === 'No open Kanban cards.' && m.hintShown && m.marks?.length === 2],
    ['no chart settings without a chart', m.settingsToggle === false && m.settingsOpen === false]],
  nohint: m => [...EVERY(m), ['says no card has a hint yet, under the artwork', m.emptyTitle === 'No card has an estimate hint yet.' && m.hintShown && m.marks?.length === 2],
    ['no chart settings without a chart', m.settingsToggle === false]],
  unhinted: m => [...EVERY(m), ['no dead end: a reference-class chip and a Copy button', m.panelTitle === 'This card has no estimate hint yet.' && m.chip === 'epoch: 5/10/20h' && m.copyButton === 'Copy'],
    ['no chart settings without a chart', m.settingsToggle === false]],
  error: m => [...EVERY(m), ['the board error shows its cause, fix and retry', m.alerts === 1 && m.retry]],
  skeleton: m => [...EVERY(m), ['placeholders stand in for the page', m.skeleton >= 20 && m.tiles === 0],
    ['placeholder tiles keep the loaded tile row height', m.tilesBox <= 130], ['the placeholder chart takes the leftover height', m.chartRow >= 240]],
  settings: m => [...EVERY(m), ['the popover opens from the chart', m.settingsOpen === true], ['the popover shows all of its sections', m.popScroll <= 1]],
}

const MIME = { '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png' }
const PREVIEW = '/scripts/desktop-preview'
// GET only, and only these: the harness page, the shipped plugin.js, and the artwork sample.mjs
// hands to the page as the backend does.
const ASSETS = new Set([
  `${PREVIEW}/index.html`, `${PREVIEW}/main.mjs`, `${PREVIEW}/sample.mjs`, `${PREVIEW}/sdk.mjs`, '/desktop/plugin.js', '/icon.png',
])
export function serve() {
  const server = createServer(async (req, res) => {
    const path = req.url?.split('?', 1)[0]
    if (req.method !== 'GET' || !ASSETS.has(path)) {
      res.writeHead(404).end()
      return
    }
    try {
      const body = await readFile(join(PLUGIN, path))
      res.writeHead(200, { 'content-type': MIME[extname(path)] }).end(body)
    } catch {
      res.writeHead(404).end()
    }
  })
  return new Promise(done => server.listen(0, '127.0.0.1', () => done(server)))
}

function chrome(url, profile, extra) {
  const args = ['--headless', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--hide-scrollbars', `--window-size=${WINDOW(extra).join(',')}`, '--force-device-scale-factor=1', '--virtual-time-budget=9000', ...extra, url]
  return new Promise(done => {
    const child = spawn(CHROME, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    // A page that never settles must not wedge the run: kill this browser by PID and report nothing.
    const timer = setTimeout(() => { child.kill('SIGKILL'); done('') }, 45_000)
    child.stdout.on('data', d => { out += d })
    child.stderr.resume()
    child.on('close', () => { clearTimeout(timer); done(out) })
  })
}

// The page writes its measurements into <pre id="metrics">; --dump-dom hands them back.
const metricsOf = async (url, profile) => {
  const dom = await chrome(url, profile, ['--dump-dom'])
  const raw = dom.match(/<pre id="metrics" hidden="">(.*?)<\/pre>/s)?.[1]
  return raw ? JSON.parse(raw.replaceAll('&quot;', '"').replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>')) : null
}
const pngSize = buf => [buf.readUInt32BE(16), buf.readUInt32BE(20)]

const main = async () => {
  // --all also screenshots the states that are only measured; with it, --out defaults to a scratch folder.
  const all = process.argv.includes('--all')
  const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined }
  const out = arg('--out') || (all ? join(tmpdir(), 'epoch-desktop-preview') : resolve(PLUGIN, 'docs'))
  const shots = !process.argv.includes('--no-shots')
  const shotsFor = theme => all ? STATES.filter(s => s.theme === theme).map(s => [s.theme, s.state, `${theme}-${s.state}.png`])
    : SHOTS.filter(([t]) => t === theme)
  if (shots) await mkdir(out, { recursive: true })
  const server = await serve()
  const base = `http://127.0.0.1:${server.address().port}${PREVIEW}/index.html`
  const profile = await mkdtemp(join(tmpdir(), 'epoch-desktop-preview-'))
  let failed = 0
  try {
    for (const { theme, state } of STATES) {
      const url = `${base}?theme=${theme}&state=${state}`
      const m = await metricsOf(url, profile)
      if (!m) { failed++; console.log(`✖ ${theme}/${state}: the page did not report measurements`); continue }
      if (m.error) { failed++; console.log(`✖ ${theme}/${state}: the page failed: ${m.error}`); continue }
      const results = CHECKS[state](m)
      const bad = results.filter(([, ok]) => !ok)
      failed += bad.length
      console.log(`${bad.length ? '✖' : '✓'} ${theme}/${state}  viewport: ${m.viewport.join('x')}  void below last row: ${m.voidBelow}px  chart: ${m.chartBox?.join('x')}  `
        + `fonts: ${m.fonts.join(' + ') || 'none'}  ink: ${m.ink}`)
      const ratio = value => value == null ? 'missing' : `${value.toFixed(2)}:1`
      if (m.barContrast) console.log(`    Bar contrast: ${Object.entries(m.barContrast).map(([range, r]) => `${range} ${ratio(r)}`).join(', ')}`)
      if (m.deadline != null) console.log(`    ${m.now != null ? `NOW ${ratio(m.now)} · ` : ''}deadline ${ratio(m.deadline)} · pill ${ratio(m.pill)}${m.driverContrast != null ? ` · drivers ${ratio(m.driverContrast)}` : ''}`)
      if (m.pillText) console.log(`    Readout: ${m.pillText}`)
      for (const [name] of bad) console.log(`    ✗ ${name}`)
      const shot = shotsFor(theme).find(([, s]) => s === state)
      if (shot && shots) {
        const file = join(out, shot[2])
        await chrome(url, profile, [`--screenshot=${file}`])
        const png = await readFile(file)
        const [w, hgt] = pngSize(png)
        // The page's own measurements say whether it rendered; the size only rules out an empty frame.
        const blank = png.length < 8_000 || !(m.ink > 120)
        if (png.subarray(1, 4).toString() !== 'PNG' || w !== VIEWPORT[0] || hgt !== VIEWPORT[1] || blank) {
          failed++
          console.log(`    ✗ ${shot[2]}: ${w}x${hgt}, ${png.length} bytes${blank ? ' (blank)' : ''}`)
        } else console.log(`    ✓ ${shot[2]}: ${w}x${hgt}, ${png.length.toLocaleString('en-US')} bytes`)
      }
      await writeFile(join(profile, `${theme}-${state}.json`), JSON.stringify(m))
    }
  } finally {
    server.close()
    await rm(profile, { recursive: true, force: true })
  }
  console.log(failed ? `✖ ${failed} check(s) failed` : '✓ every check passed')
  process.exit(failed ? 1 : 0)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error); process.exit(2) })
}
