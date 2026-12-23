import { expect, it, vi } from 'vitest'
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

// Resolve the real CLI and YAML together: --arm64 alone does not override
// explicit target.arch entries in electron-builder 25.
function plan(command: string, platform: any, section: string) {
  const cli = command.replace(/^.*?electron-builder(?:\/cli\.js)?\s+/, '').split(/\s+/)
  const args = configureBuildCommand(createYargs()).exitProcess(false).parse(cli)
  const raw = normalizeOptions(args).targets.get(platform)
  return computeArchToTargetNamesMap(raw, { platformSpecificBuildOptions: config[section] }, platform)
}

for (const [section, platform, targets] of [
  ['linux', Platform.LINUX, ['AppImage', 'deb', 'tar.gz']],
  ['mac', Platform.MAC, ['dmg', 'zip']],
] as const) {
  for (const arch of section === 'mac' ? ['arm64'] : ['x64', 'arm64']) {
    it(`packages only ${section}/${arch} on its matrix runner`, () => {
      const step = workflow.jobs[section === 'mac' ? 'build-macos' : 'build-linux'].steps.find(
        (s: any) => s.run?.startsWith(`npm run package:${section}`),
      )
      expect(step).toBeDefined()
      const suffix = step.run.split(' -- ')[1].replace('${{ matrix.arch }}', arch)
      const result = plan(`${pkg.scripts[`package:${section}`]} ${suffix}`, platform, section)
      expect([...result.keys()]).toEqual([Arch[arch]])
      expect(result.get(Arch[arch])).toEqual(targets)
    })
  }
}

it.each([
  ['Windows x64 setup and portable', 'x64', ['nsis', 'portable']],
  ['Windows ARM64 setup', 'arm64', ['nsis']],
])('isolates the %s build', (name, arch, targets) => {
  const step = workflow.jobs['build-windows'].steps.find((s: any) => s.name === name)
  const result = plan(step.run, Platform.WINDOWS, 'win')
  expect([...result.keys()]).toEqual([Arch[arch as string]])
  expect(result.get(Arch[arch as string])).toEqual(targets)
})

it('gives Windows setup and portable distinct artifact names', () => {
  const variables: Record<string, string> = { name: pkg.name, version: pkg.version, arch: 'x64', ext: 'exe' }
  const expand = (template: string) => template.replace(/\$\{(\w+)\}/g, (_: string, key: string) =>
    variables[key])
  expect(expand(config.nsis.artifactName)).not.toBe(expand(config.portable.artifactName))
})

it('selects a native Linux ARM64 FPM bundle for deb packaging', async () => {
  const arch = Object.getOwnPropertyDescriptor(process, 'arch')!
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const download = require('app-builder-lib/out/binDownload')
  const fetchBundle = vi.spyOn(download, 'getBinFromUrl').mockResolvedValue('/fixture/fpm')
  vi.stubEnv('USE_SYSTEM_FPM', undefined)
  vi.stubEnv('CUSTOM_FPM_PATH', undefined)
  try {
    Object.defineProperty(process, 'arch', { value: 'arm64' })
    Object.defineProperty(process, 'platform', { value: 'linux' })
    await require('app-builder-lib/out/toolsets/linux').getFpmPath()
    expect(fetchBundle).toHaveBeenCalledWith(
      'fpm@2.1.4', 'fpm-1.17.0-ruby-3.4.3-linux-arm64v8.7z', expect.any(String),
    )
  } finally {
    Object.defineProperty(process, 'arch', arch)
    Object.defineProperty(process, 'platform', platform)
    fetchBundle.mockRestore()
    vi.unstubAllEnvs()
  }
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
    for (const arch of platform === 'mac' ? ['arm64'] : ['x64', 'arm64']) {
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

it('ships the macOS release only for Apple Silicon', () => {
  expect(workflow.jobs['build-macos'].strategy.matrix.include.map((job: any) => job.arch)).toEqual(['arm64'])
  expect(config.mac.target[0].arch).toEqual(['arm64'])
})
