import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, UiOpenResult } from 'claude-code'
import type { AvatarEntry, AvatarView, PanelNote, PanelUi, ProviderModelOption } from '../types'
import {
  AVATAR_EMPTY,
  AVATAR_START,
  CONFIG_NAME,
  OLD_CONFIG_NAME,
  PING_LIMIT_S,
  avatarArgv,
  avatarBytes,
  avatarLabel,
  avatarMade,
  avatarName,
  avatarScratch,
  avatarSource,
  avatarWanted,
  base64ToBytes,
  buildPanelData,
  elsewhereText,
  extractAgentFrontmatterModel,
  foreignConfigDir,
  foreignStatusText,
  has,
  healthArgv,
  healthWaitArgv,
  helpText,
  missedRelayText,
  outdatedText,
  parseHealth,
  parseLocal,
  parseProviderArgs,
  parseSubagentRef,
  pingArgv,
  pingReport,
  pluginInstallPaths,
  probeArgv,
  providerAgentSpecs,
  providerAgentOptions,
  providerReport,
  providerTierModels,
  rasterCells,
  reachedRelay,
  relayAgent,
  resolveTierModel,
  routerIsStale,
  routerScript,
  routerUrl,
  sessionArgv,
  setupBrief,
  setupCliArgv,
  setupCommandArgs,
  setupScript,
  spawnedElsewhere,
  staleStatusText,
  startArgv,
  startFailedText,
  statusFields,
  statusFile,
  statusText,
  switchedText,
  toggleArgv,
  type AvatarAim,
  type AvatarWant,
  type ClaudeTier,
  type Health,
  type LocalCfg,
  type StatusFields,
} from './logic'
import { avatarTree } from './avatar'
import { panelTree, type PanelActions } from './panel'

const panelUi = atom(
  { plugin: 'model-relay', key: 'panelUi' } as const,
  { open: false, confirmingClaude: false, pinging: false } satisfies PanelUi,
)
const panelData = atom({ plugin: 'model-relay', key: 'panelData' } as const, null)
// Change the tag when AvatarView's fields change: a value an earlier version stored outlives a reload
const avatarView = atom({ plugin: 'model-relay', key: 'avatarView' } as const, AVATAR_EMPTY, { shape: 'avatar-2' })
// Asks for a wide dock: the picture has more cells to draw glyphs in the wider it is (the engine keeps it to 45% of the terminal)
const AVATAR_PANE = 'model-relay-avatar'
const AVATAR_OPEN = { id: AVATAR_PANE, title: 'model-relay avatar', columns: 80 }

let ticking = false
let shownStatus: string | undefined = ''
let statusBar = false // the config's "statusBar", read each tick
let writtenStatus = '' // path and line last written, so a new session id writes its own file at once
let statusDir: string | undefined
let writtenStatusAt = 0
let lastStart = 0
let direct = false // this session bypasses a dead router and talks to Anthropic itself
let startFailed = false // the router was started and did not answer; said once until it answers again
let registeredSig: string | null = null
let pluginVersion: string | null = null
let lastStaleTry = 0
let staleBusy = false // the router runs older code but was answering a request when we last tried to replace it
let outdatedTold = false // the toast about an older config, once per session
// The providers our own router last reported; kept through an outage so a model-relay:<name> spawn still gets its model
let knownProviders: Record<string, string> = {}
let knownProviderModels: Record<string, ProviderModelOption[]> = {}
let currentSessionProvider: string | null = null
let currentSessionModel: string | null = null
let knownTierModels: Record<string, Partial<Record<ClaudeTier, string>>> = {}
const agentFrontmatterCache = new Map<string, string | null>()
const AGENT_FRONTMATTER_CACHE_SIZE = 128
// model-relay:<name> subagents started and not finished yet, by agentId: checked against the router when their turn ends
const pending = new Map<string, { name: string; model: string; since: number }>()
let avatarEntries: Record<string, AvatarEntry> = {} // the config's "avatars", read each tick
let avatarAim: AvatarAim = AVATAR_START // what the avatar pane is asked to show; its view catches up
let avatarBusy = false // a conversion is running: one at a time
let avatarSwitch: boolean | null = null // the config's "avatarPane" (with pictures to show) as last followed; null before the first tick
// The last pictures made, by what they were made from, so switching back to a model draws at once; reopening the pane empties it
const avatarMemo = new Map<string, string>()
const AVATAR_MEMO_SIZE = 8

const COMMAND_WORDS = ['claude', 'status', 'help', 'ping', 'setup', 'doctor', 'restart', 'failover', 'retry', 'rc', 'alias', 'avatar']

