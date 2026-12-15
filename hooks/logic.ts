import type { AvatarEntry, AvatarMode, AvatarView, PanelData, PingStat, ProviderModelOption, ProviderStat } from '../types'

// What the hook takes from the config file: where the router listens and which node runs it. Providers, aliases and the
// failover chain come from the router's /__health only, so the plugin never second-guesses how the router reads a config.
// outdated: the file is from an older version, which this version's router does not read (no "format": 2, or the older
// file name); the hook then starts and replaces no router, so a router that still reads it keeps working until migrate
// statusBar: also draw the relay state in Claude Code's plugin status line ("statusBar": true); off by default, since
// the per-session status file (statusFields) lets a statusline tool show it instead
// avatars: the pictures of the avatar pane, by persona (parseAvatars); the router ignores the key
// avatarPane: open the avatar pane in every window ("avatarPane": true); off by default, so pictures in the config show
// nothing until it is turned on (/provider avatar on)
// fallback: accountFallback (parseFallback): the mode, and for "switch" the account and its config dir
export interface LocalCfg {
  port: number
  nodePath: string
  outdated: boolean
  statusBar: boolean
  avatars: Record<string, AvatarEntry>
  avatarPane: boolean
  fallback: Fallback
}

export type FallbackMode = 'off' | 'switch'
export interface Fallback {
  mode: FallbackMode // an unknown value counts as "off", as the router counts it
  account: string // accountFallback.account, trimmed and lower case; '' when unset
  accountDir: string // accounts.<account>.configDir as written ('' when unset); a leading ~ is expanded by the caller
  accounts: Record<string, string> // every account in accounts with a configDir, by its name (trimmed, lower case, a plain name only)
  // claudeUrl is Anthropic itself: the only case in which an account window may use the relay (as the router's accountView says)
  claudeIsAnthropic: boolean
}
const MODES: readonly string[] = ['off', 'switch']
// An account name that is an ordinary own key ("__proto__" and "../x" are not); router/logic.js SAFE_NAME, which this
// module cannot load (no Node here)
export const SAFE_NAME = /^[a-z0-9][a-z0-9_.-]*$/

// accounts.<name> is found as providers.<name> is: own keys only, trimmed and in any case
export function parseFallback(raw: Record<string, unknown>): Fallback {
  const af: Record<string, unknown> = isObj(raw.accountFallback) ? raw.accountFallback : {}
  const mode = (typeof af.mode === 'string' && MODES.includes(af.mode) ? af.mode : 'off') as FallbackMode
  const account = typeof af.account === 'string' ? af.account.trim().toLowerCase() : ''
  const accounts: Record<string, unknown> = isObj(raw.accounts) ? raw.accounts : {}
  const key = account ? Object.keys(accounts).find((k) => k.trim().toLowerCase() === account) : undefined
  const entry = key === undefined ? null : accounts[key]
  const accountDir = isObj(entry) && typeof entry.configDir === 'string' ? entry.configDir.trim() : ''
  const all: Record<string, string> = {}
  for (const [k, v] of Object.entries(accounts)) {
    const name = k.trim().toLowerCase()
    if (SAFE_NAME.test(name) && isObj(v) && typeof v.configDir === 'string' && v.configDir.trim()) all[name] = v.configDir.trim()
  }
  // ponytail: no URL parsing here (this module runs where no Node is); a spelling the router would accept (a :443 port)
  // counts as not Anthropic, which only gives the plainer resume command
  const claudeUrl = typeof raw.claudeUrl === 'string' && /^https?:\/\//i.test(raw.claudeUrl) ? raw.claudeUrl : 'https://api.anthropic.com'
  return { mode, account, accountDir, accounts: all, claudeIsAnthropic: /^https:\/\/api\.anthropic\.com\/?$/i.test(claudeUrl) }
}

// A leading ~ is the home directory, as configDir() finds it (USERPROFILE, then HOME)
export const expandHome = (p: string, home: string): string => (p === '~' || p.startsWith('~/') ? `${home.replace(/\\/g, '/')}${p.slice(1)}` : p)
const isAbsolute = (p: string) => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)

// The relay's config dir: MODEL_RELAY_CONFIG_DIR when it is absolute and resolves (resolved: that check's answer),
// else this window's own config dir. A window of a second account sets it to main's dir, so the plugin reads main's
// config and uses main's router; status files stay in the window's own dir, where a statusline looks.
export function relayConfigDir(given: string | undefined, resolved: boolean, own: string): string {
  return given && isAbsolute(given) && resolved ? given.replace(/\\/g, '/') : own
}

// POST /__account: this sid is a window of that account (or, with null, is not). The HTTP status comes last on its own
// line (accountAnswer reads it), so a refusal is told from a change. since: when this window first saw the sid
// registered (ms), so a router that restarted can keep the /provider pins made after it
export function accountArgv(cfg: LocalCfg, sid: string, account: string | null, isWin = true, since?: number): string[] {
  return [curlBin(isWin), '-s', '-m', '3', '-w', '\n%{http_code}', '-X', 'POST', '-H', 'content-type: application/json', '-d', JSON.stringify({ sid, account, ...(since ? { since } : {}) }), `${routerUrl(cfg)}/__account`]
}

// What the router said to /__account: 'changed', 'refused' with its reason (the router's fixed text), or 'failed' (no
// answer at all)
export function accountAnswer(exitCode: number | null, stdout: string): { result: 'changed' } | { result: 'refused'; why: string } | { result: 'failed' } {
  if (exitCode !== 0) return { result: 'failed' }
  const cut = stdout.lastIndexOf('\n')
  const status = Number(stdout.slice(cut + 1).trim())
  if (status >= 200 && status < 300) return { result: 'changed' }
  if (!status) return { result: 'failed' }
  let why = ''
  try {
    why = String(JSON.parse(stdout.slice(0, cut)).error.message || '').replace(/^model-relay router: /, '')
  } catch {}
  return { result: 'refused', why: why || `HTTP ${status}` }
}

// What the router said to /__session: 'changed', 'refused' with its reason (a 4xx carries the router's fixed text), or 'failed'
export function sessionAnswer(exitCode: number | null, stdout: string): ReturnType<typeof accountAnswer> {
  return exitCode === 0 && stdout.includes('"ok":true') ? { result: 'changed' } : accountAnswer(exitCode, stdout)
}

// The JSON body of an answer that sessionArgv asked to end with its HTTP status on a line of its own
export function answerBody(stdout: string): string {
  const cut = stdout.lastIndexOf('\n')
  return cut < 0 ? stdout : stdout.slice(0, cut)
}

export function sessionRefusedText(why: string, lang: 'zh' | 'en' = 'zh'): string {
  return lang === 'en' ? `The relay refused: ${why}. Nothing changed.` : `轉發站拒絕了：${why}。沒有改變。`
}

export function accountRefusedText(account: string, why: string, lang: 'zh' | 'en' = 'zh'): string {
  return lang === 'en'
    ? `The relay did not take this window as ${account}'s: ${why}. Its Claude requests take your account's path until that is fixed.`
    : `轉發站沒有把這個視窗登記為 ${account} 的視窗（轉發站回報：${why}）。修好之前，它的 Claude 請求走你帳號的路徑。`
}

export const CONFIG_NAME = 'model-relay.json'
// legacy:begin the file name of 0.6.0 and earlier, read for its port and node only
export const OLD_CONFIG_NAME = 'custom-agent.json'
// legacy:end

export function parseLocal(raw: unknown, oldName = false): LocalCfg | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const port = typeof r.port === 'number' && Number.isInteger(r.port) && r.port > 1024 && r.port < 65536 ? r.port : 8950
  const nodePath = typeof r.nodePath === 'string' && r.nodePath.length > 0 ? r.nodePath : 'node'
  return { port, nodePath, outdated: oldName || r.format !== 2, statusBar: r.statusBar === true, avatars: parseAvatars(r.avatars), avatarPane: r.avatarPane === true, fallback: parseFallback(r) }
}

// The agent fields a provider's "agent" object in the config may set, with the shape each must have; `name` and `model`
// are not among them: the type is named after the provider and runs on its model. Claude Code validates the rest.
const isStr = (v: unknown) => typeof v === 'string' && v.trim().length > 0
const isStrList = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string')
const AGENT_FIELDS: Record<string, (v: unknown) => boolean> = {
  description: isStr,
  prompt: isStr,
  tools: isStrList,
  disallowedTools: isStrList,
  skills: isStrList,
  effort: (v) => isStr(v) || (typeof v === 'number' && Number.isInteger(v) && v > 0),
  permissionMode: isStr,
  maxTurns: (v) => typeof v === 'number' && Number.isInteger(v) && v > 0,
  autoCompactWindow: (v) => typeof v === 'number' && Number.isInteger(v) && v > 0,
  initialPrompt: isStr,
  memory: (v) => v === 'user' || v === 'project' || v === 'local',
  isolation: (v) => v === 'worktree' || v === 'remote',
  background: (v) => v === true,
  omitClaudeMd: (v) => v === true,
  mcpServers: (v) => Array.isArray(v) && v.every((x) => typeof x === 'string' || (typeof x === 'object' && x !== null && !Array.isArray(x))),
  hooks: (v) => typeof v === 'object' && v !== null && !Array.isArray(v),
}

export type AgentOptions = Record<string, unknown>

// Each provider's "agent" object from the config, by name, keeping only the fields above in the right shape
export function providerAgentOptions(raw: unknown): Record<string, AgentOptions> {
  const out: Record<string, AgentOptions> = {}
  const providers = (raw as { providers?: unknown } | null)?.providers
  if (typeof providers !== 'object' || providers === null || Array.isArray(providers)) return out
  for (const [name, p] of Object.entries(providers as Record<string, unknown>)) {
    const agent = (p as { agent?: unknown } | null)?.agent
    if (typeof agent !== 'object' || agent === null || Array.isArray(agent)) continue
    const kept: AgentOptions = {}
    for (const [k, v] of Object.entries(agent as Record<string, unknown>)) {
      if (has(AGENT_FIELDS, k) && AGENT_FIELDS[k]!(v)) kept[k] = v
    }
    if (Object.keys(kept).length) out[name] = kept
  }
  return out
}

export function outdatedText(lang: 'zh' | 'en' = 'zh'): string {
  return lang === 'en'
    ? 'Config from an older version, not read by this one: run /provider setup upgrade my model-relay config'
    : '設定檔是舊版格式，這一版不讀它：執行 /provider setup 升級我的 model-relay 設定'
}

// A name typed by a person is looked up as an own key only: "constructor" is not a provider
export const has = (o: Record<string, unknown>, k: string) => Object.hasOwn(o, k)

const cells = (ch: string) => ((ch.codePointAt(0) ?? 0) >= 0x1100 ? 2 : 1)

// Cuts text to a terminal width in cells (CJK counts two), ending in … when it had to cut
export function fit(s: string, width: number): string {
  const text = s.replace(/\s+/g, ' ').trim()
  let used = 0
  let out = ''
  for (const ch of text) {
    const w = cells(ch)
    if (used + w > width - 1) return `${out}…`
    used += w
    out += ch
  }
  return out
}

// ---- local router ----

export function curlBin(isWin = true): string {
  return isWin ? 'C:/Windows/System32/curl.exe' : 'curl'
}

export const routerUrl = (cfg: LocalCfg) => `http://127.0.0.1:${cfg.port}`

const healthUrl = (cfg: LocalCfg, sid: string) => `${routerUrl(cfg)}/__health?sid=${encodeURIComponent(sid)}`

export function healthArgv(cfg: LocalCfg, sid: string, isWin = true): string[] {
  return [curlBin(isWin), '-s', '-m', '2', healthUrl(cfg, sid)]
}

