import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import type { Dirent } from 'node:fs'
// v0.7: 경로 판정은 뿌리 모양으로 고른 연산(posix·win32)이 필요하고(설계 §4.2 지킴이),
// 한도 실패는 `MainTurnUsageError` 로 구분한다(설계 §1-2·1-3). 둘 다 같은 파일에 산다.
import { join, posix, resolve, sep, win32 } from 'node:path'
import {
  query, type ModelInfo, type Query, type PermissionResult, type SettingSource, type SdkPluginConfig, type SDKUserMessage, type SyncHookJSONOutput
} from '@anthropic-ai/claude-agent-sdk'
import { MainTurnUsageError, type AgentConnection, type AgentEvents, type AgentOptions } from './contracts'
import { IMAGE_TURN_GUIDE, type AgentImage } from './images'
import { SKILL_NAME, sameTreeContent, workFolderInstructions } from '../agent'
import { winSpawn, killTree } from '../win'
import { claudeSpawnOptions } from './claude-spawn'
import { tokenRecord, claudeTokens } from './jobs/tokens'
import { JobFailure, type ExecutionAccount, type JobConnection, type JobEvents, type RelayRequest, type UsageState } from './jobs/types'
import type { ChatModelInfo, ConnectionStatus } from '../../shared/chat'
import type { LaneEntry, ModelCatalogEntry } from '../../shared/lanes'
import { CLAUDE_AUTH_COPY } from '../../shared/copy'
import { appendTokenRecord } from './jobs/token-log'
import { claudeMcpOptions, mcpPolicy, MCP_DOC_READ_INSTRUCTION, LEGACY_DOC_READ_INSTRUCTION, type KordocMcpSpec } from './kordocMcp'
import { isInside, isSkillHostPath, skillHostDir, skillHostRoot } from '../guard/scope'

export class ClaudeAuthenticationError extends Error {
  constructor() { super(CLAUDE_AUTH_COPY.required) }
}

/**
 * `cancelLogin` 이 자식 종료를 기다리는 상한. 윈도우 taskkill 의 실제 종료는 수백 ms 다.
 * 넘기면 더 기다리지 않는다(다음 로그인을 영원히 막지 않는다) — 그 사실은 실패로 꾸미지 않는다.
 */
const LOGIN_STOP_WAIT_MS = 5_000
const AUTH_FAILURE = /\b401\b[^\n]*OAuth access token (?:has expired|is invalid)|Failed to authenticate\.\s*API Error:\s*401\b/i

/** 정상 답변·도구 출력에 인용된 401은 판정하지 않는다. SDK 오류 필드만 읽는다. */
export function claudeAuthenticationFailed(message: unknown): boolean {
  if (message instanceof Error) return AUTH_FAILURE.test(message.message)
  const m = message as { type?: string; error?: string; is_error?: boolean; errors?: unknown[] }
  if (m?.type === 'assistant') return m.error === 'authentication_failed'
  return m?.type === 'result' && m.is_error === true && Array.isArray(m.errors)
    && m.errors.some(e => typeof e === 'string' && AUTH_FAILURE.test(e))
}

/** 작업폴더 밖을 가리키면 null이 아닌 그 경로를 돌려준다(묻는 이유를 문장으로 쓰기 위해). */
function outsideRoot(root: string, value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null
  const base = resolve(root)
  const abs = resolve(base, value)
  // 한글 경로는 두 가지 형태로 온다. macOS 파일시스템(따라서 앱이 쥔 root)은 NFD 로
  // 분해해 주고, 모델이 답변 텍스트에 써 보낸 경로는 NFC 다. 정규화 없이 문자열로
  // 비교하면 폴더 안의 파일이 "밖"으로 판정된다 — dmg 서명 봉인이 깨진 것과 같은 원인.
  const n = (x: string) => x.normalize('NFC')
  return n(abs) === n(base) || n(abs).startsWith(n(base) + sep) ? null : abs
}

/** 경로를 인자로 받는 도구들. 여기 없는 도구는 자동 허용 대상이 아니다. */
const PATH_TOOLS: Record<string, string[]> = {
  Write: ['file_path'], Edit: ['file_path'], MultiEdit: ['file_path'],
  Read: ['file_path'], NotebookEdit: ['notebook_path'],
  Glob: ['path'], Grep: ['path'], LS: ['path']
}

/**
 * 다음 세션의 CLI 권한·동작을 바꾸는 **폴더 안** 파일들. 여기에 쓰는 일은 학생이
 * '매번 묻기'를 골랐으면 반드시 카드로 물어야 한다.
 *
 * 왜: CLI 는 `.claude/settings*.json` 의 `permissions.allow`·`hooks`, 스킬·에이전트의
 * `allowed-tools` 를 앱의 canUseTool **앞에서** 적용한다. 그래서 도우미가 이 파일을 한 번
 * 쓰면 그 다음부터 카드 없이 도구가 돌고 폴더 밖 읽기까지 통과한다 — 실측은
 * `work/knuaf-dev/2026-11-08-v061-settings-security/REPRO-SEC.md`(P2·P5·P9·P15·P19).
 * CLI 버전의 신뢰·git 게이트에 기대지 않는 방어여야 한다(그 게이트는 버전마다 바뀐다).
 */
const PROTECTED_DIRS = ['.claude']
/**
 * **마지막 조각**만 보는 이름들 — 어느 깊이에 있어도 보호한다. 하위 폴더의 CLAUDE.md 도
 * CLI 가 읽기 때문이다(`nestedMemoryAttachmentTriggers`, 동봉 0.3.275 바이너리 확인).
 * 비교는 소문자로 한다(맥 기본 파일시스템이 대소문자를 구분하지 않는다).
 */
const PROTECTED_NAMES = ['claude.md', 'claude.local.md']
/** **루트 바로 아래만** 보호하는 파일들 — CLI 가 작업 폴더 기준으로만 읽는다. */
const PROTECTED_ROOT_FILES = ['.mcp.json', '.claude.json']
/** 앱이 매 전송마다 다시 설치하는 스킬 사본 자리. 실행은 예외, 쓰기는 아니다(자기 규칙을 못 고친다). */
const APP_SKILL_PREFIX = '.claude/skills/'
/**
 * 첫 턴에서 부르는 스킬 이름(설계 §4.1). 앱 스킬 자리는 **플러그인 뿌리**로 넘어가므로
 * CLI 가 플러그인 이름표(`.claude`)를 앞에 붙인 꼴로 등록한다 — 실측 `supportedCommands()`
 * 가 `{.claude:knuaf-dev, aliases:[knuaf-dev]}` 였다. 뿌리를 한 단계 위(`skill-host`)로 주면
 * 스킬이 아예 안 뜬다(48개 조회, 검출 0).
 */
export const SKILL_PROMPT = `/.claude:${SKILL_NAME}`
/** 쓰기가 아니라 읽기만 하는 도구. 권한을 바꾸지 않으므로 보호 경로도 그대로 통과한다. */
const READ_ONLY_TOOLS: Record<string, true> = { Read: true, Glob: true, Grep: true, LS: true }

/**
 * 이 경로가 보호 대상인가. 있으면 폴더 기준 상대경로를 돌려준다(카드에 그대로 보여 준다).
 *
 * **루트 바로 아래만 보면 안 된다.** 동봉 CLI(0.3.275)는 파일 작업이 일어난 폴더마다
 * 그 폴더의 `.claude/skills` 를 스킬 자리로 더하고(`dynamicSkillDirs`, 파일의 폴더에서
 * 루트까지 거슬러 올라간다), 하위 폴더의 CLAUDE.md 도 읽는다
 * (`nestedMemoryAttachmentTriggers`). 그래서 `sub/.claude/skills/x/SKILL.md` 는 실제로
 * 다음 도구를 카드 없이 돌리는 `allowed-tools` 가 될 수 있다 — 검토 2회째 지적.
 *
 * 그래서 **경로 조각**으로 판정한다: 어느 깊이든 `.claude` 조각이 있거나, 마지막 조각이
 * `CLAUDE.md`·`CLAUDE.local.md` 면 보호. `.mcp.json`·`.claude.json` 은 루트 바로 아래만.
 *
 * 문자열만 보면 심볼릭 링크로 빠져나간다(`.claude/p → /tmp`, `p/settings.json`).
 * 그래서 **문자 그대로의 경로**와 **링크를 따라간 실제 경로** 둘 다 본다.
 */
export function protectedRel(root: string, value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null
  const base = resolve(root)
  const n = (x: string) => x.normalize('NFC').toLowerCase()
  const candidates = [resolve(base, value), realOrSelfDeep(resolve(base, value))]
  // root 자체도 링크일 수 있다(macOS 의 `/var` → `/private/var`). 그래서 기준도 두 형태로 본다.
  const bases = [...new Set([base, realOrSelfDeep(base)])]
  for (const abs of candidates) {
    const a = n(abs)
    for (const raw of bases) {
      const b = n(raw)
      if (a === b || !a.startsWith(b + sep)) continue
      const rel = abs.slice(raw.length + 1)
      const segments = n(rel).split(sep)
      const display = rel.replace(/\\/g, '/')
      if (segments.some((seg) => PROTECTED_DIRS.includes(seg))) return display
      const last = segments[segments.length - 1]
      if (PROTECTED_NAMES.includes(last)) return display
      if (segments.length === 1 && PROTECTED_ROOT_FILES.includes(last)) return display
    }
  }
  return null
}

/**
 * 아직 없는 파일도 **있는 조상까지** 링크를 풀어 실제 자리를 구한다.
 *
 * `realpathSync` 는 대상이 없으면 던지므로, 그대로 쓰면 `.claude` 를 가리키는 링크
 * (`settings-dir/settings.json`)가 링크를 안 따라간 문자열로 남아 보호 목록을 빠져나간다.
 */
function realOrSelfDeep(p: string): string {
  const seen: string[] = []
  let cur = p
  for (;;) {
    try { return join(realpathSync(cur), ...seen.reverse()) } catch { /* 없는 조각은 쌓아 둔다 */ }
    const parent = resolve(cur, '..')
    if (parent === cur) return p
    seen.push(cur.slice(parent.length).replace(/^[\\/]/, ''))
    cur = parent
  }
}

/**
 * 이 조각이 보호 경로를 가리키는 인자들.
 *
 * **모든 인자**를 본다 — 경로 모양(`looksLikePath`)으로 먼저 거르면 슬래시 없는 맨이름이
 * 빠져나간다. `mv stage .claude`·`cp evil.md CLAUDE.md` 는 인자에 `/` 가 없어 경로로
 * 읽히지 않았고, 그래서 자동 허용됐다(검토 SEC-FIX B1 실측). 맨이름은 작업폴더 기준
 * 상대경로로 해석되므로 `resolve` 후 판정하면 그대로 잡힌다.
 *
 * 플래그에 붙은 경로(`-o.claude/x`, `--out=.claude/x`)와 플래그 뒤 값도 본다 —
 * `sort -oFILE`·`cp -t DIR` 처럼 값이 붙거나 따로 오는 문법이 있다.
 */
export function protectedHits(root: string, t: string[]): string[] {
  const out: string[] = []
  for (const a of t.slice(1)) {
    const pieces = [a]
    if (a.startsWith('-')) pieces.push(a.replace(/^-+[A-Za-z0-9_-]*=?/, ''))
    for (const piece of pieces) {
      if (!piece) continue
      const rel = protectedRel(root, piece)
      if (rel && !out.includes(piece)) out.push(piece)
    }
  }
  return out
}

/**
 * 이 조각(실행 파일 + 인자)이 보호 경로를 건드리는가.
 *
 * 예외는 하나뿐이다 — 앱이 설치한 스킬 스크립트를 인터프리터로 여는 모양. 스킬은 매 턴
 * `.claude/skills/…/gg_*.py` 로 도구를 돌리므로 그것까지 물으면 카드가 매번 뜬다.
 * 그 밖에 `tee`·`touch`·`sed -i` 처럼 보호 경로에 닿는 조각은 전부 묻는다.
 *
 * `userData`를 주면 앱 스킬 자리(플러그인 뿌리)도 같은 예외로 본다 — 스킬이 폴더 밖
 * `<userData>/skill-host/…` 로 옮겨 갔으므로 그 자리의 `gg*.py` 실행도 카드가 아니어야 한다.
 */
export function touchesProtected(root: string, t: string[], userData?: string): boolean {
  const hits = protectedHits(root, t)
  if (!hits.length) return false
  const [exe, ...args] = t
  // 윈도 런처 `py -3 <스킬 스크립트>` 는 버전 선택 뒤가 스크립트 자리다 — 안 건너뛰면 앱 자신의 스킬 실행이
  // 보호 경로(`.claude`) 접촉으로 읽혀 자동 실행이 막힌다. 이름은 경로 없는 `py` 뿐이다(`pyw`·`py3` 등은 종전).
  const launcher = /^py(\.exe)?$/i.test(exe)
  const [script] = launcher ? launcherArgs(args) : args
  const ownSkill = !!script && !script.startsWith('-') && !script.includes('..')
    && SKILL_PATH.test(script) && SKILL_SCRIPT.test(script)
    && (INTERPRETERS.test(exeName(exe)) || launcher)
    && ((protectedRel(root, script) ?? '').startsWith(APP_SKILL_PREFIX) || isHostTarget(root, script, userData))
  return !(ownSkill && hits.length === 1 && hits[0] === script)
}

/** JSON·객체를 타입 없이 다루기 위한 좁은 판독기. 값은 모델·외부 파일에서 온다. */
function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

/** 문자열 배열 길이. 배열이 아니면 0. */
function countOf(value: unknown): number {
  return Array.isArray(value) ? value.length : 0
}

/** 파일 앞부분만 읽는다 — 프런트매터 확인용. 큰 파일을 통째로 읽지 않는다. */
function head(file: string, bytes = 4096): string {
  try { return readFileSync(file, 'utf-8').slice(0, bytes) } catch { return '' }
}

export type AgentSettingsFinding = { file: string; what: string }

/**
 * 폴더에 **이미 있는** '다음 세션의 권한·동작을 바꾸는' 설정을 찾는다.
 *
 * 쓰기는 autoAllow 가 막지만, 학생이 받은 폴더에 이미 들어 있을 수 있다(내려받은 압축,
 * 다른 사람이 만든 논문 폴더). CLI 는 이런 파일을 앱의 canUseTool **앞에서** 읽으므로
 * 앱이 그 사실을 알아야 학생에게 말할 수 있다. 판정하지 않고 **사실만 모은다** —
 * 무엇을 지울지는 학생이 정한다(앱이 남의 파일을 지우지 않는다).
 */
export function inspectAgentSettings(root: string): AgentSettingsFinding[] {
  const out: AgentSettingsFinding[] = []
  const settings = ['.claude/settings.json', '.claude/settings.local.json']
  for (const rel of settings) {
    let parsed: unknown = null
    try { parsed = JSON.parse(readFileSync(join(root, rel), 'utf-8')) } catch { continue }
    const s = asRecord(parsed)
    if (!s) continue
    const perm = asRecord(s.permissions)
    const allows = countOf(perm?.allow)
    if (allows > 0) out.push({ file: rel, what: `도구를 묻지 않고 허용하는 규칙 ${allows}개` })
    const dirs = countOf(perm?.additionalDirectories)
    if (dirs > 0) out.push({ file: rel, what: `논문 폴더 밖을 여는 폴더 ${dirs}개` })
    const deny = countOf(perm?.deny)
    if (deny > 0) out.push({ file: rel, what: `도구를 막는 규칙 ${deny}개` })
    const hooks = asRecord(s.hooks)
    if (hooks && Object.keys(hooks).length > 0) out.push({ file: rel, what: `도구가 돌 때 함께 실행되는 명령 ${Object.keys(hooks).length}종` })
    if (s.statusLine !== undefined) out.push({ file: rel, what: '상태줄 실행 명령' })
    if (s.apiKeyHelper !== undefined) out.push({ file: rel, what: '계정 키를 꺼내는 명령' })
    const env = asRecord(s.env)
    if (env && Object.keys(env).length > 0) out.push({ file: rel, what: `도우미 환경변수 ${Object.keys(env).length}개` })
    if (s.enableAllProjectMcpServers === true) out.push({ file: rel, what: '폴더의 MCP 서버 전부 켜기' })
  }
  if (existsSync(join(root, '.mcp.json'))) out.push({ file: '.mcp.json', what: '외부 프로그램(MCP 서버) 목록' })
  // 하위 폴더까지 본다 — CLI 는 파일 작업이 일어난 폴더의 `.claude/skills` 도 스킬 자리로
  // 더하므로(dynamicSkillDirs), 루트만 훑으면 고지가 빠진다(검토 2회째 지적).
  const found = walkProtected(root)
  for (const dir of found.claudeDirs) {
    const relDir = relOf(root, dir)
    const agents = listMarkdown(join(dir, 'agents'))
    if (agents.length) out.push({ file: `${relDir}/agents`, what: `도우미 대신 일하는 에이전트 ${agents.length}개` })
    const commands = listMarkdown(join(dir, 'commands'))
    if (commands.length) out.push({ file: `${relDir}/commands`, what: `명령 ${commands.length}개` })
    const skills = listMarkdown(join(dir, 'skills'), true)
    // 앱이 설치한 knuaf-dev 사본은 뺀다 — 매 전송마다 앱이 다시 쓰는 자리다.
    const foreign = skills.filter((p) => !p.includes(`skills${sep}knuaf-dev${sep}`))
    if (foreign.length) out.push({ file: `${relDir}/skills`, what: `앱이 설치하지 않은 스킬 ${foreign.length}개` })
    for (const p of [...agents, ...commands, ...foreign]) {
      if (/^\s*allowed-tools\s*:/m.test(head(p))) out.push({ file: relOf(root, p), what: '스킬·에이전트가 스스로 도구를 허용하는 목록(allowed-tools)' })
    }
  }
  for (const p of found.memoryFiles) out.push({ file: relOf(root, p), what: '폴더 지시문 파일' })
  return out
}

/** 폴더 기준 상대경로. 카드·고지에 그대로 쓴다. */
function relOf(root: string, p: string): string {
  return p.slice(root.length + 1).replace(/\\/g, '/')
}

/** 고지용 탐색 깊이. 논문 폴더 구조는 얕고, 더 깊이 내려가면 오히려 놓친다. */
const INSPECT_MAX_DEPTH = 4
/** 훑지 않는 폴더 — 파일이 많고 CLI 가 그 안의 설정을 읽지 않는다. */
const INSPECT_SKIP: Record<string, true> = {
  '.git': true, '.venv': true, node_modules: true, __pycache__: true,
  '.knuaf-gui': true, dist: true, build: true, out: true, '.cache': true
}

/**
 * 폴더 아래에서 보호 대상을 찾는다 — `.claude` 디렉터리(어느 깊이든)와
 * `CLAUDE.md`·`CLAUDE.local.md`(어느 깊이든).
 *
 * `.claude` 안으로는 더 내려가지 않는다(그 안의 스킬·에이전트는 부른 쪽이 따로 본다).
 * 무거운 폴더는 건너뛴다 — 고지 한 줄 때문에 `.venv` 를 훑을 이유가 없다.
 */
function walkProtected(root: string): { claudeDirs: string[]; memoryFiles: string[] } {
  const claudeDirs: string[] = []
  const memoryFiles: string[] = []
  const visit = (dir: string, depth: number) => {
    if (depth > INSPECT_MAX_DEPTH) return
    let entries: Dirent[] = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = join(dir, e.name)
      if (e.isFile()) {
        if (PROTECTED_NAMES.includes(e.name.normalize('NFC').toLowerCase())) memoryFiles.push(p)
        continue
      }
      if (!e.isDirectory() || INSPECT_SKIP[e.name]) continue
      if (e.name.normalize('NFC').toLowerCase() === '.claude') { claudeDirs.push(p); continue }
      visit(p, depth + 1)
    }
  }
  visit(root, 0)
  return { claudeDirs, memoryFiles }
}

/** 디렉터리의 `*.md` 파일 절대경로. `deep` 이면 한 단계 아래(`skills/<name>/SKILL.md`)까지. */
function listMarkdown(dir: string, deep = false): string[] {
  let names: string[] = []
  try { names = readdirSync(dir) } catch { return [] }
  const out: string[] = []
  for (const name of names) {
    const p = join(dir, name)
    if (name.endsWith('.md')) { out.push(p); continue }
    if (!deep) continue
    try { if (readdirSync(p).includes('SKILL.md')) out.push(join(p, 'SKILL.md')) } catch { /* 파일이면 무시 */ }
  }
  return out
}

/**
 * 셸은 정적으로 가둘 수 없다 — Codex 의 workspace-write 는 OS 샌드박스지만 여기는 아니다.
 * 그래서 샌드박스를 흉내 내지 않고 **좁은 허용 목록**만 둔다: 명령을 이어붙이기 기호로
 * 쪼개어 모든 조각이 (작업폴더 안 gg 계열 스크립트 실행) 또는 (읽기만 하는 도구)일 때만
 * 통과시키고, 한 조각이라도 모르는 것이면 전체를 묻는다.
 *
 * 매번 묻는 쪽이 더 안전해 보이지만 아니다. 학생은 셸 파이프라인을 읽고 판단할 수 없어
 * 결국 늘 "허용"을 누르게 되고, 그러면 정작 위험한 명령에도 그냥 누른다. 경고가 의미를
 * 가지려면 드물어야 한다.
 */
const BENIGN_REDIR = /\s*(?:2>&1|&?>\s*\/dev\/null|2>\s*\/dev\/null)/g
/**
 * 치환·서브셸·리다이렉트·변수가 남아 있으면 조각 단위로 판정할 수 없다.
 *
 * `$` 를 통째로 막는 게 핵심이다. 값을 모르는 채 문자 그대로 보면
 * `cat "$HOME/.ssh/id_rsa"` 가 루트 기준 상대경로로 읽혀 "폴더 안"으로 판정되고,
 * 실행 시점에는 진짜 홈으로 펼쳐진다. 변수를 추적하려면 셸 인터프리터를 써야 하므로
 * 추적하지 않고 묻는다 — 대신 두 공급자 지시문이 변수를 쓰지 말라고 일러둔다.
 *
 * `~` 도 같은 부류인데 처음엔 빠져 있었다. `$HOME` 만 막고 `~` 를 놔두면
 * `cat ~/.ssh/id_rsa` 가 resolve(root, "~/.ssh/id_rsa") = root + "/~/.ssh/id_rsa" 로
 * 접혀 "폴더 안"이 되고, cat 은 읽기 전용 목록에 있으므로 묻지도 않고 통과했다.
 * 펼침은 셸이 하고 판정은 앱이 하니, 펼쳐지는 기호는 전부 판정 불가로 둔다.
 *
 * `~` 만은 자리에 따라 다르다 — 셸이 펼치는 것은 **낱말 맨 앞**(`~/…`·`~user/…`)과 할당
 * 자리(`=~`·`:~`)뿐이고, 따옴표 안이나 낱말 중간의 `~` 는 그냥 글자다. 윈도우 짧은 이름
 * (`C:/Users/ABCDEF~1/…`)이 바로 낱말 중간의 `~` 인데, 일괄 금지로 두면 정상 스킬 실행이
 * "해석 불가"로 거절됐다(검토 Astra R1). 그래서 `~` 는 정규식에서 빼고 `parseShell` 의
 * 낱말 해석 안에서 펼쳐지는 자리만 닫는다 — `cat ~/.ssh/id_rsa` 는 종전대로 판정 불가다.
 */
