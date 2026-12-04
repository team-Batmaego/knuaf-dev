// kordoc 덩어리 회귀 시험 — 설계 r3 §10 표(B2a 부분).
//
// Electron 없이 도는 순수 코어(`src/main/kordocRuntimeCore.ts`)를 그대로 import 하고,
// 경로·시계·내려받기·압축 풀기·돌려 보기·여유 공간은 모두 인자로 갈아 끼운다.
// Electron 다리도 같은 VM 로더로 호출한다. 네트워크·자식은 격리하되 시작 작업과 종료 순서는 실제 코드를 쓴다.
import type { Stats } from 'node:fs'
import type * as Fs from 'node:fs'
import type * as FsPromises from 'node:fs/promises'
import type * as KordocCore from '../src/main/kordocRuntimeCore'
import { expect, test } from '@playwright/test'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { mock } from 'node:test'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { Script } from 'node:vm'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import {
  LOCK_BEAT_MS,
  RETIRED,
  SHIM_CONTENT,
  SHIM_NAME,
  acquireLock,
  checkArchive,
  cleanupKordocAt,
  createRetryGate,
  createVerifyLedger,
  installDirName,
  installKordoc,
  isLockStale,
  lockHeld,
  makeKordocSelector,
  mcpSibling,
  parseKordocSpec,
  readSpecState,
  readyKordocDir,
  releaseLock,
  usableDir,
  usableKordocDir,
  verifyKordocDir,
  type InstallDeps,
  type KordocSpec,
  type KordocTarget,
  type VerifyDeps,
  type VerifyLedger
} from '../src/main/kordocRuntimeCore'
import { shutdownWithin } from '../src/main/shutdown'

const TARGET_KEY = 'aarch64-apple-darwin'
const CLI = 'node_modules/kordoc/dist/cli.js'
const MCP = 'node_modules/kordoc/dist/mcp.js'
const CLI_BODY = '// cli\n'
const MCP_BODY = '// mcp\n'
const TARGET_SHA = 'b'.repeat(64)
const NOW = 1_000_000

const sha = (text: string): string => createHash('sha256').update(text).digest('hex')

/** 명세 JSON 초안 — 값 검사(`parseKordocSpec`)를 통과하는 모양. */
function rawSpec(over: Record<string, unknown> = {}, targetOver: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    release: 'kordoc-bundle-2',
    version: '4.25.3',
    cli: CLI,
    cliSha256: sha(CLI_BODY),
    mcpSha256: sha(MCP_BODY),
    targets: {
      [TARGET_KEY]: { file: 'kordoc-darwin-arm64.tgz', sha256: TARGET_SHA, size: 1000, unpackedSize: 2000, ...targetOver }
    },
    ...over
  }
}

const specOf = (over: Record<string, unknown> = {}, targetOver: Record<string, unknown> = {}): KordocSpec =>
  parseKordocSpec(rawSpec(over, targetOver))

function targetOf(spec: KordocSpec): KordocTarget {
  const target = spec.targets[TARGET_KEY]
  if (!target) throw new Error('대상이 없음')
  return target
}

