const DAY_MS = 24 * 60 * 60 * 1000

export function daysFrom(start: string, length: number): string[] {
  if (!Number.isInteger(length) || length < 1 || length > 366) {
    throw new RangeError('Length must be an integer from 1 to 366')
  }
  if (typeof start !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(start)) {
    throw new RangeError('Start must be a canonical date')
  }

  const timestamp = Date.parse(`${start}T00:00:00.000Z`)
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== start) {
    throw new RangeError('Start must be a valid date')
  }

  return Array.from({length}, (_, index) =>
    new Date(timestamp + index * DAY_MS).toISOString().replace(/T.*/, '')
  )
}