export function healthWaitArgv(cfg: LocalCfg, sid: string, isWin = true): string[] {
  return [curlBin(isWin), '-s', '-m', '2', '--retry', '6', '--retry-connrefused', '--retry-delay', '1', healthUrl(cfg, sid)]
}

// The HTTP status comes last on its own line (sessionAnswer reads it), so a refusal is told from no answer at all
export function sessionArgv(
  cfg: LocalCfg,
  sid: string,
  on: string,
  isWin = true,
  opts?: { model?: string; effort?: string },
): string[] {
  const payload: Record<string, string> = { sid, on }
  if (opts?.model !== undefined) payload.model = opts.model
  if (opts?.effort !== undefined) payload.effort = opts.effort
  return [curlBin(isWin), '-s', '-m', '3', '-w', '\n%{http_code}', '-X', 'POST', '-H', 'content-type: application/json', '-d', JSON.stringify(payload), `${routerUrl(cfg)}/__session`]
}

// The router tests each provider for up to 15 s, after waiting up to 10 s for a local one it starts itself
export const PING_LIMIT_S = 30

export function pingArgv(cfg: LocalCfg, provider = '', isWin = true): string[] {
  return [curlBin(isWin), '-s', '-m', String(PING_LIMIT_S), '-X', 'POST', '-H', 'content-type: application/json', '-d', JSON.stringify({ provider }), `${routerUrl(cfg)}/__ping`]
}

export function probeArgv(cfg: LocalCfg, isWin = true): string[] {
  return [curlBin(isWin), '-s', '-m', '3', '-X', 'POST', `${routerUrl(cfg)}/__probe`]
}

const pluginBase = (pluginRoot: string) => pluginRoot.replace(/[\\/]\.claude-plugin[\\/]?$/, '').replace(/\\/g, '/')

export const routerScript = (pluginRoot: string) => `${pluginBase(pluginRoot)}/router/router.js`

export const setupScript = (pluginRoot: string) => `${pluginBase(pluginRoot)}/tools/setup.mjs`

export type Toggle = 'failover' | 'retry' | 'proxy'

// The panel and `/provider` subcommands change settings through the same CLI a person would use
export function toggleArgv(cfg: LocalCfg, script: string, which: Toggle, on: boolean): string[] {
  if (which === 'proxy') return [cfg.nodePath, script, 'proxy', on ? 'enable' : 'disable', '--go']
  return [cfg.nodePath, script, 'set', which === 'failover' ? 'failover.enabled' : 'retry.enabled', on ? 'on' : 'off']
}

// The turn /provider setup hands to the model: where the CLI is, what the person asked for, and the rules that keep keys and settings safe.
export function setupBrief(script: string, nodePath: string, goal: string, hasCfg: boolean, lang: 'zh' | 'en'): string {
  const cli = `"${nodePath}" "${script}"`
  return [
    lang === 'en'
      ? 'Help me set up the model-relay plugin for Claude Code. Reply in English.'
      : '請幫我設定 Claude Code 的 model-relay 外掛，用繁體中文（台灣）回覆。',
    goal ? `What I want: ${goal}` : 'What I want: a working setup with one provider; ask me which provider if it is not clear.',
    '',
    `The setup CLI is ${cli} (run it by this absolute path; it is not in the current folder). Run it with no arguments for usage, and "presets" for the built-in providers.`,
    hasCfg
      ? `A config already exists. Start with ${cli} doctor --json and ${cli} providers to see the current state; a finding's "fix" is the arguments to run this CLI with, and "needsConsent" means ask me first.`
      : `There is no config yet. Start with ${cli} presets, then create it with "init --fix" and "add <name> --preset <preset> --model <model id> --token env:<VAR>" (or --url for any other Anthropic-compatible address). Ask me which model I want; there is no default.`,
    '',
    'Rules:',
    '- Never ask me to paste an API key into this chat, and never print one. Use "env:VAR_NAME" tokens; tell me which variable to set, how to make it permanent on my OS, and that Claude Code must be restarted to see it.',
    `- For a second Claude account, use the account commands, which print the next step: "account-add <name>" makes the account's folder (the person then logs in there once); "set accountFallback.mode <off|switch>" and "set accountFallback.account <name>" choose whether and where /provider switch moves a window; "launcher" prints the command that starts windows. Ask me before you change accountFallback.mode.`,
    '- Commands that accept --go (migrate, remove, proxy): run without --go first, show me the result, and add --go only after I agree.',
    '- Tell me before anything changes ~/.claude/settings.json (init --fix, doctor --fix, alias, proxy) and wait for my yes.',
    `- If doctor lists the "outdated" finding, my config is from an older version: follow ${script.replace(/tools\/setup\.mjs$/, 'UPGRADING.md')} step by step.`,
    `- Finish with ${cli} doctor --ping and tell me in plain words what works, what does not, and what I still have to do.`,
  ].join('\n')
}

export function setupCliArgv(cfg: LocalCfg, script: string, cliArgs: string[]): string[] {
  return [cfg.nodePath, script, ...cliArgs]
}

// What /provider init|doctor|presets|restart runs. init is setting up, so it wires settings.json; doctor only looks until the person types --fix
export function setupCommandArgs(first: string, arg: string): string[] {
  const typed = arg.split(/\s+/)
  if (first === 'init') return ['init', '--fix']
  if (first === 'doctor') return ['doctor', ...['--fix', '--ping'].filter((flag) => typed.includes(flag))]
  return [first]
}

// Detaches the router process on both Windows and POSIX platforms.
export function startArgv(cfg: LocalCfg, script: string, configDir: string, isWin = true): string[] {
  if (isWin) {
    const q = (s: string) => `'${s.replace(/'/g, "''")}'`
    return [
      'powershell.exe',
      '-NoProfile',
      '-Command',
      `Start-Process -WindowStyle Hidden -FilePath ${q(cfg.nodePath)} -ArgumentList @(${q(`"${script}"`)}, ${q(`"${configDir}"`)})`,
    ]
  }
  const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
  return ['sh', '-c', `nohup ${shQuote(cfg.nodePath)} ${shQuote(script)} ${shQuote(configDir)} >/dev/null 2>&1 &`]
}

export interface Health {
  session: string // 'claude' or a configured provider key
  failoverSince: number
  nextClaudeTry: number
  sessionsOnCustom?: number
  providers: Record<string, string> // provider name -> model id; empty when none is usable
  providerModels?: Record<string, ProviderModelOption[]>
  sessionModel?: string
  sessionEffort?: string
  statusWriter?: string
  aliases: Record<string, string>
  failoverProvider?: string // absent when failover has nobody to hand over to
  failoverChain: string[]
  configDirs?: string[] // the directory this router serves, as it resolves it and as it was given; absent on older routers
  version?: string // the plugin version the router's code came from; absent on 0.6.0 and earlier
  inflight?: number // model and passthrough requests being answered right now; absent on 0.6.0 and earlier
  tunnels?: number
  stats?: Record<string, ProviderStat> // the last real request per provider
  ping?: Record<string, PingStat> // the last test per provider; absent on older routers
  seenModels?: Record<string, number> // when each model id last reached the router; absent on older routers
  unresolved: { provider: string; env: string }[] // providers skipped because their env:VAR is unset for the router
  account?: string // this sid is registered as a window of that second account (mode switch)
  accountLimited?: boolean // that account is at its usage limit
  // What the router is doing right now; absent when it predates the switches
  switches?: { failover: boolean; retry: boolean; proxy: boolean; proxyReady: boolean }
  claudeLimitedAt?: number // when the router last saw Claude's usage-limit 429, whatever failover did with it; 0 or absent: not since it started
  cooldownMs?: number // failover.cooldownMs as the router reads it; absent on older routers
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export function parseHealth(stdout: string): Health | null {
  try {
    const j = JSON.parse(stdout) as Record<string, unknown>
    if (!isObj(j) || j.ok !== true) return null
    const num = (v: unknown) => (typeof v === 'number' ? v : 0)
    const str = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : '')
    const lowerMap = (v: unknown, lowerValues: boolean) => {
      const out: Record<string, string> = {}
      if (isObj(v)) for (const [k, x] of Object.entries(v)) if (str(x)) out[k.toLowerCase()] = lowerValues ? str(x).toLowerCase() : str(x)
      return out
    }
    const stats: Record<string, ProviderStat> = {}
    if (isObj(j.stats)) {
      for (const [k, v] of Object.entries(j.stats)) if (isObj(v)) stats[k.toLowerCase()] = { status: num(v.status), ms: num(v.ms), at: num(v.at) }
    }
    let ping: Record<string, PingStat> | undefined
    if (isObj(j.ping)) {
      ping = {}
      for (const [k, v] of Object.entries(j.ping)) {
        if (isObj(v) && str(v.verdict)) ping[k.toLowerCase()] = { verdict: str(v.verdict), status: num(v.status), firstByteMs: num(v.firstByteMs), at: num(v.at), detail: str(v.detail) }
      }
    }
    let seenModels: Record<string, number> | undefined
    if (isObj(j.seenModels)) {
      seenModels = {}
      for (const [k, v] of Object.entries(j.seenModels)) if (typeof v === 'number') seenModels[k.toLowerCase()] = v
    }
    let providerModels: Record<string, ProviderModelOption[]> | undefined
    if (isObj(j.providerModels)) {
      const pmEntries: [string, ProviderModelOption[]][] = []
      for (const [k, v] of Object.entries(j.providerModels)) {
        const key = k.toLowerCase()
        if (!Array.isArray(v) || key === '__proto__' || key === 'constructor' || key === 'prototype') continue
        const entries: ProviderModelOption[] = []
        for (const item of v) {
          if (!isObj(item)) continue
          const m = str(item.model)
          if (!m) continue
          const effs = Array.isArray(item.efforts) ? item.efforts.map(str).filter(Boolean).map((e) => e.toLowerCase()) : []
          entries.push({ model: m, efforts: effs })
        }
        if (entries.length) pmEntries.push([key, entries])
      }
      providerModels = Object.fromEntries(pmEntries)
    }
    const sessionModel = str(j.sessionModel)
    const sessionEffort = str(j.sessionEffort).toLowerCase()
    const statusWriter = str(j.statusWriter).toLowerCase()
    const failoverProvider = str(j.failoverProvider).toLowerCase()
    const failoverChain = Array.isArray(j.failoverChain) ? j.failoverChain.map(str).filter(Boolean).map((n) => n.toLowerCase()) : []
    const configDirs = [j.configDir, j.configDirArg].map(str).filter(Boolean)
    const conf = isObj(j.config) ? j.config : null
    const px = isObj(j.proxy) ? j.proxy : null
    const switches = conf && typeof conf.failoverEnabled === 'boolean' && typeof conf.retryEnabled === 'boolean' && typeof conf.proxyEnabled === 'boolean'
      ? { failover: conf.failoverEnabled, retry: conf.retryEnabled, proxy: conf.proxyEnabled, proxyReady: px?.certificate === true }
      : undefined
    const unresolved = Array.isArray(j.unresolved)
      ? j.unresolved.filter(isObj).map((u) => ({ provider: str(u.provider), env: str(u.env) })).filter((u) => u.provider)
      : []
    return {
      session: str(j.session).toLowerCase() || 'claude',
      failoverSince: num(j.failoverSince),
      nextClaudeTry: num(j.nextClaudeTry),
      sessionsOnCustom: num(j.sessionsOnCustom),
      providers: lowerMap(j.providers, false),
      ...(providerModels ? { providerModels } : {}),
      ...(sessionModel ? { sessionModel } : {}),
      ...(sessionEffort ? { sessionEffort } : {}),
      ...(statusWriter ? { statusWriter } : {}),
      aliases: lowerMap(j.aliases, true),
      ...(failoverProvider ? { failoverProvider } : {}),
      failoverChain,
      ...(configDirs.length > 0 ? { configDirs } : {}),
      ...(str(j.version) ? { version: str(j.version) } : {}),
      ...(typeof j.inflight === 'number' ? { inflight: j.inflight } : {}),
      ...(typeof j.tunnels === 'number' ? { tunnels: j.tunnels } : {}),
      stats,
      ...(ping ? { ping } : {}),
      ...(seenModels ? { seenModels } : {}),
      unresolved,
      ...(str(j.account) ? { account: str(j.account).toLowerCase() } : {}),
      ...(j.accountLimited === true ? { accountLimited: true } : {}),
      ...(switches ? { switches } : {}),
      ...(num(j.claudeLimitedAt) > 0 ? { claudeLimitedAt: num(j.claudeLimitedAt) } : {}),
      ...(conf && num(conf.cooldownMs) > 0 ? { cooldownMs: num(conf.cooldownMs) } : {}),
    }
  } catch {
    return null
  }
}