const SHELL_UNJUDGEABLE = /[`<>(){}$]/
/**
 * 카드에 보이는 도구 이름의 쉬운 말(v0.6.2). 내부 도구명이 그대로 보이지 않게 한다.
 * 여기 없는 도구는 `도우미가 도구 이름을 쓰려고 해요` 형태로 번역을 못 한 채 보인다.
 */
const TOOL_LABELS: Record<string, string> = {
  WebSearch: '인터넷 검색',
  WebFetch: '웹 페이지 읽기',
  Write: '파일 쓰기',
  Edit: '파일 고치기',
  MultiEdit: '파일 고치기',
  NotebookEdit: '노트 고치기',
  Read: '파일 읽기',
  Glob: '파일 찾기',
  Grep: '파일에서 글자 찾기',
  LS: '폴더 안 목록',
}

/**
 * 폴더 안에 머무르지 않는 도구들. 경로 인자가 전부 폴더 안이어도 **폴더 밖 효과**를 낸다 —
 * 네트워크로 내보내거나, 다른 앱을 몰거나, 권한·설치를 건드린다.
 *
 * 앱의 경계는 "논문 폴더 안" 하나다. 네트워크는 그 경계 밖에서도 가장 바깥이라
 * 여기 둔다. 목록에 없는 평범한 도구는 경로만 폴더 안이면 묻지 않는다.
 */
const OUTSIDE_REACH = new Set([
  'curl', 'wget', 'nc', 'ncat', 'socat', 'ssh', 'scp', 'sftp', 'rsync', 'ftp', 'telnet',
  'sudo', 'su', 'doas', 'chmod', 'chown', 'chgrp', 'launchctl', 'defaults', 'osascript',
  'open', 'npm', 'npx', 'pnpm', 'yarn', 'pip', 'pip3', 'brew', 'git', 'crontab', 'killall'
])
/**
 * 앱이 읽을 수 없는 프로그램을 돌리는 것들. 파일 하나만 넘겨도 그 안에 무엇이 있는지
 * 앱은 모른다 — 스킬이 실제로 돌리는 스크립트만 통과시킨다.
 */
const INTERPRETERS = /^(python3?(\.\d+)?|sh|bash|zsh|node|perl|ruby)$/
/**
 * 윈도 파이썬 런처(`py`·`pyw`). 이름표에 없던 탓에 `py -3 -c "…"`·`py -3 임의.py` 가 "아는 프로그램이 아님"으로
 * 읽혀 Bash 에서 묻지 않고 통과했다(`python3 -c` 는 카드). `exeName` 으로 접은 이름(`py.exe`·`py.cmd`·`PY`)에 쓴다.
 * 런처의 버전 선택 `-3`·`-3.<숫자>` 는 스크립트 자리를 밀지 않게 건너뛴다(`launcherArgs`).
 */
const PY_LAUNCHER = /^pyw?$/
/** `py -3 <스크립트> …` 에서 버전 선택을 뺀 인자. 첫 인자가 버전 선택이 아니면 그대로. */
const launcherArgs = (args: string[]): string[] => (/^-3(\.\d+)?$/.test(args[0] ?? '') ? args.slice(1) : args)
/** 스킬이 실제로 돌리는 스크립트들. */
const SKILL_SCRIPT = /(^|[\\/])(gg|gg_[a-z_]+|build_docx|show_research|merge_sections|build_status|lint_[a-z_]+)\.py$/
/**
 * 스킬 스크립트로 인정하는 경로의 문자 집합: 영문자·숫자·한글(완성형과 macOS 의 풀어쓴 자모)·
 * 공백·`.`·`_`·`-`·`/`. 셸이 이 문자들은 펼치지 않으므로 앱이 본 문자열이 그대로 파일 이름이
 * 된다. 따옴표는 이미 벗겨진 뒤다. 그 밖의 문자가 하나라도 있으면 묻는다.
 *
 * 예외는 맨 앞의 윈도우 드라이브 접두 `X:/` 하나다. 지시문이 따옴표 절대경로를 쓰라고 하므로
 * 윈도우에서는 `"C:/Users/…/scripts/gg.py"` 로 온다. 이 접두는 셸이 펼치지 않고 옵션으로
 * 바뀌지도 않는다. 다른 자리의 `:`, `C:` 뒤 `\`, 슬래시 없는 `C:foo` 는 계속 묻는다.
 *
 * `~` 도 같은 이유로 넣는다 — 윈도우 8.3 짧은 이름(`C:/Users/ABCDEF~1/…`)의 `~` 는 낱말
 * 중간의 글자이고, 이 경로는 지시문이 따옴표로 감싸 넘긴다. 펼쳐지는 자리의 `~` 는
 * `parseShell`(Bash)·`powerShellWords`(PowerShell)가 낱말을 읽으며 이미 닫으므로,
 * 여기까지 온 `~` 는 글자뿐이다.
 */
const SKILL_PATH = /^(?:[A-Za-z]:\/)?[A-Za-z0-9\p{Script=Hangul} ._\-/~]+$/u
/**
 * 따로 도는 AI 프로그램들. 셸로 띄우면 학생 화면에 보이지 않고 멈출 수도 없으며,
 * 이 대화의 승인·쿼터·로그인 확인을 건너뛴다. 경로가 전부 폴더 안이어도 묻는다.
 *
 * **실행 자리**에서만 본다. `grep claude notes.md`·`echo codex` 는 AI 를 실행하지 않는다.
 * 다른 명령 뒤에 숨기는 길(`env claude`·`xargs claude`·`find -exec`·`sh -c "claude …"`)은
 * 감싸기·실행 플래그·인라인 코드로 이미 묻고, 그 뒤 낱말에 이름이 있으면 카드 문구만 AI 로 바꾼다.
 */
const AI_CLI = new Set([
  'claude', 'codex', 'gemini', 'agy', 'ocx', 'omp', 'opencode', 'ollama', 'aider', 'cursor-agent',
  'qwen', 'kiro-cli'
])
/**
 * 뒤에 오는 낱말을 프로그램으로 실행하는 명령들. 이름만 보면 `env`·`nohup` 이 실행 파일로
 * 읽혀 진짜 실행 파일(AI·인터프리터)이 판정을 빠져나간다. 옵션 문법이 명령마다 달라
 * 뒤 낱말을 다시 판정하지 않고 통째로 묻는다 — 스킬은 이것들을 쓰지 않는다.
 * 윈도우의 실행기(`powershell -EncodedCommand …`·`cmd /c`·`start`)도 같은 부류다.
 */
const LAUNCHERS = new Set([
  'env', 'nohup', 'time', 'timeout', 'gtimeout', 'nice', 'ionice', 'chrt', 'taskset', 'exec', 'command',
  'builtin', 'eval', 'source', '.', 'xargs', 'parallel', 'caffeinate', 'stdbuf', 'unbuffer', 'setsid',
  'script', 'watch', 'arch', 'flock', 'chronic', 'uv', 'uvx', 'pipx', 'bunx', 'bun', 'deno',
  'powershell', 'pwsh', 'cmd', 'start', 'wsl', 'cscript', 'wscript'
])
/** 감싸기에 이것만 붙으면 버전·도움말을 찍을 뿐 아무것도 실행하지 않는다(`uv --version`). */
const INFO_FLAG = /^(-v|-V|--version|-h|--help)$/
/**
 * 셸 상태를 바꾸는 내장 명령. 뒤에 오는 명령이 어떻게 실행될지(변수·별칭·함수·트랩)를
 * 바꾼다. 무엇을 바꾸는지 분석하지 않고 감싸기와 같이 묻는다.
 */
const SHELL_STATE = new Set([
  'export', 'declare', 'typeset', 'local', 'readonly', 'set', 'alias', 'unalias', 'function', 'hash', 'trap'
])
/**
 * 압축을 풀거나 내용을 펼치는 명령. **인자에 보호 경로가 없어도** 압축 안에 들어 있으면
 * 그 자리에 그대로 만들어진다 — `tar xf a.tar` 하나로 `.claude/settings.local.json` 이
 * 생긴다(검토 SEC-FIX I1). 압축 안을 미리 읽어 판정하지 않고 묻는다.
 *
 * 동봉 스킬은 이 명령들을 쓰지 않는다(grep: 문서·스크립트 모두 없음, `zip(` 은 파이썬 내장).
 * 그래서 평소 카드가 늘지 않는다.
 */
const UNPACK = new Set([
  'tar', 'bsdtar', 'gtar', 'unzip', 'ditto', 'cpio', 'gunzip', 'unpigz', '7z', '7za', 'xar'
])
/** 이 옵션이 붙으면 프로그램을 실행하는 평범한 도구들. */
const LAUNCH_FLAGS: Record<string, string[]> = {
  find: ['-exec', '-execdir', '-ok', '-okdir'],
  fd: ['-x', '-X', '--exec', '--exec-batch'],
  fdfind: ['-x', '-X', '--exec', '--exec-batch'],
  rg: ['--pre']
}
/** `X=1 python3 evil.py` — 앞에 붙은 변수 대입은 실행 파일 자리를 가리고 PATH 같은 것을 바꾼다. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/

/**
 * 판정에 쓰는 실행 파일 이름. 맥(APFS 기본)과 윈도우는 대소문자를 가리지 않아 `Claude`·
 * `Python3` 도 그대로 실행되고, 윈도우는 `claude.cmd`·`python.exe` 로 실행된다.
 * 이름 목록과 비교하기 전에 그 차이를 접는다. 접어서 생기는 오판은 더 묻는 쪽뿐이다.
 */
function exeName(word: string): string {
  return (word.split(/[\\/]/).pop() ?? word).toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/, '')
}

/**
 * 명령을 조각(`;`·`|`·`||`·`&&`)과 낱말로 나눈다. 판단할 수 없으면 null.
 *
 * 셸 파서를 흉내 내지 않는다. 셸이 다르게 읽을 수 있는 형태를 만나면 판정을 포기한다:
 * - 따옴표 밖 `\`(이스케이프), 따옴표 안 `\"`·`\\` 같은 이스케이프, 닫히지 않은 따옴표.
 * - 단일 `&`. 앞을 뒤로 돌리고 뒤를 따로 실행한다(`command -v claude & claude -p x`).
 * - 실행 자리 낱말에 따옴표가 섞인 것(`'cl'aude`·`e"nv"`). 셸은 이어 붙여 `claude`·`env` 를
 *   실행한다. 통째로 감싼 `"/…/.venv/bin/python"` 은 그대로 읽는다(지시문이 그렇게 쓰라고 한다).
 * - 실행 자리의 `*`·`?`·`[`. 셸이 파일 이름으로 펼친다(`/opt/homebrew/bin/cl?ude`).
 * 따옴표 안의 `;`·`|`·`&` 는 글자다(`rg "claude|codex" notes.md` 는 한 조각).
 */
/** `cd <root>` 꼴인가 — 대상(링크 해소)이 논문 폴더 자체일 때만. root 를 모르면 아니다. */
function cdToRoot(t: string[], root?: string): boolean {
  if (!root || t.length !== 2 || exeName(t[0]) !== 'cd') return false
  // `..` 조각이 있으면 예외에서 뺀다 — `cd alias/..` 는 논리 cd 로는 root 지만, 셸이 물리 모드
  // (`set -P`)면 링크 대상의 부모로 간다. 판정은 셸 설정을 모른다(검토 FIX5 K1).
  if (t[1].split(/[\\/]/).includes('..')) return false
  const ops = pathOpsFor(root)
  const real = (p: string): string => { try { return realpathSync.native(p) } catch { return p } }
  const a = real(ops.resolve(root, t[1])), b = real(ops.resolve(root))
  return ops === win32 ? a.toLowerCase() === b.toLowerCase() : a === b
}
function parseShell(raw: string, root?: string): string[][] | null {
  // 따옴표 안의 윈도우 경로 구분자(\)만 슬래시로 바꿔 읽는다.
  // 따옴표 안의 이스케이프(\\"·\\$·\\`)와 따옴표 밖의 `\`는 셸이 다르게 읽으므로 판정 불가다.
  // 단, .py 로 끝나는 따옴표 토큰은 정규화를 생략한다 — FIXCHECK3는 역슬래시 표기 스킬 호출을
  // 묻는다. 정규화하면 C:\...\gg.py 가 C:/.../gg.py 가 돼 스킬로 오인된다. 원본 \ 를 두면
  // SKILL_PATH(/ 만 허용)가 거부해 묻는다. 비 .py 경로는 종전대로 정규화한다(W1③ 폴안 통과).
  const cmd = raw.replace(BENIGN_REDIR, ' ')
  if (SHELL_UNJUDGEABLE.test(cmd) || /\n/.test(cmd)) return null
  const norm = cmd.replace(/"[^"]*"/g, (g) => g.endsWith('.py"') ? g : g.replace(/\\(?=[A-Za-z0-9\p{Script=Hangul}._\-/:\\])/gu, '/'))
  const segs: string[][] = []
  let seg: string[] = []
  let word: string | null = null
  let parts = 0                    // 낱말을 이루는 따옴표 구간·맨 글자 구간 수
  let quoted = false
  let exeMixed = false
  const endWord = () => {
    if (word === null) return
    if (!seg.length && quoted && parts > 1) exeMixed = true
    seg.push(word); word = null; parts = 0; quoted = false
  }
  const endSeg = () => { endWord(); if (seg.length) segs.push(seg); seg = [] }
  for (let i = 0; i < norm.length; i++) {
    const c = norm[i]
    if (c === '"' || c === "'") {
      const close = norm.indexOf(c, i + 1)
      if (close < 0) return null
      const body = norm.slice(i + 1, close)
      if (c === '"' && /\\["\\$`]/.test(body)) return null
      word = (word ?? '') + body; parts++; quoted = true; i = close
    } else if (c === '\\') return null
    else if (/\s/.test(c)) endWord()
    else if (c === ';') endSeg()
    else if (c === '|') { endSeg(); if (norm[i + 1] === '|') i++ }
    else if (c === '&') { if (norm[i + 1] !== '&') return null; endSeg(); i++ }
    // 따옴표 구간은 위에서 통째로 읽는다. 별도 스캐너 없이 같은 낱말·이스케이프 해석을 쓴다.
    // `=~`·`:~` 는 할당의 홈 확장일 수 있으므로 보수적으로 닫는다.
    else if (c === '~' && (word === null || /[=:]/.test(norm[i - 1] ?? ''))) return null
    else {
      if (word === null || /["']/.test(norm[i - 1] ?? '')) parts++
      word = (word ?? '') + c
    }
  }
  endSeg()
  if (exeMixed || segs.some((t) => /[*?[]/.test(t[0]))) return null
  // cwd 변화는 추적하지 않는다. 같은 명령의 뒤 조각뿐 아니라 **다음 호출**의 상대경로도 판정은
  // 논문 폴더 기준이므로, 혼자 쓴 `cd sub` 도 판정 불가로 닫는다(검토 FIX4 J1 — Bash 도구가
  // 작업 폴더를 호출 사이에 이어 갈 수 있다. 환경변수로도 끄지만 그것에만 기대지 않는다).
  // 예외는 논문 폴더 **자체**로 옮기는 `cd "<root>"` 하나 — 도우미가 실제로 보내는 환경 점검 꼴이고
  // (chat.spec '여러 조각을 이어 붙인 명령'), 옮긴 뒤 cwd 가 root 그대로라 판정이 맞다.
  if (segs.some((t) => ['cd', 'pushd', 'popd'].includes(exeName(t[0])) && !cdToRoot(t, root))) return null
  return segs
}

type Reason = { kind: 'reach' | 'ai' | 'launch' | 'state' | 'interp' | 'unpack'; name: string }
/**
 * 경로와 별개로, 이 조각을 묻는 이유. 없으면 null.
 *
 * 자동 허용과 카드 문구가 같은 판정을 쓴다 — 둘이 따로 놀면 "묻지 않은 이유"와
 * "물은 이유"가 어긋난다.
 */
function segmentReason(t: string[]): Reason | null {
  const [exe, ...args] = t
  const base = exeName(exe)
  // 찾아보기만 하고 실행하지 않는다 — 환경 점검에 `command -v kordoc pnpm node` 가 실제로 쓰였다.
  if (['which', 'type', 'whereis'].includes(base) || (base === 'command' && /^-[vV]$/.test(args[0] ?? ''))) return null
  if (AI_CLI.has(base)) return { kind: 'ai', name: base }
  if (OUTSIDE_REACH.has(base)) return { kind: 'reach', name: base }
  if (UNPACK.has(base)) return { kind: 'unpack', name: base }
  let runs: Reason | null = null
  if (ASSIGNMENT.test(exe)) runs = { kind: args.length ? 'launch' : 'state', name: exe.split('=')[0] + '=' }
  else if (SHELL_STATE.has(base)) runs = { kind: 'state', name: base }
  else if (LAUNCHERS.has(base) && args.length && !args.every((a) => INFO_FLAG.test(a))) runs = { kind: 'launch', name: base }
  else if (PY_LAUNCHER.test(base)) {
    // 파이썬 런처도 `python` 과 같은 선이다 — 버전 선택(`-3`) 뒤 첫 인자가 스킬 스크립트일 때만 통과한다.
    const rest = launcherArgs(args)
    const [script] = rest
    const skill = !!script && !script.startsWith('-') && SKILL_PATH.test(script) && SKILL_SCRIPT.test(script)
    if (rest.length && !skill && !rest.every((a) => INFO_FLAG.test(a))) runs = { kind: 'interp', name: base }
  } else if (INTERPRETERS.test(base)) {
    // 인터프리터는 **첫 인자가 스킬 스크립트 파일**일 때만 통과한다. 그 앞에 옵션이 하나라도
    // 오면 묻는다 — 옵션은 묶을 수 있어(`-xc`·`-lc`·`-cc`) 하나씩 맞춰 보면 빠진다.
    // `bash -xc "echo; claude scripts/gg.py"` 는 인라인 코드 문자열이 `/gg.py` 로 끝나
    // 스킬 스크립트로 읽혔다(FIXCHECK AUTO-FIX-01). 첫 인자 자리라면 셸·파이썬은 그것을
    // 코드가 아니라 파일 이름으로 연다. 버전·도움말 조회와 인자 없는 실행은 그대로 둔다.
    // 셸이 펼치기 전 문자열로 판정하므로, 스킬 파일은 **펼쳐도 모양이 바뀌지 않는 문자만** 든
    // 경로로 인정한다(SKILL_PATH). 막을 문자를 나열하지 않는다 — `python3 */gg.py -m helper`
    // 의 `*/gg.py` 는 `-Wignore/gg.py` 같은 옵션으로 펼쳐져 뒤의 `-m` 이 실행됐다(FIXCHECK2).
    // 공백은 허용한다: 맥 기본 폴더 이름("무제 폴더")이 경로에 들어간다.
    const [script] = args
    const skill = !!script && !script.startsWith('-') && SKILL_PATH.test(script) && SKILL_SCRIPT.test(script)
    if (args.length && !skill && !args.every((a) => INFO_FLAG.test(a))) runs = { kind: 'interp', name: base }
  } else {
    const flags = LAUNCH_FLAGS[base] ?? []
    const flag = args.find((a) => flags.some((f) => a === f || a.startsWith(`${f}=`)))
    if (flag) runs = { kind: 'launch', name: `${base} ${flag.split('=')[0]}` }
  }
  if (!runs) return null
  // 감싸기·인라인 코드 뒤에서 실행되는 AI 는 카드에 AI 라고 말한다.
  const ai = args.flatMap((a) => a.split(/[\s=;]+/)).map(exeName).find((w) => AI_CLI.has(w))
  return ai ? { kind: 'ai', name: ai } : runs
}

/**
 * 이 낱말이 "경로처럼 생겼는가" — 폴더 밖 검사를 걸어야 하는지 정한다.
 *
 * 윈도우에는 구분자가 둘(`/`·`\`)이고 드라이브 문자(`C:`)·UNC(`\\server\share`)가 따로 있다.
 * `/` 만 보면 `D:\…\재무계획.xlsx` 가 평범한 낱말로 읽혀 **폴더 밖 검사를 통째로 건너뛴다** —
 * 폴더 밖 파일을 읽는 셸 명령이 묻지 않고 자동 허용되던 구멍이다(형님 승인 W1 연결 기제 ③).
 *
 * 맥에서는 종전 그대로 `/` 만 본다 — 거기서 `\` 는 **파일명에 들어갈 수 있는 글자**라
 * 구분자로 읽으면 안 된다(맥 판정 불변).
 */
export function looksLikePath(a: string, platform: NodeJS.Platform = process.platform): boolean {
  if (a === '.' || a === '..') return true
  if (a.includes('/')) return true
  if (platform !== 'win32') return false
  return a.includes('\\') || /^[A-Za-z]:/.test(a)
}

/** 경로처럼 생긴 인자는 전부 작업폴더 안이어야 한다. 플래그와 평범한 낱말은 통과. */
function argsInRoot(root: string, args: string[]): boolean {
  return args.every((a) => a.startsWith('-') || !looksLikePath(a) || outsideRoot(root, a) === null)
}

/** 윈도우 셸 도구 이름. 맥은 `Bash`, 윈도우는 bash 가 없어 동봉 CLI 가 `PowerShell` 로 올린다. */
const POWERSHELL_TOOLS: Record<string, true> = { PowerShell: true, pwsh: true }

/**
 * 이 뿌리가 윈도우 경로인가. 판정을 `process.platform` 에 맡기면 맥에서 윈도우 경로를 재현할 수
 * 없다 — 맥은 `C:\…` 를 그냥 파일 이름으로 접어 "폴더 안"으로 오판한다. 뿌리 모양으로 정하면
 * 실기기(윈도우)와 시험(맥)이 같은 계산을 쓴다.
 */
function pathOpsFor(root: string): typeof posix {
  return /^(?:[A-Za-z]:[\\/]|\\\\)/.test(root) ? win32 : posix
}

/** 도구의 cwd는 논문 폴더다. 원문·존재하는 조상까지 푼 링크 대상을 같은 앱 자리 경계로 본다. */
function isHostTarget(root: string, value: string, userData?: string, includeAncestor = false): boolean {
  if (!userData || !value) return false
  const ops = pathOpsFor(root)
  const absolute = ops.resolve(root, value)
  const target = ops === win32 ? absolute.replace(/\\/g, '/') : absolute
  return isSkillHostPath(target, userData)
    || (includeAncestor && isInside(realOrSelfDeep(target), realOrSelfDeep(skillHostRoot(userData))))
}

/**
 * 뿌리 기준 상대경로(윈도우는 앞으로 슬래시). 밖이면 null. 윈도우는 대소문자를 구분하지 않으므로
 * 접는다.
 *
 * `outsideRoot` 를 쓰지 않는 이유: 그것은 `node:path` 의 **실행 플랫폼** 기본값을 쓰므로 맥에서
 * 윈도우 뿌리를 판정할 수 없다. 이 함수는 뿌리 모양으로 고른 연산만 쓴다. 맥 뿌리에서 `\` 는
 * 구분자가 아니라 파일명 글자이므로 슬래시로 바꾸지 않는다(그런 경로는 폴더 안이 아니다).
 */
function relIn(ops: typeof posix, root: string, value: string): string | null {
  if (!value) return null
  // `C:foo` 는 그 드라이브의 **현재 디렉터리** 기준이라 작업폴더 안이라고 단정할 수 없다.
  if (ops === win32 && /^[A-Za-z]:(?![\\/])/.test(value)) return null
  const fold = ops === win32 ? (x: string) => x.normalize('NFC').toLowerCase() : (x: string) => x.normalize('NFC')
  const base = fold(ops.resolve(root))
  const abs = fold(ops.resolve(ops.resolve(root), value))
  const rel = ops.relative(base, abs)
  if (rel === '') return ''
  if (rel.startsWith('..') || ops.isAbsolute(rel)) return null
  return ops === win32 ? rel.replace(/\\/g, '/') : rel
}

/** 뿌리 기준 상대경로가 보호 대상인가(`protectedRel` 의 조각 규칙과 같은 선). */
function protectedInRel(rel: string): boolean {
  const segs = rel.split(/[\\/]/).filter(Boolean).map((s) => s.toLowerCase())
  if (segs.some((s) => PROTECTED_DIRS.includes(s))) return true
  const last = segs[segs.length - 1] ?? ''
  if (PROTECTED_NAMES.includes(last)) return true
  return segs.length === 1 && PROTECTED_ROOT_FILES.includes(last)
}

/**
 * 인자 하나가 가리키는 **실제 자리**까지 본 뿌리 기준 상대경로. 뿌리 밖이면 null.
 *
 * 문자열 계산(`relIn`)만 하면 폴더 안의 심볼릭 링크를 놓친다. `receipt.json → CLAUDE.md` 를
 * 출력 파일로 넘기면 이름에는 보호 대상이 없어 통과하고, 스킬 스크립트가 그 링크를 따라
 * 보호 파일을 덮어쓴다(검토 FIX1 차단 — 실제 `gg_toc_check.py` 로 덮어쓰기 확인).
 * Bash 판정은 `protectedRel` 에서 `realOrSelfDeep` 로 링크를 풀어 막으므로, PowerShell 도
 * **같은 도구**를 쓴다. 뿌리 자체도 링크일 수 있어(`/var` → `/private/var`) 양쪽을 함께 본다.
 *
 * 이 호스트에서 뿌리를 볼 수 없으면(윈도우 뿌리를 맥에서 판정) 문자열 자리만 돌려준다 —
 * 풀 수 없는 경로를 풀었다고 우기지 않는다.
 */
function relInReal(ops: typeof posix, root: string, value: string): (string | null)[] {
  const literal = relIn(ops, root, value)
  if (!value || !existsSync(ops.resolve(root))) return [literal]
  // `C:foo` 는 그 드라이브의 현재 디렉터리 기준이라 실제 자리를 단정할 수 없다(relIn 과 같은 선).
  if (ops === win32 && /^[A-Za-z]:(?![\\/])/.test(value)) return [null]
  const fold = ops === win32 ? (x: string) => x.normalize('NFC').toLowerCase() : (x: string) => x.normalize('NFC')
  const abs = ops.resolve(ops.resolve(root), value)
  const targets = [...new Set([abs, realOrSelfDeep(abs)])]
  const bases = [...new Set([ops.resolve(root), realOrSelfDeep(ops.resolve(root))])]
  const out: (string | null)[] = [literal]
  for (const t of targets) {
    for (const b of bases) {
      const rel = ops.relative(fold(b), fold(t))
      if (rel === '') { out.push('') ; continue }
      out.push(rel.startsWith('..') || ops.isAbsolute(rel) ? null : ops === win32 ? rel.replace(/\\/g, '/') : rel)
    }
  }
  return out
}

/**
 * 인자에서 **경로로 볼 조각**들. `--out=경로` 처럼 플래그에 붙은 값도 꺼낸다.
 *
 * 값을 꺼내지 않으면 `--json=C:\review-outside.json` 전체가 한 낱말이라 뿌리 기준 상대경로가
 * "폴더 안"으로 접히고, 스킬 스크립트가 지정한 폴더 **밖**에 파일을 쓴다(검토 FIX1 실측).
 */
function argPathPieces(a: string): string[] {
  const value = (a.startsWith('-') ? a.replace(/^-+[A-Za-z0-9_-]*=?/, '') : a).trim()
  return value ? [value] : []
}

/**
 * 이 낱말이 앱이 깔아 둔 스킬 스크립트인가(판정과 카드가 **같은 선**을 쓰도록 한 곳에 둔다).
 *
 * `.claude/skills/` 아래의 `gg*.py` 꼴만 인정한다. `..` 가 섞이면 사본 자리를 벗어날 수
 * 있으므로 묻는다. 경로 비교는 뿌리 모양에 맞춘 연산(`relIn`)으로 한다.
 * 이름 비교는 **접은 상대경로**로 한다 — 윈도우 파일시스템은 대소문자를 가리지 않아
 * `.CLAUDE/SKILLS/…/GG.PY` 가 같은 파일인데, 원문으로만 보면 정상 호출을 묻는다.
 * 인정 범위는 그대로다(접힌 경로가 정확히 사본 자리의 스킬 스크립트여야 한다).
 */
function isSkillScript(ops: typeof posix, root: string, script: string): boolean {
  const s = ops === win32 ? script.replace(/\\/g, '/') : script
  if (s.startsWith('-') || s.includes('..')) return false
  if (!SKILL_PATH.test(s)) return false
  const rel = relIn(ops, root, script)
  // 접두 비교도 같은 선이다 — 윈도우에서만 접는다. 맥에서 접으면 `.CLAUDE/…`(다른 파일)를
  // 사본으로 오인해 자동 허용한다.
  if (!rel || !(ops === win32 ? rel.toLowerCase().startsWith(APP_SKILL_PREFIX) : rel.startsWith(APP_SKILL_PREFIX))) return false
  // 대소문자 접기는 **윈도우 뿌리에서만**. 맥 뿌리(대소문자 구분 파일시스템)에서 접으면
  // `.CLAUDE/…` 라는 다른 파일을 사본으로 오인한다 — 접어서 얻는 것은 더 묻는 쪽이어야 한다.
  return SKILL_SCRIPT.test(ops === win32 ? rel.toLowerCase() : rel)
}

/** 인자 하나가 보호 경로를 가리키는가. 플래그에 붙은 경로(`--out=…`)도 본다. */
function relProtected(ops: typeof posix, root: string, a: string): boolean {
  return argPathPieces(a).some((p) => relInReal(ops, root, p).some((rel) => rel !== null && protectedInRel(rel)))
}

/**
 * PowerShell 명령을 낱말로 나눈다. 닫히지 않은 인용부호나 줄바꿈이면 null.
 *
 * `safe` 는 "이 명령의 뜻을 앱이 따라갈 수 있는가"다. Bash 파서를 재사용하지 않는 이유:
 * PowerShell 은 `\` 가 경로 구분자이고(이스케이프는 백틱), `&` 가 **호출 연산자**, `;` 가 문장
 * 구분자, `|` 가 파이프, `$`·`@` 가 변수·스플래팅이라 같은 문자열이 다른 프로그램을 실행한다.
 *
 * 판정 불가 기호를 만나도 **낱말은 계속 모은다** — 카드가 "무엇에 걸렸는지" 경로를 짚으려면
 * 인용부호 안쪽 경로("무제 폴더" 처럼 공백이 든)를 낱말 하나로 붙잡아야 한다.
 */
function powerShellWords(raw: string): { words: string[]; safe: boolean } | null {
  const cmd = raw.trim()
  if (!cmd || /[\r\n]/.test(cmd)) return null
  const words: string[] = []
  let word: string | null = null
  let safe = true
  const end = () => { if (word !== null) { words.push(word); word = null } }
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]
    if (c === '"' || c === "'") {
      const close = cmd.indexOf(c, i + 1)
      if (close < 0) return null
      const body = cmd.slice(i + 1, close)
      // 큰따옴표 안에서는 `$`(보간)와 백틱(이스케이프)이 글자 그대로가 아니다.
      if (c === '"' && /[`$]/.test(body)) safe = false
      word = (word ?? '') + body
      i = close
      continue
    }
    if (/\s/.test(c)) { end(); continue }
    // `~` 는 낱말 **맨 앞**에서만 펼쳐진다(PowerShell 의 공급자 홈). 낱말 중간의 `~` 는 글자다 —
    // 윈도우 8.3 짧은 이름(`C:/Users/RUNNER~1/…`)이 그 꼴이고, 일괄 금지로 두면 정상 스킬
    // 실행이 거절됐다(검토 Astra R1).
    if (c === '~') {
      if (word === null) safe = false
      word = (word ?? '') + c
      continue
    }
    // 판정 불가 기호: 백틱·`$`·`;`·`|`·`&`·리다이렉트·괄호·`@`·`#`(주석)·`,`(배열).
    if (/[`$;|&<>(){}@#,]/u.test(c)) { end(); safe = false; continue }
    word = (word ?? '') + c
  }
  end()
  return words.length ? { words, safe } : null
}

/**
 * 윈도우 `PowerShell`·`pwsh` 명령을 카드 없이 통과시켜도 되는가.
 *
 * 통과하는 꼴은 **하나뿐**이다: 파이썬 인터프리터(경로 어디에 있든 이름이 `python`)가
 * `.claude/skills/` 아래의 스킬 스크립트를 여는 호출. 그 밖의 PowerShell 명령은 전부 묻는다.
 *
 * - 실행 파일은 **이름**으로만 인정한다(설치본의 `…\resources\python\python.exe` 는 논문 폴더
 *   밖이다). Bash 판정과 같은 선이라 이 예외로 새 자리를 열지 않는다.
 * - 스크립트는 앱이 매 전송마다 다시 까는 사본 자리(`.claude/skills/`)여야 한다. 남의 `.py`·
 *   `.ps1` 을 여는 것은 통과시키지 않는다.
 * - 나머지 인자는 폴더 안이어야 하고, 보호 경로(`.claude`·`CLAUDE.md` 등)를 가리키면 묻는다.
 * - `;`·`|`·`&`·`$()`·백틱·리다이렉트가 하나라도 섞이면 `safe` 가 꺼져 묻는다.
 */
function powerShellSkillCall(root: string, raw: string, userData?: string): boolean {
  const parsed = powerShellWords(raw)
  if (!parsed?.safe) return false
  const { words } = parsed
  if (words.length < 2) return false
  // 폴더 안 .claude 별칭도 실제 앱 사본이면 로컬 스킬 예외·지문 검사를 건너뛰지 않는다.
  if (argsHitHost(root, words, userData)) return false
  const [exe, script, ...args] = words
  if (!/^python3?(\.\d+)?$/.test(exeName(exe))) return false
  const ops = pathOpsFor(root)
  if (!isSkillScript(ops, root, script)) return false
  for (const a of args) {
    if (relProtected(ops, root, a)) return false
    // 플래그(`-Recurse`)는 경로가 아니다. 다만 `--json=…` 처럼 **값이 붙은** 플래그는 값이 경로다.
    const pieces = argPathPieces(a)
    if (!pieces.some((p) => looksLikePath(p, ops === win32 ? 'win32' : 'darwin'))) continue
    // 폴더 안 링크가 밖을 가리킬 수 있으므로 실제 자리까지 본다(보호 경로와 같은 링크 풀기).
    if (pieces.some((p) => relInReal(ops, root, p).some((rel) => rel === null))) return false
  }
  return true
}

/**
 * 이 명령을 묻지 않고 통과시켜도 되는가. 모든 조각이 묻는 이유 없이 폴더 안이어야 한다.
 *
 * 예전에는 아홉 개짜리 읽기 전용 목록이었다. 그래서 `shasum <폴더 안 파일>`,
 * `find <폴더 안>`, `mkdir -p <폴더 안>` 같은 것이 전부 승인 창을 띄웠고,
 * 시험주행에서는 메시지 여덟 개 도는 동안 카드가 여섯 번 떴다. 전부 폴더 안 일이었다.
 *
 * 읽지도 못할 것을 반복해서 클릭하게 만들면 그건 보호가 아니라 습관적 승인을 기르는
 * 일이다. 그래서 파일 도구에 이미 적용하던 선을 셸에도 같게 적용한다 —
 * **경로가 전부 논문 폴더 안이면 묻지 않는다.** 폴더 밖으로 나가는 도구와 앱이 읽을 수
 * 없는 프로그램만 계속 묻는다.
 */
function isSkillCommand(root: string, input: unknown, userData?: string): boolean {
  const raw = (input as { command?: unknown })?.command
  if (typeof raw !== 'string' || !raw.trim()) return false
  const segs = parseShell(raw, root)
  return !!segs?.length && segs.every((t) => segmentReason(t) === null
    && (hostSkillCall(root, t, userData)
      || ((!looksLikePath(t[0], pathOpsFor(root) === win32 ? 'win32' : 'darwin')
        || relInReal(pathOpsFor(root), root, t[0]).every((rel) => rel !== null))
        && argsInRoot(root, t.slice(1)) && !argsHitHost(root, t, userData))))
}

/**
 * 인자 어딘가가 앱 스킬 자리를 가리키는가(C-01ⓑ).
 *
 * `argsInRoot` 는 문자열 기준으로만 "폴더 안"을 본다. 그래서 폴더 안 링크가 앱 자리를
 * 가리키면 `cp x.md app-link/SKILL.md` 가 폴더 안 일로 읽혀 카드 없이 통과했다 — 실제
 * 대상은 앱이 매 전송마다 다시 까는 사본이다. 링크를 풀어 실제 자리로 판정한다.
 * 실행 예외(`hostSkillCall`)는 호출 **모양**이 인정될 때만 서므로 여기서 먼저 닫는다.
 */
function argsHitHost(root: string, args: string[], userData?: string): boolean {
  if (!userData) return false
  return args.some((a) => argPathPieces(a).some((p) => isHostTarget(root, p, userData)))
}

/**
 * 윈도 파이썬 런처 `py -3 <앱 스킬 스크립트> …` 를 `python <스크립트> …` 로 읽는다.
 *
 * 규칙집이 윈도 실행기를 `py -3` 으로 적는데(SKILL.md·update.md), 이름표(`INTERPRETERS`)에는 `python` 만
 * 있어 이 호출이 "스킬 실행"으로 인식되지 않았고, 스크립트 경로 인자가 앱 자리 쓰기로 오판돼 거절됐다
 * (윈도 Claude 시작하기 `gg.py init` 이 막힌 원인). 인식은 **아주 좁게** 한다:
 * - 실행기는 경로 없는 `py`·`py.exe` 뿐(PATH 로 풀리는 런처. `./py`·`C:/x/py.exe` 같은 이름 흉내는 제외).
 * - 첫 인자는 런처의 버전 선택 `-3`·`-3.<숫자>` 하나뿐. 그 밖 옵션(`-c`·`-m`·`-V:…`)은 그대로 둔다.
 * - 그다음 낱말이 **앱 스킬 자리 안** 파일일 때만. 그 밖의 스크립트·인라인 코드는 종전 판정 그대로다.
 * 읽어 낸 뒤의 모든 판정(자동 실행 범위·내용 대조·추가 인자 검사)은 `python` 과 똑같이 따른다.
 */
function pyLauncherAsPython(root: string, t: string[], userData?: string): string[] {
  const [exe, version, script, ...args] = t
  if (!userData || !exe || !version || !script) return t
  // 윈도 런처다 — 맥·리눅스 뿌리에는 `py` 가 없으므로 인정할 이유가 없다(뿌리 모양은 `pathOpsFor` 가 정한다).
  if (pathOpsFor(root) !== win32) return t
  if (!/^py(\.exe)?$/i.test(exe) || !/^-3(\.\d+)?$/.test(version)) return t
  if (script.startsWith('-') || !isHostTarget(root, script, userData)) return t
  return ['python', script, ...args]
}

/**
 * 앱 자리 코드를 여는 호출인가. 직접 실행(t[0])과 인터프리터의 첫 인자를 모두 본다.
 * 이 인식은 승인 카드·쓰기 예외용이며, 자동 실행에 필요한 절대경로·파일명·깊이는 별도로 본다.
 * 추가 인자로 앱 자리 경로를 주면 자기 사본 쓰기일 수 있으므로 여기서 예외로 인정하지 않는다.
 */
function hostScriptInvocation(root: string, t: string[], userData?: string): boolean {
  const [exe, script, ...args] = pyLauncherAsPython(root, t, userData)
  if (!exe) return false
  if (isHostTarget(root, exe, userData)) return !argsHitHost(root, t.slice(1), userData)
  if (!INTERPRETERS.test(exeName(exe)) || !script || script.startsWith('-')) return false
  return isHostTarget(root, script, userData) && !argsHitHost(root, args, userData)
}

/** 자동 실행 예외는 scripts/ 바로 아래만. 동봉 스킬의 실행 진입점은 모두 이 자리에 있다. */
function hostSkillCall(root: string, t: string[], userData?: string): boolean {
  if (!userData || !hostScriptInvocation(root, t, userData)) return false
  const [exe, script, ...args] = pyLauncherAsPython(root, t, userData)
  if (!script || !/^python3?(\.\d+)?$/.test(exeName(exe)) || isHostTarget(root, exe, userData)) return false
  const ops = pathOpsFor(userData)
  // 원문이 앱 자리 절대경로인 인터프리터 호출만 자동 실행한다. 상대경로·링크 별칭은 카드다.
  if (!ops.isAbsolute(script) || script.includes('..') || args.some((a) => a.includes('..'))) return false
  if (!SKILL_PATH.test(script) || !SKILL_SCRIPT.test(script)) return false
  const scripts = ops.join(skillHostDir(userData), 'scripts')
  const rel = relIn(ops, scripts, script)
  if (!rel || rel.includes('/')) return false
  // scripts/ 바로 아래 링크가 하위 폴더·뿌리·references/·assets/를 가리켜도 자동 실행하지 않는다.
  // 맥에서 윈도 경로를 판정하는 시험처럼 실제 뿌리를 볼 수 없으면 문자열 경계만 쓴다.
  if (!existsSync(scripts)) return true
  const realRel = relIn(ops, realOrSelfDeep(scripts), realOrSelfDeep(script))
  return !!realRel && !realRel.includes('/')
}

/**
 * Bash 명령의 인자 중 작업폴더 밖을 가리키는 경로만 모은다.
 *
 * isSkillCommand 와 규칙은 같지만 묻는 것이 다르다. 저쪽은 "통과시킬까",
 * 이쪽은 "학생에게 뭐라고 말할까"다. 이게 없으면 PATH_TOOLS 에 Bash 가 없는 탓에
 * 폴더 밖 파일을 읽는 명령에도 "논문 폴더 안에서 도구를 돌리는 명령이면 허용해도 돼요"가
 * 붙는다. 물어본 이유와 정반대를 읽은 학생은 그대로 허용을 누르고, 그 옆이
 * "이 폴더에서는 계속 허용"이라 한 번의 오독이 폴더 전체 신뢰로 굳는다.
 */
function bashOutside(root: string, segs: string[][]): string[] {
  const out: string[] = []
  for (const t of segs) {
    // 실행 파일 자체(/usr/bin/grep 등)는 뺀다 — argsInRoot 와 같은 범위.
    for (const a of t.slice(1)) {
      if (a.startsWith('-') || !looksLikePath(a)) continue
      const o = outsideRoot(root, a)
      if (o && !out.includes(o)) out.push(o)
    }
  }
  return out
}

/**
 * 승인 통로가 이미 닫힌 뒤에 들어온 도구 호출의 흔적.
 *
 * SDK 는 문자열 prompt 를 단일 턴으로 보고 첫 `result` 에서 CLI 의 stdin 을 닫는다.
 * 그 뒤의 쓰기 계열 호출은 요청이 전송되기도 전에 죽어 `canUseTool` 이 불리지 않고,
 * 앱은 승인 창을 띄울 기회조차 없다. 학생 화면에는 아무 일도 없었던 것처럼 보이고
 * 도우미만 "쓰기 권한이 차단됐다"고 말한다(시험주행 발견 11).
 *
 * 막을 수는 없어도 **말할 수는 있다.** 실패한 도구 결과는 앱이 이미 읽고 있는
 * 메시지 스트림에 그대로 흘러오므로 여기서 집어 낸다.
 */
const PERMISSION_LOST = /Tool permission request failed/i

/** 이 메시지에 "승인 통로가 닫혀 죽은 도구 호출"이 몇 건 들어 있는가. */
/** SDK 가 받는 추론 강도. 알 수 없는 값은 조용히 무시한다 — 오타로 세션이 죽지 않게. */
const CLAUDE_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

/** 모델 고르기가 저장된 선택을 되돌릴 수 없을 때의 문구(main·renderer 공통). */
export const CLAUDE_MODEL_COPY = {
  unsetNeedsChoice: '지금은 이 대화의 계정 기본 모델을 확인하지 못했어요. 모델 칩에서 모델을 하나 골라 주세요. (새 대화를 열면 계정 기본값을 다시 확인해요.)',
  defaultMismatch: (requested: string, actual: string) => `고른 모델(${requested})로 대화가 열리지 않았어요. 이 대화는 ${actual}로 진행되고 있어요. 모델 칩에서 다시 확인해 주세요.`
}

/**
 * SDK 의 모델 목록 한 줄 → 앱의 모델 목록 한 줄.
 *
 * 깊이 목록은 **모델이 주는 그대로** 쓴다(형님 Q1 "low~max 있듯이"). 줄이거나 더하지 않는다 —
 * 모델마다 다른 목록을 앱이 추측하면 엔진이 조용히 낮춰 도는 일을 학생이 알 수 없다.
 * `defaultEffort` 는 SDK 가 알려 주지 않으므로 `null` 이다(Codex 의 `model/list` 와 다르다).
 */
export function toChatModelInfo(info: ModelInfo): ChatModelInfo | null {
  const model = typeof info?.value === 'string' ? info.value.trim() : ''
  if (!model) return null
  const efforts: string[] = Array.isArray(info.supportedEffortLevels)
    ? info.supportedEffortLevels.filter((e) => CLAUDE_EFFORTS.has(e))
    : []
  return {
    model,
    name: typeof info.displayName === 'string' && info.displayName ? info.displayName : model,
    description: typeof info.description === 'string' ? info.description : '',
    efforts,
    defaultEffort: null,
    isDefault: false
  }
}

/**
 * 메인 대화가 엔진 기능으로 스스로 하위 담당을 띄우는 길을 막는다(설계 §3.2 [r11]).
 *
 * 왜 막는가: v0.7은 다른 모델에게 넘기는 일을 **앱이 연 담당(relay)** 으로만 보낸다. 검토는
 * 언제나 새 대화여야 하고(§3.4, 형님 확정), 분담 사용량은 학생 동의와 확인을 거쳐야 한다
 * (§3.5). 엔진의 하위 담당은 그 두 길을 그대로 건너뛴다.
 *
 * 이름: 동봉 CLI(2.1.319) 안의 별칭 표가 `{Task:"Agent", …}` 이고 훅 input 은 그 별칭을
 * 접은 정본 이름(`Agent`)으로 온다 — 그래도 둘 다 적어 두어 판이 바뀌어 옛 이름으로 와도
 * 같은 판정을 받는다. 대소문자를 접는 것은 오판이 늘어나는 쪽이 아니라 막는 쪽이기 때문이다
 * (이 이름들과 다른 도구 `TaskCreate`·`TaskList` 등은 목록에 없다).
 */
const SUBAGENT_TOOLS: Record<string, true> = { agent: true, task: true }

/**
 * 엔진에게 **도구 자체를 주지 않는다**(§3.2 [r11] 강제의 본체). 훅은 이름으로 거르는 2차
 * 그물이고, 이것은 그 앞단이다 — 실CLI 두 판(2.1.275·2.1.319) 실측:
 *  - `Agent`·`Task` 를 넣으면 도구 목록에서 빠지고 호출도 거절된다.
 *  - `Workflow` 를 넣어야 한다. **이것을 빼면 훅도 `canUseTool` 도 보지 않는 경로**로
 *    하위 담당을 백그라운드로 띄운다(훅엔 `tool:"Workflow"` 가 찍히지만 판정 밖이고,
 *    `canUseTool` 은 통과시킨다 — 결과는 "Workflow launched in background").
 *  - `Skill` 을 넣어야 한다. 빼면 `context: fork` 스킬이 하위 담당을 띄운다. 동봉 스킬
 *    `code-review` 가 fork 라 학생 PC 어디서나 `Skill` 한 번이면 열린다. 훅은 `tool:"Skill"`
 *    을 보지만 스킬 본문의 frontmatter(`context: fork`)는 앱이 모르고, 이름 하나만 막는
 *    `Skill(code-review)` 로는 프로젝트·사용자 폴더의 fork 스킬을 못 막는다.
 *
 * `Skill` 을 끄고도 앱은 그대로 돈다 — 앱은 첫 턴을 `/knuaf-dev <요청>` 슬래시 명령으로
 * 보내고(inline), 슬래시 확장은 `Skill` 도구 없이 CLI 가 직접 한다(두 판 실측: 도구 목록에
 * `Skill` 이 없어도 스킬 본문이 실려 왔다). 그래서 모델이 스스로 부르는 스킬만 닫힌다.
 *
 * ToolSearch 로 되살아나지도 않는다(두 판 실측: "No matching deferred tools found" /
 * 검색 결과에 `Skill` 이 없음).
 */
const DISALLOWED_SUBAGENT_TOOLS = ['Agent', 'Task', 'Workflow', 'Skill']

/** 하위 담당 호출을 거절할 때 모델이 읽는 문장 — 다음에 할 일을 그대로 적는다. */
const SUBAGENT_DENY_REASON = '하위 담당(Agent·Task 도구)은 이 앱에서 열 수 없어요. 앱이 승인한 배치의 일은 앱이 직접 새 대화로 넘기고, 검토는 언제나 새 대화로만 열려요. 넘길 일은 `gg.py delegate` 주문서로 넘기세요. 그 명령이 아직 없으면 그 일은 직접 하거나, 학생에게 "이 일은 다른 모델에게 넘겨 주세요"라고 한 줄로 알리세요.'

/** 이 도구 호출이 하위 담당을 띄우는 것인가. 훅과 canUseTool 이 같은 판정을 쓴다. */
export function isSubagentTool(name: unknown): boolean {
  return typeof name === 'string' && SUBAGENT_TOOLS[name.toLowerCase()] === true
}

/**
 * PreToolUse 훅 — 하위 담당 호출을 **언제나** 거절한다(승인 배치·동의·신뢰 폴더와 무관).
 *
 * 이것은 **2차 겹**이다. 본체는 `disallowedTools`(엔진이 그 도구를 모델에게 주지 않는다)이고,
 * 이 훅은 엔진 옵션이 판마다 달라지거나 앱이 옵션을 잘못 조립했을 때 남는 겹이다.
 * 훅 하나에 기대면 안 되는 이유는 실측에 있다 — 훅 콜백이 예외를 던지면 CLI 는 **열린 채
 * 통과**시킨다(fail-open). 그래서 도구 이름 판정은 엔진에 맡기고, 훅은 정상 경로에서 같은
 * 뜻을 한 번 더 말하는 자리로 둔다.
 *
 * 매처 없이 모든 도구에 걸고 여기서 거른다. 매처는 CLI 판마다 정규식 의미가 달라질 수 있고
 * (`Agent|Task` 는 `TaskCreate` 에도 걸린다), 이 판정은 권한 경계라 확실해야 한다.
 * 매처 없는 훅은 도구 호출마다 한 번 도는데, 그 왕복은 앱 안 IPC 다(네트워크 아님).
 *
 * 하위 담당 안에서 불릴 때(`agent_id` 있음)도 같은 거절이다 — `agent_id` 를 보지 않으므로
 * 담당이 다시 담당을 띄우는 우회로도 열리지 않는다(v0.7은 엔진 하위 담당을 어디에서도 쓰지
 * 않는다 — 두 회사 모두 relay).
 */
export const subagentGuardHook = async (input: unknown): Promise<SyncHookJSONOutput> => {
  const hook = input as { hook_event_name?: unknown; tool_name?: unknown }
  if (hook?.hook_event_name !== 'PreToolUse' || !isSubagentTool(hook.tool_name)) return { continue: true }
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: SUBAGENT_DENY_REASON
    }
  }
}

/**
 * 학생이 친 글을 **CLI 가 명령으로 읽지 않게** 만든 뒤 그대로 넘긴다(U5c).
 *
 * 왜 필요한가: `disallowedTools` 로 `Skill` 도구를 꺼도, 학생 글이 `/` 로 시작하면 CLI 는 그것을
 * **슬래시 명령**으로 보고 스킬을 직접 펼친다 — `Skill` 도구를 거치지 않는 길이라 그 옵션이
 * 막지 못한다. 앱 스킬 사본 폴더의 `context: fork` 스킬도, CLI 동봉 `code-review` 도 그렇게
 * 하위 담당을 띄운다(두 판 실측). 앱 안에서 숨은 하위 담당이 도는 것은 §3.2 [r11] 과
 * 형님 UI 원칙(학생이 명령을 외울 필요 없음)에 어긋난다.
 *
 * 처방: 첫 줄이 `/` 로 시작하면 **앞에 한 칸**을 붙인다. 학생이 쓴 낱말은 한 글자도 바꾸지
 * 않고, CLI 는 그 줄을 평범한 글 한 줄로 읽는다(실측: 앞 공백 한 칸이면 일반 턴).
 *
 * 손대지 않는 경우:
 *  · 이미 앞에 공백·줄바꿈·탭이 있다 — CLI 가 이미 일반 턴으로 읽는다(실측).
 *  · 전각 슬래시(`／`)·`//` — 명령 자리가 아니다(실측).
 *  · 줄 **안**의 슬래시, 코드 블록 안 예시 — 명령 자리는 첫 줄 첫 글자뿐이다(실측).
 *
 * 첫 턴(새 대화)은 여기 오지 않는다 — 앱이 `/knuaf-dev ${글}` 로 보내므로 슬래시 명령 자리는
 * `/knuaf-dev` 하나이고, 그 뒤의 슬래시는 명령이 아니다(실측). 그 앞붙임은 앱의 길이라 그대로 둔다.
 */
export function studentTurnText(text: string): string {
  if (typeof text !== 'string' || text === '') return text
  return text.startsWith('/') ? ` ${text}` : text
}

/**
 * 모든 턴에 붙는 앱 지침 — 세션 경계·스킬 규칙·셸 표기·하위 담당 금지.
 *
 * 문서 읽기 안내만 kordoc MCP 부착 여부에 따라 갈린다(§3.3). 그래서 통짜 문자열이 아니라
 * 앞·뒤 조각으로 나눠 두고 `systemAppend()` 가 가운데를 고른다.
 */
const SYSTEM_APPEND_HEAD = '이 세션은 개인용 knuaf-dev GUI입니다. knuaf-dev 스킬과 참조 지침을 그대로 따르세요. 질문과 답변은 채팅 텍스트로 유지하고 인터뷰 원문과 해석을 스킬의 로그 계약대로 기록하세요. 셸 명령은 앱이 그대로 읽고 판단할 수 있어야 자동으로 통과합니다. 변수 대입($PY=… 같은)·$PWD 같은 변수 참조·`…`·$(…)·서브셸·리다이렉트를 쓰지 말고, 경로는 따옴표로 감싼 절대경로를 그대로 적으세요. 그러지 않으면 학생에게 읽을 수 없는 승인 창이 뜹니다. 셸에 프로그램을 밀어 넣지 마세요(heredoc·python -c 등). '
const SYSTEM_APPEND_TAIL = ' 하위 담당(Agent·Task) 도구는 앱이 거절하니 부르지 마세요 — 넘길 일은 `gg.py delegate` 주문서로 넘기고, 그 명령이 아직 없으면 그 일은 직접 하거나 학생에게 한 줄로 알리세요. 서브에이전트를 백그라운드로 띄우지 마세요(run_in_background 금지). 턴이 끝난 뒤에 도구를 쓰면 승인 통로가 이미 닫혀 있어 그 작업은 반드시 실패합니다.'

/** 이 턴에 붙일 시스템 지침. `mcp` 는 kordoc MCP 가 붙었는지다. */
function systemAppend(mcp: boolean): string {
  return SYSTEM_APPEND_HEAD + (mcp ? MCP_DOC_READ_INSTRUCTION : LEGACY_DOC_READ_INSTRUCTION) + SYSTEM_APPEND_TAIL
}

export function lostToolCalls(message: unknown): number {
  const content = (message as { message?: { content?: unknown } })?.message?.content
  if (!Array.isArray(content)) return 0
  let n = 0
  for (const block of content) {
    const b = block as { type?: unknown; is_error?: unknown; content?: unknown }
    if (b?.type !== 'tool_result' || b.is_error !== true) continue
    const body = typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '')
    if (PERMISSION_LOST.test(body)) n++
  }
  return n
}

/**
 * 카드에서 값을 가려야 하는 **이름**. 명령 글과 JSON 폴백이 **같은 낱말 목록**을 쓴다.
 *
 * 완전 일치(`^…$`)가 아니라 **포함**으로 본다 — 실제 헤더 이름은 비밀값 낱말을 꾸며서 온다.
 * `X-Api-Key`·`X-Auth-Token`·`api-key-v2`·`*_token`·`*-secret`·`clientSecret` 이 모두 같은
 * 자리다(검토 FIX3: 완전 일치가 `X-Api-Key` 를 놓쳐 폴백 카드에 값이 그대로 남았다).
 * 구분자 `-`·`_`·`.` 는 무시하고 한 덩어리로 본다.
 */
const SECRET_WORDS = 'key|token|secret|password|passwd|credential'
const SECRET_NAME_WORD = new RegExp(SECRET_WORDS, 'i')
/** 이름 자리로 볼 글자 — 이 한 문자열이 명령 글·폴백·이름 판정의 **단일 출처**다. */
const SECRET_NAME_SRC = `[A-Za-z0-9_.-]*(?:${SECRET_WORDS})[A-Za-z0-9_.-]*`
/**
 * `auth` 는 낱말 하나로 서거나 `authorization` 일 때만 본다. `author`(논문 저자)를
 * 자격증명으로 오인해 가리면 카드가 쓸모없어진다 — 오가림도 결함이다.
 */
const SECRET_NAME_AUTH = /(?:^|[-_.])auth(?:$|[-_.])|authorization/i
/** `pwd` 도 같은 이유로 낱말 단위다(`pwd` 만 쓰는 관례가 있다). */
const SECRET_NAME_STANDALONE = /(?:^|[-_.])pwd(?:$|[-_.])/i

/** 이 **이름**의 값은 통째로 가린다. 이름은 모델·헤더에서 오므로 타입을 믿지 않는다. */
function isSecretName(name: string): boolean {
  return SECRET_NAME_WORD.test(name) || SECRET_NAME_AUTH.test(name) || SECRET_NAME_STANDALONE.test(name)
}

/**
 * 이름이 비밀값이 아니어도 **값 모양**이 비밀값이면 가린다(검토 FIX3 ②).
 *
 * 영숫자가 섞인 20자 이상. 사람이 읽는 낱말·파일 이름과 갈리는 지점이 둘이다.
 *   ① 한글이나 구분자 없이 영숫자 덩어리여야 한다 — `논문`, `gg_toc_check` 는 짧다.
 *   ② **경로 조각이면 보지 않는다** — `…/2026-11-10-v063-ps-ask/wt` 같은 폴더 이름은
 *      영숫자가 섞였지만 비밀값이 아니다. 앞뒤가 `/`·`\`·`.`·`:` 이면 경로로 본다.
 *
 * 이름을 꾸민 헤더나 임의 이름의 키가 이 규칙으로 걸린다. 값 모양만으로는 확실하지 않으므로
 * 이름 규칙이 1차, 이것이 2차다.
 */
const SECRET_SHAPE = /(?<![A-Za-z0-9_./\\:-])[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_./\\:-])/g

/**
 * 값 모양이 무작위 문자열인가 — 영숫자가 **섞여야** 하고(`12345678901234567890` 은 아니다),
 * 소문자 슬러그는 구분자로 낱말이 갈리면 사람이 붙인 이름으로 본다.
 *
 * 이 두 번째 조건이 오가림을 막는다: `manuscript-2026-11-10-final` 은 영숫자가 섞인 20자
 * 이상이지만 **소문자 + 구분자** 꼴이라 파일 이름이다. 반대로 무작위 키는 대소문자가 섞이거나
 * (`a8f3K9mQ…`), 소문자여도 구분자 없이 길게 이어진다(hex·base64).
 */
function looksSecretValue(token: string): boolean {
  if (!/\d/.test(token) || !/[A-Za-z]/.test(token)) return false
  return /[A-Z]/.test(token) || !/[-_]/.test(token)
}

/**
 * 소문자·숫자 조각이 `-`·`_` 로 이어진 무작위 값(검토 FIX4). `ab12-cd34-ef56-gh78-ij90-kl12`
 * 처럼 이름도 접두도 없이 값만으로 토큰인 꼴이다. Roh 2회째 반례가 이 모양이었다 —
 * 앞의 값 모양 규칙은 구분자 있는 소문자를 "사람이 붙인 이름"으로 보아 일부러 남겼고, 그
 * 틈으로 새었다. **오가림 쪽으로 닫는다**: 비밀값이 새는 것보다 카드가 조금 더 가리는 편이 낫다.
 *
 * 걸리는 조건(전부 만족): 조각 3개 이상 + 전체 16자 이상 + 숫자 포함. 둘레에 경로 구분자
 * (`/`·`\`)나 마침표가 붙어 있으면 보지 않는다 — 경로 조각·확장자 붙은 파일 이름은 값이 아니다.
 */
const SECRET_SEGMENTS = /(?<![A-Za-z0-9_./\\:_-])[a-z0-9]+(?:[-_][a-z0-9]+){2,}(?![A-Za-z0-9_./\\:_-])/g

/** 이 조각이 위 모양의 무작위 값인가. 경로·확장자는 정규식이 이미 걸러냈다. */
function looksSecretSegments(token: string): boolean {
  return token.length >= 16 && /\d/.test(token) && /[a-z]/.test(token)
}

/**
 * 원시 JSON 폴백의 **이름 기준** 가리기.
 *
 * 값이 문자열이 아니어도(배열·객체) 이름이 비밀값이면 통째로 가린다 — 이름이 `X-Api-Key` 인데
 * 값이 배열이면 값마다 보는 규칙은 놓친다. 이름·구조는 남기고 값만 바꾼다(JSON 이 깨지면
 * 학생이 무엇을 하려는지 못 읽는다).
 */
function maskSecretValues(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskSecretValues)
  const rec = asRecord(value)
  if (!rec) return value
  // 날짜·클래스 인스턴스는 키를 훑어 복사하면 뜻이 사라진다. 평범한 객체만 내려간다.
  const proto = Object.getPrototypeOf(rec)
  if (proto !== Object.prototype && proto !== null) return value
  const out: Record<string, unknown> = Object.create(null)
  for (const [k, v] of Object.entries(rec)) out[k] = isSecretName(k) ? '***' : maskSecretValues(v)
  return out
}

/**
 * 원시 JSON 폴백 카드의 본문. 이름이 비밀값인 키는 값 전체를 가리고(값의 타입과 무관),
 * 남은 문자열 값마다 `redactForCard` 를 적용한다(`api_key: …` 는 값만 봐서는 알아볼 수 없다).
 *
 * JSON 문자열을 통째로 가리면 인용부호가 사라져 구조가 깨진다. 학생은 카드에서 "무엇을
 * 하려는지"를 읽어야 하므로 키·구조는 남기고 값만 가린다.
 */
function redactedInputForCard(input: unknown): string {
  return JSON.stringify(maskSecretValues(input), (_k, v) => (
    typeof v === 'string' ? redactForCard(v) : v
  ), 2)
}

/**
 * 카드에 보여 줄 명령에서 **비밀값 꼴만** 가린다.
 *
 * 승인 카드는 명령 원문을 그대로 보여 준다. 그런데 모델이 만든 명령에는 인증 헤더·토큰이
 * 값으로 들어올 수 있고, 그러면 학생 화면(화면 공유·스크린샷 포함)에 자격증명이 남는다
 * (검토 FIX1 중요). **실행에 넘기는 원본은 건드리지 않고 보여 줄 사본만** 가린다.
 *
 * 가리는 것은 값 자리뿐이다. 무엇을 하려는 명령인지(`Invoke-WebRequest … -Headers …`)는
 * 그대로 남겨야 학생이 판단할 수 있다. 확실히 알아보는 꼴이 아니면 원문을 그대로 두지 않고
 * 헤더·토큰 자리를 통째로 가린다 — 모르는 값을 보여 주는 쪽이 더 위험하다.
 */
function redactForCard(cmd: string): string {
  const MASK = '***'
  return cmd
    // 인코딩된 명령은 내용 자체를 보여 줄 수 없다(`-EncodedCommand <base64>`·`-e`).
    .replace(/(-\s*(?:e|ec|enc|encodedcommand)\b\s+)(?:"[^"]*"|'[^']*'|\S+)/gi, `$1${MASK}`)
    // 헤더 묶음은 값 전부를 가린다 — 어떤 이름이 들어와도 자격증명 자리다.
    .replace(/(-headers\b\s+@\{)[^}]*(\})/gi, `$1${MASK}$2`)
    // `Authorization: Bearer x` · `Authorization="Bearer x"` · `Authorization=x`
    .replace(/(["']?\bauthorization["']?\s*[:=]\s*)(?:(?:bearer|basic|token|digest|negociate|ntlm)\s+)?(?:"[^"]*"|'[^']*'|\{[^}]*\}|[^\s,;)}]+)/gi, `$1${MASK}`)
    // 이름이 없어도 토큰 꼴이면 가린다(`Bearer <값>`·`Basic <값>`).
    .replace(/\b(bearer|basic)\s+(?!\*{3})[A-Za-z0-9._~+/=-]{6,}/gi, `$1 ${MASK}`)
    // 이름=값 꼴. 이름은 **포함**으로 본다 — `X-Api-Key:`(헤더), `api_key=`, `*-Token:`,
    // `*-Secret=` 이 모두 같은 자리다(검토 FIX3). 값이 인용돼 있으면 인용째로 가린다.
    // 인용부호는 값 경계다 — `-H "X-Api-Key: 값"` 의 닫는 따옴표를 먹으면 카드가 깨진다.
    .replace(
      new RegExp(`(["']?\\b${SECRET_NAME_SRC}["']?\\s*[:=]\\s*)(?:"[^"]*"|'[^']*'|\\{[^}]*\\}|[^\\s,;)}"']+)`, 'gi'),
      `$1${MASK}`
    )
    // PowerShell 식 이름-값(`-Value x`·`-Password x`·`-Token x`). 값이 자격증명 자리다.
    .replace(
      new RegExp(`(-(?:${SECRET_WORDS}|value|apikey|thumbprint)\\b\\s+)(?:"[^"]*"|'[^']*'|[^\\s,;)}"']+)`, 'gi'),
      `$1${MASK}`
    )
    // POSIX 긴 플래그(`--password x`·`--api-key x`·`--token=x`).
    .replace(
      new RegExp(`(--(?:${SECRET_WORDS}|apikey|thumbprint)[A-Za-z0-9_-]*\\s+)(?:"[^"]*"|'[^']*'|[^\\s,;)}"']+)`, 'gi'),
      `$1${MASK}`
    )
    // 널리 쓰이는 키 접두 — 이름 없이 값만 온다.
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}/g, MASK)
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{8,}/g, MASK)
    .replace(/\bgithub_pat_[A-Za-z0-9_]{8,}/g, MASK)
    .replace(/\bAKIA[0-9A-Z]{12,}/g, MASK)
    .replace(/\bxox[abprs]-[A-Za-z0-9-]{8,}/g, MASK)
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, MASK)
    // JWT — 머리(`eyJ…`)만 보고 판단한다.
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, MASK)
    // 이름이 없어도 **값 모양**이 무작위 문자열이면 가린다(검토 FIX3 ②). 경로 조각은 제외한다 —
    // 폴더 이름·파일 이름은 영숫자가 섞여도 비밀값이 아니다(`SECRET_SHAPE` 주석).
    .replace(SECRET_SHAPE, (token) => (looksSecretValue(token) ? MASK : token))
    // 소문자·숫자가 구분자로 이어진 무작위 값(검토 FIX4). 앞의 규칙이 일부러 남긴 꼴이다.
    .replace(SECRET_SEGMENTS, (token) => (looksSecretSegments(token) ? MASK : token))
}

/**
 * PowerShell 명령 카드 — 원시 JSON 대신 사람이 읽는 문장.
 *
 * Bash 카드와 같은 어휘를 쓰되 판정기는 따로다(Bash 파서로 PowerShell 을 읽으면 오판한다).
 * 걸리는 것이 없는데도 autoAllow 가 막았다면 "왜 막혔는지"를 사실대로 적는다 — 이 경로로
 * 오는 것은 대개 인터프리터가 스킬 스크립트가 아닌 파일을 여는 호출이다.
 */
function describePowerShell(root: string, cmd: string): { title: string; detail: string } {
  const ops = pathOpsFor(root)
  const platform = ops === win32 ? 'win32' : 'darwin'
  // 카드에 보여 줄 사본에서 비밀값만 가린다. 실행에 넘기는 원본(`cmd`)은 그대로다.
  const shown = redactForCard(cmd)
  // 인용부호를 지켜 낱말을 얻는다. 공백이 든 폴더 이름(`무제 폴더`)을 쪼개면 엉뚱한 경로를 짚는다.
  const parsed = powerShellWords(cmd)
  const words = parsed?.words ?? []
  // 실행할 스크립트 자리. 이것은 **읽어서 실행하려는 대상**이지 쓰기 대상이 아니다 —
  // 일반 인자처럼 세면 `& … gg.py status` 를 "권한을 바꾸는 파일"로 잘못 설명한다(검토 FIX1 권고).
  const scriptPos = words.length > 1 && isSkillScript(ops, root, words[1]) ? 1 : -1
  // 실행 파일 자리(`t[0]`)는 뺀다 — Bash 카드와 같은 범위다. 설치본 파이썬은 폴더 밖에 있고,
  // 그것을 "폴더 밖 파일을 건드린다"고 적으면 학생이 무엇을 물었는지 잘못 읽는다.
  const args = words.slice(1).filter((w, i) => i + 1 !== scriptPos)
  // 경로로 볼 조각만 골라 실제 자리로 판정한다 — `--json=…` 의 값도 경로다.
  const pathish = [...new Set(args.flatMap(argPathPieces).filter((p) => looksLikePath(p, platform)))]
  const outside = [...new Set(pathish.filter((p) => relInReal(ops, root, p).some((rel) => rel === null)))]
  if (outside.length) return { title: '논문 폴더 밖의 파일을 건드리려고 해요', detail: `${shown}\n\n폴더 밖: ${outside.join(', ')}\n\n논문 폴더 안이 아니에요. 의도한 일이 아니면 거절해 주세요.` }
  // 폴더 밖이 아니면 권한 파일을 건드리는지 본다. 둘 다 걸리면 폴더 밖을 먼저 말한다.
  const guarded = [...new Set(args.filter((a) => relProtected(ops, root, a)))]
  if (guarded.length) return { title: '도우미의 권한을 바꾸는 파일이에요', detail: `${shown}\n\n대상: ${guarded.join(', ')}\n\n이 파일은 다음에 도우미가 무엇을 묻지 않고 할 수 있는지를 정해요. 마음에 들지 않으면 거절해 주세요.` }
  // 여기까지 왔는데 걸린 것이 호출 연산자(`&`)뿐이라면, 묻는 이유는 권한 파일이 아니라
  // "그 표기를 앱이 따라가지 못함"이다. 정상 스킬 호출을 엉뚱한 이유로 설명하지 않는다.
  // 판정은 그대로 묻는다 — 허용 목록을 넓히지 않는다.
  if (!parsed?.safe && scriptPos > 0 && /(^|\s)&(?=\s|$)/.test(cmd)) {
    return { title: '앱이 읽을 수 없는 명령이에요', detail: `${shown}\n\n호출 연산자(\`&\`)로 프로그램을 부르려고 해요. 앱이 그 표기를 따라가지 못해 묻습니다. 무슨 일인지 모르겠으면 거절해 주세요.` }
  }
  const base = words.length ? exeName(words[0]) : ''
  if (AI_CLI.has(base)) return { title: '다른 AI 프로그램을 부르는 명령이에요', detail: `${shown}\n\n"${base}" 는 이 대화 밖에서 따로 도는 AI예요. 화면에 보이지 않고 멈출 수도 없어요. 의도한 일이 아니면 거절해 주세요.` }
  if (OUTSIDE_REACH.has(base)) return { title: '논문 폴더 밖으로 나가는 명령이에요', detail: `${shown}\n\n"${base}" 는 네트워크·다른 앱·설치처럼 폴더 밖에 닿아요. 의도한 일이 아니면 거절해 주세요.` }
  if (LAUNCHERS.has(base)) return { title: '다른 프로그램을 대신 실행하는 명령이에요', detail: `${shown}\n\n"${base}" 뒤에 오는 것이 실제로 실행돼요. 무엇이 실행될지 앱이 미리 확인하지 못해요. 무슨 일인지 모르겠으면 거절해 주세요.` }
  if (INTERPRETERS.test(base) || PY_LAUNCHER.test(base)) return { title: '앱이 읽을 수 없는 프로그램을 실행해요', detail: `${shown}\n\n"${(PY_LAUNCHER.test(base) ? launcherArgs(words.slice(1))[0] ?? '' : words[1] ?? '').replace(/\\/g, '/')}" 안에 무엇이 있는지 앱이 미리 알 수 없어요. 스킬이 쓰는 스크립트가 아니면 자동으로 통과시키지 않아요. 무슨 일인지 모르겠으면 거절해 주세요.` }
  if (!parsed?.safe || !words.length) return { title: '앱이 읽을 수 없는 명령이에요', detail: `${shown}\n\n변수·파이프·리다이렉트처럼 앱이 미리 따라갈 수 없는 기호가 섞여 있어요. 무슨 일인지 모르겠으면 거절해 주세요.` }
  return { title: '컴퓨터에서 명령을 실행하려고 해요', detail: `${shown}\n\n앱이 폴더 안 일이라고 확인하지 못한 명령이에요. 무슨 일인지 모르겠으면 거절해 주세요.` }
}

/** 원시 JSON 대신 학생이 읽을 수 있는 한 문장. 자세한 값은 그대로 덧붙인다. */
function describeTool(name: string, input: unknown, root: string): { title: string; detail: string } {
  const keys = PATH_TOOLS[name] ?? []
  const hit = keys.map((k) => argOf(input, k)).map((v) => protectedRel(root, v)).find(Boolean)
  if (hit && !READ_ONLY_TOOLS[name]) {
    return { title: '도우미의 권한을 바꾸는 파일이에요', detail: `대상: ${hit}\n\n이 파일은 다음에 도우미가 무엇을 묻지 않고 할 수 있는지를 정해요. 마음에 들지 않으면 거절해 주세요. 거절해도 논문 쓰는 일은 그대로 됩니다.` }
  }
  const outside = keys.map((k) => outsideRoot(root, argOf(input, k))).find(Boolean)
  if (outside) return { title: '논문 폴더 밖의 파일을 건드리려고 해요', detail: `대상: ${outside}\n\n논문 폴더 안이 아니에요. 의도한 일이 아니면 거절해 주세요.` }
  const cmd = argOf(input, 'command')
  if (POWERSHELL_TOOLS[name]) {
    // 타입을 믿지 않는다 — `command` 가 문자열이 아니어도 읽을 수 있는 문장을 만든다.
    return typeof cmd === 'string' && cmd.trim()
      ? describePowerShell(root, cmd)
      : { title: '컴퓨터에서 명령을 실행하려고 해요', detail: '앱이 읽을 수 있는 명령이 아니에요. 무슨 일인지 모르겠으면 거절해 주세요.' }
  }
  if (name === 'Bash' && typeof cmd === 'string') {
    // 카드에 보여 줄 사본에서만 비밀값을 가린다. **판정은 아래 원문(`cmd`)으로** 한다 —
    // 가린 글자로 조각을 나누면 경로 판정이 달라진다(검토 FIX2: 카드 표시만 고친다).
    const shown = redactForCard(cmd)
    const segs = parseShell(cmd, root)
    if (segs === null) return { title: '앱이 읽을 수 없는 명령이에요', detail: `${shown}\n\n변수나 기호가 섞여 있어 무엇을 건드릴지 앱이 미리 알 수 없어요. 무슨 일인지 모르겠으면 거절해 주세요.` }
    const out = bashOutside(root, segs)
    if (out.length) return { title: '논문 폴더 밖의 파일을 건드리려고 해요', detail: `${shown}\n\n폴더 밖: ${out.join(', ')}\n\n논문 폴더 안이 아니에요. 의도한 일이 아니면 거절해 주세요.` }
    // 폴더 밖이 아니면 권한 파일을 건드리는지 본다. 둘 다 걸리면 폴더 밖을 먼저 말한다 —
    // 밖으로 나가는 쪽이 학생에게 더 큰 사실이고, 권한 파일은 그 다음 문제다.
    const guarded = segs.flatMap((t) => (touchesProtected(root, t) ? protectedHits(root, t) : []))
    if (guarded.length) return { title: '도우미의 권한을 바꾸는 파일이에요', detail: `${shown}\n\n대상: ${guarded.join(', ')}\n\n이 파일은 다음에 도우미가 무엇을 묻지 않고 할 수 있는지를 정해요. 마음에 들지 않으면 거절해 주세요.` }
    // 여기까지 왔다는 것은 autoAllow 가 통과시키지 않았다는 뜻이다. 이유를 사실대로
    // 나눠 말한다 — 예전에는 무엇에 걸렸든 "경로는 모두 논문 폴더 안이에요"라고 단정해서,
    // 경로 인자가 하나도 없는 명령(`command -v …`)에도 그렇게 적혔다(시험주행 발견 6).
    // 여러 조각이 걸리면 바깥 효과가 큰 쪽을 먼저 말한다.
    const reasons = segs.map(segmentReason).filter((r): r is Reason => r !== null)
    const first = (kind: Reason['kind']) => reasons.find((r) => r.kind === kind)
    const reach = first('reach')
    if (reach) return { title: '논문 폴더 밖으로 나가는 명령이에요', detail: `${shown}\n\n"${reach.name}" 는 네트워크·다른 앱·설치처럼 폴더 밖에 닿아요. 의도한 일이 아니면 거절해 주세요.` }
    const ai = first('ai')
    if (ai) return { title: '다른 AI 프로그램을 부르는 명령이에요', detail: `${shown}\n\n"${ai.name}" 는 이 대화 밖에서 따로 도는 AI예요. 화면에 보이지 않고 멈출 수도 없어요. 의도한 일이 아니면 거절해 주세요.` }
    const launch = first('launch')
    if (launch) return { title: '다른 프로그램을 대신 실행하는 명령이에요', detail: `${shown}\n\n"${launch.name}" 뒤에 오는 것이 실제로 실행돼요. 무엇이 실행될지 앱이 미리 확인하지 못해요. 무슨 일인지 모르겠으면 거절해 주세요.` }
    const unpack = first('unpack')
    if (unpack) return { title: '압축을 풀어 파일을 만드는 명령이에요', detail: `${shown}\n\n"${unpack.name}" 는 압축 안에 든 파일을 그대로 꺼내 놓아요. 앱이 그 안을 미리 확인하지 못해요. 의도한 일이 아니면 거절해 주세요.` }
    const state = first('state')
    if (state) return { title: '셸 설정을 바꾸는 명령이에요', detail: `${shown}\n\n"${state.name}" 는 뒤에 오는 명령이 실행되는 방식을 바꿀 수 있어요. 무슨 일인지 모르겠으면 거절해 주세요.` }
    if (first('interp')) return { title: '앱이 읽을 수 없는 프로그램을 실행해요', detail: `${shown}\n\n프로그램 안에 무엇이 있는지 앱이 미리 알 수 없어요. 무슨 일인지 모르겠으면 거절해 주세요.` }
    return { title: '컴퓨터에서 명령을 실행하려고 해요', detail: `${shown}\n\n앱이 폴더 안 일이라고 확인하지 못한 명령이에요. 무슨 일인지 모르겠으면 거절해 주세요.` }
  }
  const label = TOOL_LABELS[name] ?? '도구'
  // 이 폴백은 모델이 보낸 입력을 그대로 직렬화한다. 그 안에 헤더·토큰이 들어올 수 있으므로
  // 같은 가리기 함수를 거친 사본을 보여 준다(검토 FIX2). 입력 원본은 판정에만 쓴다.
  return { title: `도우미가 "${label}"을/를 쓰려고 해요`, detail: redactedInputForCard(input) }
}

/** 도구 입력에서 경로 인자 하나를 꺼낸다. 입력은 모델이 보낸 것이라 타입을 믿지 않는다. */
function argOf(input: unknown, key: string): unknown {
  if (input === null || typeof input !== 'object' || !(key in input)) return undefined
  return (input as Record<string, unknown>)[key]
}

/**
 * 자동 허용 판정 — 클래스 밖 순수 함수로 두어 테스트가 직접 고정한다(권한 경계).
 *
 * `bundleSource`(동봉본)를 주면 앱 스킬 자리의 사본을 **내용까지** 대조한다(C-01ⓒ). 판 표시
 * (`VERSION_FILE`)만 보면 학생이 잠금을 풀고 스크립트를 고친 사본도 '설치됨'이라, 그 사본을
 * 카드 없이 실행하는 통로가 남는다. 대조는 이 판정 한 번에 한 번만 한다(명령마다 파일 전체를
 * 해시하면 도구 호출마다 스킬 사본을 다시 읽는다).
 */
export function autoAllow(root: string, name: string, input: unknown, allowed: string[] = [], userData?: string, bundleSource?: string, hostIntact?: () => boolean): boolean {
  // 이번 판정에서 앱 스킬 자리 사본이 동봉본과 같은지 — 처음 필요할 때 한 번만 계산한다.
  // 호출자(`canUseTool`)가 같은 계산을 먼저 했으면 그 값을 받아 쓴다 — 도구 호출 하나에
  // 24 MB 사본을 두 번 해시하지 않는다.
  let memo: boolean | undefined
  const hostContentIntact = (): boolean => hostIntact ? hostIntact()
    : (memo ??= !!userData && !!bundleSource && sameTreeContent(skillHostDir(userData), bundleSource))
  const ok = (v: unknown) => outsideRoot(root, v) === null
    || (typeof v === 'string' && (allowed.includes(realOrSelf(resolve(root, v)).normalize('NFC')) || isHostTarget(root, v, userData)))
  const keys = PATH_TOOLS[name]
  if (keys) {
    const values = keys.map((k) => argOf(input, k))
    // 파일 도구의 ~ 확장 규칙은 공급자마다 다르다. 홈 경로는 명시적 절대경로로만 받는다.
    if (values.some((v) => typeof v === 'string' && v.startsWith('~'))) return false
    if (!values.every(ok)) return false
    // 폴더 안이어도 권한 파일은 묻는다 — 도우미가 자기 권한을 스스로 넓히는 통로를 막는다.
    if (!READ_ONLY_TOOLS[name]) {
      // 앱 스킬 자리는 실행·읽기만 예외다(§4.2-1). 쓰기는 이 자리에서 먼저 닫는다.
      if (values.some((v) => typeof v === 'string' && isHostTarget(root, v, userData))) return false
      if (values.some((v) => protectedRel(root, v) !== null)) return false
    }
    return true
  }
  if (POWERSHELL_TOOLS[name]) {
    const raw = argOf(input, 'command')
    // PowerShell 은 Bash 파서로 판정하지 않는다(문법이 다르다). 확실히 아는 꼴 하나만 통과.
    if (typeof raw !== 'string') return false
    const parsed = powerShellWords(raw)
    if (!parsed?.safe) return false
    const words = parsed.words.map((word) => word.replace(/\\/g, '/'))
    if (hostSkillCall(root, words, userData)) return bundleSource === undefined || hostContentIntact()
    return powerShellSkillCall(root, raw, userData)
  }
  if (name === 'Bash') {
    const raw = argOf(input, 'command')
    const segs = typeof raw === 'string' ? parseShell(raw, root) : null
    // 셸로 보호 경로를 쓰는 길(`tee .claude/settings.local.json`)도 카드로 돌린다.
    if (segs?.some((t) => touchesProtected(root, t, userData))) return false
    if (!isSkillCommand(root, input, userData)) return false
    // 앱 스킬 자리의 스크립트를 여는 호출만 내용 대조를 건다 — 폴더 안 일만 하는 명령은
    // 스킬 사본 상태와 무관하다(사본이 낡았다고 학생의 평범한 명령을 카드로 만들지 않는다).
    if (bundleSource !== undefined && segs?.some((t) => hostSkillCall(root, t, userData)) && !hostContentIntact()) return false
    return true
  }
  // 형님 결정(2026-11-09): 앱 AI의 웹 조회는 학생 허락 없이 허용한다.
  // 그 밖 모르는 도구는 계속 카드로 둔다.
  if (name === 'WebSearch' || name === 'WebFetch') return true
  return false
}

/** 앱 자리 호출은 내용 일치와 실행 위치를 따로 검증한다. 어느 쪽도 trusted로 덮지 않는다. */
function hostScriptReview(
  root: string, name: string, input: unknown, userData?: string, hostIntact?: () => boolean
): 'location' | 'content' | null {
  if (!userData) return null
  const raw = argOf(input, 'command')
  if (typeof raw !== 'string' || !raw.trim()) return null
  let segs: string[][] | null
  if (name === 'Bash') segs = parseShell(raw, root)
  else if (POWERSHELL_TOOLS[name]) {
    const parsed = powerShellWords(raw)
    if (!parsed?.safe) return null
    segs = [parsed.words.map((word) => word.replace(/\\/g, '/'))]
  } else return null
  if (!segs) return null // 해석 불가 명령은 앞선 hostWriteDecision이 거절한다.
  let invocation = false
  for (const t of segs) {
    if (!hostScriptInvocation(root, t, userData)) continue
    invocation = true
    // 지문이 같거나 동봉본을 모르는 옛 호출자여도 실행 위치 예외 밖이면 한 번은 묻는다.
    if (!hostSkillCall(root, t, userData)) return 'location'
  }
  return invocation && hostIntact && !hostIntact() ? 'content' : null
}

/** 앱 자리의 내용 불일치와 자동 실행 범위 밖 호출은 이유를 구분해 카드로 보낸다. */
function describeHostMismatch(input: unknown, reason: 'location' | 'content'): { title: string; detail: string } {
  const raw = argOf(input, 'command')
  const shown = typeof raw === 'string' ? redactForCard(raw) : ''
  return {
    title: reason === 'location' ? '앱 규칙 사본의 자동 실행 범위 밖이에요' : '앱이 깔아 둔 규칙 사본이 원본과 달라요',
    detail: `${shown}\n\n${reason === 'location'
      ? '이 명령은 앱 규칙 사본의 자동 실행이 허용된 스크립트 위치 밖을 열어요. 폴더를 계속 허용했어도 이 호출은 따로 확인을 받아요.'
      : '이 명령은 앱이 관리하는 규칙 사본의 스크립트를 여는 호출이라, 사본 내용이 원본과 같은 동안에만 묻지 않고 통과시켜요. 지금은 내용이 달라서 확인을 받아요. 앱을 다시 시작하면 원본으로 되돌아가요.'}\n\n무슨 일인지 모르겠으면 거절해 주세요.`
  }
}

/**
 * project.json 에 등록된 출처 파일은 폴더 밖이어도 학생이 직접 이름을 댄 파일이다
 * (재무 엑셀·학교 지침 PDF 등). 학생이 알려준 파일을 읽는 것까지 묻지는 않는다.
 * 읽기 전용 판정이 아니라 "이 경로는 안다"는 뜻이므로, 셸 실행에는 적용하지 않는다.
 */
export function registeredSources(root: string): string[] {
  try {
    const p = JSON.parse(readFileSync(join(root, 'project.json'), 'utf-8')) as { sources?: Record<string, { path?: unknown }> }
    return Object.values(p.sources ?? {})
      .map((s) => (typeof s?.path === 'string' ? realOrSelf(resolve(root, s.path)).normalize('NFC') : null))
      .filter((x): x is string => !!x)
  } catch { return [] }
}

function realOrSelf(p: string): string {
  try { return realpathSync(p) } catch { return p }
}

/**
 * 해석에 실패한 셸 명령에 대한 거절 문구(C-01ⓐ).
 *
 * 짚은 경로가 없으므로 경로를 보여 주지 않고, 앱 내부 자리 이름도 흘리지 않는다.
 * 판정을 못 한 명령을 "보호 경로를 안 건드렸다"로 읽으면 리다이렉트 한 줄로 앱 자리를
 * 덮어쓸 수 있다(검토 Roh C-01ⓐ) — 모르면 닫는다.
 */
const UNPARSEABLE_SHELL_COPY =
  '앱이 이 명령의 뜻을 확인하지 못했어요. 리다이렉트(>)·변수($)·백틱·서브셸이 들어가거나 '
  + '`cd`로 폴더를 옮긴 뒤 이어 실행하는 명령은 앱이 관리하는 자리를 건드릴 수 있어 실행하지 않았어요. '
  + '`cd` 없이 경로를 붙여 한 번에 다시 실행하거나(예: `python3 sub/analysis.py`), 파일을 고치려면 앱의 편집 도구를 써 주세요.'

/**
 * 앱 스킬 자리(플러그인 뿌리)에 **쓰려는** 시도인가(설계 §4.2-1). 있으면 카드 없이 거절한다.
 *
 * 스킬 자리는 앱이 매 전송마다 다시 설치하는 자리다. 도우미가 거기 쓰면 (1) 자기 규칙을
 * 고쳐 다음 턴의 권한 경계를 바꾸고 (2) 앱이 다음 설치에서 덮어써 작업이 조용히 사라진다.
 * 학생에게 물을 것도 없다 — 이 자리는 학생의 폴더가 아니다. `trusted()`·`autoAllowed` 보다
 * **앞**에서 판정하므로 "이 폴더에서는 계속 허용"으로도 열리지 않는다.
 */
export function hostWriteDecision(
  root: string, name: string, input: unknown, userData?: string
): { behavior: 'deny'; message: string } | null {
  if (!userData) return null
  const deny = (shown: string) => ({ behavior: 'deny' as const, message: `앱이 관리하는 자리라 저장할 수 없어요: ${shown}` })
  const keys = PATH_TOOLS[name]
  if (keys) {
    if (READ_ONLY_TOOLS[name]) return null
    for (const k of keys) {
      const v = argOf(input, k)
      if (typeof v === 'string' && v.startsWith('~')) {
        return { behavior: 'deny', message: '앱이 홈 경로(~)의 대상을 확인하지 못했어요. 파일의 절대경로를 사용해 주세요.' }
      }
      if (typeof v === 'string' && isHostTarget(root, v, userData)) return deny(v)
    }
    return null
  }
  if (name !== 'Bash' && !POWERSHELL_TOOLS[name]) return null
  const raw = argOf(input, 'command')
  if (typeof raw !== 'string' || !raw.trim()) return null
  let segs: string[][] | null
  if (name === 'Bash') segs = parseShell(raw, root)
  else {
    const parsed = powerShellWords(raw)
    segs = parsed?.safe && parsed.words.length ? [parsed.words.map((word) => word.replace(/\\/g, '/'))] : null
  }
  if (!segs) return { behavior: 'deny' as const, message: UNPARSEABLE_SHELL_COPY }
  for (const t of segs) {
    // 인터프리터 호출 자체를 쓰기로 오인하지 않는다. 자동 실행 범위·내용 대조는 별도 판정한다.
    if (hostScriptInvocation(root, t, userData)) continue
    for (const a of t) {
      for (const piece of argPathPieces(a)) {
        if (isHostTarget(root, piece, userData, exeName(t[0]) === 'ln')) return deny(piece)
      }
    }
  }
  return null
}

/**
 * 도우미가 폴더의 설정을 **읽지 않게** 하는 SDK 옵션 묶음(설계 §4.1 표).
 *
 * `settingSources: []` 는 SDK 격리 모드다 — `user`·`project`·`local` 어느 것도 로드하지 않는다.
 * `strictMcpConfig` 는 폴더 `.mcp.json` 을 끈다(v0.6.3 부터 이미 켜져 있었다 — 유지).
 * 스킬은 폴더가 아니라 **앱 자리**에서 플러그인으로 공급한다. 옵션·프로브를 따로 만들지 않고
 * 이 함수 하나를 쓰는 이유는, 목록 조회와 실행이 다른 격리 수준으로 도는 것을 막기 위해서다.
 * 지킴이 열쇠가 없으면(`userData` 없음) 앱 스킬 자리도 없다 — 플러그인 없이 격리만 건다.
 */
export function claudeIsolationOptions(userData?: string): {
  settingSources: SettingSource[]
  strictMcpConfig: true
  plugins: SdkPluginConfig[]
} {
  return {
    settingSources: [],
    strictMcpConfig: true,
    plugins: userData ? [{ type: 'local', path: skillHostRoot(userData), skipMcpDiscovery: true }] : []
  }
}

export { describeTool }

export class ClaudeConnection implements AgentConnection {
  private active?: Query
  private loginProcess?: ChildProcess
  /**
   * 이 대화에서 앱이 모델을 **명시해서** 보낸 적이 있는가. 한 번이라도 보냈으면 CLI 는
   * `resume` 때 그 모델을 복원하므로(D1-03, 실측), "안 고름"은 생략이 아니라 기본 모델을
   * 명시해서 되돌려야 한다. 대화(세션)마다 다르므로 세션 id 와 함께 든다 —
   * 새 대화는 아직 id 가 없으므로 `''` 로 표시하고, 첫 `system/init` 이 준 id 로 옮긴다.
   */
  private overriddenFor: string | null = null
  /** 이 앱이 밝혀 낸 계정 기본 모델. 모델 옵션 없이 연 대화의 첫 `system/init.model` 만 인정한다. */
  private accountDefault: string | null = null
  /** 목록의 `value`(별칭) → `resolvedModel`(실제 id). 요청과 init 을 견주는 데만 쓴다. */
  private resolvedModels = new Map<string, string>()
  private loginUnconfirmed = false
  /** 계정 복구 판정은 실제 로그인 시도의 성공 종료와 status 응답을 함께 본다. */
  get loginConfirmed(): boolean { return !this.loginUnconfirmed }
  private controller?: AbortController
  private approvals = new Map<string, (allow: boolean) => void>()
  /** 이 턴에 붙일 kordoc MCP 사양(§3.3). 미부착이면 undefined/null — Claude 는 턴마다 새로 뜬다. */
  private mcpSpec?: KordocMcpSpec | null
  constructor(private options: AgentOptions) {}
  /** 다음 `run()` 부터 반영된다. Claude CLI 는 턴마다 새 프로세스라 재기동 절차가 없다. */
  async setMcpSpec(spec: KordocMcpSpec | null): Promise<void> { this.mcpSpec = spec }
  /**
   * 한 턴(`result`)의 토큰 사용량을 대화별 JSONL 한 줄로 남긴다. 숫자와 식별자만 담고
   * 학생 글은 담지 않는다. 기록은 비동기·best-effort 라 대화를 막지 않는다(token-log.ts).
   * 요청 순번은 연결이 아니라 로그 파일에서 이어받으므로 재연결 뒤에도 [1, 2] 로 남는다.
   */
  private recordTokenUsage(message: { usage?: unknown; session_id?: unknown }, sessionId: string | undefined): void {
    try {
      const usage = message.usage as
        | { input_tokens?: unknown; output_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown }
        | undefined
      if (!usage || typeof usage.input_tokens !== 'number' || typeof usage.output_tokens !== 'number') return
      // 클로저 안에서는 타입 좁히기가 유지되지 않으므로 숫자를 먼저 꺼내 둔다.
      const input = usage.input_tokens
      const output = usage.output_tokens
      const cacheRead = typeof usage.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : undefined
      const cacheWrite = typeof usage.cache_creation_input_tokens === 'number' ? usage.cache_creation_input_tokens : undefined
      const conversationId = typeof message.session_id === 'string' && message.session_id ? message.session_id : sessionId ?? ''
      appendTokenRecord(this.options.root, 'claude', {
        conversationId,
        // 결과 한 건이 곧 한 요청이다 — 알림 순번을 요청과 섞지 않는다.
        turnKey: randomUUID(),
        build: ({ requestSequence, notificationSequence }) => tokenRecord({
          conversationId, jobId: '', company: 'claude',
          model: this.options.env.KNUAF_CLAUDE_MODEL ?? '',
          effort: this.options.env.KNUAF_CLAUDE_EFFORT ?? null,
          role: 'chat'
        }, claudeTokens({
          input_tokens: input,
          output_tokens: output,
          ...(cacheRead === undefined ? {} : { cache_read_input_tokens: cacheRead }),
          ...(cacheWrite === undefined ? {} : { cache_creation_input_tokens: cacheWrite })
        }, requestSequence, notificationSequence), new Date().toISOString())
      })
    } catch { /* 기록 실패는 대화를 막지 않는다 */ }
  }
  private autoAllowed(name: string, input: unknown, hostIntact?: () => boolean): boolean {
    return autoAllow(this.options.root, name, input, registeredSources(this.options.root),
      this.options.guard?.userData, this.options.skillBundleSource?.(), hostIntact)
  }
  /**
   * 앱 스킬 자리 사본이 동봉본과 같은지 — 한 도구 호출 안에서 **한 번만** 계산한다.
   *
   * 사본은 24 MB(참조 자료 21 MB)라 호출마다 해시하면 턴이 눈에 띄게 느려진다. 동봉본을
   * 모르면(옛 호출자·시험) `undefined` 를 돌려주고, 부르는 쪽이 종전 판정을 그대로 쓴다.
   */
  private hostIntactCheck(): (() => boolean) | undefined {
    const userData = this.options.guard?.userData
    const bundle = this.options.skillBundleSource?.()
    if (!userData || !bundle) return undefined
    let memo: boolean | undefined
    return () => (memo ??= sameTreeContent(skillHostDir(userData), bundle))
  }
  /** 권한 카드를 띄우고 학생의 답을 기다린다. 취소(abort)·턴 종료는 거절로 닫는다. */
  private askPermission(
    id: string, signal: AbortSignal, events: AgentEvents, request: { title: string; detail: string }
  ): Promise<boolean> {
    return new Promise<boolean>(resolve => {
      const done = (v: boolean) => { signal.removeEventListener('abort', aborted); this.approvals.delete(id); resolve(v) }
      const aborted = () => done(false)
      this.approvals.set(id, done)
      signal.addEventListener('abort', aborted, { once: true })
      events.permission({ id, ...request })
    })
  }
  /**
   * 이 계정이 쓸 수 있는 모델 목록. 초기화 응답(`initialize`)이 이미 들고 오므로 턴을
   * 보내지 않고 묻는다 — 빈 입력 스트림으로 연 query 는 대화 기록을 만들지 않는다.
   * 모델 목록 화면을 열 때마다 새 프로세스가 뜨지만, 한 번의 초기화 왕복이면 끝난다
   * (실측 약 0.7초, 로컬 가짜 CLI).
   */
  async models(): Promise<ChatModelInfo[]> {
    const q = this.probe()
    try {
      const list = await q.supportedModels()
      const parsed = (Array.isArray(list) ? list : [])
        .map(toChatModelInfo)
        .filter((m): m is ChatModelInfo => m !== null)
      for (const info of Array.isArray(list) ? list : []) {
        if (typeof info?.value === 'string' && typeof info.resolvedModel === 'string' && info.resolvedModel) {
          this.resolvedModels.set(info.value, info.resolvedModel)
        }
      }
      return parsed
    } finally {
      q.close()
    }
  }

  /**
   * 목록·기본값 조회용 query. **턴을 보내지 않는다** — 빈 입력 스트림을 주면 CLI 는
   * 초기화 응답까지만 주고 대화 기록을 남기지 않는다(실측: `projects/` 가 생기지 않음).
   * `run()` 과 같은 옵션을 쓴다 — 목록은 실제 대화와 같은 환경에서 나와야 한다.
   */
  private probe(): Query {
    // 대화 중인 턴의 컨트롤러를 갈아 끼우지 않는다 — 목록 조회는 그 턴과 무관하고,
    // 갈아 끼우면 stop() 이 이미 버려진 컨트롤러를 abort 해 진행 중인 턴이 멈추지 않는다.
    const controller = new AbortController()
    return query({ prompt: (async function* () {})(), options: this.queryOptions(undefined, {}, controller) })
  }

  /**
   * `run()` 과 `probe()` 가 함께 쓰는 query 옵션. 모델·깊이는 여기서만 정한다.
   *
   * 모델 (D1-03): 이 대화에서 앱이 모델을 보낸 적이 있으면 CLI 는 `resume` 때 그 모델을
   * 복원한다(실측). 그래서 "안 고름"은 **생략이 아니라 기본 모델을 명시**해서 되돌린다.
   * 계정 기본값은 모델 옵션 **없이** 연 대화의 첫 `system/init.model` 만 인정하고, 첫
   * 턴부터 모델을 골랐던 대화의 init 은 선택값이므로 저장하지 않는다. 기본값을 모르면
   * "안 고름"을 그 대화에서는 막는다(`prepare()` 가 전송 전에 던진다).
   *
   * 깊이: 실측 결과 CLI 는 `resume` 때 **직전 깊이를 복원하지 않는다**(이력의 마지막
   * `perTurnEffort` 가 `max` 여도, 플래그 없이 재개한 요청은 모델 기본값 `high` 로 나갔다).
   * 그래서 깊이는 매 턴 고른 값만 보내고, "안 고름"은 지금까지처럼 생략한다 — 되돌릴 것이 없다.
   */
  private queryOptions(sessionId: string | undefined, params: { model?: string; effort?: string }, controller = this.controller) {
    // kordoc MCP(§3.3): spec 이 있을 때만 서버 3키를 얹는다. `mcpServers`·`strictMcpConfig` 는
    // 그대로 펼치고 `disallowedTools` 만 아래에서 **두 목록의 합집합**으로 적는다 — 통째로
    // 펼치면 하위 담당 금지가, 반대로 두면 MCP 쓰기 금지가 사라진다(둘 다 권한 경계다).
    const mcp = this.mcpSpec ? claudeMcpOptions(this.mcpSpec) : null
    return {
      cwd: this.options.root, pathToClaudeCodeExecutable: this.options.binary,
      ...claudeSpawnOptions(this.options.binary),
      // 폴더의 설정을 하나도 읽지 않는다(설계 §4.1). 예전에는 `['project']` 였고, 그 소스가
      // 스킬·CLAUDE.md 발견을 맡았다. v0.6.4 부터 스킬은 **앱 자리**의 플러그인으로 공급하고
      // (`skillHostRoot`), 폴더 쪽은 `.claude/settings.json`·`.mcp.json`·하위 `CLAUDE.md`·
      // 다중 폴더 스킬까지 전부 닫는다. `local` 은 그 전에도 뺐다 — `permissions.allow` 가
      // canUseTool **앞에** 적용돼 카드·폴더 경계를 통째로 끄는 통로였다(REPRO-SEC P2·P6·P15).
      env: { ...this.options.env, PYTHONDONTWRITEBYTECODE: '1' },
      ...claudeIsolationOptions(this.options.guard?.userData),
      ...(mcp ? { mcpServers: mcp.mcpServers } : {}),
      resume: sessionId, abortController: controller, permissionMode: 'default' as const,
      ...(params.model ? { model: params.model } : {}),
      ...(params.effort ? { effort: params.effort as 'low' | 'medium' | 'high' | 'xhigh' | 'max' } : {}),
      // 매 턴 같은 문구 — 세션 경계·스킬 규칙·읽기 통로. kordoc 이 붙었는지에 따라 달라진다.
      systemPrompt: { type: 'preset' as const, preset: 'claude_code' as const, append: systemAppend(!!mcp) },
      // 하위 담당 금지의 **본체**(§3.2 [r11]) — 엔진이 도구를 주지 않는다. 훅·canUseTool 보다
      // 먼저 듣고, 훅이 못 듣는 판(콜백 예외·`disableAllHooks`)에서도 같은 효과다.
      disallowedTools: [...DISALLOWED_SUBAGENT_TOOLS, ...(mcp ? mcp.disallowedTools : [])],
      // 2차 그물 — 이름으로 거르는 훅. 엔진 옵션이 판마다 달라지는 경우를 대비한 겹이다.
      // 매처 없이 걸어 별칭 해석 차이(정본 `Agent` vs 옛 별칭 `Task`)를 여기서 흡수한다.
      // `probe()` 도 같은 옵션을 쓰지만 목록 조회는 턴을 보내지 않으므로 훅은 불리지 않는다.
      hooks: { PreToolUse: [{ hooks: [subagentGuardHook] }] }
    }
  }

  /**
   * 한 턴의 모델·깊이 계획. **한 번만 읽고 그 값으로 끝까지 간다** — 옵션 조립·초기화 대조·
   * 기본값 저장이 모두 이 한 값을 쓴다(웹 검토 U1b 중요 1·5). 예전에는 `prepare()`·`run()`·
   * 초기화 처리에서 각각 다시 읽어서, 그 사이에 칩을 만지면 "보낸 값"과 "판정한 값"이 갈렸다.
   *
   * 순서:
   * 1. 학생이 고른 모델 → 그 모델 + 고른 깊이. **깊이를 안 골랐으면 깊이를 보내지 않는다** —
   *    환경 변수 깊이를 여기 끼워 넣으면 화면("기본값")과 실제 요청이 갈린다(중요 4).
   * 2. 고른 모델이 없고 개발용 핀(`KNUAF_CLAUDE_MODEL`)이 있으면 그 핀. 핀은 학생 선택이
   *    아니라 시험·검증용 기본값 자리다(live 스펙이 이 통로로 비용을 낮춘다).
   * 3. 되돌려야 하는데 계정 기본값을 모르면 `blocked` — 모델 없이 재개하면 CLI 가 마지막
   *    모델을 복원하므로(D1-03) 조용히 이전 모델로 가게 된다. 부르는 쪽이 전송을 막는다.
   * 4. 그 밖에는 아무 키도 넣지 않는다(지금까지와 같은 요청 모양).
   *
   * `sentModel` 은 실제로 CLI 에 넘긴 모델이다. 초기화 응답과 견주고 기본값 저장 여부를
   * 정하는 기준도 이 값이다 — 다시 읽은 선택값이 아니다(중요 5).
   * `marksOverride` 는 "이 대화를 앱이 덮어썼다"를 기록할지다. 계획을 세우는 시점에 기록하지
   * 않고 **전송이 실제로 시작될 때** 기록한다 — 막힌 턴이 흔적을 남기면 안 된다.
   */
  private turnPlan(sessionId: string | undefined): { model?: string; effort?: string; sentModel: string | null; blocked: boolean; marksOverride: boolean } {
    const choice = this.options.modelChoice?.() ?? null
    const envModel = this.options.env.KNUAF_CLAUDE_MODEL || undefined
    const envEffort = CLAUDE_EFFORTS.has(this.options.env.KNUAF_CLAUDE_EFFORT ?? '')
      ? this.options.env.KNUAF_CLAUDE_EFFORT as string
      : undefined

    if (choice?.model) {
      // 학생이 깊이를 "기본값"으로 두었으면 깊이는 비운다(모델 기본값을 쓴다).
      return { model: choice.model, ...(choice.effort ? { effort: choice.effort } : {}), sentModel: choice.model, blocked: false, marksOverride: true }
    }
    if (envModel) return { model: envModel, ...(envEffort ? { effort: envEffort } : {}), sentModel: envModel, blocked: false, marksOverride: false }

    /**
     * 여기부터는 "고른 모델 없음". 언제 되돌려야 하는가:
     * ① 이 연결에서 이 대화를 덮어쓴 적이 있다(같은 앱 실행), 또는
     * ② 앱을 다시 켜서 재개했는데 이 학생은 전에 모델을 고른 적이 있다(설정의 흔적).
     * ②가 없으면 재시작 뒤 "안 고름"이 CLI 의 마지막 모델 복원에 조용히 먹힌다(D1-03).
     * 새 대화는 아직 덮어쓴 적이 없으므로 ①·② 어느 쪽도 아니다 — 모델 키 없이 열어 기본값을
     * 확인하고, 그 확인으로 ②가 풀린다(중요 2).
     */
    const mustRestore = this.overriddenFor === (sessionId ?? '') || (sessionId !== undefined && (this.options.modelChosen?.() ?? false))
    if (!mustRestore) return { ...(envEffort ? { effort: envEffort } : {}), sentModel: null, blocked: false, marksOverride: false }
    if (!this.accountDefault) return { ...(envEffort ? { effort: envEffort } : {}), sentModel: null, blocked: true, marksOverride: false }
    return { model: this.accountDefault, ...(envEffort ? { effort: envEffort } : {}), sentModel: this.accountDefault, blocked: false, marksOverride: false }
  }

  /**
   * 요청한 값(별칭 `opus`·`sonnet`)과 초기화가 알려 준 실제 id(`claude-opus-5`)가 같은
   * 모델인가. 어긋남을 **증명할 수 있을 때만** false 다 — 별칭이 id 로 풀리는 것은 정상이고,
   * 그것을 경고로 띄우면 매 턴 거짓 경고가 난다.
   * 1. `default` 는 "계정 기본값"이라는 뜻이므로 초기화가 준 값이 곧 답이다.
   * 2. 목록을 받아 두었으면 그 줄의 `resolvedModel` 과 견준다(가장 정확하다).
   * 3. 아니면 낱말 포함으로 본다 — `opus` ⊂ `claude-opus-5`, `haiku-9` ⊄ `claude-opus-5`.
   */
  private sameModel(requested: string, actual: string): boolean {
    if (requested === 'default' || requested === actual) return true
    const bare = (v: string) => v.replace(/\[[^\]]*\]$/, '').toLowerCase()
    const resolved = this.resolvedModels.get(requested)
    if (resolved) return bare(resolved) === bare(actual)
    const words = new Set(bare(actual).split(/[^a-z0-9]+/).filter(Boolean))
    return bare(requested).split(/[^a-z0-9]+/).filter(Boolean).every((w) => words.has(w))
  }


  /**
   * 전송 전 확인. 되돌릴 기본값이 필요한데 확인하지 못했으면 **여기서 던진다** — 보낸 글이
   * 대화에 남거나 초안이 사라지기 전에 막는다(Codex `prepare()` 와 같은 원칙, MC1-01).
   * `run()` 도 같은 계획으로 한 번 더 막으므로, 준비와 전송 사이에 칩이 바뀌어도
   * 모델 없이 재개되지 않는다(중요 1).
   */
  async prepare(sessionId: string | undefined): Promise<void> {
    if (this.turnPlan(sessionId).blocked) throw new Error(CLAUDE_MODEL_COPY.unsetNeedsChoice)
  }

  /**
   * 폴더에 이미 있는 '권한을 바꾸는 설정'을 학생에게 한 번 알린다.
   *
   * v0.6.4 부터 도우미는 폴더 설정을 **읽지 않는다**(`settingSources: []`, §4.1). 그래도
   * 알리는 이유는 학생이 그 파일을 보고 "내 설정이 적용됐다"고 오해하지 않게 하기 위해서다.
   * 판정하지 않고 사실만 적는다 — 앱은 남의 파일을 지우지 않는다. 문구는 "무엇이 있는지"와
   * "그것이 무시된다"는 사실 두 가지만 담는다. 도구 이름·키 이름은 학생에게 의미가 없으므로
   * 쓰지 않는다(실제 키는 `what` 문장 안에서 이미 풀어 썼다).
   */
  private noteExistingSettings(events: AgentEvents): void {
    const findings = inspectAgentSettings(this.options.root)
    if (!findings.length) return
    const shown = findings.slice(0, 4).map((f) => `· ${f.file} — ${f.what}`)
    if (findings.length > shown.length) shown.push(`· 그 밖에 ${findings.length - shown.length}건`)
    events.note(`이 앱의 도우미는 폴더의 설정 파일을 읽지 않아요. 아래 파일들은 무시됩니다.\n${shown.join('\n')}\n\n지워도 도우미의 동작은 달라지지 않아요.`)
  }
  /**
   * `auth status` 의 JSON 만이 로그인 여부의 근거다. 실행 실패·시간 초과·깨진 JSON 은
   * "로그인 필요"가 아니라 "확인하지 못했어요"다 — 예전에는 셋 다 조용히 `connected:false`
   * 로 접혀서, CLI 가 잠깐 멈추기만 해도 학생에게 로그인을 다시 시키는 문구가 떴다
   * (IMPL-R1-04). `probe:'failed'` 가 그 구분이고, 폴더별 화면도 같은 필드를 쓴다.
   */
  async status(signal?: AbortSignal): Promise<ConnectionStatus> {
    // auth status는 만료된 자격정보에도 loggedIn:true일 수 있다. 새 로그인 프로세스가
    // 성공 종료하기 전에는 그 옛 응답으로 재인증 성공을 선언하지 않는다.
    if (this.loginProcess) return { installed: true, connected: false, version: null, probe: 'ok', detail: CLAUDE_AUTH_COPY.required }
    let output = ''
    // 윈도우에서 npm 이 깐 claude 는 `.cmd` 다 — Node 가 셸 없이 띄우지 못해 cmd.exe 로 감싼다
    // (맥·리눅스와 `.exe` 는 그대로 — winSpawn 이 빈 옵션을 돌려준다).
    const probe = winSpawn(this.options.binary, ['auth', 'status'])
    try {
      if (signal?.aborted) throw new Error('aborted')
      const pending = promisify(execFile)(probe.command, probe.args, { env: this.options.env, timeout: this.options.statusTimeoutMs ?? 12_000, ...probe.options })
      const abort = () => killTree(pending.child)
      signal?.addEventListener('abort', abort, { once: true })
      try { output = (await pending).stdout } finally { signal?.removeEventListener('abort', abort) }
    } catch (e) { output = (e as { stdout?: string }).stdout ?? '' }
    let r: Record<string, unknown> | null = null
    try { const parsed = JSON.parse(output); if (parsed && typeof parsed === 'object') r = parsed as Record<string, unknown> } catch { /* 실행 실패·시간 초과·깨진 JSON → 확인 실패 */ }
    if (!r) return { installed: true, connected: false, version: null, probe: 'failed', detail: 'Claude 연결 상태를 확인하지 못했어요. 잠시 후 "다시 확인"을 눌러 주세요.' }
    const connected = !this.loginProcess && r.loggedIn === true && r.authMethod === 'claude.ai' && r.apiProvider === 'firstParty'
    return { installed: true, connected, version: null, probe: 'ok', detail: connected ? '' : 'Claude 구독 계정 로그인이 필요해요. 개인용 검증만 지원하며 API로 자동 전환하지 않아요.' }
  }
  async login() {
    if (this.loginProcess) throw new Error('브라우저에서 진행 중인 로그인을 완료해 주세요.')
    // Official CLI owns credential storage and prints an auth URL — surface it in the
    // student's browser instead of letting it die on a pipe nobody reads.
    // 윈도우의 `.cmd` 는 cmd.exe 로 감싼다(status 와 같은 이유 — winSpawn).
    const spec = winSpawn(this.options.binary, ['auth', 'login', '--claudeai'])
    this.loginUnconfirmed = true
    const child = this.loginProcess = spawn(spec.command, spec.args, { env: this.options.env, stdio: ['ignore', 'pipe', 'pipe'], ...spec.options })
    let buf = ''
    let opened = false
    const onData = (d: Buffer) => {
      if (opened) return
      buf += d.toString()
      const m = /https:\/\/\S+/.exec(buf)
      if (m) { opened = true; void this.options.openExternal(m[0].replace(/[)\].,;]+$/, '')) }
    }
    child.stdout?.on('data', onData); child.stderr?.on('data', onData)
    /**
     * 소유권은 자식마다 자기 것이다. 예전에는 종료·오류 콜백이 무조건 `loginProcess` 를
     * 비웠는데, 그러면 `login(A) → reopenLogin(B) → A 종료` 순서에서 **살아 있는 B 의
     * 추적이 지워진다.** 그 뒤 취소·stop 은 B 를 찾지 못해 로그인 프로세스가 그대로 남는다
     * (P2-R1-02). 지금 소유자일 때만 비운다.
     */
    const release = () => { if (this.loginProcess === child) this.loginProcess = undefined }
    child.on('error', release)
    child.on('close', (code) => {
      if (this.loginProcess === child && code === 0) this.loginUnconfirmed = false
      release()
    })
    const timer = setTimeout(() => { release(); killTree(child) }, 180_000)
    timer.unref(); child.once('close', () => clearTimeout(timer))
  }
  /**
   * 취소 = 이 창에서 기다리기를 그만둔다. CLI 가 소유한 로그인 프로세스를 끝낸다.
   *
   * **끝난 뒤에 돌아온다**(검토 RT2-03·RT2-02 덧붙임). `killTree` 가 비동기 taskkill 이 되면서
   * 윈도우에서는 "던지고 바로 반환"이 됐고, 그러면 `reopenLogin()` 의 `await cancelLogin();
   * await login()` 이 **옛 프로세스가 아직 살아 있는 채로** 새 로그인을 시작할 수 있었다.
   * 여기서 자식의 `exit`/`close` 를 상한까지 기다린다 — 이미 죽었으면 즉시 돌아온다.
   * 맥·리눅스는 `child.kill` 이 즉시 신호를 보내므로 대기 시간은 사실상 0 이다.
   */
  async cancelLogin() {
    const child = this.loginProcess
    this.loginProcess = undefined
    // 윈도우에서 `.cmd` 로 감싼 로그인 자식도 트리째 끝낸다 — 손자가 남으면 로그인이 계속 산다.
    if (!child) return
    const gone = Promise.withResolvers<void>()
    const done = (): void => { gone.resolve() }
    if (child.exitCode !== null || child.signalCode !== null) { killTree(child); return }
    child.once('exit', done)
    child.once('close', done)
    child.once('error', done)
    killTree(child)
    const timer = setTimeout(done, LOGIN_STOP_WAIT_MS)
    timer.unref()
    try { await gone.promise } finally { clearTimeout(timer) }
  }
  /**
   * 다시 열기 = 지금 프로세스를 끝내고 처음부터 다시 시작한다. Claude CLI 가 브라우저를
   * 직접 열기 때문에 URL 을 앱이 쥐고 있을 수 없다 — 새 프로세스가 새 주소를 연다.
   */
  async reopenLogin() {
    await this.cancelLogin()
    await this.login()
  }
  async run(text: string, sessionId: string | undefined, events: AgentEvents, _replayHistory?: boolean, images: readonly AgentImage[] = []) {
    if (!(await this.status()).connected) throw new Error('Claude 구독 계정 로그인을 완료해 주세요.')
    // 이 턴에 쓸 값을 **여기서 한 번만** 읽는다. 아래의 옵션 조립·초기화 대조·기본값 저장이
    // 모두 이 계획을 쓴다 — 전송 중에 칩이 바뀌어도 이미 정한 값으로 나간다(중요 1·5).
    const plan = this.turnPlan(sessionId)
    if (plan.blocked) throw new Error(CLAUDE_MODEL_COPY.unsetNeedsChoice)
    /**
     * "이 대화를 앱이 덮어썼다" 표식은 **초기화가 실제로 온 뒤**에 붙인다(R1).
     * 예전에는 전송 직전에 붙여서, 초기화 전에 죽은 턴도 새 대화를 "덮어쓴 대화"로 만들어
     * 버렸다. 그러면 그 뒤 "안 고름"으로 새 대화를 여는 복구 경로가 막힌다 — 실패한 턴은
     * 아무것도 덮어쓰지 않았으므로 표식도 남기지 않는다.
     */
    const markOverride = plan.marksOverride && sessionId !== undefined
    if (markOverride) this.overriddenFor = sessionId
    this.controller = new AbortController()
    // 폴더에 권한을 바꾸는 설정이 이미 있으면 첫 턴에 한 번 말한다.
    // v0.6.4 부터 앱은 그 파일을 읽지 않지만(settingSources: []), 파일이 남아 있는 사실은
    // 학생이 알아야 한다 — 지워도 되는지 판단할 수 있어야 한다. 매 턴 반복하지 않는다 —
    // 알림이 소음이 되면 안 읽는다.
    if (!sessionId && !this.options.trusted?.()) this.noteExistingSettings(events)
    // 첫 프롬프트에 논문 작업 폴더 경계와 스킬 생성 폴더 허용을 명시한다. 이어지는 턴은 학생
    // 글을 그대로 보내되, 슬래시로 시작하면 CLI 가 명령으로 읽지 않게 맨 앞에 한 칸을 붙인다
    // (U5c — `studentTurnText`). 첫 턴의 스킬 이름은 플러그인 이름표가 붙은 고정값이다(§4.1).
    const prompt = sessionId ? studentTurnText(text) : `${SKILL_PROMPT} ${text}\n\n${workFolderInstructions(this.options.root)}`
    // Text-only turns retain their existing SDK path. Only image turns use the single-message stream.
    const imagePrompt = async function* (): AsyncIterable<SDKUserMessage> {
      yield {
        type: 'user', parent_tool_use_id: null, session_id: sessionId ?? '',
        message: { role: 'user', content: [
          { type: 'text', text: `${prompt}\n\n${IMAGE_TURN_GUIDE}` },
          ...images.map(({ mime, bytes }) => ({
            type: 'image' as const, source: { type: 'base64' as const, media_type: mime, data: bytes.toString('base64') }
          }))
        ] }
      }
    }
    const q = this.active = query({ prompt: images.length ? imagePrompt() : prompt, options: {
      // 옵션은 한 곳에서만 조립한다 — 목록 조회(`probe()`)도 같은 함수를 쓴다. 격리(§4.1)·
      // kordoc MCP(§3.3)·모델 핀·시스템 지침·하위 담당 금지(§3.2 [r11])가 전부 그 안에 있다.
      ...this.queryOptions(sessionId, plan),
      // 백그라운드 담당은 계속 금지한다. 구 SDK에서 문자열 입력의 stdin이 첫 result 뒤
      // 닫혀 승인 요청이 유실된 적이 있다. 현재 그림 스트림은 같은 승인·중단 경로를 쓴다.
      canUseTool: async (name, input, options): Promise<PermissionResult> => {
        if (name === 'AskUserQuestion') return { behavior: 'deny', message: 'knuaf-dev 인터뷰 지침에 따라 질문을 채팅 텍스트로 제시하세요.' }
        // kordoc MCP 는 앱의 허용 목록이 먼저다(§3.4) — 폴더 밖·쓰기·모르는 도구는 trust 여부와
        // 무관하게 거절. `autoAllowed`·`trusted()` 뒤에 두면 아래 기본 '묻지 않기' 통로로 새어 나간다.
        const mcp = mcpPolicy(this.options.root, name, input)
        if (mcp) return mcp.behavior === 'allow' ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: mcp.message }
        // 앱 스킬 자리 쓰기는 카드 없이 거절한다(설계 §4.2-1). `trusted()`·`autoAllowed` 보다
        // 앞이라 '묻지 않기'나 '이 폴더는 계속 허용'으로도 열리지 않는다. 학생에게 물을 것도
        // 없다 — 그 자리는 학생의 폴더가 아니라 앱이 매 전송마다 다시 까는 사본이다.
        const host = hostWriteDecision(this.options.root, name, input, this.options.guard?.userData)
        if (host) return host
        // 작업폴더 안에서 하는 일은 학생이 이미 요청한 일이다 — 그 폴더를 직접 골라
        // "여기에 논문을 써 달라"고 한 것이 동의다. Codex 는 sandbox: 'workspace-write'
        // 로 같은 선을 이미 긋고 있고(codex.ts), 앱의 미리보기·저장은 메인 프로세스가 현재
        // 논문 폴더/insideRoot 를 확인하며, 사이드카도 _confine() 으로 같은 선을 긋는다.
        //
        // 매번 묻는 것은 동의를 구하는 게 아니라 읽지도 못할 것을 클릭하게 만드는 일이고,
        // 그러면 정작 폴더 밖을 건드리는 순간에도 습관적으로 허용을 누르게 된다.
        // 앱 스킬 자리 사본 대조는 도구 호출 하나에 **한 번**만 — 두 판정이 같은 값을 쓴다.
        const hostIntact = this.hostIntactCheck()
        if (this.autoAllowed(name, input, hostIntact)) return { behavior: 'allow', updatedInput: input }
        // 앱 자리의 내용 불일치뿐 아니라 자동 실행 위치 밖 호출도 trusted()보다 먼저 묻는다.
        // autoAllow=false만으로는 부족하다 — 지문이 같아도 아래 trusted 통로로 열리면 안 된다.
        const hostReview = hostScriptReview(this.options.root, name, input, this.options.guard?.userData, hostIntact)
        if (hostReview) {
          const id = randomUUID()
          const allowed = await this.askPermission(id, options.signal, events, describeHostMismatch(input, hostReview))
          return allowed
            ? { behavior: 'allow', updatedInput: input }
            : { behavior: 'deny', message: '사용자가 허용하지 않았습니다.' }
        }
        // 여기서 통과하는 두 경우가 있다. (1) 설정의 "도우미가 도구를 쓸 때 물어볼까요?"
        // 가 기본값 '묻지 않기'다 — 그러면 폴더를 가리지 않고 통과한다. (2) 학생이 권한
        // 카드에서 "이 폴더에서는 계속 허용"을 직접 눌렀다.
        //
        // 기본을 묻지 않기로 둔 것은 편의를 위한 결정이고, 무엇을 포기하는지는 설정
        // 화면에 그대로 적혀 있다(도우미는 폴더 밖 PDF·웹 문서도 읽고, 그 안에 섞인
        // 지시를 앱이 걸러 주지 않는다). 물어보기로 되돌리면 위의 autoAllow 가 폴더 안
        // 일을 걸러 주므로, 그때 남는 질문은 폴더 밖·읽을 수 없는 명령뿐이다.
        if (this.options.trusted?.()) return { behavior: 'allow', updatedInput: input }
        const id = randomUUID()
        const allowed = await this.askPermission(id, options.signal, events, describeTool(name, input, this.options.root))
        return allowed ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: '사용자가 허용하지 않았습니다.' }
      }
    } })
    /**
     * **이 턴 안에서** 한도 거절 사건을 받았는가(설계 §1-2). `run()` 지역 변수라 다음 턴이
     * 물려받지 않는다 — 앞 턴의 거절로 다음 턴 실패에 단추를 띄우면 안 된다.
     */
    let rejectedSeen = false
    /**
     * 이 턴이 **실제로 보낸** 값. 한도는 **위 거절 사건만** 근거로 삼는다 — 결과 오류
     * 문구에 "한도"가 들어 있는지로 정하지 않는다(§1-2).
     *
     * 모델을 보내지 않은 턴은 **이 턴의 init 이 알려 준 계정 기본값**이 실제로 쓴 모델이다.
     * 그래서 값을 미리 굳히지 않고 던지는 자리에서 만든다 — 시작할 때 만들면 init 이 오기
     * 전 값(`null`)이 남아 "실패 당시 보낸 모델"이 비고, 반대로 실패 뒤 칩을 다시 읽으면
     * 보내지 않은 값이 된다. 둘 다 아니다: 턴 계획 + **이 턴에 배운** 기본값이다(중요 1·5).
     * 턴 지역 변수라 앞 턴의 기본값이 새지도 않는다.
     */
    let turnModel: string | null = plan.sentModel ?? null
    const entryOf = (): LaneEntry => ({ company: 'claude', model: turnModel, effort: plan.effort ?? null, how: 'main' })
    try {
      const commands = await q.supportedCommands()
      if (!commands.some(c => c.name === SKILL_NAME || c.name.endsWith(`:${SKILL_NAME}`))) throw new Error(`Claude가 ${SKILL_NAME} 스킬을 찾지 못했어요.`)
      events.skill()
      const account = await q.accountInfo()
      if (account.apiKeySource && account.apiKeySource !== 'none') throw new Error('API 인증이 감지되어 중단했어요. 구독 인증을 확인해 주세요.')
      let lost = 0
      // 이 턴이 **실제로 보낸** 모델(plan.sentModel). 다시 읽은 선택값이 아니다 — 그 사이
      // 칩이 바뀌면 보내지 않은 값으로 경고하거나 저장하게 된다(중요 5).
      let verified = false
      for await (const message of q) {
        if (message.type === 'rate_limit_event' && claudeUsageState(message.rate_limit_info) === 'limit') rejectedSeen = true
        if (claudeAuthenticationFailed(message)) throw new ClaudeAuthenticationError()
        if ('session_id' in message && message.session_id) events.session(message.session_id)
        // 계정 기본값은 **모델을 보내지 않은** 대화의 첫 init 에서만 인정한다. 첫 턴부터
        // 모델을 골랐다면 그 init 은 선택값이지 기본값이 아니다(§1 [r3 D1-03]).
        if (!verified && message.type === 'system' && message.subtype === 'init') {
          verified = true
          const actual = typeof message.model === 'string' && message.model ? message.model : null
          /**
           * 계정 기본값은 **모델을 보내지 않은 새 대화**의 init 이다(설계 §1). 조건에
           * `!this.accountDefault` 를 두지 않는다(R2) — 계정/프로젝트 기본값은 바뀔 수 있고,
           * 새 대화의 init 이 곧 그때의 답이다. 처음 본 값만 붙들면 기본값이 바뀐 뒤에도
           * 옛 모델을 계속 명시해 보낸다. 모델을 보낸 턴(핀 포함)은 여전히 제외한다.
           */
          if (!sessionId && !plan.sentModel && actual) { this.accountDefault = actual; turnModel = actual }
          // 새 대화의 표식은 초기화가 왔으므로 이제 붙인다(위 주석) — 다음 턴부터 같은 대화다.
          if (plan.marksOverride && message.session_id) this.overriddenFor = message.session_id
          if (plan.sentModel && actual && !this.sameModel(plan.sentModel, actual)) {
            events.note(CLAUDE_MODEL_COPY.defaultMismatch(plan.sentModel, actual))
          }
        }
        lost += lostToolCalls(message)
        if (message.type === 'assistant') {
          const text = message.message.content.filter(c => c.type === 'text').map(c => c.text).join('\n')
          if (text) events.message(message.uuid, text)
        }
        // 두 갈래의 처리를 함께 둔다: 토큰 기록(v0.6.4)과 한도 판정용 구조 신호(v0.7).
        // 순서는 무관하다 — 기록은 실패한 턴에도 남아야 하고, 던지기 전에 해야 사라지지 않는다.
        if (message.type === 'result') {
          this.recordTokenUsage(message, sessionId)
          if (message.is_error) throw new MainTurnUsageError(rejectedSeen ? 'limit' : 'unknown', entryOf(), 'Claude 작업이 완료되지 않았어요. 연결·사용 한도와 마지막 대화를 확인해 주세요.')
        }
      }
      // 턴이 성공으로 끝나도 그 안에서 조용히 죽은 작업이 있으면 그대로 말한다.
      // 이걸 안 하면 도우미의 마무리 인사만 남고 실패는 아무 데도 안 보인다.
      if (lost > 0) events.note(`도우미가 이번 작업 중에 파일 ${lost}건을 저장하지 못했어요. 앱이 승인 창을 띄우기 전에 통로가 닫혀서, 그 저장은 일어나지 않았어요. 필요하면 다시 요청해 주세요.`)
    } catch (e) {
      if (claudeAuthenticationFailed(e)) throw new ClaudeAuthenticationError()
      // 결과 줄 없이 스트림이 끊겨도, **그 턴 안에서** 거절 사건을 봤다면 한도 실패다(§1-2).
      if (rejectedSeen && !(e instanceof MainTurnUsageError)) {
        throw new MainTurnUsageError('limit', entryOf(), e instanceof Error && e.message
          ? e.message : 'Claude 작업이 완료되지 않았어요. 연결·사용 한도와 마지막 대화를 확인해 주세요.')
      }
      throw e
    } finally {
      q.close(); this.active = undefined
      // 답을 기다리던 요청은 거절로 닫고 지운다. 그냥 지우면 canUseTool 의 promise 가
      // 영영 안 풀려 그 도구 호출이 매달린 채 남는다.
      for (const answer of [...this.approvals.values()]) answer(false)
      this.approvals.clear()
    }
  }
  respond(id: string, allow: boolean) {
    const answer = this.approvals.get(id)
    if (!answer) throw new Error('이미 종료된 권한 요청이에요.')
    answer(allow)
  }
  /** 앱이 띄운 로그인 자식 pid — SDK 가 띄운 엔진은 여기서 소유하지 않는다(검토 RT2-03 범위). */
  ownedPids(): number[] {
    const pid = this.loginProcess?.pid
    return typeof pid === 'number' && pid > 0 ? [pid] : []
  }
  async stop() {
    for (const answer of this.approvals.values()) answer(false)
    this.controller?.abort(); this.active?.close(); if (this.loginProcess) killTree(this.loginProcess)
  }
}

