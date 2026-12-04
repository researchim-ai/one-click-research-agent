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

// Resolve the real CLI and YAML together: --arm64 alone does not override
// explicit target.arch entries in electron-builder 25.
function plan(command: string, platform: any, section: string) {
  const cli = command.slice(command.indexOf('electron-builder') + 'electron-builder'.length).trim().split(/\s+/)
  const args = configureBuildCommand(createYargs()).exitProcess(false).parse(cli)
  const raw = normalizeOptions(args).targets.get(platform)
  return computeArchToTargetNamesMap(raw, { platformSpecificBuildOptions: config[section] }, platform)
}

for (const [section, platform, targets] of [
  ['linux', Platform.LINUX, ['AppImage', 'deb', 'tar.gz']],
  ['mac', Platform.MAC, ['dmg', 'zip']],
] as const) {
  for (const arch of ['x64', 'arm64']) {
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