function tmpRoot(prefix = 'kd-kordoc-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

/** 도장 있는 설치 폴더 하나. `mutate` 로 파일을 일부러 망가뜨린다. */
function makeInstall(root: string, name: string, spec: KordocSpec, mutate?: (dir: string) => void): string {
  const dir = join(root, name)
  mkdirSync(join(dir, 'node_modules/kordoc/dist'), { recursive: true })
  writeFileSync(join(dir, CLI), CLI_BODY, 'utf-8')
  writeFileSync(join(dir, MCP), MCP_BODY, 'utf-8')
  writeFileSync(join(dir, SHIM_NAME), SHIM_CONTENT, 'utf-8')
  writeFileSync(
    join(dir, '.knuaf-runtime.json'),
    JSON.stringify({ version: spec.version, release: spec.release, target: TARGET_KEY, sha256: targetOf(spec).sha256 }),
    'utf-8'
  )
  mutate?.(dir)
  return dir
}

/** 꼼꼼한 확인 다리 — `smoke` 호출을 세고, 원하면 늦게 끝나거나 실패한다. */
function verifyDeps(
  root: string,
  spec: KordocSpec,
  ledger: VerifyLedger,
  over: { smokeDelayMs?: number; smokeFails?: boolean } = {}
): VerifyDeps & { root: string; smokeCalls: Array<[string, string, string]> } {
  const smokeCalls: Array<[string, string, string]> = []
  return {
    dir: root,
    root,
    spec,
    targetKey: TARGET_KEY,
    target: targetOf(spec),
    execPath: '/fake/electron',
    ledger,
    now: () => NOW,
    smokeCalls,
    smoke: async (execPath: string, dir: string, cli: string) => {
      smokeCalls.push([execPath, dir, cli])
      if (over.smokeDelayMs) {
        const delay = Promise.withResolvers<void>()
        setTimeout(delay.resolve, over.smokeDelayMs)
        await delay.promise
      }
      if (over.smokeFails) throw new Error('generate 실패')
    }
  }
}

interface InstallHarness {
  deps: InstallDeps
  calls: { download: number; extract: number; strip: number[]; smoke: number; list: number }
}

/** 설치 다리 — 가짜 받기·가짜 풀기. 풀기는 cli.js·mcp.js 를 만든다(내용은 명세 해시와 짝). */
function installDeps(
  root: string,
  spec: KordocSpec,
  ledger: VerifyLedger,
  over: {
    archiveNames?: string[]
    archiveVerbose?: string[]
    free?: number
    cliBody?: string
    mcpBody?: string
    smokeFails?: boolean
    onSmoke?: (dir: string) => void
    now?: number
    pidAlive?: (pid: number) => boolean
  } = {}
): InstallHarness {
  const calls = { download: 0, extract: 0, strip: [] as number[], smoke: 0, list: 0 }
  const names = over.archiveNames ?? [CLI, MCP]
  const verbose = over.archiveVerbose ?? names.map(() => '-rw-r--r--  0 0 0 12 Jan  1 00:00')
  const deps: InstallDeps = {
    root,
    spec,
    targetKey: TARGET_KEY,
    target: targetOf(spec),
    execPath: '/fake/electron',
    ledger,
    url: 'https://example.invalid/kordoc-bundle-2/kordoc-darwin-arm64.tgz',
    now: () => over.now ?? NOW,
    platform: process.platform,
    pidAlive: over.pidAlive ?? (() => false),
    freeBytes: () => over.free ?? 10_000_000_000,
    download: async (_url, dest) => {
      calls.download += 1
      writeFileSync(dest, 'fake tgz')
    },
    listEntries: async () => {
      calls.list += 1
      return { names, verbose }
    },
    extract: async (_archive, dest, strip) => {
      calls.extract += 1
      calls.strip.push(strip)
      mkdirSync(join(dest, 'node_modules/kordoc/dist'), { recursive: true })
      writeFileSync(join(dest, CLI), over.cliBody ?? CLI_BODY, 'utf-8')
      writeFileSync(join(dest, MCP), over.mcpBody ?? MCP_BODY, 'utf-8')
    },
    smoke: async (_execPath, dir) => {
      calls.smoke += 1
      over.onSmoke?.(dir)
      if (over.smokeFails) throw new Error('generate 실패')
    },
    signal: new AbortController().signal
  }
  return { deps, calls }
}

// ───────────────────────────── 명세 읽기(§3.2 · §5.2) ─────────────────────────────

test('명세: 정상·대상 없음·오류를 서로 다른 갈래로 가른다', () => {
  const root = tmpRoot()
  const okPath = join(root, 'ok.json')
  writeFileSync(okPath, JSON.stringify(rawSpec()), 'utf-8')
  const ok = readSpecState(okPath, TARGET_KEY)
  expect(ok.kind).toBe('ok')
  if (ok.kind === 'ok') {
    expect(ok.targetKey).toBe(TARGET_KEY)
    expect(ok.target.file).toBe('kordoc-darwin-arm64.tgz')
  }

  // 이 PC 의 대상이 없는 것·대상 키가 없는 것은 오류가 아니라 "대상 없음" — 옛 길로 떨어지는 갈래다.
  const emptyPath = join(root, 'empty.json')
  writeFileSync(emptyPath, JSON.stringify({ ...rawSpec(), targets: {} }), 'utf-8')
  expect(readSpecState(emptyPath, TARGET_KEY).kind).toBe('unsupported')
  expect(readSpecState(okPath, 'x86_64-pc-windows-msvc').kind).toBe('unsupported')
  expect(readSpecState(okPath, null).kind).toBe('unsupported')

  expect(readSpecState(join(root, 'missing.json'), TARGET_KEY).kind).toBe('invalid')
  const brokenPath = join(root, 'broken.json')
  writeFileSync(brokenPath, '{ not json', 'utf-8')
  expect(readSpecState(brokenPath, TARGET_KEY).kind).toBe('invalid')
})

test('명세 값 꼴: 경로·해시·크기가 어긋나면 오류다', () => {
  const bad: Array<Record<string, unknown>> = [
    { release: '../kordoc-bundle-2' },
    { release: 'kordoc/bundle' },
    { version: '4.17' },
    { cli: '/node_modules/kordoc/dist/cli.js' },
    { cli: 'node_modules/../../kordoc/dist/cli.js' },
    { cli: 'node_modules/kordoc/dist/cli.mjs' },
    { cliSha256: 'A'.repeat(64) },
    { mcpSha256: 'b'.repeat(63) }
  ]
  for (const over of bad) expect(() => specOf(over), JSON.stringify(over)).toThrow()
  for (const targetOver of [{ file: '../kordoc-darwin-arm64.tgz' }, { file: 'kordoc-darwin-arm64.zip' }, { size: 0 }, { unpackedSize: 0 }, { sha256: 'C'.repeat(64) }]) {
    expect(() => specOf({}, targetOver), JSON.stringify(targetOver)).toThrow()
  }
  expect(() => specOf({ targets: [] })).toThrow()
  expect(() => specOf({ targets: { unknown: rawSpec().targets } })).toThrow()
  expect(() => specOf()).not.toThrow()
})

// ───────────────────────────── 고르기(§5.2) ─────────────────────────────

test('withManagedKordoc: 쓸 수 있으면 값 / 아직 없으면 legacy 안 부름 / 대상 없음만 legacy / 명세 오류는 null', async () => {
  const spec = specOf()
  let legacyCalls = 0
  let installs = 0
  const invalidReasons: string[] = []
  const managed = { node: '/app', nodeArgs: ['-r', 'shim'], cliJs: '/app/cli.js', version: '4.25.3' }

  const build = (state: ReturnType<typeof readSpecState>, resolved: typeof managed | null) =>
    makeKordocSelector(
      {
        specState: () => state,
        resolveManaged: async () => resolved,
        startInstall: () => { installs += 1 },
        reportInvalid: (reason) => invalidReasons.push(reason)
      },
      async () => {
        legacyCalls += 1
        return { node: 'node', cliJs: 'cli.js', version: '0' }
      }
    )

  const okState = { kind: 'ok' as const, spec, targetKey: TARGET_KEY, target: targetOf(spec) }
  expect(await build(okState, managed)('/root')).toEqual(managed)
  expect(legacyCalls).toBe(0)
  expect(installs).toBe(0)

  // 대상이 있는데 아직 설치가 없으면 legacy 를 부르지 않고 설치만 띄운다 —
  // Node+pnpm 으로 수백 MB 를 따로 받는 옛 길을 조용히 열지 않는다(§5.2 갈래 2).
  expect(await build(okState, null)('/root')).toBeNull()
  expect(legacyCalls).toBe(0)
  expect(installs).toBe(1)

  // 대상 없음 — 옛 길 그대로.
  const unsupported = { kind: 'unsupported' as const, spec, targetKey: null }
  expect(await build(unsupported, managed)('/root')).not.toBeNull()
  expect(legacyCalls).toBe(1)

  // 명세 오류 — 옛 길을 열지 않고 null. 로그는 실행당 1회(KC-06).
  const invalid = { kind: 'invalid' as const, reason: 'release 꼴이 틀림' }
  const selectInvalid = build(invalid, managed)
  expect(await selectInvalid('/root')).toBeNull()
  expect(await selectInvalid('/root')).toBeNull()
  expect(legacyCalls).toBe(1)
  expect(installs).toBe(1)
  expect(invalidReasons).toEqual(['release 꼴이 틀림'])
})

test('쓸 수 있는 설치 판정: 이번 실행의 꼼꼼한 확인을 통과해야만 값을 낸다', async () => {
  const spec = specOf()
  const root = tmpRoot()
  const dir = makeInstall(root, installDirName(TARGET_SHA, 1000), spec)
  const ledger = createVerifyLedger()
  expect(usableDir(dir, spec, TARGET_KEY, targetOf(spec), ledger)).toBeNull()
  expect(usableKordocDir(root, spec, TARGET_KEY, targetOf(spec), ledger)).toBeNull()

  const deps = verifyDeps(root, spec, ledger)
  expect(await verifyKordocDir({ ...deps, dir })).toBe(true)
  expect(usableDir(dir, spec, TARGET_KEY, targetOf(spec), ledger)).toBe(dir)
  expect(usableKordocDir(root, spec, TARGET_KEY, targetOf(spec), ledger)).toBe(dir)
  expect(deps.smokeCalls).toEqual([['/fake/electron', dir, join(dir, CLI)]])

  // `.retired` 가 찍힌 폴더는 도장이 맞아도 안 쓴다.
  writeFileSync(join(dir, RETIRED), JSON.stringify({ at: NOW, reason: '시험' }), 'utf-8')
  expect(usableDir(dir, spec, TARGET_KEY, targetOf(spec), ledger)).toBeNull()
})

test('도장은 있으나 shim 이 없으면 고르기는 null이고 그 자리에서 .retired 가 찍힌다', async () => {
  const spec = specOf()
  const root = tmpRoot()
  const dir = makeInstall(root, installDirName(TARGET_SHA, 1000), spec, (d) => rmSync(join(d, SHIM_NAME)))
  expect(await readyKordocDir(verifyDeps(root, spec, createVerifyLedger()))).toBeNull()
  expect(existsSync(join(dir, RETIRED))).toBe(true)
  // 앱을 새로 켠 것과 같다(메모리 비움) — 디스크의 `.retired` 로 다시는 안 고른다.
  expect(await readyKordocDir(verifyDeps(root, spec, createVerifyLedger()))).toBeNull()
})

test('설치: 도장만 남은 폴더를 건너뛰지 않고 새 폴더에 다시 받는다', async () => {
  const spec = specOf()
  const root = tmpRoot()
  // cli.js 가 없으면 findInstallIn 이 그 폴더를 아예 못 찾는다 — 설치가 조기 반환하면 안 된다(§4.2-2).
  const stale = makeInstall(root, installDirName(TARGET_SHA, 1000), spec, (d) => rmSync(join(d, CLI)))
  const ledger = createVerifyLedger()
  const { deps, calls } = installDeps(root, spec, ledger)
  const dir = await installKordoc(deps)

  expect(calls.download).toBe(1)
  expect(dir).not.toBe(stale)
  expect(existsSync(join(dir, '.knuaf-runtime.json'))).toBe(true)
  expect(usableKordocDir(root, spec, TARGET_KEY, targetOf(spec), ledger)).toBe(dir)
})

test('꼼꼼한 확인 실패는 .retired 로 남아 다음 실행·설치 조기 반환도 그 폴더를 안 쓴다', async () => {
  const spec = specOf()
  const root = tmpRoot()
  const dir = makeInstall(root, installDirName(TARGET_SHA, 1000), spec, (d) => writeFileSync(join(d, CLI), '// 손상\n', 'utf-8'))
  expect(await verifyKordocDir({ ...verifyDeps(root, spec, createVerifyLedger()), dir })).toBe(false)
  expect(existsSync(join(dir, RETIRED))).toBe(true)

  const fresh = createVerifyLedger()
  expect(await readyKordocDir(verifyDeps(root, spec, fresh))).toBeNull()
  expect(usableKordocDir(root, spec, TARGET_KEY, targetOf(spec), fresh)).toBeNull()

  const { deps, calls } = installDeps(root, spec, fresh)
  const installed = await installKordoc(deps)
  expect(calls.download).toBe(1)
  expect(installed).not.toBe(dir)
})

test('꼼꼼한 확인은 실행당·폴더당 한 번, 다음 실행에서는 다시 돈다', async () => {
  const spec = specOf()
  const root = tmpRoot()
  const dir = makeInstall(root, installDirName(TARGET_SHA, 1000), spec)
  const ledger = createVerifyLedger()
  const deps = verifyDeps(root, spec, ledger)
  expect(await verifyKordocDir({ ...deps, dir })).toBe(true)
  expect(await verifyKordocDir({ ...deps, dir })).toBe(true)
  expect(deps.smokeCalls.length).toBe(1)

  const next = verifyDeps(root, spec, createVerifyLedger())
  expect(await verifyKordocDir({ ...next, dir })).toBe(true)
  expect(next.smokeCalls.length).toBe(1)
})

test('꼼꼼한 확인이 안 돈 상태의 ensureKordoc 은 확인을 기다린 뒤 고른다', async () => {
  const spec = specOf()
  const root = tmpRoot()
  const dir = makeInstall(root, installDirName(TARGET_SHA, 1000), spec)
  const ledger = createVerifyLedger()
  const deps = verifyDeps(root, spec, ledger, { smokeDelayMs: 30 })

  const first = readyKordocDir(deps)
  const second = readyKordocDir(deps) // 도는 중이면 합류한다(두 번 돌리지 않는다).
  expect(ledger.passed.size).toBe(0) // 확인 전에는 값을 내지 않는다(§5.2 · KC-03).
  expect(await first).toBe(dir)
  expect(await second).toBe(dir)
  expect(deps.smokeCalls.length).toBe(1)
})

// ───────────────────────────── 설치·게시(§4.2) ─────────────────────────────

test('설치: mcp.js 해시가 다르면 게시 전에 거절하고 새 폴더를 지운다', async () => {
  const spec = specOf()
  const root = tmpRoot()
  const { deps } = installDeps(root, spec, createVerifyLedger(), { mcpBody: '// 다른 mcp\n' })
  await expect(installKordoc(deps)).rejects.toMatchObject({ code: 'runtime_archive_rejected' })
  expect(existsSync(join(root, installDirName(TARGET_SHA, NOW)))).toBe(false)
})

test('설치: 돌려 보기가 실패하면 새 폴더를 지우고 잠금을 놓는다', async () => {
  const spec = specOf()
  const root = tmpRoot()
  const { deps } = installDeps(root, spec, createVerifyLedger(), { smokeFails: true })
  await expect(installKordoc(deps)).rejects.toThrow('generate 실패')
  expect(existsSync(join(root, installDirName(TARGET_SHA, NOW)))).toBe(false)
  expect(existsSync(join(root, '.lock'))).toBe(false)
})

test('설치: 목록에 심볼릭 링크·절대 경로·상위 경로가 있으면 풀기 전에 거절한다', async () => {
  const spec = specOf()
  for (const bad of [
    { archiveNames: [CLI, 'link'], archiveVerbose: ['-rw-r--r-- 0', 'lrwxrwxrwx 0'] },
    { archiveNames: [CLI, '/etc/passwd'], archiveVerbose: ['-rw-r--r-- 0', '-rw-r--r-- 0'] },
    { archiveNames: [CLI, 'node_modules/../../x'], archiveVerbose: ['-rw-r--r-- 0', '-rw-r--r-- 0'] }
  ]) {
    const root = tmpRoot()
    const { deps, calls } = installDeps(root, spec, createVerifyLedger(), bad)
    await expect(installKordoc(deps), JSON.stringify(bad)).rejects.toMatchObject({ code: 'runtime_archive_rejected' })
    expect(calls.extract, JSON.stringify(bad)).toBe(0)
  }
})

test('설치: 여유 공간이 모자라면 받기 전에 거절한다', async () => {
  const spec = specOf()
  const root = tmpRoot()
  const { deps, calls } = installDeps(root, spec, createVerifyLedger(), { free: 1 })
  await expect(installKordoc(deps)).rejects.toMatchObject({ code: 'runtime_no_space' })
  expect(calls.download).toBe(0)
})

test('설치: 덩어리는 최상위 폴더를 벗기지 않고 푼다(strip 0)', async () => {
  const spec = specOf()
  const root = tmpRoot()
  const { deps, calls } = installDeps(root, spec, createVerifyLedger())
  await installKordoc(deps)
  expect(calls.strip).toEqual([0])
})

test('설치: 잠금을 남이 넘겨받았으면 게시하지 않는다', async () => {
  const spec = specOf()
  const root = tmpRoot()
  const { deps } = installDeps(root, spec, createVerifyLedger(), {
    onSmoke: () => {
      // 도는 중에 다른 쪽이 낡은 잠금으로 넘겨받은 상황을 흉내 낸다.
      writeFileSync(join(root, '.lock'), JSON.stringify({ token: 'other', pid: 1, startedAt: 0 }), 'utf-8')
    }
  })
  await expect(installKordoc(deps)).rejects.toMatchObject({ code: 'runtime_locked' })
  expect(existsSync(join(root, installDirName(TARGET_SHA, NOW)))).toBe(false)
  // 남의 잠금은 지우지 않는다.
  expect(existsSync(join(root, '.lock'))).toBe(true)
})

test('목록 검사: 윈도 전체 경로가 259자를 넘으면 풀기 전에 거절한다', () => {
  const longName = `node_modules/${'a'.repeat(200)}/x.js`
  const winDir = 'C:\\Users\\student\\AppData\\Local\\knuaf\\kordoc\\k-abc-1'
  expect(() => checkArchive([longName], ['-rw-r--r-- 0'], 'win32', winDir)).toThrow()
  expect(() => checkArchive([longName], ['-rw-r--r-- 0'], 'darwin', '/tmp/kordoc/k-abc-1')).not.toThrow()
  // 빈 덩어리·종류 줄 수 불일치도 같은 갈래다.
  expect(() => checkArchive([], [], 'darwin', '/tmp/k')).toThrow()
  expect(() => checkArchive([CLI], [], 'darwin', '/tmp/k')).toThrow()
})

/**
 * `runtime.ts` 는 `electron` 을 import 하므로 Node 에서 그대로 못 부른다(설치된 electron 패키지가
 * 실행 파일 경로 문자열을 내주거나 던진다). 저장소의 다른 스펙(preparation-main)과 같은 방식으로
 * 트랜스파일해 `electron` 만 갈아 끼우고 `extract` 하나만 꺼낸다.
 */
function loadExtract(): (archive: string, dest: string, strip?: number) => Promise<void> {
  const file = join(__dirname, '../src/main/runtime.ts')
  const js = transpileModule(readFileSync(file, 'utf-8'), {
    compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 }
  }).outputText
  const factory = new Script(`(function(require,module,exports,__filename,__dirname){${js}\n})`, { filename: file })
    .runInThisContext() as (require: (name: string) => unknown, module: Record<string, unknown>, exports: Record<string, unknown>, filename: string, dirname: string) => void
  const realRequire = createRequire(file)
  const stubs: Record<string, unknown> = { electron: { app: { isPackaged: false, getAppPath: () => dirname(file) }, net: {} } }
  const exports: Record<string, unknown> = {}
  factory((name: string) => (Object.hasOwn(stubs, name) ? stubs[name] : realRequire(name)), { exports }, exports, file, dirname(file))
  return exports.extract as (archive: string, dest: string, strip?: number) => Promise<void>
}