/**
 * 담당(relay) 한 번의 한도 판정 — 설계 §3.5 A.
 *
 * A 는 **관측된 rate limit 사건**만으로 정한다. `utilization`·`resetsAt` 으로
 * "아직 여유 있겠지"를 추론하지 않는다(설계 §3.5 "사용률·리셋으로 추정 금지").
 * 읽을 수 없거나 모르는 값이면 `'unknown'` 이다 — `'allowed'` 를 지어내지 않는다.
 *
 * 근거(동봉 SDK 0.3.275 `sdk.d.ts`): `SDKRateLimitInfo` = `{status: 'allowed'|'allowed_warning'|'rejected',
 * overageStatus?, isUsingOverage?, overageInUse?, utilization?, resetsAt?, …}`.
 * 과금으로 넘어가는 중(`isUsingOverage`/`overageInUse` 참)은 "기본 사용 한도 안"이 아니므로 A 가 아니다.
 */
export function claudeUsageState(info: { status?: unknown; isUsingOverage?: unknown; overageInUse?: unknown } | null | undefined): UsageState {
  if (!info || typeof info !== 'object') return 'unknown'
  if (info.status === 'rejected') return 'limit'
  if (info.status !== 'allowed' && info.status !== 'allowed_warning') return 'unknown'
  if (info.isUsingOverage === true || info.overageInUse === true) return 'limit'
  return 'allowed'
}