async function myVersion($: EngineInterface): Promise<string> {
  if (pluginVersion === null) {
    try {
      pluginVersion = String(JSON.parse(await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`)).version ?? '')
    } catch {
      pluginVersion = ''
    }
  }
  return pluginVersion
}

// One model-relay:<name> agent per provider, and the provider names in /provider's hint; redone when the router's list changes
async function syncProviders(
  $: EngineInterface,
  providers: Record<string, string>,
  providerModels: Record<string, ProviderModelOption[]> = {},
): Promise<void> {
  knownProviders = providers
  knownProviderModels = providerModels
  let options: ReturnType<typeof providerAgentOptions> = {}
  try {
    const rawCfg = JSON.parse(await $.fs.read(`${await configDir($)}/${CONFIG_NAME}`)) as unknown
    options = providerAgentOptions(rawCfg)
    knownTierModels = providerTierModels(rawCfg)
  } catch {
    knownTierModels = {}
  }
  const specs = providerAgentSpecs(providers, options, knownProviderModels)
  const sig = JSON.stringify(specs)
  if (sig === registeredSig) return
  const plain = providerAgentSpecs(providers, {}, knownProviderModels)
  for (const [i, spec] of specs.entries()) {
    const ok = await $.agent.register(spec).then(() => true, () => false)
    // Claude Code refused this provider's "agent" fields: keep the agent with the defaults rather than lose it
    if (!ok && JSON.stringify(spec) !== JSON.stringify(plain[i])) {
      await $.agent.register(plain[i]!).catch(() => undefined)
      const lang = await detectLang($)
      $.ui.toast(lang === 'en'
        ? `Claude Code refused providers.${spec.name}.agent in model-relay.json; model-relay:${spec.name} uses the defaults`
        : `Claude Code 不接受 model-relay.json 的 providers.${spec.name}.agent，model-relay:${spec.name} 先用預設值`)
    }
  }
  await $.command.register({
    name: 'provider',
    description: '切換這個視窗的模型（不帶參數開面板，/provider help 看全部指令）',
    argumentHint: `[${[...Object.keys(providers), ...COMMAND_WORDS].join('|')}]`,
  })
  registeredSig = sig
}

async function isWindows($: EngineInterface): Promise<boolean> {
  const os = await $.env.get('OS')
  const up = await $.env.get('USERPROFILE')
  return Boolean((os && /windows/i.test(os)) || up)
}

async function detectLang($: EngineInterface): Promise<'zh' | 'en'> {
  try {
    const s = await $.settings.read()
    const lang = String((s as Record<string, unknown>)?.language ?? '')
    if (/zh|繁體|中文|traditional/i.test(lang)) return 'zh'
    if (/en|english/i.test(lang)) return 'en'
  } catch {}
  return 'zh'
}

async function configDir($: EngineInterface): Promise<string> {
  const dir = await $.env.get('CLAUDE_CONFIG_DIR')
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME')) || ''
  return (dir || `${home}/.claude`).replace(/\\/g, '/')
}

async function readLocal($: EngineInterface): Promise<LocalCfg | null> {
  const base = await configDir($)
  const read = async (name: string) => JSON.parse(await $.fs.read(`${base}/${name}`)) as unknown
  let cfg: LocalCfg | null = null
  try {
    cfg = parseLocal(await read(CONFIG_NAME))
  } catch {}
  if (!cfg) {
    try {
      cfg = parseLocal(await read(OLD_CONFIG_NAME), true)
    } catch {}
  }
  if (cfg) {
    statusBar = cfg.statusBar
    avatarEntries = cfg.avatars
  }
  return cfg
}

async function health($: EngineInterface, cfg: LocalCfg): Promise<Health | null> {
  try {
    const win = await isWindows($)
    const r = await $.process.run(healthArgv(cfg, await $.session.id(), win), { timeoutMs: 5000 })
    return r.exitCode === 0 ? parseHealth(r.stdout) : null
  } catch {
    return null
  }
}

const routerWritesStatus = (h: Health | null) => h?.statusWriter === 'router'

function sessionError(stdout: string, lang: 'zh' | 'en'): string {
  try {
    const j = JSON.parse(stdout) as { error?: { message?: string } }
    const msg = typeof j?.error?.message === 'string' ? j.error.message.replace(/^model-relay router:\s*/, '').trim() : ''
    if (msg) return msg
  } catch {}
  return lang === 'en' ? 'Relay did not respond; nothing changed.' : '轉發站沒有回應，沒有改變。'
}

// Writes this session's relay state for statusline tools (statusFields), when it changes and at least daily so the
// router's sweep of week-old files never takes a live session's; skipped when the router itself is the sole writer
// (SEC-01). Then draws the plugin status line when the config asks for it ("statusBar": true).
async function showStatus($: EngineInterface, text: string, fields: StatusFields, skipFileWrite = false): Promise<void> {
  if (!skipFileWrite) {
    // the session id is asked each time: /clear and an in-process resume go on under a new one without session.start
    statusDir ??= await configDir($)
    const file = statusFile(statusDir, await $.session.id(), fields)
    if (file && (`${file.path}\n${file.line}` !== writtenStatus || Date.now() - writtenStatusAt > 86400000)) {
      try {
        await $.fs.write(file.path, file.line)
        writtenStatus = `${file.path}\n${file.line}`
        writtenStatusAt = Date.now()
      } catch {}
    }
  }
  const shown = statusBar ? text : undefined
  if (shown === shownStatus) return
  shownStatus = shown
  $.ui.status(shown)
}

// One avatar view from what is wanted: the pixels from ffmpeg as cells, or a view that says why there are none
async function makeAvatar($: EngineInterface, want: AvatarWant): Promise<AvatarView> {
  const view: AvatarView = { ...want, cells: null, error: null }
  if (!want.entry) return { ...view, error: 'unset' }
  if (want.cols < 1) return view
  const key = JSON.stringify([want.entry, want.mode, want.cols, want.rows])
  const known = avatarMemo.get(key)
  if (known) return { ...view, cells: known }
  try {
    const dir = await configDir($)
    const out = avatarScratch(dir, await $.session.id())
    await $.fs.write(out, '') // makes the folder ffmpeg writes into
    const run = await $.process.run(avatarArgv(avatarSource(dir, want.entry.image), out, want.mode, want.entry.head, want.cols, want.rows), { timeoutMs: 20000 })
    if (run.exitCode !== 0) return { ...view, error: 'failed' }
    const rgba = base64ToBytes((await $.fs.read(out, { as: 'bytes' })).base64)
    await $.fs.write(out, '').catch(() => undefined) // the pixels are held now; one empty file per window stays
    if (rgba.length !== avatarBytes(want.cols, want.rows)) return { ...view, error: 'failed' }
    const cells = rasterCells(rgba, want.cols, want.rows)
    avatarMemo.set(key, cells)
    if (avatarMemo.size > AVATAR_MEMO_SIZE) avatarMemo.delete(avatarMemo.keys().next().value!)
    return { ...view, cells }
  } catch {
    return { ...view, error: 'failed' }
  }
}

// Brings the avatar view up to what is wanted, one conversion at a time. A result is kept only if the wish did not move
// while ffmpeg ran, and the loop then goes round for the new wish; the pass limit is only a stop for a loop that cannot end.
async function pumpAvatar($: EngineInterface): Promise<void> {
  if (avatarBusy) return
  avatarBusy = true
  try {
    for (let pass = 0; pass < 8; pass++) {
      const have = await read($, avatarView)
      if (avatarMade(have, avatarWanted(avatarAim, avatarEntries))) return
      const view = await makeAvatar($, avatarWanted(avatarAim, avatarEntries))
      if (avatarMade(view, avatarWanted(avatarAim, avatarEntries))) await update($, avatarView, () => view)
    }
  } catch {
  } finally {
    avatarBusy = false
  }
}

// Points the avatar pane at the persona this window talks to now. Until the pane has drawn once there is no body to
// convert for, and its first draw starts the conversion.
function followAvatar($: EngineInterface, h: Health | null, foreign = false): void {
  const name = avatarName(h, foreign)
  avatarAim = { ...avatarAim, name, label: avatarLabel(name, h?.providers ?? {}) }
  if (avatarAim.body) void pumpAvatar($)
}

// The pane's draw is what tells the body its picture goes in
function sizeAvatar($: EngineInterface, props: { bodyColumns: number; placement: 'dock' | 'inline'; scroll: { bodyRows: number } }): void {
  avatarAim = { ...avatarAim, body: { placement: props.placement, columns: props.bodyColumns, rows: props.scroll.bodyRows } }
  void pumpAvatar($)
}

// A reopened pane tries again: the image may have changed, or ffmpeg got onto PATH
async function openAvatar($: EngineInterface): Promise<UiOpenResult> {
  avatarMemo.clear()
  await update($, avatarView, () => AVATAR_EMPTY)
  return $.ui.open(AVATAR_OPEN)
}

async function closeAvatar($: EngineInterface): Promise<void> {
  avatarAim = { ...avatarAim, body: null }
  await $.ui.close({ id: AVATAR_PANE }).catch(() => undefined)
}

// The "avatarPane" switch every window shares: turned on (or found on at the start) it opens the pane here, turned off it
// closes it, within a tick of the change. Unchanged, it leaves alone a pane /provider avatar opened or closed.
async function followAvatarSwitch($: EngineInterface, cfg: LocalCfg): Promise<void> {
  const on = cfg.avatarPane && Object.keys(cfg.avatars).length > 0
  if (on === avatarSwitch) return
  const was = avatarSwitch
  avatarSwitch = on
  if (on) await openAvatar($).catch(() => undefined)
  else if (was) await closeAvatar($)
}

// /provider avatar closes the pane when it is drawn and opens it otherwise; a command is the person asking, so it is placed at any width
async function toggleAvatar($: EngineInterface, lang: 'zh' | 'en'): Promise<string> {
  const en = lang === 'en'
  if ((await $.ui.panes()).some((p) => p.id === AVATAR_PANE && p.isPlaced)) {
    await closeAvatar($)
    return en ? 'Avatar pane closed.' : '頭像面板已關閉。'
  }
  const opened = await openAvatar($)
  if (opened.isPlaced) return en ? 'Avatar pane open.' : '頭像面板已開啟。'
  return en ? `Avatar pane is open but not drawn yet: ${opened.reason}` : `頭像面板已開啟，但還沒畫出來：${opened.reason}`
}

async function syncPanelData($: EngineInterface, cfg: LocalCfg, h: Health | null, lang: 'zh' | 'en'): Promise<void> {
  try {
    const ui = await read($, panelUi)
    if (!ui.open) return
    const snap = buildPanelData(h, cfg.port, direct, lang, Date.now(), cfg.outdated)
    await update($, panelData, () => snap)
  } catch {}
}

async function setPanelNote($: EngineInterface, note: PanelNote | undefined): Promise<void> {
  try {
    await update($, panelUi, ({ confirmingClaude: _c, confirmingProxy: _p, note: _n, ...u }) => (note ? { ...u, confirmingClaude: false, note } : { ...u, confirmingClaude: false }))
  } catch {}
}

// Opened fresh each time: no note or open confirmation from last time, the shared settings folded away
async function openPanel($: EngineInterface, cfg: LocalCfg, h: Health | null, lang: 'zh' | 'en'): Promise<void> {
  await update($, panelData, () => buildPanelData(h, cfg.port, direct, lang, Date.now(), cfg.outdated))
  await update($, panelUi, ({ note: _n, ...u }) => ({ ...u, open: true, confirmingClaude: false, confirmingProxy: false, showSettings: false }))
}

function rememberSession(h: Health | null, fallbackProvider?: string, fallbackModel?: string): void {
  const provider = (h?.session || fallbackProvider || '').trim().toLowerCase() || null
  currentSessionProvider = provider
  currentSessionModel =
    (h as { sessionModel?: string } | null)?.sessionModel ||
    fallbackModel ||
    (provider && h && has(h.providers, provider) ? h.providers[provider]! : null) ||
    (provider && has(knownProviders, provider) ? knownProviders[provider]! : null) ||
    null
}

function setFrontmatterCache(key: string, val: string | null): void {
  if (agentFrontmatterCache.has(key)) agentFrontmatterCache.delete(key)
  agentFrontmatterCache.set(key, val)
  if (agentFrontmatterCache.size > AGENT_FRONTMATTER_CACHE_SIZE) {
    agentFrontmatterCache.delete(agentFrontmatterCache.keys().next().value!)
  }
}

async function lookupAgentFrontmatterModel($: EngineInterface, subagentType: string, cwd?: string): Promise<string | null> {
  const ref = parseSubagentRef(subagentType)
  if (!ref) return null
  const cacheKey = `${cwd || ''}\0${subagentType.trim().toLowerCase()}`
  if (agentFrontmatterCache.has(cacheKey)) return agentFrontmatterCache.get(cacheKey) ?? null

  let found: string | null = null
  try {
    const cfgDir = await configDir($)
    if (ref.kind === 'plugin') {
      const installedRaw = JSON.parse(await $.fs.read(`${cfgDir}/plugins/installed_plugins.json`)) as unknown
      for (const installPath of pluginInstallPaths(installedRaw, ref.plugin, cwd)) {
        try {
          const md = await $.fs.read(`${installPath.replace(/\\/g, '/').replace(/\/+$/, '')}/agents/${ref.agent}.md`)
          found = extractAgentFrontmatterModel(md)
          break
        } catch {}
      }
    } else {
      const normCwd = cwd ? cwd.replace(/\\/g, '/').replace(/\/+$/, '') : ''
      const candidates = [
        ...(normCwd ? [`${normCwd}/.claude/agents/${ref.agent}.md`] : []),
        `${cfgDir}/agents/${ref.agent}.md`,
      ]
      for (const file of candidates) {
        try {
          const md = await $.fs.read(file)
          found = extractAgentFrontmatterModel(md)
          break
        } catch {}
      }
    }
  } catch {}
  setFrontmatterCache(cacheKey, found)
  return found
}

// Our router answered: it is the one source of what providers exist
async function ours($: EngineInterface, cfg: LocalCfg, h: Health, lang: 'zh' | 'en'): Promise<void> {
  startFailed = false
  await syncProviders($, h.providers, h.providerModels)
  rememberSession(h)
  await syncPanelData($, cfg, h, lang)
  followAvatar($, h)
}

// Keeps the router alive; when it cannot be brought back, this session talks to
// Anthropic directly until the router answers again.
async function tick($: EngineInterface): Promise<void> {
  if (ticking) return
  ticking = true
  try {
    const cfg = await readLocal($)
    if (!cfg) return
    await followAvatarSwitch($, cfg)
    const lang = await detectLang($)
    const seen = await health($, cfg)
    // Another config dir's router on our port is not ours: never route through it, same as a router that is down
    const other = foreignConfigDir(seen, await configDir($), await isWindows($))
    if (other) {
      if (!direct && (await $.env.get('ANTHROPIC_BASE_URL')) === routerUrl(cfg)) {
        direct = true
        await $.env.set('ANTHROPIC_BASE_URL', undefined)
        $.ui.toast(lang === 'en' ? `Port ${cfg.port} belongs to another relay (${other}); connected directly to Claude` : `連接埠 ${cfg.port} 屬於另一個轉發站（${other}），主線直連 Claude`)
      }
      await showStatus($, foreignStatusText(other, lang), statusFields(null, direct, true))
      followAvatar($, null, true)
      return
    }
    const h = seen
    if (cfg.outdated && !outdatedTold) {
      outdatedTold = true
      $.ui.toast(outdatedText(lang))
    }
    // `plugin update` leaves the old router running, and the hook only starts one when none answers; replace it here,
    // but only while it answers nothing (setup.mjs restart --if-idle), so no other session loses a reply. A router from
    // 0.6.0 or earlier cannot report that, so it is only pointed out: /provider restart is the person's call. With an
    // older config nothing is replaced: the router that answers may be the last one that still reads it.
    const stale = !cfg.outdated && routerIsStale(h, await myVersion($))
    if (!stale) staleBusy = false
    else if (h && typeof h.inflight !== 'number') {
      if (!staleBusy) $.ui.toast(staleStatusText(lang))
      staleBusy = true
    } else if (Date.now() - lastStaleTry > 60000) {
      lastStaleTry = Date.now()
      const r = await $.process.run([cfg.nodePath, setupScript($.plugin.root), 'restart', '--if-stale', '--if-idle'], { timeoutMs: 30000 }).catch(() => null)
      staleBusy = r?.exitCode === 3
      if (r?.exitCode === 0) {
        $.ui.toast(lang === 'en' ? 'The relay was restarted to run this plugin version' : '轉發站已重啟，改跑這個外掛版本的程式')
        return // the next tick reads the new router
      }
    }
    if (h) {
      if (direct) {
        direct = false
        await $.env.set('ANTHROPIC_BASE_URL', routerUrl(cfg))
        $.ui.toast(lang === 'en' ? 'Relay recovered; routing through local relay' : '轉發站恢復，主線重新經由轉發站')
      }
      const note = cfg.outdated ? outdatedText(lang) : staleBusy ? staleStatusText(lang) : ''
      await showStatus($, note ? `${statusText(h, false, lang)} · ${note}` : statusText(h, false, lang), statusFields(h, false), routerWritesStatus(h))
      await ours($, cfg, h, lang)
      return
    }
    // This version's router does not read an older config, so none is started for one
    if (!cfg.outdated && Date.now() - lastStart > 15000) {
      lastStart = Date.now()
      const win = await isWindows($)
      const dir = await configDir($)
      await $.process.run(startArgv(cfg, routerScript($.plugin.root), dir, win), { timeoutMs: 15000 }).catch(() => undefined)
      const up = await $.process.run(healthWaitArgv(cfg, await $.session.id(), win), { timeoutMs: 20000 }).catch(() => null)
      const h2 = up && up.exitCode === 0 ? parseHealth(up.stdout) : null
      if (h2) {
        await showStatus($, statusText(h2, false, lang), statusFields(h2, false), routerWritesStatus(h2))
        await ours($, cfg, h2, lang)
        return
      }
      if (!startFailed) {
        startFailed = true
        $.ui.toast(startFailedText(dir, lang))
      }
    }
    if (!direct && (await $.env.get('ANTHROPIC_BASE_URL')) === routerUrl(cfg)) {
      direct = true
      await $.env.set('ANTHROPIC_BASE_URL', undefined)
    }
    await showStatus($, cfg.outdated ? `${statusText(null, direct, lang)} · ${outdatedText(lang)}` : statusText(null, direct, lang), statusFields(null, direct))
    await syncPanelData($, cfg, null, lang)
    followAvatar($, null)
  } finally {
    ticking = false
  }
}

// After a model-relay:<name> subagent's turn: a router that reports what reached it says whether its model did
async function checkReached($: EngineInterface, p: { name: string; model: string; since: number }): Promise<void> {
  const cfg = await readLocal($)
  if (!cfg) return
  if (reachedRelay(await health($, cfg), p.model, p.since) === false) $.ui.toast(missedRelayText(p.name, p.model, await detectLang($)))
}

function panelActions($: EngineInterface): PanelActions {
  const good = (text: string): PanelNote => ({ text, ok: true })
  const bad = (text: string): PanelNote => ({ text, ok: false })
  const run = (work: () => Promise<PanelNote | undefined>) => {
    void work()
      .catch((err) => bad(String(err)))
      .then(async (note) => {
        const cfg = await readLocal($)
        if (cfg) {
          const lang = await detectLang($)
          const h = await health($, cfg)
          if (h) {
            await showStatus($, statusText(h, false, lang), statusFields(h, false), routerWritesStatus(h))
            followAvatar($, h)
          }
          await syncPanelData($, cfg, h, lang)
        }
        await setPanelNote($, note)
      })
  }
  const close = () => update($, panelUi, (u) => ({ ...u, open: false, confirmingClaude: false, confirmingProxy: false }))
  return {
    // A switch that took is the panel's job done: it closes, and a toast (and the status line, when on) says where this window goes now
    switchTo: (target, opts) =>
      run(async () => {
        const cfg = await readLocal($)
        const lang = await detectLang($)
        if (!cfg) return bad(lang === 'en' ? 'Config missing.' : '設定檔不存在。')
        const win = await isWindows($)
        const r = await $.process.run(sessionArgv(cfg, await $.session.id(), target, win, opts), { timeoutMs: 8000 }).catch(() => null)
        if (!r || r.exitCode !== 0 || !r.stdout.includes('"ok":true')) {
          return bad(r && r.exitCode === 0 ? sessionError(r.stdout, lang) : (lang === 'en' ? 'Relay did not respond; nothing changed.' : '轉發站沒有回應，沒有改變。'))
        }
        let respModel = ''
        let respEffort: string | null = null
        try {
          const parsed = JSON.parse(r.stdout) as { model?: unknown; effort?: unknown }
          if (typeof parsed.model === 'string') respModel = parsed.model
          if (typeof parsed.effort === 'string') respEffort = parsed.effort
        } catch {}
        const h = await health($, cfg)
        rememberSession(h, target)
        await close()
        const modelShown = respModel || h?.sessionModel || (h && has(h.providers, target) ? h.providers[target]! : target)
        const effortShown = respEffort ?? h?.sessionEffort ?? null
        $.ui.toast(switchedText(target, modelShown, lang, effortShown))
        return undefined
      }),
    askClaude: (ask) => {
      void update($, panelUi, ({ note: _n, ...u }) => ({ ...u, confirmingClaude: ask }))
    },
    // The rows show what each test came to, so a test that ran needs no note of its own
    ping: () =>
      run(async () => {
        const ui = await read($, panelUi)
        if (ui.pinging) return undefined
        const cfg = await readLocal($)
        const lang = await detectLang($)
        if (!cfg) return undefined
        await update($, panelUi, ({ note: _n, ...u }) => ({ ...u, pinging: true }))
        try {
          const win = await isWindows($)
          const r = await $.process.run(pingArgv(cfg, '', win), { timeoutMs: (PING_LIMIT_S + 5) * 1000 }).catch(() => null)
          if (!r || r.exitCode !== 0) return bad(lang === 'en' ? 'Test failed: relay unreachable.' : '測試失敗：轉發站未回應。')
          return undefined
        } finally {
          await update($, panelUi, (u) => ({ ...u, pinging: false }))
        }
      }),
    probe: () =>
      run(async () => {
        const cfg = await readLocal($)
        const lang = await detectLang($)
        if (!cfg) return undefined
        const win = await isWindows($)
        await $.process.run(probeArgv(cfg, win), { timeoutMs: 5000 }).catch(() => null)
        return good(lang === 'en' ? '✓ Cooldown reset; the next new session tries Claude.' : '✓ 已重置冷卻，下一個新對話會先試 Claude。')
      }),
    settings: (show) => {
      void update($, panelUi, ({ note: _n, ...u }) => ({ ...u, showSettings: show, confirmingProxy: false }))
    },
    askProxy: (ask) => {
      void update($, panelUi, ({ note: _n, ...u }) => ({ ...u, confirmingProxy: ask }))
    },
    toggle: (which, on) =>
      run(async () => {
        const cfg = await readLocal($)
        const lang = await detectLang($)
        if (!cfg) return bad(lang === 'en' ? 'Config missing.' : '設定檔不存在。')
        const argv = toggleArgv(cfg, setupScript($.plugin.root), which, on)
        // The proxy switch restarts the router and tests the certificate, which takes a few seconds
        const r = await $.process.run(argv, { timeoutMs: which === 'proxy' ? 60000 : 15000 }).catch(() => null)
        if (!r || r.exitCode !== 0) {
          const why = (r?.stderr || r?.stdout || '').trim().split(/\r?\n/).pop() ?? ''
          return bad(lang === 'en' ? `Not changed: ${why || 'setup command failed'}` : `沒有變更：${why || '設定指令失敗'}`)
        }
        if (which === 'proxy') {
          return good(on
            ? (lang === 'en' ? '✓ Remote Control on; new Claude Code sessions use it.' : '✓ 已開啟手機遙控；開新的 Claude Code 對話後生效。')
            : (lang === 'en' ? '✓ Remote Control off; sessions already in proxy mode lose their connection.' : '✓ 已關閉手機遙控；已在代理模式執行的對話會斷線。'))
        }
        const name = which === 'failover' ? (lang === 'en' ? '429 failover' : '429 備援') : lang === 'en' ? 'Retry' : '失敗重試'
        return good(lang === 'en' ? `✓ ${name} ${on ? 'on' : 'off'} from the next request.` : `✓ ${name}已${on ? '開啟' : '關閉'}，下一個請求起生效。`)
      }),
    close: () => {
      void close()
    },
  }
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    await syncProviders($, {}) // /provider exists even before the router answers; tick adds the providers
    await tick($)
    $.clock.every(10000, () => {
      void tick($).catch(() => {})
    })
    return next(e)
  })

  on('agent.spawn', async ($, e, next) => {
    if (e.fork || e.resume) return next(e)
    const relay = relayAgent(e.subagentType, knownProviders, e.model, knownProviderModels)
    let tiered: string | null = null
    if (!relay && currentSessionProvider && currentSessionProvider !== 'claude' && has(knownTierModels, currentSessionProvider)) {
      try {
        const frontmatterModel = e.model ? null : await lookupAgentFrontmatterModel($, e.subagentType, e.cwd)
        tiered = resolveTierModel({
          activeProvider: currentSessionProvider,
          activeModel: currentSessionModel || (has(knownProviders, currentSessionProvider) ? knownProviders[currentSessionProvider]! : null),
          tierModels: knownTierModels,
          subagentType: e.subagentType,
          explicitModel: e.model,
          frontmatterModel,
        })
      } catch {
        tiered = null
      }
    }
    const target = relay ?? (tiered ? { name: currentSessionProvider!, model: tiered } : null)
    if (!target) return next(e)
    const since = Date.now()
    const r = await next({ ...e, model: target.model })
    try {
      if (spawnedElsewhere(target.model, r.model)) $.ui.toast(elsewhereText(target.name, target.model, r.model ?? '', await detectLang($)))
      else if (r.agentId) {
        pending.set(r.agentId, { ...target, since })
        if (pending.size > 50) pending.delete(pending.keys().next().value!)
      }
    } catch {}
    return r
  }).catch(($, e, next) => (next.called ? next(e) : { deny: 'model-relay agent.spawn failed' }))

  on('turn.complete', ($, e, next) => {
    const p = e.agentId ? pending.get(e.agentId) : undefined
    if (p && e.agentId) {
      pending.delete(e.agentId)
      if (!e.isAborted) void checkReached($, p).catch(() => {})
    }
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    try {
      const ui = await read($, panelUi)
      const data = ui.open && !e.props.hasSurvey ? await read($, panelData) : null
      return data
        ? panelTree($.ui.resolve(e), { ...data, ...ui, columns: e.props.bodyColumns }, panelActions($))
        : next(e)
    } catch {
      return next(e)
    }
  })

  on('ui.render', { component: 'Pane', requestId: AVATAR_PANE }, async ($, e, next) => {
    try {
      sizeAvatar($, e.props)
      return avatarTree($.ui.resolve(e), await read($, avatarView), e.props.bodyColumns, await detectLang($))
    } catch {
      return next(e)
    }
  })

  on('command.run', { command: 'provider' }, async ($, e) => {
    const cfg = await readLocal($)
    const lang = await detectLang($)
    const arg = e.args.trim().toLowerCase()
    // First-run setup works without a config, and without knowing where the plugin was installed
    const first = arg.split(/\s+/)[0] ?? ''
    if (first === 'setup') {
      const goal = e.args.trim().slice('setup'.length).trim()
      void $.prompt.submit({ text: setupBrief(setupScript($.plugin.root), cfg?.nodePath ?? 'node', goal, !!cfg, lang) })
      return { text: lang === 'en' ? 'Handing setup to Claude…' : '已交給 Claude 協助設定…' }
    }
    if (first === 'init' || first === 'doctor' || first === 'presets' || first === 'restart') {
      const r = await $.process.run([cfg?.nodePath ?? 'node', setupScript($.plugin.root), ...setupCommandArgs(first, arg)], { timeoutMs: 60000 }).catch(() => null)
      const out = ((r?.stdout || '') + (r?.stderr || '')).trim()
      return { text: out || (lang === 'en' ? 'Setup command did not respond.' : '設定指令沒有回應。') }
    }
    if (arg === 'help') return { text: helpText(Object.keys(knownProviders), lang) }
    if (!cfg) {
      return {
        text: lang === 'en'
          ? 'There is no model-relay.json yet. Run /provider setup to let Claude walk you through it, or /provider init to create an empty one.'
          : '還沒有 model-relay.json。執行 /provider setup 讓 Claude 帶你設定，或 /provider init 建立一個空的設定檔。',
      }
    }
    const win = await isWindows($)

    // Bare `/provider` opens the panel and says only that; `panel` toggles it
    if (arg === '' || arg === 'panel') {
      if (arg === 'panel' && (await read($, panelUi)).open) {
        await update($, panelUi, (u) => ({ ...u, open: false, confirmingClaude: false, confirmingProxy: false }))
        return { text: lang === 'en' ? 'Panel closed.' : '面板已關閉。' }
      }
      await openPanel($, cfg, await health($, cfg), lang)
      const opened = lang === 'en' ? 'Panel open above the prompt (all commands: /provider help)' : '面板已開在輸入框上方（所有指令：/provider help）'
      return { text: cfg.outdated ? `${outdatedText(lang)}\n${opened}` : opened }
    }

    if (arg === 'status') {
      return { text: `${cfg.outdated ? `${outdatedText(lang)}\n\n` : ''}${providerReport(await health($, cfg), Date.now(), lang)}` }
    }

    if (arg === 'avatar') return { text: await toggleAvatar($, lang) }

    if (arg === 'ping') {
      await $.process.run(pingArgv(cfg, '', win), { timeoutMs: (PING_LIMIT_S + 5) * 1000 }).catch(() => null)
      const h = await health($, cfg)
      await syncPanelData($, cfg, h, lang)
      return { text: pingReport(h, lang) }
    }

    if (arg === 'probe') {
      const r = await $.process.run(probeArgv(cfg, win), { timeoutMs: 5000 }).catch(() => null)
      await syncPanelData($, cfg, await health($, cfg), lang)
      if (!r || r.exitCode !== 0) return { text: lang === 'en' ? 'Relay did not respond; nothing changed.' : '轉發站沒有回應，沒有改變。' }
      return { text: lang === 'en' ? '✓ 429 cooldown reset; the next new session tries Claude.' : '✓ 已重置 429 冷卻，下一個新對話會先試 Claude。' }
    }

    const parts = arg.split(/\s+/).filter(Boolean)
    const head = parts[0] ?? ''
    // /provider avatar on|off: the switch every window shares, written to the config and followed here at once
    if (head === 'avatar') {
      const r = await $.process.run(setupCliArgv(cfg, setupScript($.plugin.root), ['set', 'avatarPane', parts[1] ?? '']), { timeoutMs: 15000 }).catch(() => null)
      const out = ((r?.stdout || '') + (r?.stderr || '')).trim()
      const cfgNext = (await readLocal($)) ?? cfg
      await followAvatarSwitch($, cfgNext)
      const none = cfgNext.avatarPane && Object.keys(cfgNext.avatars).length === 0
      const hint = none ? (lang === 'en' ? '\nThere is no picture to show yet: add "avatars" to model-relay.json (see the README).' : '\n還沒有可顯示的頭像：在 model-relay.json 加上 "avatars"（見 README）。') : ''
      return { text: (out || (lang === 'en' ? 'Setup command did not respond.' : '設定指令沒有回應。')) + hint }
    }
    if (head === 'alias' || head === 'failover' || head === 'retry' || head === 'rc' || head === 'proxy') {
      const script = setupScript($.plugin.root)
      let cliArgs: string[]
      if (head === 'alias') {
        cliArgs = ['alias', ...parts.slice(1)]
      } else if (head === 'failover') {
        const val = parts[1] ?? ''
        const isBool = ['on', 'off', 'true', 'false', '1', '0'].includes(val)
        cliArgs = val ? ['set', isBool ? 'failover.enabled' : 'failover.chain', val] : ['providers']
      } else if (head === 'retry') {
        cliArgs = parts[1] ? ['set', 'retry.enabled', parts[1]] : ['providers']
      } else {
        const val = parts[1] ?? 'status'
        const sub = ['on', 'enable', 'true', '1'].includes(val)
          ? 'enable'
          : ['off', 'disable', 'false', '0'].includes(val)
            ? 'disable'
            : val
        cliArgs = sub === 'enable' || sub === 'disable' ? ['proxy', sub, '--go'] : ['proxy', sub]
      }
      const r = await $.process.run(setupCliArgv(cfg, script, cliArgs), { timeoutMs: head === 'rc' || head === 'proxy' ? 60000 : 15000 }).catch(() => null)
      const out = ((r?.stdout || '') + (r?.stderr || '')).trim()
      const cfgNext = (await readLocal($)) ?? cfg
      const h = await health($, cfgNext)
      if (h) {
        await showStatus($, statusText(h, false, lang), statusFields(h, false), routerWritesStatus(h))
        followAvatar($, h)
      }
      await syncPanelData($, cfgNext, h, lang)
      return { text: out || (lang === 'en' ? 'Setup command did not respond.' : '設定指令沒有回應。') }
    }

    const h0 = await health($, cfg)
    const providers = h0?.providers ?? {}
    const target = head
    const extra = parts.slice(1)
    if (target === 'claude' || has(providers, target)) {
      const opts = target === 'claude'
        ? (extra.length ? { model: extra[0], ...(extra[1] ? { effort: extra[1] } : {}) } : undefined)
        : parseProviderArgs(extra, h0?.providerModels && has(h0.providerModels, target) ? h0.providerModels[target] : undefined)
      const r = await $.process.run(sessionArgv(cfg, await $.session.id(), target, win, opts), { timeoutMs: 8000 }).catch(() => null)
      if (!r || r.exitCode !== 0 || !r.stdout.includes('"ok":true')) {
        return { text: r && r.exitCode === 0 ? sessionError(r.stdout, lang) : (lang === 'en' ? 'Relay did not respond; nothing changed.' : '轉發站沒有回應，沒有改變。') }
      }
      let respModel = ''
      let respEffort: string | null = null
      try {
        const parsed = JSON.parse(r.stdout) as { model?: unknown; effort?: unknown }
        if (typeof parsed.model === 'string') respModel = parsed.model
        if (typeof parsed.effort === 'string') respEffort = parsed.effort
      } catch {}
      const h = await health($, cfg)
      rememberSession(h, arg)
      if (h) {
        await showStatus($, statusText(h, false, lang), statusFields(h, false), routerWritesStatus(h))
        followAvatar($, h)
      }
      await syncPanelData($, cfg, h, lang)
      const modelShown = respModel || h?.sessionModel || providers[target] || target
      const effortShown = respEffort ?? h?.sessionEffort ?? null
      return { text: switchedText(target, modelShown, lang, effortShown) }
    }
    const names = [...Object.keys(providers), 'claude'].join(lang === 'en' ? ', ' : '、')
    return {
      text: lang === 'en'
        ? `No provider or command "${arg}". Switch with /provider <${names}>; all commands: /provider help`
        : `沒有「${arg}」這個供應商或指令。切換用 /provider <${names}>；所有指令：/provider help`,
    }
  }).catch(() => ({ text: '/provider 執行失敗，設定未變更。' }))
}
