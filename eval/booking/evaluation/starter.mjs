/** Each date is a valid ISO calendar day (YYYY-MM-DD), check-in before checkout. */
export function overlaps(start, end, otherStart, otherEnd) {
  return start >= otherStart && start <= otherEnd;
}