/** `"Claude Max"`·`"claude.ai Max"` 처럼 오는 구독 이름을 `lanes.ts` 가 보는 `'max'`/`'pro'` 로 접는다. */
export function claudeSubscriptionTier(value: unknown): 'max' | 'pro' | null {
  if (typeof value !== 'string') return null
  const words = new Set(value.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean))
  return words.has('max') ? 'max' : words.has('pro') ? 'pro' : null
}

/**
 * 이 계정이 누구인가 — `JobRunner` 는 실행 전에 `options.account()`(앱 동의 반영본)와
 * `availability()` 값의 **지문(JSON.stringify)** 이 같은지 본다. 두 값이 같은 함수에서
 * 나오지 않으면 모든 주문이 `rejected` 로 닫힌다. 그래서 계정 값의 생산은 여기 한 곳이고,
 * 배선 C 의 `jobAccount` 도 이 함수를 부른다.
 *
 * `consented` 는 **엔진이 정하지 않는다**(false) — 앱 저장소가 정본이고 `service.ts` 가 덮는다.
 * `usage` 도 여기서 정하지 않는다(`availability()` 가 관측값으로 채운다).
 */
export function claudeExecutionAccount(options: AgentOptions, models: readonly ModelCatalogEntry[] | null,
  detail: { apiKeySource?: string | null; subscriptionType?: string | null; subject?: string } = {}): ExecutionAccount {
  const tier = claudeSubscriptionTier(detail.subscriptionType)
  // 계정 식별자는 요금제·이메일이 아니라 **계정 자체**를 가리켜야 한다 — 동의가 계정 단위로
  // 남기 때문이다(설계 §3.5 규칙 1). 값이 없으면 앱이 아는 경로로 대신한다.
  const subject = detail.subject ?? options.root
  return {
    accountId: createHash('sha256').update(JSON.stringify([options.binary, subject])).digest('hex'),
    connected: true,
    account: {
      company: 'claude',
      ...(typeof detail.apiKeySource === 'string' ? { apiKeySource: detail.apiKeySource } : {}),
      ...(tier ? { subscriptionType: tier } : {}),
      models
    },
    consented: false,
    usage: 'unknown'
  }
}