// One line per thing the person should act on: an older config, a provider the router skips
export function healthHints(h: Health | null, lang: 'zh' | 'en', outdated = false): string[] {
  const en = lang === 'en'
  const out = outdated ? [outdatedText(lang)] : []
  for (const u of h ? h.unresolved : []) {
    out.push(en
      ? `${u.provider} is skipped: ${u.env ? `the relay was started without ${u.env}` : 'its token "env:" names no variable'}`
      : `${u.provider} 被略過：${u.env ? `轉發站啟動時沒有 ${u.env}` : '它的 token「env:」沒寫變數名稱'}`)
  }
  return out
}

export function buildPanelData(h: Health | null, port: number, direct: boolean, lang: 'zh' | 'en', now: number, outdated = false, account: string | null = null): PanelData {
  const mainFailover = account ? null : h
  return {
    online: Boolean(h),
    direct,
    port,
    session: h?.session ?? 'claude',
    ...(h?.sessionModel ? { sessionModel: h.sessionModel } : {}),
    ...(h?.sessionEffort ? { sessionEffort: h.sessionEffort } : {}),
    failoverProvider: mainFailover?.failoverProvider ?? null,
    failoverSince: mainFailover?.failoverSince ?? 0,
    nextClaudeTry: mainFailover?.nextClaudeTry ?? 0,
    sessionsOnCustom: h?.sessionsOnCustom ?? 0,
    providers: h?.providers ?? {},
    ...(h?.providerModels ? { providerModels: h.providerModels } : {}),
    aliases: h?.aliases ?? {},
    account,
    limited: Boolean(account && h?.accountLimited),
    // main's failover chain does not apply to an account window
    failoverChain: account ? [] : h?.failoverChain ?? [],
    switches: h?.switches ?? null,
    stats: h?.stats ?? {},
    ping: h?.ping ?? {},
    hints: healthHints(h, lang, outdated),
    lang,
    now,
  }
}

// The directory of a router that answers on our port but serves a different config dir; null when it is ours.
// A router that reports no directory is an older relay and still counts as ours.
export function foreignConfigDir(h: Health | null, myDir: string, isWin = true): string | null {
  if (!h || !h.configDirs || h.configDirs.length === 0) return null
  const key = (d: string) => {
    const s = d.replace(/\\/g, '/').replace(/\/+$/, '')
    return isWin ? s.toLowerCase() : s
  }
  return h.configDirs.some((d) => key(d) === key(myDir)) ? null : h.configDirs[0]!
}

// -1, 0 or 1 for dotted numeric versions; a missing part counts as 0
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0)
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d !== 0) return d < 0 ? -1 : 1
  }
  return 0
}

// The router runs older code than this plugin: one from 0.6.0 or earlier (no configDir) or a lower version. A newer router is
// left alone, so two sessions on different plugin versions never take turns restarting it.
export function routerIsStale(h: Health | null, pluginVersion: string): boolean {
  if (!h) return false
  if (!h.configDirs || h.configDirs.length === 0) return true
  if (!h.version || !pluginVersion) return false
  return compareVersions(h.version, pluginVersion) < 0
}

export function staleStatusText(lang: 'zh' | 'en' = 'zh'): string {
  return lang === 'en'
    ? 'The relay runs older code; run /provider restart when no reply is in progress'
    : '轉發站還在跑舊版程式；沒有回覆進行中時執行 /provider restart 更新'
}

export function foreignStatusText(dir: string, lang: 'zh' | 'en' = 'zh'): string {
  return lang === 'en'
    ? `Port is held by another relay (config dir ${dir}): connected directly to Claude`
    : `連接埠被另一個轉發站（設定目錄 ${dir}）佔用：主線暫時直連 Claude`
}

// The router was started and did not answer: say where its own log explains why, once per outage
export function startFailedText(configDir: string, lang: 'zh' | 'en' = 'zh'): string {
  return lang === 'en'
    ? `The relay did not start, so this session talks to Claude directly; the reason is in ${configDir}/model-relay.log (or run /provider doctor)`
    : `轉發站沒有啟動，這個對話暫時直連 Claude；原因記在 ${configDir}/model-relay.log（或執行 /provider doctor）`
}

function pinnedShownAs(h: Health, name: string): string | undefined {
  if (!has(h.providers, name)) return undefined
  const model = h.sessionModel || h.providers[name]!
  return h.sessionEffort ? `${model} · ${h.sessionEffort}` : model
}

// Claude under an account's name, as every text and the panel write it
export const claudeAs = (name: string, lang: 'zh' | 'en'): string => (lang === 'en' ? `Claude (${name})` : `Claude（${name}）`)

// account: this window is that second account's, as its config dir and the router agree: it shows Claude under that
// account, or its own /provider pin, and never main's failover
export function statusText(h: Health | null, direct: boolean, lang: 'zh' | 'en' = 'zh', account: string | null = null): string {
  if (h && account) {
    const own = h.session !== 'claude' ? pinnedShownAs(h, h.session) : undefined
    if (own) return lang === 'en' ? `Main: ${own} (pinned for this window)` : `主線：${own}（這個視窗固定用它）`
    return lang === 'en' ? `Main: Claude (${account})` : `主線：Claude（${account}）`
  }
  if (!h) {
    if (lang === 'en') return direct ? 'Relay offline: connected directly to Claude' : 'Relay offline, restarting…'
    return direct ? '轉發站離線：主線暫時直連 Claude，model-relay 子代理無法使用' : '轉發站離線，正在重啟…'
  }
  const pinned = h.session !== 'claude' ? pinnedShownAs(h, h.session) : undefined
  if (pinned) return lang === 'en' ? `Main: ${pinned} (pinned for this window)` : `主線：${pinned}（這個視窗固定用它）`
  if (h.failoverSince) {
    const to = h.failoverProvider ? h.providers[h.failoverProvider] ?? h.failoverProvider : ''
    if (to) return lang === 'en' ? `Claude limit reached: routing to ${to}` : `Claude 額度用完：下一個請求起改用 ${to}`
    return lang === 'en' ? 'Claude limit reached' : 'Claude 額度用完'
  }
  return lang === 'en' ? 'Main: Claude' : '主線：Claude'
}

export type StatusFields = [string, string] | [string, string, string]

// The relay state of this session for statusline tools (coralline's relay segment), written to
// <config dir>/model-relay-status/<session id> as one line "kind<TAB>label[<TAB>effort]":
//   claude   <tab> claude     this session goes to Claude through the relay
//   pinned   <tab> <model>    pinned to a provider (/provider, or a failover that pinned it)
//   failover <tab> <model>    Claude's limit is reached; the next request goes to that model
//   claude   <tab> claude/<a> a second account's window (mode switch)
//   limit    <tab> claude     Claude's limit is reached and the failover chain has nobody to hand over to
//   offline  <tab> offline    no router of ours answers for this window
//   direct   <tab> claude     no router of ours answers, so this window talks to Claude directly
// foreign: the port answers for another config dir's router, which this window never counts as its own
export function statusFields(h: Health | null, direct: boolean, foreign = false, account: string | null = null): StatusFields {
  if (foreign || !h) return direct ? ['direct', 'claude'] : ['offline', 'offline']
  if (h.session !== 'claude' && has(h.providers, h.session)) {
    const label = h.sessionModel || h.providers[h.session]!
    return h.sessionEffort ? ['pinned', label, h.sessionEffort] : ['pinned', label]
  }
  if (account) return ['claude', `claude/${account}`]
  if (h.failoverSince) {
    const to = h.failoverProvider ? h.providers[h.failoverProvider] ?? h.failoverProvider : ''
    return to ? ['failover', to] : ['limit', 'claude']
  }
  return ['claude', 'claude']
}

// The status file's path and line; null for a session id that is not a safe plain file name. Tabs and line breaks in a
// model id would split the line, so they become spaces.
export function statusFile(configDir: string, sid: string, fields: StatusFields): { path: string; line: string } | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sid) || /\.(limits|tmp)$/i.test(sid)) return null
  const clean = (s: string) => s.replace(/[\t\r\n]+/g, ' ')
  const extra = fields[2] ? clean(fields[2]).trim() : ''
  const line = extra ? `${clean(fields[0])}\t${clean(fields[1])}\t${extra}\n` : `${clean(fields[0])}\t${clean(fields[1])}\n`
  return { path: `${configDir}/model-relay-status/${sid}`, line }
}

export function resolveModelOption(query: string, models: ProviderModelOption[] | undefined): string | null {
  if (!models || models.length === 0) return null
  const q = query.trim().toLowerCase()
  if (!q) return null
  const wire = (m: string) => m.replace(/\[[^\]]*\]$/, '').toLowerCase()
  const exact = models.find((e) => e.model.toLowerCase() === q)
  if (exact) return exact.model
  const wireMatches = models.filter((e) => wire(e.model) === q)
  if (wireMatches.length === 1) return wireMatches[0]!.model
  if (wireMatches.length > 1) return null
  const noPrefix = models.filter((e) => {
    const w = wire(e.model)
    const dash = w.indexOf('-')
    return dash >= 0 && w.slice(dash + 1) === q
  })
  if (noPrefix.length === 1) return noPrefix[0]!.model
  if (noPrefix.length > 1) return null
  const sub = models.filter((e) => wire(e.model).includes(q) || e.model.toLowerCase().includes(q))
  return sub.length === 1 ? sub[0]!.model : null
}

function matchesModelOption(query: string, models: ProviderModelOption[] | undefined): boolean {
  return resolveModelOption(query, models) !== null
}

// Parses optional [model] [effort] arguments after `/provider <name>`.
export function parseProviderArgs(
  parts: string[],
  providerModels: ProviderModelOption[] | undefined,
): { model?: string; effort?: string } {
  if (parts.length === 0) return {}
  if (parts.length >= 2) return { model: parts[0]!, effort: parts[1]! }
  const a = parts[0]!.trim().toLowerCase()
  const allowedEfforts = new Set((providerModels ?? []).flatMap((m) => m.efforts.map((e) => e.toLowerCase())))
  if (a === 'auto' || (allowedEfforts.has(a) && !matchesModelOption(a, providerModels))) {
    return { effort: a }
  }
  return { model: parts[0]! }
}

// ---- avatar pane ----

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

// The head square of an avatar entry, [centre x, centre y, side] in whole source pixels; null for anything else
function parseHead(v: unknown): [number, number, number] | null {
  if (!Array.isArray(v) || v.length !== 3 || !v.every(isNum)) return null
  const [x, y, side] = v.map(Math.round) as [number, number, number]
  return x >= 0 && y >= 0 && side > 0 ? [x, y, side] : null
}

