import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

function readVars(css: string, marker: string): Record<string, string> {
  const start = css.indexOf(marker)
  const open = css.indexOf('{', start)
  const close = css.indexOf('}', open)
  const body = css.slice(open + 1, close)
  const vars: Record<string, string> = {}
  for (const match of body.matchAll(/--([a-z0-9-]+):\s*([^;]+);/gi)) {
    const name = match[1]
    const value = match[2]
    if (name && value) vars[name] = value.trim()
  }
  return vars
}

function luminance(color: string): number {
  const hex = color.replace('#', '')
  const parts = [hex.slice(0, 2), hex.slice(2, 4), hex.slice(4, 6)].map((part) =>
    Number.parseInt(part, 16),
  )
  const channels = parts.map((value) => {
    const channel = value / 255
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  const [red = 0, green = 0, blue = 0] = channels
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

function contrast(first: string, second: string): number {
  const a = luminance(first)
  const b = luminance(second)
  const lighter = Math.max(a, b)
  const darker = Math.min(a, b)
  return (lighter + 0.05) / (darker + 0.05)
}

const css = readFileSync('src/index.css', 'utf8')
const light = readVars(css, ':root')
const dark = readVars(css, '[data-theme="dark"]')

describe('контраст темы', () => {
  it('--muted в светлой теме читается на реальных фонах (≥ 4.5:1)', () => {
    const muted = light.muted ?? ''
    expect(muted).toMatch(/^#/)
    for (const background of ['surface', 'surface-2', 'surface-3', 'bg', 'accent-soft']) {
      const color = light[background] ?? ''
      expect(contrast(muted, color), `--muted на --${background}`).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('--accent-ink в тёмной теме читается на реальных фонах (≥ 4.5:1)', () => {
    const accentInk = dark['accent-ink'] ?? ''
    expect(accentInk).toMatch(/^#/)
    for (const background of ['surface', 'surface-2', 'surface-3', 'accent-soft', 'bg']) {
      const color = dark[background] ?? ''
      expect(contrast(accentInk, color), `--accent-ink на --${background}`).toBeGreaterThanOrEqual(
        4.5,
      )
    }
  })

  it('--accent-hover в тёмной теме остаётся тёмным для белого текста (≥ 4.5:1)', () => {
    const hover = dark['accent-hover'] ?? ''
    expect(hover).toMatch(/^#/)
    expect(contrast('#ffffff', hover)).toBeGreaterThanOrEqual(4.5)
  })
})