test('extract: 기본은 최상위 폴더를 벗기고, strip 0 은 살린다', async () => {
  if (!existsSync('/usr/bin/tar')) test.skip()
  const root = tmpRoot()
  const src = join(root, 'src')
  mkdirSync(join(src, 'kordoc-bundle/node_modules/kordoc/dist'), { recursive: true })
  writeFileSync(join(src, 'kordoc-bundle/node_modules/kordoc/dist/cli.js'), CLI_BODY, 'utf-8')
  const archive = join(root, 'bundle.tgz')
  const made = spawnSync('/usr/bin/tar', ['-czf', archive, '-C', src, 'kordoc-bundle'], { encoding: 'utf-8' })
  expect(made.status, String(made.stderr)).toBe(0)

  const keep = join(root, 'keep')
  const strip = join(root, 'strip')
  mkdirSync(keep)
  mkdirSync(strip)
  const extract = loadExtract()
  await extract(archive, keep, 0)
  // kordoc 덩어리는 이렇게 맨 위에 `node_modules/` 가 온다 — 1 을 벗기면 파일이 사라진다(실측 §3).
  expect(existsSync(join(keep, 'kordoc-bundle/node_modules/kordoc/dist/cli.js'))).toBe(true)
  await extract(archive, strip)
  expect(existsSync(join(strip, 'node_modules/kordoc/dist/cli.js'))).toBe(true)
})

test('shim 은 정확히 한 줄이고, 내용이 다르면 확인이 실패한다', async () => {
  expect(SHIM_CONTENT).toBe('process.defaultApp = true;\n')
  const spec = specOf()
  const root = tmpRoot()
  const dir = makeInstall(root, installDirName(TARGET_SHA, 1000), spec, (d) =>
    writeFileSync(join(d, SHIM_NAME), 'process.defaultApp = true;\nconsole.log(1)\n', 'utf-8')
  )
  expect(await verifyKordocDir({ ...verifyDeps(root, spec, createVerifyLedger()), dir })).toBe(false)
  expect(existsSync(join(dir, RETIRED))).toBe(true)
})

test('mcp.js 자리는 cli.js 옆이다', () => {
  expect(mcpSibling(CLI)).toBe(MCP)
})

// ───────────────────────────── 정리(§4.4) ─────────────────────────────

function cleanupDeps(root: string, spec: KordocSpec, ledger: VerifyLedger, over: Record<string, unknown> = {}) {
  return {
    root,
    spec,
    targetKey: TARGET_KEY,
    target: targetOf(spec),
    isDev: false,
    ledger,
    now: () => 10 * 24 * 60 * 60 * 1000,
    pidAlive: () => false,
    ...over
  }
}