// The config's "avatars": a persona name (claude or a provider, lower case like the router's) to an image path, or to
// { image, head }. An entry without a usable image is dropped; a head that is not three numbers is dropped alone, so the
// picture still shows.
export function parseAvatars(raw: unknown): Record<string, AvatarEntry> {
  if (!isObj(raw)) return {}
  const entries: [string, AvatarEntry][] = []
  for (const [key, v] of Object.entries(raw)) {
    const name = key.trim().toLowerCase()
    const image = typeof v === 'string' ? v : isObj(v) ? v.image : undefined
    if (!name || typeof image !== 'string' || !image.trim()) continue
    entries.push([name, { image: image.trim(), head: isObj(v) ? parseHead(v.head) : null }])
  }
  return Object.fromEntries(entries)
}

// The persona of this window for the avatar pane, by statusFields' rules: the pinned provider, else the one a Claude
// limit handed the window to, else Claude (also with no router answering for it)
export function avatarName(h: Health | null, foreign = false): string {
  if (foreign || !h) return 'claude'
  if (h.session !== 'claude' && has(h.providers, h.session)) return h.session
  if (h.failoverSince && h.failoverProvider) return h.failoverProvider
  return 'claude'
}

export function avatarLabel(name: string, providers: Record<string, string>): string {
  if (name === 'claude') return 'Claude'
  return has(providers, name) ? `${name} · ${providers[name]}` : name
}

// What the avatar pane is asked to show: the persona and the pane body the picture goes in (null until the pane has drawn
// once). The pane shows the head square, or the whole picture for a persona with none.
export type AvatarBody = { placement: 'dock' | 'inline'; columns: number; rows: number }
export type AvatarAim = { name: string; label: string; body: AvatarBody | null }
export type AvatarWant = Omit<AvatarView, 'cells' | 'error'>

export const AVATAR_START: AvatarAim = { name: 'claude', label: 'Claude', body: null }
export const AVATAR_EMPTY: AvatarView = { name: '', label: '', entry: null, mode: 'full', cols: 0, rows: 0, cells: null, error: null }

// The picture's box in cells: as wide as the pane's body and as tall as it leaves after the label row under the picture.
// The picture is fitted inside it at its true shape, a cell being
// taken as 10 x 20 pixels. Inline above the prompt it stays short, to leave the transcript its room. 0 x 0 when nothing fits.
export const AVATAR_MAX_COLS = 160
export const AVATAR_MAX_ROWS = 100
export const AVATAR_INLINE_ROWS = 12

export const AVATAR_LABEL_ROWS = 1

export function avatarSize(placement: 'dock' | 'inline', bodyColumns: number, bodyRows: number, labelRows: number): { cols: number; rows: number } {
  const cols = Math.min(Math.floor(bodyColumns), AVATAR_MAX_COLS)
  const rows = Math.min(Math.floor(bodyRows) - labelRows, placement === 'inline' ? AVATAR_INLINE_ROWS : AVATAR_MAX_ROWS)
  return cols >= 1 && rows >= 1 ? { cols, rows } : { cols: 0, rows: 0 }
}

export function avatarWanted(aim: AvatarAim, entries: Record<string, AvatarEntry>): AvatarWant {
  const entry = has(entries, aim.name) ? entries[aim.name]! : null
  const { body } = aim
  const size = body ? avatarSize(body.placement, body.columns, body.rows, AVATAR_LABEL_ROWS) : { cols: 0, rows: 0 }
  return { name: aim.name, label: aim.label, entry, mode: entry?.head ? 'head' : 'full', ...size }
}

// A view is current when it was made from exactly what is wanted now, config entry included
export const avatarMade = (v: AvatarView, w: AvatarWant): boolean =>
  JSON.stringify([v.name, v.label, v.entry, v.mode, v.cols, v.rows]) === JSON.stringify([w.name, w.label, w.entry, w.mode, w.cols, w.rows])

// Config paths are relative to the config directory unless they start from a root
export function avatarSource(configDir: string, image: string): string {
  const path = image.replace(/\\/g, '/')
  return /^([A-Za-z]:)?\//.test(path) ? path : `${configDir}/${path}`
}

// One scratch file per window, so two windows converting at once never share an output
export const avatarScratch = (configDir: string, sid: string): string => `${configDir}/model-relay-avatars/.cache/${sid.replace(/[^A-Za-z0-9_-]/g, '_') || 'window'}.rgba`

const SAMPLES = 8 // samples across and down one cell: what its glyph and colors are judged on

// How far the head crop may narrow from its square to take a tall box's shape (or flatten, for a wide one): further
// would cut the hair beside the face
export const AVATAR_MIN_SIDE = 0.75

// The head crop in the box's shape, [width, height, centre x, centre y] in source pixels: narrowed (or flattened) toward
// the box's shape no further than AVATAR_MIN_SIDE of the square, then grown along the other side to the box's shape, so
// the face fills the box with no bands and is larger than the square alone would draw it
export function avatarCrop(head: [number, number, number], cols: number, rows: number): [number, number, number, number] {
  const [x, y, side] = head
  const aspect = (cols * 10) / (rows * 20)
  if (aspect < 1) {
    const w = Math.round(side * Math.max(aspect, AVATAR_MIN_SIDE))
    return [w, Math.round(w / aspect), x, y]
  }
  const h = Math.round(side * Math.max(1 / aspect, AVATAR_MIN_SIDE))
  return [Math.round(h * aspect), h, x, y]
}

// The video filter that makes the box's samples: the head crop first when asked for (held inside the picture, its quoted
// expressions keeping their commas from the filter chain), then the image fitted inside the box at its true shape with
// transparent padding (a cell is taken to be 10 x 20 screen pixels), then scaled to the 8 x 8 samples each cell is judged
// on, sharpened a little and given a little more color
export function avatarFilter(mode: AvatarMode, head: [number, number, number] | null, cols: number, rows: number): string {
  const [w, h] = [cols * 10, rows * 20]
  let crop = ''
  if (mode === 'head' && head) {
    const [cw, ch, cx, cy] = avatarCrop(head, cols, rows)
    crop = `crop=w='min(${cw},iw)':h='min(${ch},ih)':x='max(0,min(${cx}-ow/2,iw-ow))':y='max(0,min(${cy}-oh/2,ih-oh))',`
  }
  return `${crop}scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=area,format=rgba,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=0x00000000,scale=${cols * SAMPLES}:${rows * SAMPLES}:flags=area,unsharp=3:3:0.6,eq=saturation=1.12:contrast=1.04`
}

// The bytes of the raw RGBA frame the filter makes
export const avatarBytes = (cols: number, rows: number): number => cols * SAMPLES * rows * SAMPLES * 4

// ffmpeg writes one raw RGBA frame of cols*8 x rows*8 samples to `out`
export function avatarArgv(input: string, out: string, mode: AvatarMode, head: [number, number, number] | null, cols: number, rows: number): string[] {
  return ['ffmpeg', '-v', 'error', '-y', '-i', input, '-vf', avatarFilter(mode, head, cols, rows), '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', out]
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

// Standard padded base64, written out because the engine's environment and plain Node do not share a built-in for it
export function bytesToBase64(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0)
    out += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]! + (i + 1 < bytes.length ? B64[(n >> 6) & 63]! : '=') + (i + 2 < bytes.length ? B64[n & 63]! : '=')
  }
  return out
}

export function base64ToBytes(text: string): Uint8Array {
  const clean = text.replace(/[^A-Za-z0-9+/]/g, '')
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4))
  let acc = 0
  let bits = 0
  let at = 0
  for (const ch of clean) {
    acc = (acc << 6) | B64.indexOf(ch)
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out[at++] = (acc >> bits) & 255
      acc &= (1 << bits) - 1
    }
  }
  return out
}

const CELL_DEFAULT = 0x01000000

// A cell's 8 x 8 samples are summed as rows, columns and quarters (ROW + y, COL + x, QUARTER + q, left to right and top to
// bottom): every glyph paints a union of these as its foreground, so what it paints and what it leaves come from a few sums
// rather than from the 64 samples again
const [ROW, COL, QUARTER] = [0, SAMPLES, 2 * SAMPLES]
const GROUPS = 2 * SAMPLES + 4
// Per group: samples, opaque samples (alpha 128 and up), the sums of r, g, b over the opaque ones, the sums of their squares
const [N, SOLID, SUM, SQ, STAT] = [0, 1, 2, 5, 8]

const range = (from: number, to: number): number[] => Array.from({ length: to - from }, (_, i) => from + i)

// A glyph a cell may be drawn with, and the groups it paints as its foreground. `flip` is the glyph that paints the rest
// instead, for a cell whose see-through part has to be the background: the terminal's default foreground is its text color,
// so a glyph never carries it. A shape with no such glyph is left out for such a cell.
type Shape = { cp: number; flip: number | null; parts: number[] }

// Block shapes only: the full block, lower and left eighths, the quadrants. No triangles and no shades: both read as grain.
const SHAPES: Shape[] = [
  { cp: 0x2588, flip: 0x20, parts: range(ROW, ROW + SAMPLES) },
  ...[1, 2, 3, 4, 5, 6, 7].map((k) => ({ cp: 0x2580 + k, flip: k === 4 ? 0x2580 : k === 7 ? 0x2594 : null, parts: range(ROW + SAMPLES - k, ROW + SAMPLES) })),
  ...[1, 2, 3, 4, 5, 6, 7].map((k) => ({ cp: 0x2590 - k, flip: k === 4 ? 0x2590 : k === 7 ? 0x2595 : null, parts: range(COL, COL + k) })),
  { cp: 0x2598, flip: 0x259f, parts: [QUARTER] },
  { cp: 0x259d, flip: 0x2599, parts: [QUARTER + 1] },
  { cp: 0x2596, flip: 0x259c, parts: [QUARTER + 2] },
  { cp: 0x2597, flip: 0x259b, parts: [QUARTER + 3] },
  { cp: 0x259a, flip: 0x259e, parts: [QUARTER, QUARTER + 3] },
  { cp: 0x259e, flip: 0x259a, parts: [QUARTER + 1, QUARTER + 2] },
]

// A Raster paints 1024 distinct color pairs exactly and the rest as their nearest, so the palette is the largest of these
// whose cells use at most that many (31 colors and the default make 32 x 32, which never goes over)
const PALETTE_SIZES = [192, 160, 128, 96, 72, 56, 44, 31]
const MAX_PAIRS = 1024
// A box with more cells than this starts the search at 160 colors, to bound the work
const BIG_BOX_CELLS = 2200
const WEIGHTS = [0.3, 0.59, 0.11]
// A sample that is painted over, or left without a color, counts as this much error (half of 255 squared)
const HALF_ERR = 65025 * 0.5
// A shape has to beat the best so far by this much: a flat cell fits every shape equally, up to rounding, and stays the
// full block (one color pair) instead of one of the others at random
const TIE_ERR = 1e-3

// Median cut over the opaque samples (every fourth pixel): the palette after each of `sizes` splits, as flat r, g, b
// lists. The splits run once, since a smaller palette is the same cut stopped earlier.
function medianCut(rgba: Uint8Array, sizes: number[]): Map<number, number[]> {
  const rgb: number[] = []
  for (let i = 0; i < rgba.length; i += 16) if ((rgba[i + 3] ?? 0) >= 128) rgb.push(rgba[i]!, rgba[i + 1]!, rgba[i + 2]!)
  type Box = { items: number[]; span: number; channel: number }
  const measure = (items: number[]): Box => {
    let span = -1
    let channel = 0
    if (items.length >= 2) {
      for (let c = 0; c < 3; c++) {
        let [lo, hi] = [255, 0]
        for (const i of items) {
          const v = rgb[i * 3 + c]!
          if (v < lo) lo = v
          if (v > hi) hi = v
        }
        if (hi - lo > span) [span, channel] = [hi - lo, c]
      }
    }
    return { items, span, channel }
  }
  const mean = (boxes: Box[]): number[] =>
    boxes.filter((b) => b.items.length).flatMap((b) => [0, 1, 2].map((c) => b.items.reduce((s, i) => s + rgb[i * 3 + c]!, 0) / b.items.length))
  const out = new Map<number, number[]>()
  const boxes = [measure(Array.from({ length: rgb.length / 3 }, (_, i) => i))]
  for (const n of [...sizes].sort((a, b) => a - b)) {
    while (boxes.length < n) {
      let pick = -1
      boxes.forEach((b, i) => {
        if (b.span >= 0 && (pick < 0 || b.span > boxes[pick]!.span)) pick = i
      })
      if (pick < 0) break
      const { items, channel } = boxes[pick]!
      const sorted = [...items].sort((p, q) => rgb[p * 3 + channel]! - rgb[q * 3 + channel]!)
      boxes.splice(pick, 1, measure(sorted.slice(0, sorted.length >> 1)), measure(sorted.slice(sorted.length >> 1)))
    }
    out.set(n, mean(boxes))
  }
  return out
}

