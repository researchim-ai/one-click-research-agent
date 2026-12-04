export class LlmHttpError extends Error {
  constructor(readonly status: number, readonly body: string) {
    super(`HTTP ${status}: ${body.slice(0, 500)}`)
    this.name = 'LlmHttpError'
  }
}

/** A status code alone never proves context overflow. Sampler/schema errors must
 * not destroy history or repeat an unchanged invalid request.
 */
export function classifyLlmError(error: unknown): 'grammar' | 'context' | 'other' {
  const text = error instanceof LlmHttpError ? error.body : error instanceof Error ? error.message : String(error)
  if (/failed to parse grammar|error parsing grammar|grammar (?:compilation|parse|parsing) (?:failed|error)|repetition exceeds sane defaults/i.test(text)) return 'grammar'
  if (/\bcontext (?:window|length|size|limit|capacity|budget)\b.{0,100}\b(?:exceed|overflow|too (?:large|long)|exhaust|insufficient)/i.test(text)
    || /\b(?:exceed\w*|overflow\w*)\b.{0,60}\b(?:available context|context (?:window|length|size|limit)|n_ctx)\b/i.test(text)
    || /\b(?:prompt|input)\b.{0,60}\btoo (?:large|long)\b.{0,60}\b(?:context|n_ctx)\b/i.test(text)
    || /\bn_ctx\b.{0,80}\b(?:exceed|overflow|too (?:large|long))/i.test(text)) return 'context'
  return 'other'
}
