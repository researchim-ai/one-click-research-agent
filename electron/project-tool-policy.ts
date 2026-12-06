import { AsyncLocalStorage } from 'node:async_hooks'
interface Policy { deniedTools: readonly string[]; approvalTools: readonly string[] }
const policies = new AsyncLocalStorage<Policy>()
const permits = new AsyncLocalStorage<{ name: string; used: boolean }>()
export const withProjectToolPolicy = <T>(policy: Policy, action: () => T): T => policies.run(policy, action)
/** A permit covers exactly one explicit, already-approved dispatch, not nested tools. */
export const withProjectToolPermit = <T>(name: string, action: () => T): T => permits.run({ name, used: false }, action)
export function projectToolError(name: string): string | null {
  const policy = policies.getStore()
  if (!policy) return null
  const aliases = name === 'start_job' ? [name, 'execute_command'] : name === 'apply_patch' ? [name, 'write_file', 'edit_file', 'delete_file'] : [name]
  if (aliases.some(n => policy.deniedTools.includes(n))) return `Error: project policy denies tool ${name}`
  if (!aliases.some(n => policy.approvalTools.includes(n))) return null
  const permit = permits.getStore()
  if (permit?.name === name && !permit.used) { permit.used = true; return null }
  return `Error: project policy requires explicit user approval for ${name}; automatic or nested execution was blocked. Request this tool explicitly through the agent.`
}