test('정리: 도장 없는 폴더·임시 파일만 바로 지우고, 도장 있는 폴더는 안 지운다', async () => {
  const spec = specOf()
  const root = tmpRoot()
  const incomplete = join(root, installDirName(TARGET_SHA, 2000))
  mkdirSync(join(incomplete, 'node_modules'), { recursive: true })
  const published = makeInstall(root, installDirName(TARGET_SHA, 3000), spec)
  const temp = join(root, '.download-4000.tar.gz')
  writeFileSync(temp, 'partial')

  await cleanupKordocAt(cleanupDeps(root, spec, createVerifyLedger()))

  expect(existsSync(incomplete)).toBe(false)
  expect(existsSync(temp)).toBe(false)
  expect(existsSync(published)).toBe(true)
  expect(existsSync(join(published, RETIRED))).toBe(false)
})

test('정리: 남이 쥔 잠금이 있으면 아무것도 안 지운다', async () => {
  const spec = specOf()
  const root = tmpRoot()
  const lock = acquireLock(root, 1000, () => true)
  expect(lock).not.toBeNull()
  const incomplete = join(root, installDirName(TARGET_SHA, 2000))
  mkdirSync(incomplete, { recursive: true })

  await cleanupKordocAt(cleanupDeps(root, spec, createVerifyLedger(), { now: () => Date.now(), pidAlive: () => true }))

  expect(existsSync(incomplete)).toBe(true)
  expect(existsSync(join(root, '.lock'))).toBe(true)
  if (lock) releaseLock(lock)
})

test('정리: 명세와 안 맞는 도장 폴더는 .retired 만 찍고 24시간 전엔 안 지운다', async () => {
  const spec = specOf()
  const root = tmpRoot()
  const stale = makeInstall(root, installDirName(TARGET_SHA, 2000), specOf({ release: 'kordoc-bundle-0' }))
  const day = 24 * 60 * 60 * 1000

  await cleanupKordocAt(cleanupDeps(root, spec, createVerifyLedger(), { now: () => day }))
  expect(existsSync(stale)).toBe(true)
  expect(existsSync(join(stale, RETIRED))).toBe(true)

  // 아직 24시간이 안 지났다 — 그대로 둔다.
  await cleanupKordocAt(cleanupDeps(root, spec, createVerifyLedger(), { now: () => day + 1000 }))
  expect(existsSync(stale)).toBe(true)

  // 24시간이 지났어도 쓸 수 있는 설치가 없으면 안 지운다(유일한 설치일 수 있다).
  await cleanupKordocAt(cleanupDeps(root, spec, createVerifyLedger(), { now: () => day * 2 }))
  expect(existsSync(stale)).toBe(true)
})

test('정리: 24시간이 지나고 쓸 수 있는 설치가 따로 있으면 옛 폴더를 지운다', async () => {
  const spec = specOf()
  const root = tmpRoot()
  const stale = makeInstall(root, installDirName(TARGET_SHA, 2000), specOf({ release: 'kordoc-bundle-0' }))
  const usable = makeInstall(root, installDirName(TARGET_SHA, 3000), spec)
  const ledger = createVerifyLedger()
  const day = 24 * 60 * 60 * 1000
  ledger.passed.add(usable) // 이번 실행 확인을 통과한 것으로 둔다.

  await cleanupKordocAt(cleanupDeps(root, spec, ledger, { now: () => day }))
  expect(existsSync(stale)).toBe(true)
  await cleanupKordocAt(cleanupDeps(root, spec, ledger, { now: () => day * 2 }))
  expect(existsSync(stale)).toBe(false)
  expect(existsSync(usable)).toBe(true)
})

test('정리: 도장을 읽지 못한 폴더는 보존한다', async () => {
  const spec = specOf()
  const root = tmpRoot()
  const broken = join(root, installDirName(TARGET_SHA, 2000))
  mkdirSync(broken, { recursive: true })
  writeFileSync(join(broken, '.knuaf-runtime.json'), '{ not json', 'utf-8')

  await cleanupKordocAt(cleanupDeps(root, spec, createVerifyLedger()))

  expect(existsSync(broken)).toBe(true)
})

test('정리: 개발 빌드는 도장 있는 폴더를 지우지도 .retired 를 찍지도 않는다', async () => {
  const spec = specOf()
  const root = tmpRoot()
  const stale = makeInstall(root, installDirName(TARGET_SHA, 2000), specOf({ release: 'kordoc-bundle-0' }))

  await cleanupKordocAt(cleanupDeps(root, spec, createVerifyLedger(), { isDev: true, now: () => 10 * 24 * 60 * 60 * 1000 }))

  expect(existsSync(stale)).toBe(true)
  expect(existsSync(join(stale, RETIRED))).toBe(false)
})

test('정리: 이미 설치돼 있어도 시작 때 임시 파일 정리를 다시 한다', async () => {
  const spec = specOf()
  const root = tmpRoot()
  const installed = makeInstall(root, installDirName(TARGET_SHA, 3000), spec)
  const ledger = createVerifyLedger()
  ledger.passed.add(installed)
  const temp = join(root, '.download-5000.tar.gz')
  writeFileSync(temp, 'partial')

  await cleanupKordocAt(cleanupDeps(root, spec, ledger))

  expect(existsSync(temp)).toBe(false)
  expect(existsSync(installed)).toBe(true)
})

// ───────────────────────────── 잠금(§4.6) ─────────────────────────────

test('잠금: 살아서 맥박이 뛰는 주인의 잠금은 시간이 아무리 지나도 안 뺏는다', () => {
  const root = tmpRoot()
  const lock = acquireLock(root, 1000, () => true)
  expect(lock).not.toBeNull()
  const text = readFileSync(join(root, '.lock'), 'utf-8')
  const tenHours = 10 * 60 * 60 * 1000
  expect(isLockStale(text, tenHours, () => true, tenHours)).toBe(false)
  // 같은 시각으로 다시 쥐려 해도 못 쥔다.
  expect(acquireLock(root, tenHours, () => true)).toBeNull()
  if (lock) releaseLock(lock)
})

test('잠금: 맥박이 5분 넘게 멎거나 pid 가 죽었으면 넘겨받는다', () => {
  const text = JSON.stringify({ token: 'x', pid: 4242, startedAt: 0 })
  expect(isLockStale(text, NOW, () => true, NOW)).toBe(false)
  expect(isLockStale(text, NOW, () => true, NOW - 6 * 60 * 1000)).toBe(true)
  expect(isLockStale(text, NOW, () => false, NOW)).toBe(true)
  expect(isLockStale('{ not json', NOW, () => true, NOW)).toBe(false)
  expect(isLockStale('{ not json', NOW, () => true, NOW - 6 * 60 * 1000)).toBe(true)

  const root = tmpRoot()
  writeFileSync(join(root, '.lock'), JSON.stringify({ token: 'x', pid: 4242, startedAt: 0 }), 'utf-8')
  const old = (Date.now() - 10 * 60 * 1000) / 1000
  utimesSync(join(root, '.lock'), old, old)
  expect(acquireLock(root, Date.now(), () => true)).not.toBeNull()
})

test('잠금: 내 것이 아니면 놓을 때 파일을 안 지운다', () => {
  const root = tmpRoot()
  const lock = acquireLock(root, 1000, () => true)
  expect(lock).not.toBeNull()
  writeFileSync(join(root, '.lock'), JSON.stringify({ token: 'other', pid: 1, startedAt: 0 }), 'utf-8')
  if (lock) {
    expect(lockHeld(lock)).toBe(false)
    releaseLock(lock)
  }
  expect(existsSync(join(root, '.lock'))).toBe(true)
  expect(LOCK_BEAT_MS).toBe(30_000)
})

// ───────────────────────────── 다시 시도(§4.7) ─────────────────────────────

test('실패 뒤 10분 안에는 다시 안 받고, 성공하면 곧바로 다시 열린다', () => {
  const gate = createRetryGate(10 * 60 * 1000)
  expect(gate.mayStart(1000)).toBe(true)
  gate.failed(1000)
  expect(gate.mayStart(1000 + 9 * 60 * 1000)).toBe(false)
  expect(gate.mayStart(1000 + 10 * 60 * 1000)).toBe(true)
  gate.succeeded()
  expect(gate.mayStart(1000 + 10 * 60 * 1000 + 1)).toBe(true)
})

