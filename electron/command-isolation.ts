import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'

const bwrap = '/usr/bin/bwrap'
const base = ['--unshare-all','--unshare-user','--disable-userns','--die-with-parent','--new-session',
  '--cap-drop','ALL','--clearenv','--dev','/dev','--proc','/proc','--tmpfs','/tmp',
  '--setenv','HOME','/tmp','--setenv','PATH','/usr/bin:/bin','--setenv','LANG','C.UTF-8']
function isolationArgs() {
  const args = [...base]
  for (const dir of ['/usr','/bin','/lib','/lib64']) {
    if (fs.existsSync(dir)) args.push('--ro-bind',dir,dir)
  }
  return args
}
let supported: boolean | undefined
export function isolationAvailable() {
  if (process.platform !== 'linux') return false
  if (supported === undefined) {
    const probe = spawnSync(bwrap,[...isolationArgs(),'--','/bin/bash','--noprofile','--norc','-c','exit 0'],
      {env:{},timeout:3000,stdio:'ignore'})
    supported = !probe.error && probe.status === 0
  }
  return supported
}

// Only simple inspection commands qualify. Arbitrary scripts, interpreters,
// shell expansions, pipelines and custom templates always need host approval.
export function isolatedInspection(command: string, workspace: string): boolean {
  if (!/^(?:pwd|ls|wc|head|tail|cat|stat|du|uname|whoami|id|date|echo)(?:[ \t]+[\p{L}\p{N}_.:/+-]+)*$/u.test(command.trim())) return false
  if (process.platform !== 'linux') return false
  const root = fs.realpathSync(workspace)
  const home = fs.realpathSync(os.homedir())
  return root !== '/' && root !== home && !home.startsWith(root + '/') && isolationAvailable()
}
export function isolatedLaunch(command: string, workspace: string, cwd: string) {
  const relative = path.relative(fs.realpathSync(workspace), fs.realpathSync(cwd))
  if (relative === '..' || relative.startsWith('../') || path.isAbsolute(relative) || !isolatedInspection(command,workspace))
    throw new Error('Invalid isolated command or working directory')
  // Mount the project read-only alongside system binaries, without the host network.
  const args = [...isolationArgs(),'--ro-bind',workspace,'/project','--chdir',path.join('/project',relative),
    '--','/bin/bash','--noprofile','--norc','-o','pipefail','-c',command]
  return { file:bwrap, args }
}
