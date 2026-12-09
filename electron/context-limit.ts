/** A training/evaluation client can use a smaller context than the server's
 * physical allocation. It must never claim a larger context than the server. */
export function effectiveContextSize(actual: number, limit?: number): number {
  if (!Number.isInteger(actual) || actual <= 0) throw new Error('Server did not report a valid context size')
  if (limit === undefined) return actual
  if (!Number.isInteger(limit) || limit <= 0) throw new Error('Context limit must be a positive integer')
  return Math.min(actual, limit)
}
