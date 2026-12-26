import { describe, expect, it } from 'vitest'
import {
  clampWindowBounds,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
} from '../src/main/window-bounds.js'

describe('clampWindowBounds', () => {
  const primary = { x: 0, y: 0, width: 1440, height: 900 }
  const secondary = { x: 1440, y: 0, width: 1920, height: 1080 }

  it('centers default dimensions on primary display when no saved bounds exist', () => {
    const bounds = clampWindowBounds(undefined, [primary], primary)
    expect(bounds.width).toBe(DEFAULT_WINDOW_WIDTH)
    expect(bounds.height).toBe(DEFAULT_WINDOW_HEIGHT)
    expect(bounds.x).toBe(80)
    expect(bounds.y).toBe(40)
  })

  it('preserves valid position on a connected secondary monitor', () => {
    const bounds = clampWindowBounds({ x: 1600, y: 100, width: 1200, height: 800 }, [primary, secondary], primary)
    expect(bounds).toEqual({ x: 1600, y: 100, width: 1200, height: 800, maximized: false })
  })

  it('recovers off-screen window back onto primary display after monitor disconnect', () => {
    const bounds = clampWindowBounds({ x: 2400, y: 100, width: 1200, height: 800 }, [primary], primary)
    expect(bounds.x).toBe(120)
    expect(bounds.y).toBe(50)
    expect(bounds.width).toBe(1200)
    expect(bounds.height).toBe(800)
  })

  it('enforces minimum window size bounds', () => {
    const bounds = clampWindowBounds({ x: 50, y: 50, width: 300, height: 200 }, [primary], primary)
    expect(bounds.width).toBe(MIN_WINDOW_WIDTH)
    expect(bounds.height).toBe(MIN_WINDOW_HEIGHT)
  })
})