/** Electron 다리의 비공개 테스트 함수는 시험용 VM 안에서만 노출한다. */
function loadAdapter(stubs: Record<string, unknown>, globals: Record<string, unknown> = {}) {
  const file = join(__dirname, '../src/main/kordocRuntime.ts')
  const js = transpileModule(readFileSync(file, 'utf-8'), {
    compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 }
  }).outputText
  const factory = new Script(`(function(require,exports,__dirname){${js}\nexports.testSmoke = smoke;\nexports.testWriteHost = writeKordocHostFile;\nexports.testRemoveHost = (hook) => removeKordocHostFile(hook);\nexports.testHostFileExists = hostFileExists;\nexports.testSameFile = sameFile;\nexports.testInstall = installKordocRuntime;\n})`, { filename: file })
    .runInNewContext({ process, console, setTimeout, clearTimeout, AbortController, ...globals })
  const realRequire = createRequire(file)
  const exports: Record<string, unknown> = {}
  factory((name: string) => Object.hasOwn(stubs, name) ? stubs[name] : realRequire(name), exports, dirname(file))
  return exports as {
    startKordocWork: (delay?: number) => void
    stopKordocWork: () => Promise<void>
    testSmoke: (exe: string, dir: string, cli: string, signal?: AbortSignal) => Promise<void>
    testWriteHost: (dir: string, spec: KordocSpec, target: KordocTarget) => boolean
    testRemoveHost: (beforeFinalCheck?: () => void) => void
    testHostFileExists: (path: string) => boolean
    testSameFile: (path: string, expected: Stats) => boolean
    testInstall: () => Promise<string>
  }
}

for (const mode of ['deadline', 'EPERM'] as const) {
  test(`kordoc shutdown: ${mode} 정리 이월은 완료가 아니고 다음 시작에 제거된다`, async () => {
    const box = tmpRoot(), root = join(box, 'kordoc'), spec = specOf()
    const partial = join(root, installDirName(TARGET_SHA, NOW))
    const extracting = Promise.withResolvers<void>()
    const releaseDelete = Promise.withResolvers<void>()
    const denied = Object.assign(new Error('partial directory is busy'), { code: 'EPERM' })
    const fs: typeof Fs = require('node:fs')
    const fsp: typeof FsPromises = require('node:fs/promises')
    const realRm = fsp.rm
    const realRmSync = fs.rmSync
    const logs: string[] = []
    const core: typeof KordocCore = require('../src/main/kordocRuntimeCore')
    const stubs = {
      electron: { app: { isPackaged: false }, net: { isOnline: () => false } },
      './runtime': { runtimeRoot: () => join(box, 'python'), targetTriple: () => TARGET_KEY },
      './runtimeDownload': {},
      './diagLog': { ...require('../src/main/diagLog'), diag: (text: string) => logs.push(text) },
      './kordocRuntimeCore': {
        ...core,
        readSpecState: () => ({ kind: 'ok', spec, target: targetOf(spec), targetKey: TARGET_KEY }),
        installKordoc: (deps: InstallDeps) => core.installKordoc({
          ...deps, ...installDeps(root, spec, deps.ledger).deps, signal: deps.signal,
          extract: async (_archive, dir) => {
            writeFileSync(join(dir, 'partial'), 'extracted bytes')
            extracting.resolve()
            await new Promise<void>(resolve => deps.signal.addEventListener('abort', () => resolve(), { once: true }))
          }
        })
      }
    }
    const syncDelete = mock.method(fs, 'rmSync', (path: string, options?: Parameters<typeof rmSync>[1]) => {
      if (path !== partial) return realRmSync(path, options)
      if (mode === 'deadline') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 180)
      throw denied
    })
    const asyncDelete = mock.method(fsp, 'rm', async (path: string, options?: Parameters<typeof realRm>[1]) => {
      if (path !== partial) return realRm(path, options)
      if (mode === 'deadline') await releaseDelete.promise
      throw denied
    })
    const adapter = loadAdapter(stubs)
    const install = adapter.testInstall().catch((error: unknown) => error)
    try {
      await extracting.promise
      const result = await shutdownWithin([{ name: 'kordoc.stop', start: adapter.stopKordocWork }], mode === 'deadline' ? 30 : 1_000)
      const classification = { done: [...result.done], pending: [...result.pending], failed: result.failed.map(f => f.name) }
      const remains = existsSync(partial)
      console.log(`kordoc shutdown ${mode}: ${result.elapsedMs}ms partial=${remains} ${JSON.stringify(classification)}`)
      expect(remains).toBe(true)
      expect(classification).toEqual({
        done: [], pending: mode === 'deadline' ? ['kordoc.stop'] : [], failed: mode === 'EPERM' ? ['kordoc.stop'] : []
      })
      if (mode === 'deadline') {
        expect(result.elapsedMs).toBeLessThan(180)
        expect(existsSync(join(root, '.lock')), 'do not release ownership while the delete can still run').toBe(true)
      } else {
        expect(result.failed[0]?.reason).toMatchObject({ code: 'runtime_cleanup_deferred' })
      }
      releaseDelete.resolve()
      await install
      expect(result.done).toEqual([])
      if (mode === 'deadline') expect(result.failed).toEqual([])
      expect(logs).toContain('kordoc cleanup partial deferred: EPERM')
      expect(existsSync(join(root, '.lock'))).toBe(false)
      syncDelete.mock.restore()
      asyncDelete.mock.restore()
      const published = makeInstall(root, installDirName(TARGET_SHA, NOW - 1), spec)
      // No download or spawned smoke: validate a published receipt stays put during recovery.
      const next = loadAdapter({ ...stubs, './kordocRuntimeCore': {
        ...stubs['./kordocRuntimeCore'], readyKordocDir: async () => published
      } })
      next.startKordocWork(0)
      await expect.poll(() => [existsSync(partial), existsSync(join(root, '.lock'))]).toEqual([false, false])
      expect(existsSync(join(published, '.knuaf-runtime.json'))).toBe(true)
    } finally {
      releaseDelete.resolve()
      await install
      syncDelete.mock.restore()
      asyncDelete.mock.restore()
      fs.rmSync(box, { recursive: true, force: true })
    }
  })
}

test('시작 작업: isOnline 없는 호스트는 받지 않고, 배경 실패는 처리한다', async () => {
  for (const failReady of [false, true]) {
    const root = tmpRoot()
    let work: (() => void) | undefined
    let downloads = 0
    const logs: string[] = []
    const adapter = loadAdapter({
      electron: { app: { isPackaged: false }, net: { fetch: () => { downloads++; throw new Error('network forbidden') } } },
      './runtime': { runtimeRoot: () => join(root, 'python'), targetTriple: () => TARGET_KEY },
      './diagLog': { diag: (text: string) => logs.push(text) },
      './kordocRuntimeCore': {
        ...require('../src/main/kordocRuntimeCore'),
        readSpecState: () => ({ kind: 'ok', spec: specOf(), targetKey: TARGET_KEY, target: targetOf(specOf()) }),
        readyKordocDir: async () => { if (failReady) throw new Error('verification unavailable'); return null }
      }
    }, { setTimeout: (fn: () => void) => { work = fn; return { unref() {} } } })
    adapter.startKordocWork(0)
    work!()
    const tick = Promise.withResolvers<void>()
    setImmediate(tick.resolve)
    await tick.promise
    expect(downloads).toBe(0)
    expect(logs.some((text) => text.includes('verification unavailable'))).toBe(failReady)
  }
})

test('맨 Node(electron 없음): 시작 작업은 타이머조차 걸지 않고 던지지 않는다', async () => {
  // `ipc.ts` 를 VM 로더로 올리는 Node 시험은 진짜 `require('electron')`(실행 파일 경로 문자열)을 쓴다.
  // 그 프로세스에서 5초 타이머가 터지면 `app.isPackaged` TypeError 가 unhandled rejection 이 되어
  // 그 워커에서 돌던 무관한 시험이 실패한다(#157 CI 회귀).
  const rejections: unknown[] = []
  const onRejection = (error: unknown) => rejections.push(error)
  let scheduled = 0
  const adapter = loadAdapter({}, { setTimeout: () => { scheduled++; return { unref() {} } } })
  process.on('unhandledRejection', onRejection)
  try {
    adapter.startKordocWork(0)
    const tick = Promise.withResolvers<void>()
    setImmediate(tick.resolve)
    await tick.promise
  } finally {
    process.off('unhandledRejection', onRejection)
  }
  expect(scheduled).toBe(0)
  expect(rejections).toEqual([])
})

test('패키징 시작 작업의 예상 밖 예외는 unhandled rejection 이 되지 않는다', async () => {
  const root = tmpRoot()
  const rejections: unknown[] = []
  const onRejection = (error: unknown) => rejections.push(error)
  let work: (() => void) | undefined
  const adapter = loadAdapter({
    electron: { app: { isPackaged: true }, net: {} },
    './runtime': { runtimeRoot: () => join(root, 'python'), targetTriple: () => TARGET_KEY },
    './diagLog': { diag() {} },
    'node:os': { homedir: () => root },
    './kordocRuntimeCore': {
      ...require('../src/main/kordocRuntimeCore'),
      readSpecState: () => { throw new Error('spec unreadable') }
    }
  }, { setTimeout: (fn: () => void) => { work = fn; return { unref() {} } }, process: { ...process, env: { ...process.env, XDG_CACHE_HOME: join(root, 'cache') } } })
  process.on('unhandledRejection', onRejection)
  try {
    adapter.startKordocWork(0)
    work!()
    for (let index = 0; index < 2; index++) {
      const tick = Promise.withResolvers<void>()
      setImmediate(tick.resolve)
      await tick.promise
    }
  } finally {
    process.off('unhandledRejection', onRejection)
  }
  expect(rejections).toEqual([])
})

