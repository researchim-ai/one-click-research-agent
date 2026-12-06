// Real isolated Electron browser against an in-process local fixture. No external
// websites, model, GPU computation, user browser profile or visible window.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
if (!process.versions.electron) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-browser-check-'))
  try {
    require('esbuild').buildSync({ entryPoints: [path.resolve(__dirname, '../electron/agent-browser.ts')], outfile: path.join(tmp, 'browser.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['electron'] })
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
    require('node:child_process').execFileSync(require('electron'), ['--no-sandbox', '--disable-gpu', __filename, '--fixture-bundle=' + path.join(tmp, 'browser.cjs')], { env, stdio: 'inherit', timeout: 30000 })
  } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
} else {
  const { app, BrowserWindow } = require('electron')
  app.on('window-all-closed', () => {})
  app.disableHardwareAcceleration()
  app.commandLine.appendSwitch('disable-gpu')
  const { AgentBrowser } = require(process.argv.find(arg => arg.startsWith('--fixture-bundle=')).slice('--fixture-bundle='.length))
  let browser, server
  app.whenReady().then(async () => {
    server = require('node:http').createServer((_request, response) => {
      response.setHeader('content-type', 'text/html; charset=utf-8')
      response.end('<!doctype html><title>Local fixture</title><input aria-label="Query"><button onclick="document.querySelector(\'p\').textContent=\'RESULT:\'+document.querySelector(\'input\').value">Search</button><button onclick="window.open(\'http://127.0.0.1/\')">Popup</button><select aria-label="Filter"><option value="old">Old</option><option value="new">New</option></select><p>READY</p><div id="node"></div><script>document.getElementById("node").textContent="Node access: "+typeof require</script>')
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    browser = new AgentBrowser()
    const first = JSON.parse(await browser.action({ action: 'open', url: 'http://127.0.0.1:' + server.address().port }))
    assert.match(first.text, /Node access: undefined/)
    const input = first.elements.find(e => e.label === 'Query')
    const filled = JSON.parse(await browser.action({ action: 'fill', snapshot_id: first.snapshot_id, element_id: input.element_id, value: 'literal " query' }))
    await assert.rejects(browser.action({ action: 'click', snapshot_id: first.snapshot_id, element_id: 2 }), /Stale snapshot/)
    const clicked = JSON.parse(await browser.action({ action: 'click', snapshot_id: filled.snapshot_id, element_id: filled.elements.find(e => e.label === 'Search').element_id }))
    assert.match(clicked.text, /RESULT:literal " query/)
    const selected = JSON.parse(await browser.action({ action: 'select', snapshot_id: clicked.snapshot_id, element_id: clicked.elements.find(e => e.label === 'Filter').element_id, value: 'new' }))
    assert.equal(selected.elements.find(e => e.label === 'Filter').options[1].value, 'new')
    await browser.action({ action: 'scroll', pixels: 500 })
    const latest = JSON.parse(await browser.action({ action: 'snapshot' }))
    await browser.action({ action: 'click', snapshot_id: latest.snapshot_id, element_id: latest.elements.find(e => e.label === 'Popup').element_id })
    assert.equal(BrowserWindow.getAllWindows().length, 1, 'Popups must be denied')
    await assert.rejects(browser.action({ action: 'open', url: 'file:///etc/passwd' }), /HTTP/)
    await browser.action({ action: 'close' })
    assert.equal(BrowserWindow.getAllWindows().length, 0)
    await browser.action({ action: 'open', url: 'http://127.0.0.1:' + server.address().port })
    browser.close(); await new Promise(resolve => server.close(resolve))
    process.stdout.write(JSON.stringify({ browser: 'ok', actualDOM: true, fillAndClick: 'ok', staleTargets: 'rejected', nodeIntegration: false, popups: 'denied', externalNetwork: false }) + '\n', () => app.exit(0))
  }).catch(error => {
    browser?.close(); server?.close()
    process.stderr.write((error.stack || String(error)) + '\n', () => app.exit(1))
  })
}
