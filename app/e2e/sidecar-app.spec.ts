import { expect, test, type ElectronApplication } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { depsKey, envDir, markReady } from '../src/main/deps-env'
import { launch, navTo, openProject, python, scripts, synthProject } from './helpers'
import { gzipDeterministic, packEntries } from '../scripts/kordoc-bundle/tar.mjs'

for (const recovery of ['retry_stop', 'external_cleanup'] as const) {
  test(`설정은 종료 오류를 버리지 않고 ${recovery} 복구 조작을 알린다`, async () => {
    const { electronApp, page } = await launch()
    try {
      await navTo(page, '설정')
      await page.locator('dialog[open] nav').getByRole('button', { name: 'Python 실행기', exact: true }).click()
      const pythonCard = page.locator('section.card', { has: page.getByRole('heading', { name: 'Python 실행기', exact: true }) })
      await pythonCard.locator('details.disclosure > summary').click()
      await electronApp.evaluate(({ ipcMain }, recovery) => {
        const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...args: unknown[]) => unknown> })._invokeHandlers
        const real = handlers.get('sidecar:restart')!
        const gate = Promise.withResolvers<void>()
        const state = globalThis as typeof globalThis & { finishStopFailure?: () => void }
        state.finishStopFailure = gate.resolve
        let first = true
        ipcMain.removeHandler('sidecar:restart')
        ipcMain.handle('sidecar:restart', async (...args: unknown[]) => {
          if (!first) return real(...args)
          first = false
          await gate.promise
          return { error: { code: 'sidecar_stop_timeout', message: 'controlled shutdown deadline', data: { recovery } } }
        })
      }, recovery)
      const restart = pythonCard.getByRole('button', { name: '적용·재시작', exact: true })
      await restart.click()
      await expect(restart).toBeDisabled()
      await electronApp.evaluate(() => {
        const state = globalThis as typeof globalThis & { finishStopFailure?: () => void }
        state.finishStopFailure!()
      })
      const error = pythonCard.getByRole('alert')
      await expect(error).toBeVisible()
      await expect(restart).toBeEnabled()
      if (recovery === 'retry_stop') {
        await expect(error).toContainText('종료를 다시 시도')
        await expect(error).not.toContainText('컴퓨터를 다시 시작')
      } else {
        await expect(error).toContainText('컴퓨터를 다시 시작')
        await expect(error).toContainText('앱만 다시 켜서는')
        await expect(error).not.toContainText('종료를 다시 시도')
      }
      await restart.click() // successful real restart clears the failed action, not just its raw text
      await expect(restart).toBeEnabled()
      await expect(error).toHaveCount(0)
      expect((await page.evaluate(() => window.knuaf.sidecarInfo())).running).toBe(true)
    } finally { await electronApp.close() }
  })
}

