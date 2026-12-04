import fs from 'node:fs'
import path from 'node:path'

/** Normalize aliases used for identity, preserving case-sensitive directory names. */
export function normalizeWorkspaceIdentity(realPath: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return path.posix.normalize(realPath)
  let normalized = path.win32.normalize(realPath)
  if (normalized.startsWith('\\\\?\\UNC\\')) normalized = '\\\\' + normalized.slice(8)
  else if (/^\\\\\?\\[a-z]:\\/i.test(normalized)) normalized = normalized.slice(4)
  return normalized.replace(/^[a-z]:/, drive => drive.toUpperCase())
}

/** macOS /var and /private/var, symlinks, and Windows drive aliases share state. */
export function canonicalWorkspaceIdentity(workspace: string): string {
  const resolved = path.resolve(workspace)
  const physical = fs.existsSync(resolved) ? fs.realpathSync.native(resolved) : resolved
  return normalizeWorkspaceIdentity(physical)
}