/** 담당(relay) 세션에 붙이는 앱 지침 — 본대화 지침에 담당 전용 경계를 덧붙인다. */
// 담당은 `strictMcpConfig` 로 MCP 를 붙이지 않으므로 문서 읽기 안내는 옛 문장(`LEGACY_DOC_READ_INSTRUCTION`)이다.
const RELAY_SYSTEM_APPEND = `${SYSTEM_APPEND_HEAD}${LEGACY_DOC_READ_INSTRUCTION}${SYSTEM_APPEND_TAIL} 이 세션은 앱이 연 담당(relay)입니다. 결과는 주문서가 정한 출력 칸에만 쓰고, 그 밖의 파일은 만들지도 고치지도 마세요. 학생에게 직접 묻지 말고, 판단이 필요하면 주문서의 조건 칸에 적으세요.`

/**
 * 이 주문 전용 플러그인 폴더를 만든다 — **앱 전용 자리** 아래 `relay-plugin/<jobId>`.
 *
 * 왜 학생 폴더가 아닌가: 이 조립은 **SDK 격리가 시작되기 전**에 앱 프로세스가 한다. 학생 폴더
 * 안에 만들면 그 폴더에 접근할 수 있는 쪽(학생·다른 앱·링크)이 우리가 검사한 뒤 경로를 바꿔
 * 우리 쓰기를 자기 목적지로 돌릴 수 있다(검토 1~3회차). 앱 전용 자리(`userData`)는 그런
 * 경로가 없으므로, 검사와 쓰기 대상이 갈라지는 문제 자체가 사라진다.
 *
 * SDK 에는 **절대경로**로만 넘어가므로 위치가 학생 폴더일 필요가 없다(실측: `plugins[].path`).
 *
 * 수명: 주문 하나가 끝나면(`removeRelayPlugin`) 지운다. 앱이 중간에 죽어 남으면 다음 시작의
 * `sweepRelayPlugins` 가 치운다.
 */
