/** x in percent of the chart width, and the value there. */
export type Point = readonly [x: number, value: number]

export interface ChartLine {
  points: readonly Point[]
  tone?: 'now' | 'next'
}

export interface ChartRange {
  from: number
  to: number
  low: number
  high: number
  tone?: 'now' | 'next'
}

export interface ChartLabel {
  x: number
  value: number
  text: string
  align?: 'start' | 'center' | 'end'
  side?: 'above' | 'middle' | 'below'
  tone?: 'now' | 'next'
}

export const toPercent = (value: number, low: number, high: number) =>
  ((high - value) / (high - low)) * 100

/** An example line through the given points. It is the same in each build. */
export function exampleLine(points: readonly Point[], noise: number, seed = 1): Point[] {
  let state = seed
  const random = () => (state = (state * 48_271) % 2_147_483_647) / 2_147_483_647 - 0.5
  const between = ([x0, v0]: Point, [x1, v1]: Point, size: number): Point[] => {
    if (x1 - x0 < 1.2) return []
    const middle: Point = [(x0 + x1) / 2, (v0 + v1) / 2 + random() * size]
    return [
      ...between([x0, v0], middle, size * 0.62),
      middle,
      ...between(middle, [x1, v1], size * 0.62),
    ]
  }
  return points.flatMap((point, i) =>
    i === 0 ? [point] : [...between(points[i - 1], point, noise), point],
  )
}