type Snap = (r: number, g: number, b: number) => number[]

// The cells as u32 triplets [code point, foreground, background], and how many distinct color pairs they use
type Painted = { words: Uint32Array; pairs: number }

// What one side of a glyph costs, from the sums of its samples: the error it leaves, and the color to paint it in
// `colors[at]`. A side mostly see-through is the terminal's default color; the rest take the palette's color nearest their
// mean. Without a `snap` the color is the mean itself, and the error the least any color leaves: a floor under the real one.
function judge(v: Float64Array, snap: Snap | null, colors: number[], at: number): number {
  const total = v[N]!
  const solid = v[SOLID]!
  if (solid * 2 < total || total === 0) {
    colors[at] = CELL_DEFAULT
    return solid * HALF_ERR
  }
  let r = v[SUM]! / solid
  let g = v[SUM + 1]! / solid
  let b = v[SUM + 2]! / solid
  if (snap) {
    const near = snap(r, g, b)
    r = near[0]!
    g = near[1]!
    b = near[2]!
  }
  colors[at] = (Math.round(r) << 16) | (Math.round(g) << 8) | Math.round(b)
  let err = (total - solid) * HALF_ERR
  err += WEIGHTS[0]! * (v[SQ]! - 2 * r * v[SUM]! + solid * r * r)
  err += WEIGHTS[1]! * (v[SQ + 1]! - 2 * g * v[SUM + 1]! + solid * g * g)
  err += WEIGHTS[2]! * (v[SQ + 2]! - 2 * b * v[SUM + 2]! + solid * b * b)
  return err
}

const [whole, painted, rest] = [new Float64Array(STAT), new Float64Array(STAT), new Float64Array(STAT)]
const picked = [0, 0]

// The glyph and the two colors with the least error for one cell, from its groups' sums: [code point, foreground, background]
function bestCell(groups: Float64Array, snap: Snap): [number, number, number] {
  whole.fill(0)
  for (let g = ROW; g < ROW + SAMPLES; g++) for (let j = 0; j < STAT; j++) whole[j]! += groups[g * STAT + j]!
  let best = Infinity
  let cell: [number, number, number] = [0x20, CELL_DEFAULT, CELL_DEFAULT]
  for (const { cp, flip, parts } of SHAPES) {
    painted.fill(0)
    for (const g of parts) for (let j = 0; j < STAT; j++) painted[j]! += groups[g * STAT + j]!
    for (let j = 0; j < STAT; j++) rest[j] = whole[j]! - painted[j]!
    // A shape that cannot beat the best even with the exact mean for colors is not worth finding its palette colors
    if (judge(rest, null, picked, 0) + judge(painted, null, picked, 1) >= best - TIE_ERR) continue
    const err = judge(rest, snap, picked, 0) + judge(painted, snap, picked, 1)
    if (err >= best - TIE_ERR) continue
    const bg = picked[0]!
    const fg = picked[1]!
    if (fg !== CELL_DEFAULT) [best, cell] = [err, [cp, fg, bg]]
    else if (bg === CELL_DEFAULT) [best, cell] = [err, [0x20, CELL_DEFAULT, CELL_DEFAULT]]
    else if (flip !== null) [best, cell] = [err, [flip, bg, CELL_DEFAULT]]
  }
  return cell
}

function paintCells(rgba: Uint8Array, cols: number, rows: number, palette: number[]): Painted {
  const snap: Snap = (r, g, b) => {
    let best = Infinity
    let near = -1
    for (let i = 0; i < palette.length; i += 3) {
      let d = palette[i]! - r
      d = WEIGHTS[0]! * (d * d)
      if (d >= best) continue
      let e = palette[i + 1]! - g
      d += WEIGHTS[1]! * (e * e)
      if (d >= best) continue
      e = palette[i + 2]! - b
      d += WEIGHTS[2]! * (e * e)
      if (d < best) {
        best = d
        near = i
      }
    }
    return near < 0 ? [r, g, b] : [palette[near]!, palette[near + 1]!, palette[near + 2]!]
  }
  const words = new Uint32Array(cols * rows * 3)
  const pairs = new Set<number>()
  const groups = new Float64Array(GROUPS * STAT)
  // The sample at byte `i` of the frame, opaque or not, counted into a group
  const add = (group: number, i: number, solid: number): void => {
    const at = group * STAT
    const r = solid * rgba[i]!
    const g = solid * rgba[i + 1]!
    const b = solid * rgba[i + 2]!
    groups[at + N]!++
    groups[at + SOLID]! += solid
    groups[at + SUM]! += r
    groups[at + SUM + 1]! += g
    groups[at + SUM + 2]! += b
    groups[at + SQ]! += r * r
    groups[at + SQ + 1]! += g * g
    groups[at + SQ + 2]! += b * b
  }
  const width = cols * SAMPLES
  for (let cy = 0; cy < rows; cy++) {
    for (let cx = 0; cx < cols; cx++) {
      groups.fill(0)
      for (let y = 0; y < SAMPLES; y++) {
        for (let x = 0; x < SAMPLES; x++) {
          const i = ((cy * SAMPLES + y) * width + cx * SAMPLES + x) * 4
          const solid = (rgba[i + 3] ?? 0) >= 128 ? 1 : 0
          const quarter = (y >= SAMPLES / 2 ? 2 : 0) + (x >= SAMPLES / 2 ? 1 : 0)
          add(ROW + y, i, solid)
          add(COL + x, i, solid)
          add(QUARTER + quarter, i, solid)
        }
      }
      const [cp, fg, bg] = bestCell(groups, snap)
      words.set([cp, fg, bg], (cy * cols + cx) * 3)
      pairs.add(fg * 0x2000000 + bg)
    }
  }
  return { words, pairs: pairs.size }
}

// RGBA samples (cols*8 wide, rows*8 tall) as cells: per cell the block glyph and two colors that match its 8 x 8 samples
// best, every color snapped to a median-cut palette of the largest size whose cells use at most 1024 distinct color pairs
export function glyphCells(rgba: Uint8Array, cols: number, rows: number): Painted {
  const sizes = cols * rows > BIG_BOX_CELLS ? PALETTE_SIZES.filter((n) => n <= 160) : PALETTE_SIZES
  const palettes = medianCut(rgba, sizes)
  let made: Painted = { words: new Uint32Array(0), pairs: 0 }
  let tried = -1
  for (const n of sizes) {
    const palette = palettes.get(n)!
    if (palette.length === tried) continue // the cut ran out of colors: this is the palette just tried
    tried = palette.length
    made = paintCells(rgba, cols, rows, palette)
    if (made.pairs <= MAX_PAIRS) break
  }
  return made
}

// The cells of glyphCells as a Raster takes them: little-endian u32 triplets [code point, foreground, background], base64
export function rasterCells(rgba: Uint8Array, cols: number, rows: number): string {
  const { words } = glyphCells(rgba, cols, rows)
  const view = new DataView(new ArrayBuffer(words.length * 4))
  words.forEach((word, i) => view.setUint32(i * 4, word, true))
  return bytesToBase64(new Uint8Array(view.buffer))
}

export function fmtLatency(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`
}

// The last test of a provider, in a few words, kept apart from the last real request
export function pingText(p: PingStat | undefined, lang: 'zh' | 'en'): { text: string; color: string } | null {
  if (!p) return null
  const en = lang === 'en'
  if (p.verdict === 'ok') return { text: `${en ? 'test ok' : '測試正常'} ${fmtLatency(p.firstByteMs)}`, color: 'green' }
  const words: Record<string, [string, string]> = {
    key: ['key refused', '金鑰被拒'],
    model: ['unknown model', '模型名稱不對'],
    quota: ['quota or rate limit', '額度用完或被限流'],
    'not-running': ['local service not running', '本機服務沒開'],
    unreachable: ['unreachable', '連不到'],
    timeout: ['timed out', '逾時'],
  }
  const w = has(words, p.verdict) ? words[p.verdict]! : [`HTTP ${p.status}`, `HTTP ${p.status}`]
  return { text: `${en ? 'test' : '測試'}: ${en ? w[0] : w[1]}`, color: 'red' }
}

export function statText(st: ProviderStat | undefined, lang: 'zh' | 'en'): { text: string; color: string } | null {
  if (!st || !st.at) return null
  const head = lang === 'en' ? 'last' : '上次'
  if (st.status >= 200 && st.status < 300) return { text: `${head} ${st.status} · ${fmtLatency(st.ms)}`, color: 'green' }
  if (st.status === 0) return { text: `${head} ${lang === 'en' ? 'no connection' : '未連線'}`, color: 'red' }
  return { text: `${head} HTTP ${st.status}`, color: 'red' }
}

// What one switch came to, in one line: the status line and the panel already show the rest
export function switchedText(
  target: string,
  model: string,
  lang: 'zh' | 'en' = 'zh',
  effort?: string | null,
  account: string | null = null,
): string {
  if (target === 'claude') {
    const who = account ? `Claude (${account})` : 'Claude'
    return lang === 'en'
      ? `✓ This window is back on ${who} (the next turn rebuilds the prompt cache)`
      : `✓ 這個視窗切回 ${who}（下一輪會重建一次快取）`
  }
  const detail = effort ? `${model}, effort: ${effort}` : model
  return lang === 'en' ? `✓ This window now uses ${target} (${detail})` : `✓ 這個視窗改用 ${target}（${detail}）`
}

// ---- accountFallback: /provider switch and the account toasts ----

export const isUuid = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)

const shWord = (s: string) => (/^[A-Za-z0-9_./:=@%+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`)
const psWord = (s: string) => `'${s.replace(/'/g, "''")}'`

// Why no handoff was written: no person at this session (a -p run), a person but not their command (another plugin, a
// scheduled prompt), or a window the launcher wrapper did not start
export type NoHandoff = 'headless' | 'not-typed' | 'no-wrapper'

