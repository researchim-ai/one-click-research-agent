/** Compatibility patch for the exact, hash-verified SearXNG source we install.
 * pwd is used only to add POSIX account details to a failed Valkey connection
 * log. Keep that diagnostic on POSIX; Windows must not require a fake pwd module.
 * Bump this revision whenever the installed source transformation changes. */
export const NATIVE_SEARCH_COMPAT_VERSION = 'compat2'

/** Official source archives have no .git directory. Freeze provenance before
 * setup.py imports searx.version; end users must not need Git installed. */
export function frozenSearxngVersion(commit:string):string {
  if(!/^[a-f0-9]{40}$/.test(commit))throw new Error('Invalid pinned SearXNG commit')
  return `# SPDX-License-Identifier: AGPL-3.0-or-later
# Frozen from the hash-verified source archive by the private runtime installer.
VERSION_STRING = ${JSON.stringify('oca-'+commit.slice(0,12))}
VERSION_TAG = ${JSON.stringify('0+oca.'+commit.slice(0,12))}
DOCKER_TAG = ${JSON.stringify('oca-'+commit.slice(0,12))}
GIT_URL = "https://github.com/searxng/searxng"
GIT_BRANCH = ${JSON.stringify(commit)}
`
}

export function portableValkeySource(source: string): string {
  const marker = '# OCA: optional POSIX account diagnostics'
  const importBlock = 'import pwd\n'
  const loggingBlock = `        _pw = pwd.getpwuid(os.getuid())
        logger.exception("[%s (%s)] can't connect valkey DB ...", _pw.pw_name, _pw.pw_uid)`
  if (source.includes(marker)) return source
  if (source.split(importBlock).length !== 2 || source.split(loggingBlock).length !== 2) {
    throw new Error('Unsupported SearXNG valkeydb.py: compatibility patch does not match the pinned source')
  }
  return source.replace(importBlock, `${marker}
try:
    import pwd
except ImportError:
    pwd = None
`).replace(loggingBlock, `        if pwd is not None and hasattr(os, 'getuid'):
            _pw = pwd.getpwuid(os.getuid())
            logger.exception("[%s (%s)] can't connect valkey DB ...", _pw.pw_name, _pw.pw_uid)
        else:
            _user = os.environ.get('USERNAME') or os.environ.get('USER') or 'unknown'
            logger.exception("[%s] can't connect valkey DB ...", _user)`)
}