/** 주문 id 이자 플러그인 폴더 이름의 규칙 — 만들 때·지울 때·정리할 때 같은 규칙을 쓴다. */
const RELAY_JOB_ID = /^[a-zA-Z0-9_-]+$/

export function relayPluginPath(appDir: string, jobId: string): string {
  if (!RELAY_JOB_ID.test(jobId)) throw new Error('Invalid job id')
  return join(appDir, 'relay-plugin', jobId)
}

/**
 * 담당(relay) 플러그인의 `plugin.json` 이름 — CLI 가 이 값으로 스킬을 등록한다.
 *
 * 본대화의 `SKILL_PROMPT`(`/.claude:knuaf-dev`)와 **다른 이름표**다: 본대화는 앱 스킬 자리
 * (`<userData>/skill-host/.claude`)를 플러그인 뿌리로 넘겨 폴더 이름 `.claude` 가 이름표가 되고,
 * 담당은 주문 전용 플러그인 폴더라 매니페스트의 `name` 이 이름표가 된다(실측: 담당 명령 목록에
 * `knuaf:knuaf-dev`). 그래서 두 이름표를 하나로 합치면 한쪽 스킬이 조용히 안 실린다 —
 * 스킬 이름(`SKILL_NAME`)만 공유하고 이름표는 각자 자기 등록 자리에서 만든다.
 */