// What /provider switch [<account>] does. "write": hand the launcher wrapper this session's id in
// <config dir>/model-relay-handoff/<wrapper id>.json (setup.mjs handoff writes it, 0700/0600, exclusively, atomically),
// then the person types /exit and the wrapper resumes the conversation under the account. "say": only text, nothing
// written: a mode other than switch, an account that is not the configured one, a session no person is at (interactive
// false, a -p run), a command no person typed (typed false), or no wrapper (MODEL_RELAY_WRAPPER_ID unset or not a UUID)
// gets the command to resume by hand instead. interactive and typed are separate facts and get separate reasons.
// home (resolved as configDir() does) expands a leading ~; nothing from the handoff file decides where the wrapper goes.
export type SwitchPlan = { action: 'write'; wrapperId: string; sid: string; text: string } | { action: 'say'; text: string }
// relayDir: the relay's config dir, for the account window's MODEL_RELAY_CONFIG_DIR in the command to resume by hand
// setup: the path of this plugin's setup.mjs, for the commands a refusal names
export function switchPlan(o: { fallback: Fallback; arg: string; wrapperId: string | undefined; interactive: boolean; typed: boolean; sid: string; home: string; relayDir?: string; isWin?: boolean; setup?: string }, lang: 'zh' | 'en' = 'zh'): SwitchPlan {
  const en = lang === 'en'
  const { mode, account, accountDir } = o.fallback
  // the commands, with this plugin's own setup.mjs, so the person can paste them
  // the path is quoted so it pastes even with a space in it (a Windows user folder, say)
  const q = o.isWin ? psWord : shWord
  const cli = (...words: string[]) => `node ${q(o.setup ?? 'setup.mjs')} ${words.join(' ')}`
  if (mode !== 'switch') {
    return { action: 'say', text: en
      ? `/provider switch needs accountFallback.mode "switch" (now "${mode}"): ${cli('set', 'accountFallback.mode', 'switch')}; nothing was changed.`
      : `/provider switch 要 accountFallback.mode 設為 "switch"（目前是 "${mode}"）：${cli('set', 'accountFallback.mode', 'switch')}；沒有做任何變更。` }
  }
  if (!account) {
    return { action: 'say', text: en
      ? `Name the account this window moves to first: ${cli('account-add', '<name>')} makes its folder (skip it when accounts.<name>.configDir exists), then ${cli('set', 'accountFallback.account', '<name>')}; nothing was changed.`
      : `請先指定這個視窗要移去的帳號：${cli('account-add', '<name>')} 會建立它的資料夾（accounts.<name>.configDir 已經有的話可以略過），再執行 ${cli('set', 'accountFallback.account', '<name>')}；沒有做任何變更。` }
  }
  if (!accountDir) {
    return { action: 'say', text: en
      ? `accountFallback.account is ${account}, but accounts.${account}.configDir is not set: ${cli('account-add', account)} makes its folder and writes it; nothing was changed.`
      : `accountFallback.account 是 ${account}，但 accounts.${account}.configDir 沒有設定：${cli('account-add', account)} 會建立它的資料夾並寫入設定；沒有做任何變更。` }
  }
  // the wrapper refuses any other name after /exit (tools/launch.mjs accountDir); refuse it here, before a handoff is written
  if (!SAFE_NAME.test(account)) return { action: 'say', text: notPlain(account, cli, en) }
  const asked = o.arg.trim().toLowerCase()
  if (asked && asked !== account) {
    return { action: 'say', text: en
      ? `This window can switch to ${account} only (accountFallback.account); nothing was changed.`
      : `這個視窗只能切到 ${account}（accountFallback.account），沒有做任何變更。` }
  }
  if (!isUuid(o.sid)) {
    return { action: 'say', text: en ? 'This session has no id to resume; nothing was changed.' : '這個對話沒有可接續的對話 ID，沒有做任何變更。' }
  }
  const why: NoHandoff | null = !o.interactive ? 'headless' : !o.typed ? 'not-typed' : !isUuid(o.wrapperId) ? 'no-wrapper' : null
  if (!why) {
    return { action: 'write', wrapperId: o.wrapperId!.toLowerCase(), sid: o.sid.toLowerCase(), text: en
      ? `Ready: type /exit, and this conversation resumes on ${account}.`
      : `準備好了：輸入 /exit，這段對話會在 ${account} 接著進行。` }
  }
  return { action: 'say', text: manualSwitchText(account, accountDir, o.sid, o.home, why, Boolean(o.isWin), lang, { dir: o.relayDir ?? '', anthropic: o.fallback.claudeIsAnthropic }) }
}

// accountFallback.account holds a name the launcher wrapper would refuse (anything but a lower-case letter or digit first,
// then letters, digits, _ . -): say so with the command that sets a plain one
const notPlain = (account: string, cli: (...words: string[]) => string, en: boolean) => en
  ? `accountFallback.account is "${account}", which the launcher wrapper refuses (a plain name is lower-case letters, digits, "_", "." and "-", starting with a letter or digit): ${cli('set', 'accountFallback.account', '<name>')}; nothing was changed.`
  : `accountFallback.account 是 "${account}"，啟動器包裝程式不接受這個名稱（單純的名稱只用小寫字母、數字、"_"、"." 與 "-"，並以字母或數字開頭）：${cli('set', 'accountFallback.account', '<name>')}；沒有做任何變更。`

// A folder's real path as a comparison key: slashes alike and no trailing one, and without regard to case on Windows (NTFS)
export const dirKey = (p: string, isWin?: boolean) => (isWin ? p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : p.replace(/\/+$/, ''))

// What /provider switch checks before it writes a handoff, which the wrapper would otherwise refuse only after /exit
// (tools/launch.mjs): the account's folder is there, it is not this window's own, and its projects folder is this one's.
// real: where each path resolves to; undefined when it does not exist. null: nothing to refuse.
export type SwitchReal = { own?: string; account?: string; ownProjects?: string; accountProjects?: string }
export function switchRefusal(o: { account: string; ownDir: string; accountDir: string; real: SwitchReal; isWin?: boolean; setup?: string }, lang: 'zh' | 'en' = 'zh'): string | null {
  const en = lang === 'en'
  if (!SAFE_NAME.test(o.account)) return notPlain(o.account, (...words: string[]) => `node ${(o.isWin ? psWord : shWord)(o.setup ?? 'setup.mjs')} ${words.join(' ')}`, en)
  const key = (p: string) => dirKey(p, o.isWin)
  const { account, ownDir, accountDir, real } = o
  if (!real.account) {
    return en
      ? `${accountDir} (accounts.${account}.configDir) does not exist: setup.mjs account-add makes an account's folder, or create it and log in as ${account} there. Nothing was changed.`
      : `${accountDir}（accounts.${account}.configDir）不存在：setup.mjs account-add 可以建立帳號的資料夾，或自己建立它並在那裡登入 ${account}。沒有做任何變更。`
  }
  if (real.own && key(real.account) === key(real.own)) {
    return en
      ? `accounts.${account}.configDir is this window's own config dir, whose login is yours; there is nothing to switch to. Nothing was changed.`
      : `accounts.${account}.configDir 就是這個視窗自己的設定資料夾，它的登入是你的帳號，沒有可切換的對象。沒有做任何變更。`
  }
  if (!real.ownProjects || !real.accountProjects || key(real.ownProjects) !== key(real.accountProjects)) {
    const from = `${ownDir}/projects`
    const to = `${accountDir}/projects`
    const link = o.isWin ? `New-Item -ItemType SymbolicLink -Path ${psWord(to)} -Target ${psWord(from)}` : `ln -s ${shWord(from)} ${shWord(to)}`
    return en
      ? `${account}'s projects folder is not this window's, so --resume could not find this conversation after /exit. Make ${to} a link to ${from} (move or remove ${to} first): ${link}. Nothing was changed.`
      : `${account} 的 projects 資料夾和這個視窗的不是同一個，/exit 之後 --resume 會找不到這段對話。把 ${to} 設成指向 ${from} 的連結（先搬走或刪掉 ${to}）：${link}。沒有做任何變更。`
  }
  return null
}

// The command that resumes this conversation under the account by hand, in the shell of this platform. It is no more
// than claude --resume under the other config dir: it finds the conversation only from the same working directory, and
// only when that config dir shares this one's transcripts (projects/, e.g. through a symlink)
// The variables the launcher wrapper takes out of the account window's environment (DROPPED_VARS in tools/launch.mjs)
// and the wrapper's own id: the command to resume by hand drops the same ones. tools/hooks-host.mjs holds the two lists equal.
export const RESUME_UNSET = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'HTTP_PROXY', 'http_proxy', 'MODEL_RELAY_WRAPPER_ID']
// relay: the relay's config dir and whether claudeUrl is Anthropic itself. Only then does the window keep the relay
// (MODEL_RELAY_CONFIG_DIR, as the wrapper's relaunch does). Otherwise no command is printed: the account's folder links
// settings.json with the relay's wiring, so a plain command would send the window through the relay unregistered; the
// text points to the launcher wrapper, which starts that window without the relay.
export function manualSwitchText(account: string, accountDir: string, sid: string, home: string, why: NoHandoff, isWin = false, lang: 'zh' | 'en' = 'zh', relay: { dir: string; anthropic: boolean } = { dir: '', anthropic: false }): string {
  const dir = accountDir === '~' || accountDir.startsWith('~/') ? `${home.replace(/\\/g, '/')}${accountDir.slice(1)}` : accountDir
  const viaRelay = relay.anthropic && relay.dir !== ''
  const relayDir = relay.dir.replace(/\\/g, '/')
  const cmd = isWin
    ? `Remove-Item ${RESUME_UNSET.map((v) => `Env:${v}`).join(',')} -ErrorAction SilentlyContinue; $env:CLAUDE_CONFIG_DIR=${psWord(dir)};${viaRelay ? ` $env:MODEL_RELAY_CONFIG_DIR=${psWord(relayDir)};` : ''} claude --resume ${sid}`
    : `env ${RESUME_UNSET.map((v) => `-u ${v}`).join(' ')} CLAUDE_CONFIG_DIR=${shWord(dir)}${viaRelay ? ` MODEL_RELAY_CONFIG_DIR=${shWord(relayDir)}` : ''} claude --resume ${sid}`
  const en = lang === 'en'
  const shell = isWin ? (en ? ' in a new PowerShell window (the variables it sets stay set there)' : '在新的 PowerShell 視窗裡' ) : ''
  const reason = {
    headless: en ? 'no person is at this session' : '這個對話沒有人在操作',
    'not-typed': en ? 'it must be typed at the prompt; this one came from elsewhere' : '這個指令要在輸入框親自輸入，這次不是',
    'no-wrapper': en ? 'this window was not started by the launcher wrapper' : '這個視窗不是由啟動器包裝程式開的',
  }[why]
  const wrapperOnly = en
    ? `Nothing was written (${reason}). This conversation is not moved to ${account} by hand here: your claudeUrl is not https://api.anthropic.com (or the relay's folder is unknown), and a window started by hand would reach your relay without being registered as ${account}'s. The launcher wrapper starts that window without the relay: start Claude Code through it (setup.mjs launcher prints the command), then run /provider switch there and /exit.`
    : `沒有寫入任何東西（${reason}）。這裡不提供手動把對話移到 ${account} 的指令：你的 claudeUrl 不是 https://api.anthropic.com（或不知道轉發站的資料夾），手動開的視窗會經過你的轉發站，卻沒有登記成 ${account} 的視窗。啟動器包裝程式會讓那個視窗不經過轉發站：請改用它啟動 Claude Code（setup.mjs launcher 會印出指令），再在那個視窗執行 /provider switch 與 /exit。`
  if (!viaRelay) return wrapperOnly
  return en
    ? `Nothing was written (${reason}). To go on with this conversation on ${account}, run /exit, then${shell}, from this same working directory:\n  ${cmd}\nIt finds the conversation only if ${account}'s config dir shares this one's transcripts (projects/, e.g. a symlink).`
    : `沒有寫入任何東西（${reason}）。要在 ${account} 接著這段對話，先 /exit，再${shell}從同一個工作資料夾執行：\n  ${cmd}\n只有 ${account} 的設定資料夾和這裡共用對話紀錄（projects/，例如用符號連結）時，才找得到這段對話。`
}

// In mode switch, once per session when the router saw Claude's usage-limit 429 within the cooldown (claudeLimitedAt,
// set whatever the failover chain holds, so an empty chain counts too)
export function wantsLimitToast(mode: FallbackMode, h: Health | null, now: number): boolean {
  return mode === 'switch' && Boolean(h && h.claudeLimitedAt) && now - h!.claudeLimitedAt! < (h!.cooldownMs || 600000)
}

export function limitToastText(lang: 'zh' | 'en' = 'zh'): string {
  return lang === 'en' ? 'Your account reached its usage limit — /provider switch, then /exit' : '你的帳號額度用完：執行 /provider switch，再 /exit'
}