test('패키징 설치 실패: 사용 가능한 설치가 없으면 소유 안내 파일을 지운다', async () => {
  const root = tmpRoot()
  const cache = join(root, 'cache')
  const folder = join(cache, 'ginseng-goat')
  mkdirSync(folder, { recursive: true })
  const hostFile = join(folder, 'kordoc-host.json')
  writeFileSync(hostFile, JSON.stringify({ owner: 'knuaf-dev.app' }))
  const spec = specOf()
  const adapter = loadAdapter({
    electron: { app: { isPackaged: true }, net: {} },
    './runtime': { runtimeRoot: () => join(root, 'python'), targetTriple: () => TARGET_KEY },
    './diagLog': { diag() {} },
    'node:os': { homedir: () => root },
    './kordocRuntimeCore': {
      ...require('../src/main/kordocRuntimeCore'),
      readSpecState: () => ({ kind: 'ok', spec, targetKey: TARGET_KEY, target: targetOf(spec) }),
      installKordoc: async () => { throw new Error('install rejected') },
      usableKordocDir: () => null
    }
  }, { process: { ...process, env: { ...process.env, XDG_CACHE_HOME: cache } } })
  await expect(adapter.testInstall()).rejects.toThrow('install rejected')
  expect(existsSync(hostFile)).toBe(false)
})

test('패키징 시작 검증 예외: 사용 가능한 설치가 없으면 소유 안내 파일을 지운다', async () => {
  const root = tmpRoot()
  const cache = join(root, 'cache')
  const folder = join(cache, 'ginseng-goat')
  mkdirSync(folder, { recursive: true })
  const hostFile = join(folder, 'kordoc-host.json')
  writeFileSync(hostFile, JSON.stringify({ owner: 'knuaf-dev.app' }))
  let start: (() => void) | undefined
  const spec = specOf()
  const adapter = loadAdapter({
    electron: { app: { isPackaged: true }, net: {} },
    './runtime': { runtimeRoot: () => join(root, 'python'), targetTriple: () => TARGET_KEY },
    './diagLog': { diag() {} },
    'node:os': { homedir: () => root },
    './kordocRuntimeCore': {
      ...require('../src/main/kordocRuntimeCore'),
      readSpecState: () => ({ kind: 'ok', spec, targetKey: TARGET_KEY, target: targetOf(spec) }),
      readyKordocDir: async () => { throw new Error('startup verify failed') },
      usableKordocDir: () => null,
      cleanupKordocAt() {}
    }
  }, { setTimeout: (fn: () => void) => { start = fn; return { unref() {} } }, process: { ...process, env: { ...process.env, XDG_CACHE_HOME: cache } } })
  adapter.startKordocWork(0)
  start!()
  const tick = Promise.withResolvers<void>()
  setImmediate(tick.resolve)
  await tick.promise
  expect(existsSync(hostFile)).toBe(false)
})

test('패키징 안내 파일 rename 실패: 사용 가능한 설치가 없으면 기존 안내 파일을 지운다', async () => {
  const root = tmpRoot()
  const cache = join(root, 'cache')
  const folder = join(cache, 'ginseng-goat')
  const install = join(root, 'install')
  mkdirSync(folder, { recursive: true })
  mkdirSync(join(install, dirname(CLI)), { recursive: true })
  writeFileSync(join(install, SHIM_NAME), SHIM_CONTENT)
  writeFileSync(join(install, CLI), CLI_BODY)
  const hostFile = join(folder, 'kordoc-host.json')
  writeFileSync(hostFile, JSON.stringify({ owner: 'knuaf-dev.app' }))
  let start: (() => void) | undefined
  const spec = specOf()
  const adapter = loadAdapter({
    electron: { app: { isPackaged: true, getVersion: () => '0.6.7' }, net: {} },
    './runtime': { runtimeRoot: () => join(root, 'python'), targetTriple: () => TARGET_KEY },
    './diagLog': { diag() {} },
    'node:os': { homedir: () => root },
    'node:fs': {
      ...require('node:fs'),
      renameSync: (source: string, destination: string) => {
        if (destination === hostFile) throw new Error('host rename rejected')
        return renameSync(source, destination)
      }
    },
    './kordocRuntimeCore': {
      ...require('../src/main/kordocRuntimeCore'),
      readSpecState: () => ({ kind: 'ok', spec, targetKey: TARGET_KEY, target: targetOf(spec) }),
      readyKordocDir: async () => install,
      usableKordocDir: () => null,
      cleanupKordocAt() {}
    }
  }, { setTimeout: (fn: () => void) => { start = fn; return { unref() {} } }, process: { ...process, env: { ...process.env, XDG_CACHE_HOME: cache } } })
  adapter.startKordocWork(0)
  start!()
  const tick = Promise.withResolvers<void>()
  setImmediate(tick.resolve)
  await tick.promise
  expect(existsSync(hostFile)).toBe(false)
})

test('smoke: 시간 초과·취소는 자식 close 뒤 정리하고, 빈 산출물은 거절한다', async () => {
  for (const mode of ['timeout', 'cancel', 'empty', 'success'] as const) {
    const root = tmpRoot()
    const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kills: 0, kill() { this.kills++; return true } })
    let timeout: (() => void) | undefined
    let args: string[] = []
    const adapter = loadAdapter({
      electron: { app: { isPackaged: false }, net: {} },
      './runtime': {},
      './diagLog': { diag() {} },
      'node:child_process': { spawn: (_exe: string, argv: string[]) => { args = argv; return child } }
    }, { setTimeout: (fn: () => void) => { timeout = fn; return 1 }, clearTimeout() {} })
    const abort = new AbortController()
    let settled = false
    const result = adapter.testSmoke('/fake/electron', root, join(root, CLI), abort.signal)
      .then(() => { settled = true; return 'ok' }, (error: Error) => { settled = true; return error.message })
    const box = dirname(args[4])
    expect(box.startsWith(join(root, '.s-'))).toBe(true)
    expect(args).toEqual(['-r', join(root, SHIM_NAME), join(root, CLI), 'generate', join(box, 'in.md'), '-o', join(box, 'out.hwpx')])
    if (mode === 'timeout') timeout!()
    if (mode === 'cancel') abort.abort()
    if (mode === 'empty' || mode === 'success') writeFileSync(join(box, 'out.hwpx'), mode === 'empty' ? '' : 'hwpx')
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(existsSync(box)).toBe(true)
    expect(child.kills).toBe(mode === 'timeout' || mode === 'cancel' ? 1 : 0)
    child.emit('close', mode === 'timeout' || mode === 'cancel' ? null : 0)
    expect(await result).toBe(mode === 'success' ? 'ok' : mode === 'empty' ? 'kordoc 확인 실행이 빈 파일이거나 파일을 만들지 않음' : mode === 'timeout' ? 'kordoc 확인 실행 시간 초과' : 'kordoc 확인 실행 취소')
    expect(existsSync(box)).toBe(false)
  }
})

test('호스트 안내 파일: R1 명령/파일·exe 지문을 쓰고 소유자 파일만 삭제한다', () => {
  const root = tmpRoot()
  const install = join(root, 'install')
  const cache = join(root, 'cache')
  mkdirSync(join(install, dirname(CLI)), { recursive: true })
  mkdirSync(cache, { recursive: true })
  writeFileSync(join(install, SHIM_NAME), SHIM_CONTENT)
  writeFileSync(join(install, CLI), CLI_BODY)
  const hostFile = join(cache, 'ginseng-goat', 'kordoc-host.json')
  const fakeProcess = { ...process, env: { ...process.env, XDG_CACHE_HOME: cache }, execPath: process.execPath, pid: process.pid }
  const adapter = loadAdapter({
    electron: { app: { isPackaged: true, getVersion: () => '0.6.7' }, net: {} },
    './runtime': { runtimeRoot: () => join(root, 'python'), targetTriple: () => TARGET_KEY },
    './diagLog': { diag() {} },
    'node:os': { homedir: () => root }
  }, { process: fakeProcess })
  expect(adapter.testWriteHost(install, specOf(), targetOf(specOf()))).toBe(true)
  const data = JSON.parse(readFileSync(hostFile, 'utf8')) as Record<string, any>
  const executableStat = statSync(process.execPath)
  expect(data.schema).toBe(1)
  expect(data.owner).toBe('knuaf-dev.app')
  expect(data.kordoc_version).toBe('4.25.3')
  expect(data.command).toEqual([process.execPath, '-r', join(install, SHIM_NAME), join(install, CLI)])
  expect(data.files).toEqual(data.command.filter((arg: string) => isAbsolute(arg)))
  expect(data.files[0]).toBe(data.command[0])
  expect(data.files).toContain(data.command.at(-1))
  expect(data.exe_stat).toEqual({ size: executableStat.size, mtime: Math.floor(executableStat.mtimeMs / 1000) })
  expect(Object.keys(data.env).sort()).toEqual(['ELECTRON_RUN_AS_NODE'])
  expect(statSync(hostFile).isFile()).toBe(true)
  if (process.platform !== 'win32') expect(statSync(hostFile).mode & 0o777).toBe(0o600)
  adapter.testRemoveHost()
  expect(existsSync(hostFile)).toBe(false)
  mkdirSync(dirname(hostFile), { recursive: true })
  writeFileSync(hostFile, JSON.stringify({ owner: 'someone-else' }))
  adapter.testRemoveHost()
  expect(existsSync(hostFile)).toBe(true)
})