test('실제 Python 시작·동시 폴더 열기·재시작·앱 종료 뒤 모든 소유 PID가 정리된다', async () => {
  test.skip(process.platform === 'win32', 'POSIX wrapper; Windows launcher/base는 통합 설치본 실기기 확인')
  const dir = mkdtempSync(join(tmpdir(), 'kd-sidecar-app-'))
  const pidsFile = join(dir, 'pids.txt')
  const wrapper = join(dir, 'python')
  const program = join(dir, 'run.py')
  writeFileSync(program, `import os, runpy, sys\nsys.path.insert(0, os.getcwd())\nwith open(${JSON.stringify(pidsFile)}, 'a') as f: f.write(str(os.getpid()) + '\\n')\nsys.argv = sys.argv[2:]\nrunpy.run_module('knuaf_sidecar', run_name='__main__')\n`)
  // Preparation also uses KNUAF_PYTHON. Only sidecar starts belong in the PID log.
  writeFileSync(wrapper, `#!/bin/sh\nif [ "$1" = '-m' ] && [ "$2" = 'knuaf_sidecar' ]; then\n  exec '${python}' '${program}' "$@"\nfi\nexec '${python}' "$@"\n`, { mode: 0o755 })
  const root = synthProject()
  // Start with real packages in app data, so first-time preparation doesn't add a restart to this PID test.
  const userData = join(dir, 'userData'), depsRoot = join(userData, 'deps')
  const key = depsKey(scripts, wrapper)
  execFileSync(python, [join(scripts, 'gg_deps.py'), 'ensure', root], {
    timeout: 60_000,
    env: { ...process.env, KNUAF_DEPS_VENV: envDir(depsRoot, key), KNUAF_DEPS_VENV_READONLY: '0' }
  })
  markReady(depsRoot, key)
  const { electronApp, page } = await launch({ userData, env: { KNUAF_PYTHON: wrapper } })
  let closed = false
  const pids = () => readFileSync(pidsFile, 'utf8').trim().split('\n').map(Number)
  const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
  try {
    await openProject(page, root)
    const initial = pids()
    expect(initial).toHaveLength(1)
    expect(alive(initial[0])).toBe(true)
    const concurrent = await page.evaluate(async root => Promise.all([
      window.knuaf.openProject(root), window.knuaf.openProject(root)
    ]), root)
    expect(concurrent.every(result => !result.error)).toBe(true)
    expect(pids()).toEqual(initial)
    const restarted = await page.evaluate(() => window.knuaf.sidecarRestart())
    expect(restarted.result?.running).toBe(true)
    const after = pids()
    expect(after).toHaveLength(2)
    expect(alive(after[0])).toBe(false)
    expect(alive(after[1])).toBe(true)
    const hello = await page.evaluate(() => window.knuaf.call('sys.hello', {}))
    expect(hello.error).toBeUndefined()
    expect(hello.result).toMatchObject({ interpreter_kind: 'env' })
    await electronApp.close(); closed = true
    expect(after.filter(alive)).toEqual([])
  } finally {
    if (!closed) await electronApp.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

for (const phase of ['ready', 'methods.list'] as const) {
  test(`F-IMPL-01 실제 Electron 종료는 ${phase} 무응답 Python을 중단·정리한다`, async () => {
    test.skip(process.platform === 'win32', 'POSIX wrapper; Windows 실기기 판정 아님')
    const dir = mkdtempSync(join(tmpdir(), 'kd-sidecar-stalled-'))
    const pidFile = join(dir, 'phase.pid')
    const program = join(dir, 'stall.py')
    const wrapper = join(dir, 'python')
    const waitForMethods = phase === 'methods.list'
      ? `print('{\"event\":\"ready\",\"data\":{}}', flush=True)\nrequest = json.loads(sys.stdin.readline())\nassert request['method'] == 'methods.list'\n`
      : ''
    writeFileSync(program, `import json, os, sys, time\n${waitForMethods}with open(${JSON.stringify(pidFile)}, 'w') as f: f.write(str(os.getpid()))\ntime.sleep(120)\n`)
    writeFileSync(wrapper, `#!/bin/sh\nexec '${python}' '${program}' \"$@\"\n`, { mode: 0o755 })
    const { electronApp, page } = await launch({ env: { KNUAF_PYTHON: wrapper } })
    let closed = false
    let pid: number | null = null
    try {
      await page.evaluate(root => { void window.knuaf.openProject(root) }, dir)
      await expect.poll(() => existsSync(pidFile), { timeout: 5000 }).toBe(true)
      pid = Number(readFileSync(pidFile, 'utf8'))
      const before = Date.now()
      const quit = electronApp.waitForEvent('close', { timeout: 7000 })
      await electronApp.evaluate(({ app }) => { setTimeout(() => app.quit(), 0) })
      await quit; closed = true
      const elapsed = Date.now() - before
      console.log(`F-IMPL-01 ${phase}: app quit in ${elapsed}ms; owned pid ${pid}`)
      expect(elapsed).toBeLessThan(6500)
      let alive = false
      try { process.kill(pid, 0); alive = true } catch { /* expected: owned process was reaped */ }
      expect(alive).toBe(false)
    } finally {
      if (!closed) await electronApp.close()
      if (pid) { try { process.kill(pid, 'SIGKILL') } catch { /* already reaped */ } }
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

// 실제 tar를 해제 중에 멈춰 종료와 겹치게 한다. SIGSTOP이 없는 Windows는 실기 확인 대상으로 둔다.
test('kordoc tar: 해제 중 앱을 닫으면 쓰기 자식과 미완성 설치가 남지 않고 다시 설치된다', async () => {
  test.skip(process.platform !== 'darwin', 'macOS 실제 tar + SIGSTOP; Windows tar.exe는 별도 실기 확인')
  const dir = mkdtempSync(join(tmpdir(), 'kd-kordoc-quit-'))
  const userData = join(dir, 'userData')
  const root = join(userData, 'kordoc')
  const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')
  const cli = Buffer.from(`require('node:fs').writeFileSync(process.argv[process.argv.indexOf('-o') + 1], 'fixture')`)
  const mcp = Buffer.from('// kordoc fixture\n')
  const payload = Buffer.alloc(1664, 65)
  const files = 12000
  const archive = gzipDeterministic(packEntries([
    { path: 'node_modules/cli.js', type: 'file' }, { path: 'node_modules/mcp.js', type: 'file' },
    ...Array.from({ length: files }, (_, n) => ({ path: `node_modules/payload/${String(n).padStart(5, '0')}`, type: 'file' }))
  ], ({ path }: { path: string }) => path.endsWith('/cli.js') ? cli : path.endsWith('/mcp.js') ? mcp : payload))
  const spec = join(dir, 'spec.json')
  const sha256 = sha(archive)
  const target = { file: 'fixture.tgz', sha256, size: archive.length, unpackedSize: files * payload.length + cli.length + mcp.length }
  writeFileSync(spec, JSON.stringify({ release: 'fixture', version: '0.0.1', cli: 'node_modules/cli.js', cliSha256: sha(cli), mcpSha256: sha(mcp),
    targets: { 'aarch64-apple-darwin': target, 'x86_64-apple-darwin': target } }))
  let requests = 0
  const server = createServer((req, res) => {
    if (req.url !== '/fixture/fixture.tgz') { res.writeHead(404).end(); return }
    requests += 1
    res.writeHead(200, { 'Content-Length': archive.length }).end(archive)
  })
  const list = () => execFileSync('/bin/ps', ['-ww', '-axo', 'pid=,ppid=,state=,command='], { encoding: 'utf8' }).split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line)
    return match ? [{ pid: Number(match[1]), parent: Number(match[2]), state: match[3], command: match[4] }] : []
  })
  let tar: ReturnType<typeof list>[number] | undefined
  const survivor = () => list().find(p => p.pid === tar?.pid && p.command === tar.command)
  let electronApp: ElectronApplication | undefined
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('kordoc fixture listener missing')
    const env = { KNUAF_KORDOC_SPEC: spec, KNUAF_KORDOC_BASE_URL: `http://127.0.0.1:${address.port}`,
      KNUAF_KORDOC_HOST_FILE: join(dir, 'kordoc-host.json'), KNUAF_E2E_HIDDEN: '1', KNUAF_E2E_VISIBLE: '0' }
    const start = () => launch({ userData, env, splash: 'keep' })
    const interrupting = await start()
    electronApp = interrupting.electronApp
    const owner = electronApp.process().pid
    if (!owner) throw new Error('Electron PID missing')
    let destination = ''
    await expect.poll(() => {
      const child = list().find(p => p.parent === owner && p.command.startsWith('/usr/bin/tar -xzf ') && p.command.includes(` -C ${root}/k-${sha256.slice(0, 12)}-`))
      if (!child) return false
      const dest = child.command.split(' -C ')[1]
      if (!existsSync(join(dest, 'node_modules/payload/00000'))) return false
      tar = child
      destination = dest
      process.kill(child.pid, 'SIGSTOP')
      return true
    }, { intervals: [10], timeout: 15000, message: 'real tar has begun writing into the new install' }).toBe(true)
    await expect.poll(() => survivor()?.state.includes('T'), { intervals: [10], timeout: 1500 }).toBe(true)
    const count = readdirSync(join(destination, 'node_modules/payload')).length
    expect(count).toBeLessThan(files)
    expect(requests).toBe(1)
    const appProcess = electronApp.process()
    const started = performance.now()
    await electronApp.close({ timeout: 15000 })
    const elapsed = Math.round(performance.now() - started)
    electronApp = undefined
    expect(appProcess.exitCode, 'Electron must exit normally').toBe(0)
    const stillWriting = survivor()
    expect(stillWriting?.pid, `actual tar PID ${tar?.pid} must be gone when Electron exits (${elapsed}ms)`).toBeUndefined()
    expect(existsSync(destination), 'interrupted installation must not remain').toBe(false)
    expect(readdirSync(root), 'download and lock must be cleaned before exit').toEqual([])
    expect(elapsed, 'quit must finish within the shutdown budget and reclaim allowance').toBeLessThan(12500)
    const shutdownLog = readFileSync(interrupting.appLog, 'utf8')
    expect(shutdownLog, 'the interrupted install must use normal app.quit').toMatch(/stage=branch:quit\s/)
    expect(shutdownLog, 'forced app.exit must not hide a shutdown failure').not.toMatch(/stage=branch:exit\s/)
    console.log(`kordoc tar: quit ${elapsed}ms; stopped after ${count} files; no child or partial installation`)
    // Seed what a deadline exit can leave behind, using the PID of the app that just exited.
    // The preceding assertions still require a clean normal quit with no leftover lock or files.
    mkdirSync(destination, { recursive: true })
    writeFileSync(join(destination, 'partial'), 'unpublished bytes')
    const abandonedArchive = join(root, '.download-1.tar.gz')
    writeFileSync(abandonedArchive, 'incomplete download')
    writeFileSync(join(root, '.lock'), JSON.stringify({ pid: owner, token: 'stale', startedAt: Date.now() }))
    ;({ electronApp } = await start())
    const published = () => readdirSync(root).filter(name => existsSync(join(root, name, '.knuaf-runtime.json')))
    await expect.poll(published, { timeout: 20000, message: 'next launch publishes a complete install' }).toHaveLength(1)
    expect(existsSync(destination), 'next launch removes abandoned extraction under recovered lock').toBe(false)
    expect(existsSync(abandonedArchive), 'next launch removes abandoned archive').toBe(false)
    await expect.poll(() => existsSync(join(root, '.lock')), { message: 'recovery and reinstall release the lock' }).toBe(false)
    expect(requests, 'next launch downloads again').toBe(2)
    const [entry] = published()
    if (!entry) throw new Error('published install disappeared')
    const installed = join(root, entry)
    expect(JSON.parse(readFileSync(join(installed, '.knuaf-runtime.json'), 'utf8'))).toMatchObject({ sha256, release: 'fixture', version: '0.0.1' })
    expect(readFileSync(join(installed, 'node_modules/payload/11999'))).toEqual(payload)
    await electronApp.close({ timeout: 15000 })
    electronApp = undefined
    expect(existsSync(join(installed, '.knuaf-runtime.json')), 'normal quit preserves a published install').toBe(true)
  } finally {
    try {
      const child = survivor()
      if (child) {
        process.kill(child.pid, 'SIGKILL')
        await expect.poll(survivor, { timeout: 5000 }).toBeUndefined()
      }
      if (electronApp) await electronApp.close({ timeout: 15000 })
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      rmSync(dir, { recursive: true, force: true })
    }
  }
})
