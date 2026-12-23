// public/usage.ts
// the usage strip at the bottom of every page (section 19 of DESIGN.md): one block per provider, one bar per window the source reports, every bar filling as usage rises, and the weekly bar's pace tick. The server works out every number with meterOf; this file only lays them out
import type { Meter, ProviderView, UsageView, UsageWindow } from '../src/usage.ts'
import { h } from './dom.ts'
import { formatAge, formatClock } from './format.ts'

export const usageRoute = '/api/usage'
// how often an open page asks again; the server reads the sources every five minutes
export const usagePollMs = 60_000

const windowLabels: Record<UsageWindow, string> = { fiveHour: '5h', day: 'day', week: 'wk' }

export type BarLine = {
  window: UsageWindow
  label: string
  // how much of the bar is filled, 0 to 100
  fill: number
  // where the pace tick sits, 0 to 100, or null for no tick
  tick: number | null
  tone: Meter['tone']
  text: string
}

export type ProviderBlock = { provider: ProviderView['provider'], label: string, bars: BarLine[], note: string | null }

const dollars = (value: number): string => `$${value.toFixed(2)}`
const percent = (value: number): string => `${Math.round(value)}%`

// the words beside one bar: the amount, then the pace and the projection on the weekly bar, then the reset, then the age when it is not live
export const barText = (meter: Meter, nowMs: number, timeZone?: string): string => {
  const parts: string[] = []
  const amount = meter.usedUsd !== null && meter.limitUsd !== null ? `${dollars(meter.usedUsd)} of ${dollars(meter.limitUsd)}` : percent(meter.pct)
  parts.push(amount)
  if (meter.reset) {
    parts.push('window reset')
  } else {
    if (meter.pace !== null) parts.push(`pace ${percent(meter.pace)}`)
    if (meter.projection !== null) parts.push(`at this rate ${percent(meter.projection)}`)
    if (meter.resetsAt !== null) parts.push(`resets ${formatClock(meter.resetsAt, meter.window === 'week', timeZone)}`)
  }
  if (meter.stale) parts.push(`as of ${formatAge(meter.seenAt, nowMs)} ago`)
  return parts.join(' · ')
}

export const barOf = (meter: Meter, nowMs: number, timeZone?: string): BarLine => ({
  window: meter.window,
  label: windowLabels[meter.window],
  fill: Math.min(100, Math.max(0, meter.pct)),
  tick: meter.window === 'week' && meter.pace !== null && !meter.reset ? meter.pace : null,
  tone: meter.tone,
  text: barText(meter, nowMs, timeZone),
})

// every provider gets a block, in the server's order: its bars, or why it has none. A provider whose last read failed but still has readings keeps them, with their age, and the reason as a note
export const usageBlocks = (view: UsageView, nowMs: number, timeZone?: string): ProviderBlock[] =>
  view.providers.map((provider) => ({
    provider: provider.provider,
    label: provider.label,
    bars: provider.meters.map((meter) => barOf(meter, nowMs, timeZone)),
    note: provider.meters.length === 0 ? `unavailable: ${provider.problem ?? 'no reading yet'}` : provider.problem === null ? null : `last read failed: ${provider.problem}`,
  }))

const barElement = (bar: BarLine): HTMLElement => {
  const track = h('span', { class: 'usage-track', 'data-tone': bar.tone, role: 'meter', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(bar.fill), 'aria-label': `${bar.label}: ${bar.text}` },
    h('span', { class: 'usage-fill', style: `width: ${bar.fill}%` }),
    bar.tick === null ? null : h('span', { class: 'usage-tick', style: `left: ${bar.tick}%`, title: 'pace' }))
  return h('div', { class: 'usage-bar', 'data-window': bar.window },
    h('span', { class: 'usage-window mono' }, bar.label),
    h('div', { class: 'usage-figure' },
      track,
      h('span', { class: 'usage-text mono' }, bar.text)))
}

export const blockElement = (block: ProviderBlock): HTMLElement =>
  h('section', { class: 'usage-block', 'data-provider': block.provider, 'aria-label': `${block.label} usage` },
    h('span', { class: 'usage-provider' }, block.label),
    h('div', { class: 'usage-bars' },
      block.bars.map(barElement),
      block.note === null ? null : h('span', { class: 'usage-note' }, block.note)))

// draws the strip from the server's answer, or says it could not be read
export const renderUsage = (strip: HTMLElement, view: UsageView | null, nowMs: number, timeZone?: string): void => {
  strip.hidden = false
  if (view === null) {
    strip.replaceChildren(h('span', { class: 'usage-note' }, 'Usage could not be read.'))
    return
  }
  strip.replaceChildren(...usageBlocks(view, nowMs, timeZone).map(blockElement))
}

// asks the server now and then every usagePollMs while the page is open; an answer that is not JSON leaves a short line, never a broken strip
export const mountUsageStrip = (doc: Document, fetcher: typeof fetch = fetch): (() => void) => {
  const strip = doc.getElementById('usage-strip')
  if (strip === null) return () => {}
  const load = async (): Promise<void> => {
    let view: UsageView | null = null
    try {
      const response = await fetcher(usageRoute, { cache: 'no-store' })
      if (response.ok) view = await response.json() as UsageView
    } catch {
      view = null
    }
    renderUsage(strip, view, Date.now())
  }
  void load()
  const timer = setInterval(() => {
    if (doc.visibilityState !== 'hidden') void load()
  }, usagePollMs)
  return () => clearInterval(timer)
}
