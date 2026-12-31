export function nightly(total: number, nights: number, index: number): number {
  return Math.floor(total / nights) + (index < total % nights ? 1 : 0)
}