test('호스트 안내 파일: 다른 owner와 ginseng-goat 링크는 쓰기를 거절한다', () => {
  const root = tmpRoot()
  const cache = join(root, 'cache')
  const install = join(root, 'install')
  const hostDir = join(cache, 'ginseng-goat')
  mkdirSync(hostDir, { recursive: true })
  mkdirSync(join(install, dirname(CLI)), { recursive: true })
  writeFileSync(join(install, SHIM_NAME), SHIM_CONTENT)
  writeFileSync(join(install, CLI), CLI_BODY)
  const hostFile = join(hostDir, 'kordoc-host.json')
  const adapter = loadAdapter({
    electron: { app: { isPackaged: true, getVersion: () => '0.6.7' }, net: {} },
    './runtime': {},
    './diagLog': { diag() {} },
    'node:os': { homedir: () => root }
  }, { process: { ...process, env: { ...process.env, XDG_CACHE_HOME: cache } } })
  const foreign = JSON.stringify({ owner: 'someone-else' })
  writeFileSync(hostFile, foreign)
  expect(adapter.testWriteHost(install, specOf(), targetOf(specOf()))).toBe(false)
  expect(readFileSync(hostFile, 'utf8')).toBe(foreign)
  rmSync(hostDir, { recursive: true })
  const outside = join(root, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, hostDir, process.platform === 'win32' ? 'junction' : 'dir')
  expect(adapter.testWriteHost(install, specOf(), targetOf(specOf()))).toBe(false)
  expect(existsSync(join(outside, 'kordoc-host.json'))).toBe(false)
})

test('호스트 안내 파일: 기존 owner 경로가 아닌 읽을 수 없는 항목은 덮지 않는다', () => {
  const root = tmpRoot()
  const cache = join(root, 'cache')
  const install = join(root, 'install')
  const hostDir = join(cache, 'ginseng-goat')
  mkdirSync(hostDir, { recursive: true })
  mkdirSync(join(install, dirname(CLI)), { recursive: true })
  writeFileSync(join(install, SHIM_NAME), SHIM_CONTENT)
  writeFileSync(join(install, CLI), CLI_BODY)
  const hostFile = join(hostDir, 'kordoc-host.json')
  const adapter = loadAdapter({
    electron: { app: { isPackaged: true, getVersion: () => '0.6.7' }, net: {} },
    './runtime': {},
    './diagLog': { diag() {} },
    'node:os': { homedir: () => root }
  }, { process: { ...process, env: { ...process.env, XDG_CACHE_HOME: cache } } })
  writeFileSync(hostFile, '{broken')
  expect(adapter.testWriteHost(install, specOf(), targetOf(specOf()))).toBe(false)
  expect(readFileSync(hostFile, 'utf8')).toBe('{broken')
  rmSync(hostFile)
  writeFileSync(hostFile, JSON.stringify({ owner: 'knuaf-dev.app' }))
  const outside = join(root, 'outside-host.json')
  writeFileSync(outside, JSON.stringify({ owner: 'knuaf-dev.app' }))
  rmSync(hostFile)
  symlinkSync(outside, hostFile)
  expect(adapter.testWriteHost(install, specOf(), targetOf(specOf()))).toBe(false)
  expect(readFileSync(outside, 'utf8')).toContain('knuaf-dev.app')
})

test('호스트 안내 파일 삭제: 폴더 교체 뒤 외부 파일은 보존한다', () => {
  const root = tmpRoot()
  const cache = join(root, 'cache')
  const hostDir = join(cache, 'ginseng-goat')
  mkdirSync(hostDir, { recursive: true })
  const hostFile = join(hostDir, 'kordoc-host.json')
  const replacement = JSON.stringify({ owner: 'someone-else' })
  const outside = join(root, 'outside')
  mkdirSync(outside)
  const adapter = loadAdapter({
    electron: { app: { isPackaged: true }, net: {} },
    './runtime': {},
    './diagLog': { diag() {} },
    'node:os': { homedir: () => root }
  }, { process: { ...process, env: { ...process.env, XDG_CACHE_HOME: cache } } })
  writeFileSync(hostFile, JSON.stringify({ owner: 'knuaf-dev.app' }))
  adapter.testRemoveHost(() => {
    renameSync(hostDir, `${hostDir}.moved`)
    symlinkSync(outside, hostDir, process.platform === 'win32' ? 'junction' : 'dir')
    writeFileSync(join(outside, 'kordoc-host.json'), replacement)
  })
  expect(readFileSync(join(outside, 'kordoc-host.json'), 'utf8')).toBe(replacement)
})


test('호스트 안내 파일 삭제: 파일 inode가 바뀌면 새 파일을 지우지 않는다', () => {
  const root = tmpRoot()
  const cache = join(root, 'cache')
  const hostDir = join(cache, 'ginseng-goat')
  mkdirSync(hostDir, { recursive: true })
  const hostFile = join(hostDir, 'kordoc-host.json')
  const foreign = JSON.stringify({ owner: 'someone-else' })
  const adapter = loadAdapter({
    electron: { app: { isPackaged: true }, net: {} },
    './runtime': {},
    './diagLog': { diag() {} },
    'node:os': { homedir: () => root }
  }, { process: { ...process, env: { ...process.env, XDG_CACHE_HOME: cache } } })
  writeFileSync(hostFile, JSON.stringify({ owner: 'knuaf-dev.app' }))
  adapter.testRemoveHost(() => {
    renameSync(hostFile, `${hostFile}.old`)
    writeFileSync(hostFile, foreign)
  })
  expect(readFileSync(hostFile, 'utf8')).toBe(foreign)
})
test('호스트 안내 파일: 개발 빌드는 시험 경로를 지정해도 쓰거나 지우지 않는다', () => {
  const root = tmpRoot()
  const install = join(root, 'install')
  const hostFile = join(root, 'host.json')
  mkdirSync(join(install, dirname(CLI)), { recursive: true })
  writeFileSync(join(install, SHIM_NAME), SHIM_CONTENT)
  writeFileSync(join(install, CLI), CLI_BODY)
  const adapter = loadAdapter({
    electron: { app: { isPackaged: false }, net: {} },
    './runtime': { runtimeRoot: () => join(root, 'python'), targetTriple: () => TARGET_KEY },
    './diagLog': { diag() {} },
    'node:os': { homedir: () => root }
  }, { process: { ...process, env: { ...process.env, KNUAF_KORDOC_HOST_FILE: hostFile } } })
  adapter.testWriteHost(install, specOf(), targetOf(specOf()))
  expect(existsSync(hostFile)).toBe(false)
  adapter.testRemoveHost()
  expect(existsSync(hostFile)).toBe(false)
})

test('선택: retired 최신 설치를 건너뛰고 온전한 설치를 쓰며, 은퇴 시각을 보존한다', async () => {
  const root = tmpRoot(), spec = specOf(), ledger = createVerifyLedger()
  const good = makeInstall(root, installDirName(TARGET_SHA, 1000), spec)
  const retired = makeInstall(root, installDirName(TARGET_SHA, 2000), spec)
  const mark = JSON.stringify({ at: 1, reason: 'bad smoke' })
  writeFileSync(join(retired, RETIRED), mark)
  expect(await readyKordocDir(verifyDeps(root, spec, ledger))).toBe(good)
  expect(usableKordocDir(root, spec, TARGET_KEY, targetOf(spec), ledger)).toBe(good)
  expect(readFileSync(join(retired, RETIRED), 'utf8')).toBe(mark)
})

test('설치: 취소는 진행 중인 자식이 끝날 때까지 폴더를 지우지 않는다', async () => {
  const root = tmpRoot(), spec = specOf(), abort = new AbortController()
  const { deps } = installDeps(root, spec, createVerifyLedger())
  const started = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>()
  deps.signal = abort.signal
  deps.smoke = async (_exe, _dir, _cli, signal) => {
    expect(signal).toBe(abort.signal)
    started.resolve()
    await closed.promise
  }
  const result = installKordoc(deps)
  await started.promise
  abort.abort()
  expect(existsSync(join(root, installDirName(TARGET_SHA, NOW)))).toBe(true)
  closed.resolve()
  await expect(result).rejects.toMatchObject({ code: 'runtime_cancelled' })
  expect(existsSync(join(root, installDirName(TARGET_SHA, NOW)))).toBe(false)
})