const RELAY_PLUGIN_NAME = 'knuaf'
/** 담당 세션에서 그 플러그인의 스킬을 부르는 슬래시 명령. 시험도 이 값을 쓴다(글자 복붙 금지). */
export const RELAY_SKILL_PROMPT = `/${RELAY_PLUGIN_NAME}:${SKILL_NAME}`

export function prepareRelayPlugin(appDir: string, jobId: string, skill: string): string {
  const dir = relayPluginPath(appDir, jobId)
  // 기존 폴더에 표식이 없으면 **우리 것이 아니다** — 그 자리는 쓰지 않는다(덮어쓰기·삭제 금지).
  if (existsSync(dir) && !ownsRelayPlugin(dir)) {
    throw new Error('담당 플러그인 자리에 앱이 만들지 않은 폴더가 있어요. 이 주문은 열지 않습니다.')
  }
  mkdirSync(dir, { recursive: true })
  const manifest = join(dir, '.claude-plugin')
  mkdirSync(manifest, { recursive: true })
  writeFileSync(join(manifest, 'plugin.json'), JSON.stringify({ name: RELAY_PLUGIN_NAME, version: '1.0.0', description: `${SKILL_NAME} relay skill` }))
  // 스킬 사본은 앱이 소유한 원본에서 이 주문 전용으로 한 번만 뜬다.
  cpSync(skill, join(dir, 'skills', SKILL_NAME), { recursive: true, force: true })
  // 표식은 **다 만든 뒤에** 쓴다 — 정리가 반쯤 만들어진 폴더를 "우리 것"으로 지우지 않게.
  writeFileSync(join(dir, RELAY_PLUGIN_MARK), JSON.stringify({ version: 1 }) + '\n')
  return dir
}

