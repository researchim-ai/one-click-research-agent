import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
await build({ entryPoints: ['electron/headless.ts'], outfile: process.env.OCA_ENGINE_BUNDLE_PATH || 'dist-headless/engine.cjs',
  platform: 'node', target: 'node20', format: 'cjs', bundle: true, packages: 'external', sourcemap: true,
  // Native import() resolves from the generated file, bypassing the
  // project-root require below when a CLI run lives outside the repo.
  supported: { 'dynamic-import': false },
  // Results may live outside the repo; resolve external dependencies from this installation.
  banner: { js: `var require = require('node:module').createRequire(${JSON.stringify(fileURLToPath(new URL('../package.json', import.meta.url)))});` },
})
