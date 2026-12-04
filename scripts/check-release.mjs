import { readFileSync } from 'node:fs'

const root = new URL('../', import.meta.url)
const read = name => JSON.parse(readFileSync(new URL(name, root), 'utf8'))
const pkg = read('package.json')
const lock = read('package-lock.json')
const version = pkg.version

if (!/^\d+\.\d+\.\d+$/.test(version)) {
  throw new Error(`Expected a stable release version, received ${version}`)
}
if (lock.version !== version || lock.packages?.['']?.version !== version) {
  throw new Error('package.json and package-lock.json versions must match')
}
const ref = process.env.GITHUB_REF || ''
if (ref.startsWith('refs/tags/') && ref !== `refs/tags/v${version}`) {
  throw new Error(`Tag ${ref} does not match package version v${version}`)
}
const notes = readFileSync(new URL('CHANGELOG.md', root), 'utf8')
if (!notes.includes(`## ${version} —`)) {
  throw new Error(`CHANGELOG.md is missing release ${version}`)
}
for (const name of ['README.md', 'README_EN.md']) {
  if (!readFileSync(new URL(name, root), 'utf8').includes(`**${version}**`)) {
    throw new Error(`${name} is missing the current version ${version}`)
  }
}
console.log(`Release v${version}: package, lockfile, notes and tag agree`)
