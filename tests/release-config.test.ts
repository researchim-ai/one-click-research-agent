import { expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { load } = require('js-yaml')
const { createYargs, configureBuildCommand, normalizeOptions } = require('electron-builder/out/builder')
const { computeArchToTargetNamesMap } = require('app-builder-lib/out/targets/targetFactory')
const { Platform } = require('app-builder-lib')
const { Arch } = require('builder-util')
const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const config = load(readFileSync('electron-builder.yml', 'utf8'))
const workflow = load(readFileSync('.github/workflows/release.yml', 'utf8'))

it('allows pinned native dependency installation scripts with current npm',()=>{
  const lock=JSON.parse(readFileSync('package-lock.json','utf8'))
  for(const name of ['node-pty','esbuild','electron-winstaller']){
    expect(pkg.allowScripts[`${name}@${lock.packages[`node_modules/${name}`].version}`]).toBe(true)
  }
})

it('validates the complete packaging configuration against the installed builder schema', async () => {
  const { validateConfiguration } = require('app-builder-lib/out/util/config/config')
  const { DebugLogger } = require('builder-util')
  await expect(validateConfiguration(config, new DebugLogger(false))).resolves.toBeUndefined()
})

// Resolve the CLI and YAML together using the installed builder.
function plan(command: string, platform: any, section: string) {
  const cli = command.replace(/^.*?electron-builder(?:\/cli\.js)?\s+/, '').split(/\s+/)
  const args = configureBuildCommand(createYargs()).exitProcess(false).parse(cli)
  const raw = normalizeOptions(args).targets.get(platform)
  return computeArchToTargetNamesMap(raw, { platformSpecificBuildOptions: config[section] }, platform)
}

const desktops = [
  ['linux', Platform.LINUX, 'linux', 'x64', ['AppImage', 'deb'], ['x86_64.AppImage', 'amd64.deb']],
  ['mac', Platform.MAC, 'macos', 'arm64', ['dmg'], ['arm64.dmg']],
  ['win', Platform.WINDOWS, 'windows', 'x64', ['nsis', 'portable'], ['x64-setup.exe', 'x64-portable.exe']],
] as const

for (const [section, platform, os, arch, targets, suffixes] of desktops) {
  it(`packages only ${section}/${arch} locally and on the release runner`, () => {
    const job = workflow.jobs['build-' + os]
    expect(job.strategy?.matrix).toBeUndefined()
    const commands = job.steps.map((s: any) => s.run ?? '')
    expect(commands).toContain(`npm run package:${section} -- --publish never`)
    const expected = [[Arch[arch], targets]]
    expect([...plan(pkg.scripts['package:' + section], platform, section)]).toEqual(expected)
    expect([...plan(pkg.scripts['package:all'], platform, section)]).toEqual(expected)
    const upload = job.steps.find((s: any) => s.with?.name === `desktop-${os}-${arch}`)
    expect(upload.with.path.trim().split(/\r?\n/)).toEqual(suffixes.map(s => 'release/*-' + s))
  })
}

it('gives Windows setup and portable distinct artifact names', () => {
  const variables: Record<string, string> = { name: pkg.name, version: pkg.version, arch: 'x64', ext: 'exe' }
  const expand = (template: string) => template.replace(/\$\{(\w+)\}/g, (_: string, key: string) =>
    variables[key])
  expect(expand(config.nsis.artifactName)).not.toBe(expand(config.portable.artifactName))
})

it('limits publication and the download menu to the same five desktop packages', () => {
  const steps = workflow.jobs.release.steps
  const packages = steps.find((s: any) => s.id === 'packages')
  const publish = steps.find((s: any) => s.uses?.startsWith('softprops/action-gh-release@'))
  expect(publish.with.files).toBe('${{ steps.packages.outputs.files }}')
  const names = desktops.flatMap(d => [...d[5]]).sort()
  const web = readFileSync('web/app.js', 'utf8')
  const links = Array.from(web.matchAll(/\['([^']+\.(?:exe|AppImage|deb|dmg|zip|tar\.gz))',/g), m => m[1])
  expect(links.sort()).toEqual(names)
  expect(packages.run.match(/-\{([^{}]+)\}/)?.[1].split(',').sort()).toEqual(names)
})

it('rejects workspace leaks and missing runtime assets in packaged archives', () => {
  const { verifyContents } = require('../build/afterPack.cjs')
  const entries = ['/package.json', '/dist/index.html', '/dist-electron/main.js', '/dist-electron/preload.js',
    ...['typescript.js', 'lib.esnext.full.d.ts', 'lib.es5.d.ts', 'lib.dom.d.ts'].map(file => '/node_modules/typescript/lib/' + file)]
  expect(() => verifyContents(entries.map(file => file.replaceAll('/', '\\')))).not.toThrow()
  for (const extra of ['/.research/chat.json', '/.env', '/dist/main.js.map', '/dist-electron/agent-worker.js', '/node_modules/monaco-editor']) {
    expect(() => verifyContents([...entries, extra])).toThrow('Unexpected packaged file')
  }
  expect(() => verifyContents(entries.slice(0, -1))).toThrow('lib.dom.d.ts')
})

it('retains the correct terminal binaries for each release target', () => {
  const { FileMatcher } = require('app-builder-lib/out/fileMatcher')
  for (const [platform, native] of Object.entries({ linux: 'linux', win: 'win32', mac: 'darwin' })) {
    for (const arch of config[platform].target[0].arch) {
      const patterns = ['**/*', ...config.files, ...config[platform].files]
      const filter = new FileMatcher(process.cwd(), process.cwd(),
        (s: string) => s.replaceAll('${arch}', arch), patterns).createFilter()
      const included = (suffix: string) => filter('file', {
        moduleFullFilePath: 'node_modules/node-pty/' + suffix, isDirectory: () => false,
      })
      expect(included('build/Release/pty.node')).toBe(true)
      for (const os of ['win32', 'darwin']) for (const cpu of ['x64', 'arm64']) {
        expect(included(`prebuilds/${os}-${cpu}/pty.node`)).toBe(native === os && cpu === arch)
      }
    }
  }
})