// B14: a second account's window whose account is at its usage limit: Claude Code's own limit text is all it would show,
// so say what to do
export function accountLimitedText(account: string, lang: 'zh' | 'en' = 'zh'): string {
  return lang === 'en'
    ? `${account} reached its usage limit; continue in a window of your own account, or wait for the limit to reset`
    : `${account} 額度用完；請改在你自己帳號的視窗繼續，或等額度重置`
}

// One row per route, each written as the command that picks it
// account: this is that second account's window: its Claude row is Claude under its name (B5, B2)
function routeRows(h: Health, lang: 'zh' | 'en', withClaude: boolean, account: string | null = null): string[] {
  const en = lang === 'en'
  const active = h.session || 'claude'
  const rows: string[] = []
  if (withClaude) {
    const own = active === 'claude'
    const label = account ? claudeAs(account, lang) : 'Anthropic Claude'
    const desc = own
      ? `${label}  ${en ? '← in use' : '← 使用中'}`
      : en ? `${label} (switching back rebuilds the prompt cache)` : `${label}（切回時長對話會重建一次快取）`
    rows.push(`  ${own ? '●' : '○'} /provider ${'claude'.padEnd(8)} ${desc}`)
  }
  for (const [k, m] of Object.entries(h.providers)) {
    const notes = [statText(h.stats?.[k], lang), pingText(h.ping?.[k], lang)].filter((x) => x !== null).map((x) => x.text)
    const noteText = notes.length ? (en ? ` (${notes.join(' · ')})` : `（${notes.join(' · ')}）`) : ''
    const mine = active === k ? (en ? '  ← in use' : '  ← 使用中') : ''
    rows.push(`  ${active === k ? '●' : '○'} /provider ${k.padEnd(8)} ${m}${noteText}${mine}`)
  }
  if (Object.keys(h.providers).length === 0) {
    rows.push(en
      ? '  (no provider is usable yet: every request goes to Claude; /provider setup adds one)'
      : '  （還沒有可用的供應商：所有請求都走 Claude；/provider setup 可以新增）')
  }
  return rows
}

// The switches every window shares, and where each Claude alias goes, on one line
// account: an account window leaves out your failover, which never applies to it
function sharedLine(h: Health, lang: 'zh' | 'en', account: string | null = null): string {
  const en = lang === 'en'
  const sw = h.switches
  const onOff = (on: boolean) => (on ? `● ${en ? 'on' : '開啟'}` : `○ ${en ? 'off' : '關閉'}`)
  const foOn = sw ? sw.failover : true
  const chain = h.failoverChain.length ? h.failoverChain.join(' → ') : en ? 'nobody to hand over to' : '沒有接手者'
  const parts = [
    ...(account ? [] : [`${en ? '429 failover' : '429 備援'} ${onOff(foOn)}${foOn ? (en ? ` (${chain})` : `（${chain}）`) : ''}`]),
    `${en ? 'Retry' : '失敗重試'} ${onOff(!sw || sw.retry)}`,
    `${en ? 'Remote Control' : '手機遙控'} ${onOff(!!sw?.proxy)}`,
  ]
  const aliases = Object.entries(h.aliases).filter(([, p]) => has(h.providers, p)).map(([slot, p]) => `${slot} → ${p}`)
  if (aliases.length) parts.push(`${en ? 'Aliases' : '別名'} ${aliases.join(en ? ', ' : '、')}`)
  return `${en ? 'Shared by every window: ' : '所有視窗共用：'}${parts.join(en ? ' · ' : '・')}`
}

// /provider status: where this window goes, what every window shares, and what to fix; the commands are in /provider help
// account: this is that second account's window (accountLabel): its own view, never your failover (B2)
export function providerReport(h: Health | null, now: number, lang: 'zh' | 'en' = 'zh', account: string | null = null): string {
  const en = lang === 'en'
  if (!h) {
    return en
      ? 'Relay is not responding; auto-restarting every 10s.'
      : '轉發站沒有回應；每 10 秒會自動重啟，稍後再試。'
  }
  let head = statusText(h, false, lang, account)
  if (account && h.accountLimited) {
    head += en ? ` (${account} is at its usage limit)` : `（${account} 額度用完）`
  }
  if (h.failoverSince && !account) {
    const mins = Math.max(0, Math.round((h.nextClaudeTry - now) / 60000))
    head += en
      ? ` (retrying Claude in ~${mins}m; only new sessions switch back)`
      : `（約 ${mins} 分鐘後再試 Claude，恢復後只有新對話回到 Claude）`
  }
  return [
    head,
    sharedLine(h, lang, account),
    ...healthHints(h, lang).map((x) => `⚠ ${x}`),
    '',
    en ? 'Switch this window:' : '切換這個視窗：',
    ...routeRows(h, lang, true, account),
    '',
    en ? 'All commands: /provider help' : '所有指令：/provider help',
  ].join('\n')
}

// /provider ping: each provider with what its test came to
export function pingReport(h: Health | null, lang: 'zh' | 'en' = 'zh'): string {
  if (!h) return providerReport(null, 0, lang)
  return [lang === 'en' ? 'Test results:' : '測試結果：', ...routeRows(h, lang, false)].join('\n')
}

// /provider help: every command, grouped by what it reaches
// showSwitch: a window /provider switch works in (mode switch, not an account's window): the line is shown nowhere else
export function helpText(providers: string[], lang: 'zh' | 'en' = 'zh', showSwitch = false): string {
  const en = lang === 'en'
  const groups: [string, [string, string][]][] = [
    [en ? 'This window:' : '這個視窗：', [
      ['/provider', en ? "Open the panel to switch this window's model" : '開啟面板，切換這個視窗的模型'],
      ['/provider <name> [model] [effort] | claude', en ? 'Switch this window directly (e.g. /provider claude)' : '直接切換這個視窗（例：/provider claude）'],
      ['/provider status', en ? 'The same status as text' : '文字版狀態'],
      ...(showSwitch ? [['/provider switch [<account>]', en ? 'Move this window to your other account, then /exit (start windows with the launcher: setup.mjs launcher)' : '把這個視窗移到你的另一個帳號，再 /exit（用啟動器開視窗：setup.mjs launcher）'] as [string, string]] : []),
    ]],
    [en ? 'Shared by every window:' : '所有視窗共用：', [
      ['/provider failover <on|off|a,b>', en ? 'Turn 429 failover on or off, or set who takes over' : '開關 429 備援或設定接手順序'],
      ['/provider retry <on|off>', en ? 'Turn automatic provider retries on or off' : '開關供應商失敗自動重試'],
      ['/provider rc <on|off>', en ? 'Turn Remote Control proxy mode on or off (new sessions)' : '開關手機遙控代理模式（新對話生效）'],
      ['/provider alias [haiku <name|claude>]', en ? 'View or point a Claude model alias' : '查看或設定別名分流'],
      ['/provider probe', en ? 'Reset the 429 cooldown so the next new session tries Claude' : '重置 429 冷卻，下一個新對話先試 Claude'],
    ]],
    [en ? 'Setup and checks:' : '設定與檢查：', [
      ['/provider ping', en ? 'Test every provider: does it answer, and how soon' : '測試每個供應商：能不能回應、多快開始回應'],
      ['/provider setup [goal]', en ? 'Let Claude walk you through setup (e.g. /provider setup add deepseek)' : '讓 Claude 帶你設定（例：/provider setup 加上 deepseek）'],
      ['/provider doctor [--ping] [--fix]', en ? 'Check the config, Claude Code settings and the relay; changes nothing unless --fix (wires settings.json)' : '檢查設定檔、Claude Code 設定與轉發站；不加 --fix 不會改任何東西（--fix 會設定 settings.json）'],
      ['/provider restart', en ? 'Restart the relay so it runs this plugin version' : '重啟轉發站，讓它跑這個外掛版本的程式'],
      ['/provider init', en ? 'Create an empty config' : '建立空的設定檔'],
    ]],
  ]
  const width = Math.max(...groups.flatMap(([, rows]) => rows.map(([cmd]) => cmd.length)))
  const lines = groups.flatMap(([title, rows]) => [title, ...rows.map(([cmd, desc]) => `  ${cmd.padEnd(width)}  ${desc}`)])
  if (providers.length) {
    const names = providers.map((k) => `model-relay:${k}`).join(en ? ', ' : '、')
    lines.push(en
      ? `Subagents: subagent_type "model-relay:<name>" runs a full Agent on that provider (${names})`
      : `子代理：subagent_type "model-relay:<名稱>" 派出等同預設 Agent 的子代理並走該供應商（${names}）`)
  }
  lines.push(en
    ? 'Accounts: setup.mjs account-add <name> makes an account folder, launcher prints the command that starts windows; /provider setup walks you through it'
    : '帳號：setup.mjs account-add <名稱> 建立帳號資料夾，launcher 印出開視窗的指令；/provider setup 可以帶你設定')
  return lines.join('\n')
}

export interface ProviderAgentSpec extends AgentOptions {
  name: string
  description: string
  prompt: string
  model: string
}

const DEFAULT_AGENT_PROMPT =
  "You are an agent for Claude Code, Anthropic's official CLI for Claude. Given the user's message, use the available tools to complete the task fully and report your findings and changes clearly and concisely."

