/** Some model templates allow only one initial system message. Keep the
 * application's separate policy/project messages in storage and merge only the
 * leading block at the inference boundary, without moving later instructions.
 */
export function mergeLeadingSystemMessages<T extends { role: string; content?: string }>(messages: T[]): T[] {
  let count = 0
  while (count < messages.length && messages[count].role === 'system') count++
  if (count < 2) return messages
  return [{ ...messages[0], content: messages.slice(0, count).map(m => m.content ?? '').join('\n\n') }, ...messages.slice(count)]
}