/** 실제 자식에서 동일 코어/다리 소스를 실행한다. TS 변환 산출물은 실행 전용 임시 폴더뿐이다. */
function processFixture(): string {
  const root = tmpRoot('kd-process-')
  for (const name of ['runtimeStore', 'kordocRuntimeCore', 'kordocRuntime']) {
    const source = readFileSync(join(__dirname, `../src/main/${name}.ts`), 'utf8')
    writeFileSync(join(root, `${name}.js`), transpileModule(source, {
      compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 }
    }).outputText + (name === 'kordocRuntime' ? '\nexports.testSmoke = smoke;\n' : ''))
  }
  return root
}

interface ProcessHarness { child: ChildProcess; next: () => Promise<unknown>; done: Promise<void> }
function childHarness(modules: string, body: string, data: Record<string, unknown> = {}): ProcessHarness {
  const child = spawn(process.execPath, ['-e', `
    const fs = require('node:fs'), path = require('node:path');
    const core = require(process.env.KD_MODULES + '/kordocRuntimeCore.js');
    const data = JSON.parse(process.env.KD_DATA);
    const send = value => process.send(value);
    const next = () => { const p = Promise.withResolvers(); process.once('message', p.resolve); return p.promise; };
    const alive = pid => { try { process.kill(pid, 0); return true } catch (e) { return e.code !== 'ESRCH' } };
    (async () => { ${body} })().then(() => process.disconnect(), error => { console.error(error); process.exitCode = 1; process.disconnect(); });
  `], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env: { ...process.env, KD_MODULES: modules, KD_DATA: JSON.stringify(data) } })
  const queue: unknown[] = []
  const waiters: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> = []
  let stderr = ''
  child.stderr!.on('data', (chunk) => { stderr += String(chunk) })
  child.on('message', (value) => { const waiter = waiters.shift(); if (waiter) waiter.resolve(value); else queue.push(value) })
  const exit = Promise.withResolvers<void>()
  child.on('error', exit.reject)
  child.on('close', (code) => {
    if (code === 0) exit.resolve()
    else exit.reject(new Error(`child exit ${code}: ${stderr}`))
    for (const waiter of waiters.splice(0)) waiter.reject(new Error(`child closed before message: ${stderr}`))
  })
  // 실패 중 teardown에서도 거절이 누출되지 않는다.
  void exit.promise.catch(() => {})
  return {
    child,
    next: () => {
      const result = Promise.withResolvers<unknown>()
      if (queue.length) result.resolve(queue.shift())
      else waiters.push(result)
      return result.promise
    },
    done: exit.promise
  }
}

test('다중 프로세스: 생성 중 빈 잠금은 회수하지 않고 기록한 소유자를 보존한다', async () => {
  const modules = processFixture(), root = tmpRoot()
  const writer = childHarness(modules, `
    const file = path.join(data.root, '.lock');
    const fd = fs.openSync(file, 'wx');
    send('created'); await next();
    fs.writeFileSync(fd, JSON.stringify({ token: 'writer', pid: process.pid, startedAt: Date.now() }));
    fs.closeSync(fd); send('written'); await next();
  `, { root })
  let contender: ProcessHarness | undefined
  try {
    expect(await writer.next()).toBe('created')
    contender = childHarness(modules, `send(core.acquireLock(data.root, Date.now(), alive));`, { root })
    expect(await contender.next()).toBeNull()
    await contender.done
    writer.child.send('write')
    expect(await writer.next()).toBe('written')
    expect(JSON.parse(readFileSync(join(root, '.lock'), 'utf8')).token).toBe('writer')
    writer.child.send('finish')
    await writer.done
  } finally { writer.child.kill(); contender?.child.kill() }
})

test('다중 프로세스: 같은 낡은 잠금을 본 회수자 둘 중 하나만 진입한다', async () => {
  const modules = processFixture(), root = tmpRoot()
  writeFileSync(join(root, '.lock'), JSON.stringify({ token: 'dead', pid: 99999999, startedAt: 0 }))
  const gate = join(root, 'race-go')
  const racers = [0, 1].map(() => childHarness(modules, `
    let observed = false;
    const lock = core.acquireLock(data.root, Date.now(), pid => {
      if (!observed && pid === 99999999) {
        observed = true; send('observed');
        const deadline = Date.now() + 10000;
        const wait = new Int32Array(new SharedArrayBuffer(4));
        while (!fs.existsSync(data.gate)) {
          if (Date.now() > deadline) throw Error('race barrier timeout');
          Atomics.wait(wait, 0, 0, 5);
        }
      }
      return alive(pid);
    });
    send(lock); await next();
    if (lock) core.releaseLock(lock);
  `, { root, gate }))
  try {
    expect(await Promise.all(racers.map((h) => h.next()))).toEqual(['observed', 'observed'])
    writeFileSync(gate, '')
    const results = await Promise.all(racers.map((h) => h.next())) as Array<{ token: string } | null>
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(JSON.parse(readFileSync(join(root, '.lock'), 'utf8')).token).toBe(results.find(Boolean)!.token)
    for (const h of racers) h.child.send('finish')
    await Promise.all(racers.map((h) => h.done))
  } finally { for (const h of racers) h.child.kill() }
})

test('다중 프로세스: 죽은 오래된 claim만 넘겨받고 살아 있는 claim은 보존한다', async () => {
  const modules = processFixture()
  for (const live of [false, true]) {
    const root = tmpRoot(), file = join(root, '.lock')
    writeFileSync(file, JSON.stringify({ token: 'dead', pid: 99999999, startedAt: 0 }))
    const stat = statSync(file), claim = `${file}-claim-${stat.dev}-${stat.ino}-0`
    const owner = childHarness(modules, `send(process.pid); await next();`)
    try {
      const pid = await owner.next() as number
      if (!live) { owner.child.send('exit'); await owner.done }
      const body = JSON.stringify({ pid, startedAt: Date.now() - 11 * 60 * 1000, token: 'claim-owner' })
      writeFileSync(claim, body)
      const contender = childHarness(modules, `const lock = core.acquireLock(data.root, Date.now(), alive); send(lock); await next(); if (lock) core.releaseLock(lock);`, { root })
      try {
        const lock = await contender.next()
        expect(Boolean(lock)).toBe(!live)
        expect(readFileSync(claim, 'utf8')).toBe(body)
        contender.child.send('finish'); await contender.done
      } finally { contender.child.kill() }
      if (live) { owner.child.send('finish'); await owner.done }
    } finally { owner.child.kill() }
  }
})

test('다중 프로세스: 한 검증의 정리가 다른 검증을 지우거나 정상 설치를 retired로 만들지 않는다', async () => {
  const modules = processFixture(), root = tmpRoot(), spec = specOf()
  const dir = makeInstall(root, installDirName(TARGET_SHA, 1000), spec)
  const body = `
    const module = { exports: {} };
    const script = fs.readFileSync(process.env.KD_MODULES + '/kordocRuntime.js', 'utf8');
    const realRequire = require('node:module').createRequire(process.env.KD_MODULES + '/kordocRuntime.js');
    const dependencies = { electron: { app: { isPackaged: false }, net: {} }, './runtime': {}, './runtimeDownload': {}, './diagLog': { diag() {} },
      'node:child_process': { spawn: (_exe, args) => {
        const child = Object.assign(new (require('node:events').EventEmitter)(), { stderr: new (require('node:events').EventEmitter)() });
        send({ input: args[4], output: args[6] });
        next().then(() => { fs.readFileSync(args[4]); fs.writeFileSync(args[6], 'hwpx'); child.emit('close', 0); });
        return child;
      } }
    };
    new Function('require','module','exports','__dirname', script)(name => Object.hasOwn(dependencies,name) ? dependencies[name] : realRequire(name), module, module.exports, process.env.KD_MODULES);
    const ok = await core.verifyKordocDir({ dir: data.dir, spec: data.spec, targetKey: data.key,
      target: data.spec.targets[data.key], execPath: process.execPath, ledger: core.createVerifyLedger(), now: Date.now, smoke: module.exports.testSmoke });
    send(ok);
  `
  const workers = [0, 1].map(() => childHarness(modules, body, { dir, spec, key: TARGET_KEY }))
  try {
    const paths = await Promise.all(workers.map((h) => h.next())) as Array<{ input: string; output: string }>
    expect(dirname(paths[0].input)).not.toBe(dirname(paths[1].input))
    workers[0].child.send('finish')
    expect(await workers[0].next()).toBe(true)
    await workers[0].done
    expect(existsSync(paths[1].input)).toBe(true)
    expect(existsSync(dirname(paths[0].input))).toBe(false)
    workers[1].child.send('finish')
    expect(await workers[1].next()).toBe(true)
    await workers[1].done
    expect(existsSync(join(dir, RETIRED))).toBe(false)
  } finally { for (const h of workers) h.child.kill() }
})