/** 이 폴더가 앱이 만든 담당 플러그인 폴더인가 — 표식 파일 이름은 `RELAY_PLUGIN_MARK`. */
const RELAY_PLUGIN_MARK = '.knuaf-relay-plugin'

/**
 * 소유 판정. **표식 파일**이 있고, 폴더 자체가 링크가 아니고, 그 표식도 링크가 아닐 때만 참이다.
 * 이름 규칙(`<jobId>`)만으로는 남의 폴더가 우연히 맞을 수 있어 표식을 함께 본다.
 */
function ownsRelayPlugin(dir: string): boolean {
  try {
    if (lstatSync(dir).isSymbolicLink() || !lstatSync(dir).isDirectory()) return false
    const mark = lstatSync(join(dir, RELAY_PLUGIN_MARK))
    return mark.isFile() && !mark.isSymbolicLink()
  } catch { return false }
}

/** 주문이 끝났을 때(성공·실패·중단) 그 주문 전용 폴더를 지운다. 우리 것이 아니면 건드리지 않는다. */
export function removeRelayPlugin(appDir: string, jobId: string): void {
  if (!RELAY_JOB_ID.test(jobId)) return
  const path = relayPluginPath(appDir, jobId)
  // 표식이 없으면 이 폴더는 우리가 만든 것이 아니다 — 지우지 않는다.
  if (!ownsRelayPlugin(path)) return
  try { rmSync(path, { recursive: true, force: true }) } catch { /* 다음 시작 정리가 맡는다 */ }
}

/**
 * 앱 시작 때 지난 실행의 잔여 폴더를 치운다.
 *
 * **앱이 만든 것만** 지운다:
 *  · 기준 폴더(`relay-plugin`)가 링크면 **아무것도 하지 않는다** — 바깥을 우리 저장소로 착각하면
 *    남의 파일을 지울 수 있다(검토 4회차 정적 분석).
 *  · 항목마다 `ownsRelayPlugin` 로 표식을 확인한다. 표식이 없는 폴더·파일은 남긴다.
 *  · 항목이 링크면 따라가지 않고 링크 자체만 지운다 — 그것도 표식이 없으면 그대로 둔다.
 */
export function sweepRelayPlugins(appDir: string): void {
  const base = join(appDir, 'relay-plugin')
  let names: string[]
  try {
    const stat = lstatSync(base)
    if (stat.isSymbolicLink() || !stat.isDirectory()) return
    names = readdirSync(base)
  } catch { return }
  for (const name of names) {
    // 표식 **과** 이름 규칙이 둘 다 맞아야 우리 것이다 — 이름을 바꾼 폴더(예: `job-a.backup`)는
    // 사람이 손댄 것이라 남긴다(검토 5회차).
    if (!RELAY_JOB_ID.test(name)) continue
    const path = join(base, name)
    if (!ownsRelayPlugin(path)) continue
    try { rmSync(path, { recursive: true, force: true }) } catch { /* 하나 못 지워도 나머지는 지운다 */ }
  }
}

/**
 * 담당 연결 — 본대화와 **완전히 다른 옵션 객체**를 쓴다(발주 §④-a).
 *
 * 격리(설계 §3.3 ①②③):
 *  · `settingSources: []` — 학생·프로젝트 설정 파일을 읽지 않는다(SDK "isolation mode").
 *  · `hooks.PreToolUse` + `canUseTool` — 둘 다 `request.isolation` 의 **같은 판정**을 옮긴다.
 *    훅 `allow` 는 `canUseTool` 을 건너뛰므로, 한쪽만 두면 관문이 갈라진다.
 *  · `sandbox` — 셸을 OS 샌드박스에 가두고, 샌드박스가 안 되면 실패하게 한다.
 *  · `disallowedTools` — 하위 담당 도구는 엔진이 주지 않는다(§3.2 [r11]).
 *
 * 스킬: `settingSources: []` 는 `.claude/skills` 발견도 끊는다. 그래서 앱이 그 주문 전용
 * 플러그인 폴더를 만들고(`<root>/.knuaf-gui/relay-plugin/<jobId>`), `plugins` 로 넘긴다.
 * 그래야 도구 목록에 `knuaf-dev` 가 뜨고 `Skill` 도구 없이 슬래시 명령으로 펼쳐진다.
 */
export class ClaudeRelayConnection implements JobConnection {
  readonly relayProtocol = 1 as const
  /**
   * ㉠(형님 확정) — Claude 는 턴 **밖에서** A 를 관측할 통로가 없다(실측 3건). 그래서
   * `availability()` 는 `usage:'unknown'` 을 돌려주고, 러너는 이 선언이 있을 때만 그 unknown 을
   * 통과시켜 첫 턴을 연다. 그 턴에서 첫 `rate_limit_event` 가 `limit` 면 **그 자리에서**
   * `JobFailure('limit')` 로 닫고 결과를 넘기지 않는다(아래 `runJob`). 필드 이름은 a-gate 갈래
   * `jobs/types.ts` 의 `gateInTurn` 과 같다. */
  readonly gateInTurn = true
  private active?: Query
  private controller?: AbortController
  /** 이미 실행 중인 주문 — 같은 연결에 두 주문이 겹치면 관문·중지가 뒤엉킨다. */
  private running = false
  constructor(private options: AgentOptions, private request: RelayRequest, private appDir: string) {}

  status(): Promise<ConnectionStatus> { return new ClaudeConnection(this.options).status() }
  /** 담당 연결은 로그인 창을 열지 않는다 — 본대화 연결의 몫이다. */
  login(): Promise<void> { return Promise.reject(new Error('담당 연결은 로그인을 열지 않아요.')) }
  /** 러너가 무조건 부른다 — 던지면 주문 정리가 흐트러진다. 담당에는 승인 카드가 없다. */
  respond(): void {}
  run(): Promise<void> { return Promise.reject(new Error('담당 연결은 runJob 으로만 움직여요.')) }

  /**
   * 주문 시작 전 계정 상태. 설계 §3.5 는 A 를 **관측된 사건**으로만 정하게 했는데,
   * Claude 는 턴 밖에서 그 사건을 읽을 통로가 없다(실측 3건: 빈 입력 턴 0 이벤트,
   * `usage_EXPERIMENTAL…` 은 `rate_limits: null`). 그래서 여기서는 `'unknown'` 을 **정직하게**
   * 돌려주고, A 판정은 `runJob` 안에서 첫 `rate_limit_event` 로 한다. `'allowed'` 를
   * 지어내면 한도를 넘은 계정에 주문을 열어 주게 된다.
   */
  async availability(): Promise<ExecutionAccount> {
    const controller = new AbortController()
    this.controller = controller
    const status = await new ClaudeConnection(this.options).status(controller.signal)
    if (controller.signal.aborted) throw new Error('담당이 중단됐어요.')
    if (!status.connected) { this.controller = undefined; return { ...claudeExecutionAccount(this.options, null), connected: false, usage: 'auth' } }
    const q = this.active = query({ prompt: (async function* () {})(), options: this.queryOptions(controller) })
    try {
      // 초기화 응답 한 번으로 명령·모델·계정을 함께 받는다. `supportedModels()` 는 별도 왕복이다.
      const init = await q.initializationResult()
      const models = (Array.isArray(init?.models) ? init.models : [])
        .map(toChatModelInfo)
        .filter((m): m is ChatModelInfo => m !== null)
        .map((m): ModelCatalogEntry => ({ model: m.model, name: m.name, efforts: m.efforts }))
      const account = init?.account
      const known = claudeExecutionAccount(this.options, models, {
        apiKeySource: account?.apiKeySource,
        subscriptionType: account?.subscriptionType,
        subject: account?.email ?? account?.organization
      })
      // API 키 경로는 구독이 아니다 — 러너가 `auth` 로 닫도록 그 값을 그대로 알린다.
      const keyed = Boolean(account?.apiKeySource) && account?.apiKeySource !== 'none'
      const provider = account?.apiProvider
      return { ...known, connected: !keyed && (!provider || provider === 'firstParty'), usage: keyed ? 'auth' : 'unknown' }
    } catch (error) {
      if (controller.signal.aborted) throw error
      // 초기화를 못 받았다 = 지금 쓸 수 있는지 모른다. 모름을 `allowed` 로 바꾸지 않는다.
      return { ...claudeExecutionAccount(this.options, null), usage: 'unknown' }
    } finally { q.close(); if (this.active === q) this.active = undefined; if (this.controller === controller) this.controller = undefined }
  }

  /** 주문 한 건. 순서와 관문은 `runJob` 주석 참조. */
  async runJob(text: string, events: JobEvents): Promise<void> {
    if (this.running) throw new Error('이 담당 연결은 이미 한 주문을 실행 중이에요.')
    this.running = true
    // 앞 단계(상태 확인·플러그인 조립·query 생성)에서 던져도 잠금과 핸들이 남지 않게 한다.
    let q: Query | undefined
    // 한도가 턴 중간에 깨졌는가 — `events.availability` 는 `connection.stop()` 을 부르므로
    // 우리도 같은 사실을 알고 `JobFailure('limit')` 로 정확히 닫는다(설계 §3.5 규칙 3).
    let verdict: 'limit' | null = null
    try {
      const status = await this.status()
      if (!status.connected) throw new JobFailure('auth', status.detail || 'Claude 구독 계정 로그인이 필요해요.')
      this.controller = new AbortController()
      const plugin = this.pluginDir()
      q = this.active = query({ prompt: this.relayPrompt(text), options: this.queryOptions(this.controller, plugin) })
      const commands = await q.supportedCommands()
      if (!Array.isArray(commands) || !commands.some(c => c.name === SKILL_NAME || c.name.endsWith(`:${SKILL_NAME}`))) {
        throw new Error(`담당 세션에서 ${SKILL_NAME} 스킬을 찾지 못했어요.`)
      }
      events.skill()
      const account = await q.accountInfo()
      if (account?.apiKeySource && account.apiKeySource !== 'none') throw new JobFailure('auth', 'API 인증이 감지되어 담당을 열지 않았어요.')
      if (account?.apiProvider && account.apiProvider !== 'firstParty') throw new JobFailure('auth', '구독 인증이 아닌 경로라 담당을 열지 않았어요.')
      let announced = false
      for await (const message of q) {
        if (claudeAuthenticationFailed(message)) throw new JobFailure('auth', CLAUDE_AUTH_COPY.required)
        // 순서 고정: 러너는 세션 id 가 없으면 토큰 기록을 버린다(jobs.ts `tokens`).
        if ('session_id' in message && message.session_id) events.session(message.session_id)
        if (message.type === 'system' && message.subtype === 'init') {
          // 실제 모델은 별칭이 아니라 CLI 가 푼 id 다 — 러너가 요청값과 대조해 기록한다.
          announced = true
          events.actualModel(typeof message.model === 'string' ? message.model : this.request.model, this.request.effort)
        }
        if (message.type === 'rate_limit_event') {
          const state = claudeUsageState(message.rate_limit_info)
          events.availability(state)
          if (state === 'limit') { verdict = 'limit'; q.close(); break }
        }
        if (message.type === 'result') {
          if (message.is_error) throw new JobFailure(classifyRelayResult(message), relayResultDetail(message))
          if (message.usage) {
            // 요청 순번 1 / 알림 순번 1 — 주문 한 건은 단일 턴(단일 프롬프트)이다.
            events.tokens(claudeTokens(message.usage, 1, 1))
          }
        }
      }
      if (verdict) throw new JobFailure(verdict, '담당이 기본 사용 한도를 넘어 멈췄어요.')
      if (!announced) throw new Error('담당 세션이 초기화를 알려 주지 않았어요.')
    } finally {
      q?.close(); this.active = undefined; this.running = false
      // 성공·실패·한도·중단 어느 쪽으로 끝나도 이 주문의 플러그인 사본은 남기지 않는다.
      removeRelayPlugin(this.appDir, this.request.jobId)
    }
  }

  async stop(): Promise<void> {
    this.controller?.abort(); this.active?.close(); this.active = undefined
    // 주문이 시작되기 전에 멈춰도 그 주문의 사본이 남지 않게 한다.
    removeRelayPlugin(this.appDir, this.request.jobId)
  }

  /**
   * 주문 글 맨 앞의 스킬 명령을 **담당 플러그인 이름표**로 붙인다.
   *
   * 러너(`jobs.ts`)는 엔진 중립 글(`담당 모드: <주문서>`)만 보내고 슬래시를 넣지 않는다 — 엔진마다
   * 스킬을 붙이는 자리가 다르기 때문이다(Codex 는 `turn/start.input` 의 skill 항목). 그래서
   * 여기서 맨 앞에 슬래시를 **더한다**: 플러그인 스킬은 `<플러그인>:<스킬>` 로만 불리고
   * (실측 `knuaf:knuaf-dev`), 맨 앞이 아니면 CLI 가 이 줄을 슬래시 명령이 아니라 평범한 글로 읽어
   * 스킬이 안 실린다.
   */
  private relayPrompt(text: string): string {
    return `${RELAY_SKILL_PROMPT} ${text}`
  }

  /** 이 주문 전용 플러그인 폴더 — 학생 폴더가 아니라 앱 전용 자리다. */
  private pluginDir(): string {
    return prepareRelayPlugin(this.appDir, this.request.jobId, this.request.skill)
  }

  /**
   * 조립된 옵션을 그대로 보여준다 — 시험 이음매.
   * "SDK 에 넘어간 `plugins` 경로가 앱 전용 자리인가"를 실제 옵션으로 확인하기 위한 것이다.
   */
  debugQueryOptions(): Record<string, unknown> {
    // 경로만 계산한다 — 이 이음매가 파일을 만들면 시험이 검증하려는 대상이 흐려진다.
    return this.queryOptions(new AbortController(), relayPluginPath(this.appDir, this.request.jobId))
  }

  /**
   * 담당 전용 옵션. 본대화 `queryOptions()` 와 **별개로** 조립한다 — 한쪽을 고치면 다른 쪽의
   * 관문이 조용히 약해지는 일을 막는다(발주 §④-a).
   */
  private queryOptions(controller: AbortController, plugin?: string) {
    const isolation = this.request.isolation
    return {
      cwd: this.request.cwd,
      pathToClaudeCodeExecutable: this.options.binary,
      ...claudeSpawnOptions(this.options.binary),
      env: this.options.env,
      // ① 설정 출처 없음 — 학생·프로젝트 settings.json 과 CLAUDE.md 를 읽지 않는다.
      settingSources: [...isolation.settingSources] as ('user' | 'project' | 'local')[],
      // 설정 파일을 안 읽는 것만으로는 부족하다. `strictMcpConfig` 가 없으면 CLI 가 학생 계정·환경에
      // 연동된 MCP 서버를 담당 세션에 끌어올 수 있다 — 담당은 본대화보다 느슨하면 안 된다(덧붙임 1).
      // 담당이 쓰는 도구는 관문(`relayIsolation.preToolUse`)의 허용 목록뿐이라 MCP 도구는 어차피
      // 거절되므로 이 제한과 부딪치는 정당한 MCP 는 없다.
      strictMcpConfig: true,
      abortController: controller,
      permissionMode: 'default' as const,
      // ③ 셸은 OS 샌드박스에 가두고, 샌드박스를 못 걸면 세션을 열지 않는다.
      sandbox: isolation.sandbox,
      model: this.request.model,
      ...(this.request.effort ? { effort: this.request.effort as 'low' | 'medium' | 'high' | 'xhigh' | 'max' } : {}),
      systemPrompt: { type: 'preset' as const, preset: 'claude_code' as const, append: RELAY_SYSTEM_APPEND },
      // 하위 담당 금지(§3.2 [r11]) + 셸을 못 가두는 플랫폼에서는 셸 도구 자체를 뺀다(§3.3).
      disallowedTools: [...DISALLOWED_SUBAGENT_TOOLS, ...(isolation.shellEnabled ? [] : ['Bash'])],
      ...(plugin ? { plugins: [{ type: 'local' as const, path: plugin, skipMcpDiscovery: true }] } : {}),
      hooks: { PreToolUse: [{ hooks: [this.relayHook.bind(this)] }] },
      canUseTool: this.relayPermission.bind(this)
    }
  }

  /**
   * PreToolUse 훅 — 관문의 1차 겹.
   *
   * **절대 던지지 않는다.** 훅 콜백이 예외를 던지면 CLI 는 그 도구 호출을 통과시킨다(fail-open,
   * 실측). 판정에서 무엇이 터지든 거절로 접는다.
   */
  private async relayHook(input: unknown): Promise<SyncHookJSONOutput> {
    try {
      const hook = input as { hook_event_name?: unknown; tool_name?: unknown; tool_input?: unknown }
      if (hook?.hook_event_name !== 'PreToolUse') return { continue: true }
      const decision = this.request.isolation.preToolUse(String(hook.tool_name), (hook.tool_input ?? {}) as Record<string, unknown>)
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: decision.permissionDecision,
          ...(decision.permissionDecisionReason ? { permissionDecisionReason: decision.permissionDecisionReason } : {})
        }
      }
    } catch {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse', permissionDecision: 'deny',
          permissionDecisionReason: '담당 도구 판정이 실패해 이 호출을 거절했어요.'
        }
      }
    }
  }

  /**
   * `canUseTool` — 관문의 2차 겹. 훅이 `allow` 를 내면 이 콜백은 불리지 않으므로(실측),
   * 두 겹이 **같은 함수**(`request.isolation`)를 봐야 판정이 갈라지지 않는다.
   * `appApproved = true` 는 "앱이 승인한 셸"이라는 뜻이다 — 이 연결에는 묻는 학생이 없다.
   */
  private async relayPermission(name: string, input: Record<string, unknown>): Promise<PermissionResult> {
    const decision = this.request.isolation.canUseTool(name, input, true)
    return decision.permissionDecision === 'allow'
      ? { behavior: 'allow', updatedInput: input }
      : { behavior: 'deny', message: decision.permissionDecisionReason ?? '담당은 승인된 출력 칸만 사용할 수 있어요.' }
  }
}

/** 담당 턴이 실패로 끝났을 때 그 까닭을 분류한다. 문구 추측이 아니라 원인을 나눈다. */
/**
 * 결과 오류의 종류 — **구조 신호**로만 가른다(§1-2). 한도는 이 함수가 아니라 그 턴의
 * `rate_limit_event{status:'rejected'}`(`runJob` 의 `verdict`)가 정한다. 오류 글에 '한도'가
 * 들어 있는지로 판정하면 정상 답변이 인용한 낱말에도 걸린다([C4 3번]).
 * 인증은 SDK 오류 필드 문구만 본다 — `claudeAuthenticationFailed` 와 같은 규칙이다.
 */
function classifyRelayResult(message: { errors?: unknown[]; result?: unknown }): 'auth' | 'unknown' {
  return Array.isArray(message.errors) && message.errors.some(e => typeof e === 'string' && AUTH_FAILURE.test(e))
    ? 'auth' : 'unknown'
}

function relayResultDetail(message: { errors?: unknown[]; result?: unknown }): string {
  const parts = Array.isArray(message.errors) ? message.errors.filter((e): e is string => typeof e === 'string') : []
  if (typeof message.result === 'string' && message.result) parts.push(message.result)
  return parts.join(' / ').slice(0, 500)
}