function cleanModelSlug(model: string): string {
  return wireKey(model).replace(/[^a-z0-9_-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
}

function modelSlugs(models: ProviderModelOption[]): string[] {
  const wires = models.map((m) => cleanModelSlug(m.model))
  const segs = wires.map((w) => w.split('-').filter(Boolean))
  let prefixLen = 0
  if (segs.length > 1) {
    const minLen = Math.min(...segs.map((s) => s.length))
    while (prefixLen < minLen - 1 && segs.every((s) => s[prefixLen] === segs[0]![prefixLen])) {
      prefixLen++
    }
  }
  const lastTokens = segs.map((s) => s[s.length - 1] ?? '')
  const lastCounts = new Map<string, number>()
  for (const t of lastTokens) lastCounts.set(t, (lastCounts.get(t) ?? 0) + 1)

  const raw = wires.map((w, i) => {
    const last = lastTokens[i]!
    if (last && !/^\d+$/.test(last) && lastCounts.get(last) === 1) return last
    let start = prefixLen
    while (start > 0 && /^\d+$/.test(segs[i]!.slice(start).join('-'))) start--
    const trimmed = segs[i]!.slice(start).join('-')
    return trimmed || w
  })
  const rawCounts = new Map<string, number>()
  for (const r of raw) rawCounts.set(r, (rawCounts.get(r) ?? 0) + 1)
  return raw.map((r, i) => (r && rawCounts.get(r) === 1 ? r : wires[i]!))
}

function providerModelAgents(
  providers: Record<string, string>,
  providerModels?: Record<string, ProviderModelOption[]>,
): Array<{ agentName: string; providerName: string; model: string }> {
  if (!providerModels) return []
  const used = new Set(Object.keys(providers).map((k) => k.toLowerCase()))
  const out: Array<{ agentName: string; providerName: string; model: string }> = []
  for (const name of Object.keys(providers)) {
    const opts = has(providerModels, name) ? providerModels[name]! : []
    if (opts.length <= 1) continue
    const slugs = modelSlugs(opts)
    for (let i = 0; i < opts.length; i++) {
      const slug = slugs[i]
      if (!slug) continue
      const agentName = slug.toLowerCase().startsWith(`${name.toLowerCase()}-`) ? slug : `${name}-${slug}`
      const key = agentName.toLowerCase()
      if (used.has(key)) continue
      used.add(key)
      out.push({ agentName, providerName: name, model: opts[i]!.model })
    }
  }
  return out
}

// Builds one `$.agent.register` spec per provider the router serves, plus one `model-relay:<provider>-<slug>` spec per
// configured model when a provider declares multiple `models` (so callers can select a catalog model via `subagent_type`
// without hitting Claude Code's `Agent` tool `model` enum). `tools` is omitted so each subagent inherits every tool the
// parent has. `options` holds each provider's "agent" object from the config: what it sets replaces defaults as written.
export function providerAgentSpecs(
  providers: Record<string, string>,
  options: Record<string, AgentOptions> = {},
  providerModels?: Record<string, ProviderModelOption[]>,
): ProviderAgentSpec[] {
  const modelAgents = providerModelAgents(providers, providerModels)
  const specs: ProviderAgentSpec[] = Object.entries(providers).map(([name, model]) => {
    const siblings = modelAgents.filter((a) => a.providerName === name).map((a) => `model-relay:${a.agentName}`)
    const extra = siblings.length > 0 ? ` Model-specific subagents: ${siblings.join(', ')}.` : ''
    return {
      description: `General-purpose agent routed to ${name} (${model}) via model-relay. Same full toolset as the default Agent tool.${extra}`,
      prompt: DEFAULT_AGENT_PROMPT,
      ...(has(options, name) ? options[name] : {}),
      name,
      model,
    }
  })
  for (const { agentName, providerName, model } of modelAgents) {
    specs.push({
      description: `General-purpose agent routed to ${providerName} (${model}) via model-relay. Same full toolset as the default Agent tool.`,
      prompt: DEFAULT_AGENT_PROMPT,
      ...(has(options, providerName) ? options[providerName] : {}),
      name: agentName,
      model,
    })
  }
  return specs
}

// The provider (or model-specific sibling agent) a `model-relay:<name>` subagent type names, with its model; null for
// any other type. Foreign `requestedModel` values (e.g. "sonnet") are locked back to the agent's model; for a base
// provider agent, a `requestedModel` that uniquely matches its `providerModels` catalog is honored.
export function relayAgent(
  subagentType: string,
  providers: Record<string, string>,
  requestedModel?: string,
  providerModels?: Record<string, ProviderModelOption[]>,
): { name: string; model: string } | null {
  const m = /^model-relay:([a-z0-9_-]+)$/i.exec((subagentType || '').trim())
  if (!m) return null
  const name = m[1]!.toLowerCase()
  if (has(providers, name)) {
    const opts = providerModels && has(providerModels, name) ? providerModels[name] : undefined
    const picked = typeof requestedModel === 'string' && requestedModel.trim()
      ? resolveModelOption(requestedModel, opts)
      : null
    return { name, model: picked ?? providers[name]! }
  }
  const sub = providerModelAgents(providers, providerModels).find((a) => a.agentName.toLowerCase() === name)
  return sub ? { name: sub.agentName, model: sub.model } : null
}

// A model id as it travels: without a "[1m]"-style suffix, lower case (the router's seenModels uses the same key)
export const wireKey = (model: string) => model.replace(/\[[^\]]*\]$/, '').toLowerCase()

// Claude Code can run a model-relay:<name> subagent on another model (one missing from availableModels is swapped with
// only a debug-log line); the spawn result names the model it really got
export const spawnedElsewhere = (wanted: string, got: string | undefined) => Boolean(got) && wireKey(got!) !== wireKey(wanted)

// After the subagent's turn: did a request for its model reach the relay since it started? null when the router cannot
// say (down, or an older router without seenModels), so nobody is warned on a guess. Two seconds of slack for the two clocks' reads.
export function reachedRelay(h: Health | null, wanted: string, since: number): boolean | null {
  if (!h || !h.seenModels) return null
  const at = h.seenModels[wireKey(wanted)]
  return typeof at === 'number' && at >= since - 2000
}

export function elsewhereText(name: string, wanted: string, got: string, lang: 'zh' | 'en'): string {
  return lang === 'en'
    ? `The model-relay:${name} subagent runs on ${got}, not ${wanted}. Usually availableModels in a settings file does not list ${wanted}; run /provider doctor`
    : `model-relay:${name} 子代理實際跑在 ${got}，不是 ${wanted}。常見原因是設定檔的 availableModels 沒列出 ${wanted}；執行 /provider doctor 檢查`
}

export function missedRelayText(name: string, wanted: string, lang: 'zh' | 'en'): string {
  return lang === 'en'
    ? `The model-relay:${name} subagent finished, but no request for ${wanted} reached the relay, so it did not run on ${name}. Run /provider doctor (a Bedrock/Vertex setting or another ANTHROPIC_BASE_URL can cause this)`
    : `model-relay:${name} 子代理跑完了，但轉發站沒收到 ${wanted} 的請求，所以它沒有走 ${name}。執行 /provider doctor 檢查（Bedrock／Vertex 設定或別的 ANTHROPIC_BASE_URL 都可能造成）`
}

// ---- subagent tierModels mapping ----

export type ClaudeTier = 'haiku' | 'sonnet' | 'opus' | 'fable'
const CLAUDE_TIERS: readonly ClaudeTier[] = ['haiku', 'sonnet', 'opus', 'fable']
const isClaudeTier = (s: string): s is ClaudeTier => (CLAUDE_TIERS as readonly string[]).includes(s)
const AGENT_SEG_RE = /^[a-z0-9][a-z0-9._-]*$/i

// Reads providers.<name>.tierModels from model-relay.json (own keys only, lowercased provider name, trimmed non-empty
// strings for haiku|sonnet|opus|fable only).
export function providerTierModels(raw: unknown): Record<string, Partial<Record<ClaudeTier, string>>> {
  const providers = (raw as { providers?: unknown } | null)?.providers
  if (!isObj(providers)) return {}
  const entries: [string, Partial<Record<ClaudeTier, string>>][] = []
  for (const [rawName, p] of Object.entries(providers)) {
    const name = rawName.trim().toLowerCase()
    if (!name || name === '__proto__' || name === 'constructor' || name === 'prototype') continue
    const tm = isObj(p) ? p.tierModels : undefined
    if (!isObj(tm)) continue
    const kept: Partial<Record<ClaudeTier, string>> = {}
    for (const [rawTier, val] of Object.entries(tm)) {
      const tier = rawTier.trim().toLowerCase()
      if (!isClaudeTier(tier)) continue
      if (typeof val === 'string' && val.trim()) kept[tier] = val.trim()
    }
    if (Object.keys(kept).length) entries.push([name, kept])
  }
  return Object.fromEntries(entries)
}

export function normalizeClaudeTier(model: string | undefined | null): ClaudeTier | null {
  if (typeof model !== 'string') return null
  const m = model.trim().replace(/\[[^\]]*\]$/, '').toLowerCase()
  if (!m) return null
  for (const tier of CLAUDE_TIERS) {
    if (m === tier || m.startsWith(`claude-${tier}`)) return tier
  }
  return null
}

// Extracts the `model:` value from leading YAML frontmatter, stripping optional surrounding quotes and inline `#` comments.
export function extractAgentFrontmatterModel(md: string): string | null {
  if (typeof md !== 'string') return null
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(md)
  if (!match) return null
  for (const line of match[1]!.split(/\r?\n/)) {
    const m = /^model\s*:\s*(.*)$/i.exec(line)
    if (!m) continue
    const raw = m[1]!.trim()
    const quoted = /^(['"])(.*?)\1(?:\s*#.*)?$/.exec(raw)
    const val = (quoted ? quoted[2]! : raw.replace(/\s*#.*$/, '')).trim()
    return val || null
  }
  return null
}

const normFsPath = (p: string): string => {
  const s = p.trim().replace(/\\/g, '/')
  return s === '/' ? '/' : s.replace(/\/+$/, '')
}

const isPathPrefix = (prefix: string, target: string): boolean => {
  if (!prefix || !target) return false
  if (prefix === '/') return target.startsWith('/')
  return target === prefix || target.startsWith(`${prefix}/`)
}

// Collects installPath entries for `pluginName` (case-insensitive prefix before `@`) from installed_plugins.json:
// matching project-scoped entries (longest projectPath prefix first), then user-scoped, then remaining entries.
export function pluginInstallPaths(installedRaw: unknown, pluginName: string, cwd?: string): string[] {
  const plugins = (installedRaw as { plugins?: unknown } | null)?.plugins
  const target = typeof pluginName === 'string' ? pluginName.trim().toLowerCase() : ''
  if (!target || !isObj(plugins)) return []

  const normCwd = typeof cwd === 'string' && cwd.trim() ? normFsPath(cwd) : ''
  const projectMatches: Array<{ path: string; len: number }> = []
  const userPaths: string[] = []
  const otherPaths: string[] = []

  for (const [key, entries] of Object.entries(plugins)) {
    const at = key.indexOf('@')
    const name = (at >= 0 ? key.slice(0, at) : key).trim().toLowerCase()
    if (name !== target || !Array.isArray(entries)) continue
    for (const entry of entries) {
      if (!isObj(entry) || typeof entry.installPath !== 'string') continue
      const installPath = entry.installPath.trim()
      if (!installPath) continue
      const scope = typeof entry.scope === 'string' ? entry.scope.trim().toLowerCase() : ''
      const projectPath = typeof entry.projectPath === 'string' ? normFsPath(entry.projectPath) : ''
      if (scope === 'project' && normCwd && projectPath && isPathPrefix(projectPath, normCwd)) {
        projectMatches.push({ path: installPath, len: projectPath.length })
      } else if (scope === 'user') {
        userPaths.push(installPath)
      } else {
        otherPaths.push(installPath)
      }
    }
  }

  projectMatches.sort((a, b) => b.len - a.len)
  const seen = new Set<string>()
  const out: string[] = []
  for (const p of [...projectMatches.map((m) => m.path), ...userPaths, ...otherPaths]) {
    if (!seen.has(p)) {
      seen.add(p)
      out.push(p)
    }
  }
  return out
}

export function parseSubagentRef(
  subagentType: string,
): { kind: 'plugin'; plugin: string; agent: string } | { kind: 'local'; agent: string } | null {
  const s = typeof subagentType === 'string' ? subagentType.trim() : ''
  if (!s || s.includes('..') || s.includes('/') || s.includes('\\')) return null
  if (!s.includes(':')) {
    return AGENT_SEG_RE.test(s) ? { kind: 'local', agent: s } : null
  }
  const parts = s.split(':')
  if (parts.length !== 2) return null
  const [plugin, agent] = parts as [string, string]
  if (plugin.toLowerCase() === 'model-relay') return null
  if (!AGENT_SEG_RE.test(plugin) || !AGENT_SEG_RE.test(agent)) return null
  return { kind: 'plugin', plugin, agent }
}

export function resolveTierModel(opts: {
  activeProvider: string | null
  activeModel: string | null
  tierModels: Record<string, Partial<Record<ClaudeTier, string>>>
  subagentType: string
  explicitModel?: string
  frontmatterModel?: string | null
}): string | null {
  const provider = opts.activeProvider ? opts.activeProvider.trim().toLowerCase() : ''
  if (!provider || provider === 'claude' || !has(opts.tierModels, provider)) return null
  const sub = (opts.subagentType || '').trim()
  if (/^model-relay:/i.test(sub)) return null

  const explicit = typeof opts.explicitModel === 'string' ? opts.explicitModel.trim() : ''
  const explicitTier = explicit ? normalizeClaudeTier(explicit) : null
  if (explicit && !explicitTier && explicit.toLowerCase() !== 'inherit') return null

  const tier =
    explicitTier ??
    normalizeClaudeTier(opts.frontmatterModel) ??
    (sub.toLowerCase() === 'explore' ? 'haiku' : null)
  if (!tier) return null

  const providerTiers = opts.tierModels[provider]!
  const mapped = has(providerTiers as Record<string, unknown>, tier) ? providerTiers[tier] : undefined
  if (!mapped) return null
  if (mapped.toLowerCase() === 'inherit') return opts.activeModel || null
  return mapped
}
