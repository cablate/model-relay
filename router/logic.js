'use strict'
// Pure routing decisions for router.js, tested by logic.test.js (node --test).

const fs = require('fs')
const path = require('path')
const { Transform } = require('stream')
const { StringDecoder } = require('string_decoder')

const isPort = (n) => Number.isInteger(n) && n > 1024 && n < 65536

// Two spellings of one directory (symlinks, `c:\x` vs `C:\X` on Windows, 8.3 short names such as RUNNER~1) compare
// equal; the router, setup.mjs and the launcher wrapper all use this to tell whether two folders are the same one.
// fs.realpathSync.native asks the OS, which expands short names and symlinks; a path that does not exist yet (a
// link that is still to be made) gets the real path of its nearest existing ancestor with the rest appended as written.
// `win` picks the path flavour, so Windows paths are also taken apart right when this runs elsewhere (as a test does).
function realDir(d, win = process.platform === 'win32') {
  const P = win ? path.win32 : path
  const rest = []
  let cur = P.resolve(d)
  for (;;) {
    try {
      return P.join(fs.realpathSync.native(cur), ...rest)
    } catch {}
    const up = P.dirname(cur)
    if (up === cur) return P.resolve(d)
    rest.unshift(P.basename(cur))
    cur = up
  }
}
const dirKey = (d, win) => (win ? d.replace(/\\/g, '/').toLowerCase() : d)
const sameDir = (a, b, win = process.platform === 'win32') => dirKey(realDir(a, win), win) === dirKey(realDir(b, win), win)

function str(v) {
  return typeof v === 'string' && v.length > 0 ? v : null
}

function resolveToken(rawToken, env = process.env) {
  const s = str(rawToken)
  if (!s) return null
  if (s.startsWith('env:')) {
    const key = s.slice(4).trim()
    return key ? str(env[key]) : null
  }
  return s
}

// Providers whose `env:VAR` token has no value in `env`, as [{ provider, env }]; never the value itself
function unresolvedEnv(raw, env = process.env) {
  const out = []
  if (!isFormat2(raw)) return out // an older config is not used at all, so none of its keys counts as missing
  for (const [k, v] of Object.entries(isObj(raw.providers) ? raw.providers : {})) {
    const key = k.trim().toLowerCase()
    if (!key || key === 'claude' || !v || typeof v.token !== 'string' || !v.token.startsWith('env:')) continue // the keys parseCfg ignores
    const name = v.token.slice(4).trim() // empty when the token is a bare "env:"
    if (!name || !str(env[name])) out.push({ provider: key, env: name })
  }
  return out
}

// The error for "parseCfg gave nothing": names the skipped providers when unset env vars are the reason
function cfgMissingMessage(unresolved) {
  if (!unresolved.length) return 'model-relay.json is missing or invalid, or has no usable provider'
  const list = unresolved.map((u) => `${u.provider} (${u.env ? `${u.env} is unset in the router process` : 'its token "env:" names no variable'})`).join(', ')
  return `no provider is usable; skipped ${list}. Export the variable(s), then restart the router (it keeps the environment it was started with)`
}

// null for a Claude-looking model: a default ^claude would catch every Claude request and send it to this provider
function defaultPrefixRegex(name, model) {
  const clean = wireModel(model)
  const prefix = clean.split(/[-_.:/]/)[0] || name
  if (isClaudeModel(prefix)) return null
  return `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`
}

// An http(s) address that new URL() accepts, or null: anything else would throw inside a request and stop the router
function httpUrl(s) {
  if (!str(s) || !/^https?:\/\//i.test(s)) return null
  try {
    return new URL(s).hostname ? s : null
  } catch {
    return null
  }
}

// Built-in providers: each service's address and the switches it needs. The model is always the person's to name,
// because model ids go out of date.
const PRESETS = {
  zai: { baseUrl: 'https://api.z.ai/api/anthropic', matchModels: ['^glm'], stripCacheControl: false, authHeader: 'both' },
  deepseek: { baseUrl: 'https://api.deepseek.com/anthropic', matchModels: ['^deepseek'], stripCacheControl: false, authHeader: 'bearer' },
  kimi: { baseUrl: 'https://api.moonshot.ai/anthropic', matchModels: ['^kimi', '^moonshot'], stripCacheControl: false, authHeader: 'bearer' },
  minimax: { baseUrl: 'https://api.minimax.io/anthropic', matchModels: ['^minimax'], stripCacheControl: false, authHeader: 'bearer' },
  openrouter: { baseUrl: 'https://openrouter.ai/api', matchModels: ['^openrouter/'], stripCacheControl: false, authHeader: 'bearer' },
}

// Format 2 is the only layout the router reads; "setup.mjs migrate" turns an older file into it
const isFormat2 = (raw) => isObj(raw) && raw.format === 2

const EFFORT_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const MODEL_ID_RE = /^[\x21-\x7e]{1,128}$/
const STATUS_SID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const STATUS_RESERVED_SUFFIX_RE = /\.(limits|tmp)$/i

function parseEfforts(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const e = item.trim().toLowerCase()
    if (!EFFORT_RE.test(e) || seen.has(e)) continue
    seen.add(e)
    out.push(e)
  }
  return out
}

// presets: the table a "preset" (or the provider's own name) is looked up in; migrate passes the older one
function parseProvider(name, raw, env = process.env, baseRetry = parseRetryCfg(undefined), presets = PRESETS) {
  if (typeof raw !== 'object' || raw === null) return null
  const presetKey = (str(raw.preset) || name || '').toLowerCase()
  const preset = Object.hasOwn(presets, presetKey) ? presets[presetKey] : null
  const url = httpUrl(raw.baseUrl || raw.url || preset?.baseUrl)
  const token = resolveToken(raw.token, env)
  const model = str(raw.model || preset?.model)
  if (!url || !token || !model) return null

  const stripCacheControl = raw.stripCacheControl !== undefined
    ? Boolean(raw.stripCacheControl)
    : Boolean(preset?.stripCacheControl)
  const authHeader = raw.authHeader === 'bearer' || raw.authHeader === 'x-api-key' || raw.authHeader === 'both'
    ? raw.authHeader
    : (preset?.authHeader || 'bearer')

  const rawMatchers = Array.isArray(raw.matchModels) && raw.matchModels.length > 0
    ? raw.matchModels.filter((m) => typeof m === 'string' && m.length > 0)
    : (preset?.matchModels || [defaultPrefixRegex(name, model)].filter(Boolean))

  const matchRegexes = []
  for (const pat of rawMatchers) {
    try {
      matchRegexes.push(new RegExp(pat, 'i'))
    } catch {}
  }

  let launch = null
  if (typeof raw.launch === 'object' && raw.launch !== null && str(raw.launch.command)) {
    launch = {
      command: raw.launch.command,
      args: Array.isArray(raw.launch.args) ? raw.launch.args.filter((a) => typeof a === 'string') : [],
    }
  }

  const efforts = parseEfforts(raw.efforts)
  const models = []
  const seenModels = new Set()
  if (Array.isArray(raw.models)) {
    for (const item of raw.models) {
      const rawM = typeof item === 'string' ? item : isObj(item) && typeof item.model === 'string' ? item.model : ''
      const m = rawM.trim()
      if (!MODEL_ID_RE.test(m)) continue
      const key = m.toLowerCase()
      if (seenModels.has(key)) continue
      seenModels.add(key)
      const hasOwnEfforts = isObj(item) && Array.isArray(item.efforts)
      const ownEfforts = hasOwnEfforts ? parseEfforts(item.efforts) : [...efforts]
      models.push({ model: m, efforts: ownEfforts })
    }
  }
  const primaryTrimmed = model.trim()
  if (!seenModels.has(primaryTrimmed.toLowerCase())) {
    models.unshift({ model, efforts: [...efforts] })
  }

  return {
    name,
    url,
    token,
    model,
    models,
    tierModelIds: Object.entries(isObj(raw.tierModels) ? raw.tierModels : {})
      .filter(([tier]) => ['haiku', 'sonnet', 'opus', 'fable'].includes(tier.trim().toLowerCase()))
      .map(([, id]) => id)
      .filter((id) => typeof id === 'string' && id.trim() && id.trim().toLowerCase() !== 'inherit')
      .map((id) => wireModel(id.trim()).toLowerCase()),
    efforts,
    stripCacheControl,
    authHeader,
    matchSources: rawMatchers,
    matchRegexes,
    launch,
    // null: never retried; otherwise the effective retry settings (per-provider overrides merged over the global ones)
    retryCfg: baseRetry.enabled ? resolveProviderRetry(raw.retry, baseRetry) : null,
    // Who takes over when this provider cannot answer: undefined = the failover chain, null = nobody, or its own list
    fallback: raw.fallback === false ? null : Array.isArray(raw.fallback) ? dedupe(lowerNames(raw.fallback)) : undefined,
  }
}

// accountFallback.mode: "off" (the default: 0.7.5, no account window is registered) or "switch" (the launcher wrapper
// moves the whole window to another account's own login, and the router keeps that window's Claude requests out of
// main's failover). Any other value counts as "off".
const ACCOUNT_MODES = ['off', 'switch']
const accountMode = (raw) => (isObj(raw) && isObj(raw.accountFallback) && typeof raw.accountFallback.mode === 'string' ? raw.accountFallback.mode : 'off')
const ANTHROPIC_API = 'https://api.anthropic.com/'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// A name in accounts that is an ordinary own key of an object ("__proto__" and "../x" are not)
const SAFE_NAME = /^[a-z0-9][a-z0-9_.-]*$/

// accounts.<name>.configDir by name (own keys with a configDir, trimmed and lower case), as written: "~" is expanded by
// whoever reads the directory
function accountDirs(raw) {
  const accounts = isObj(raw) && isObj(raw.accounts) ? raw.accounts : {}
  return new Map(Object.entries(accounts)
    .filter(([, v]) => isObj(v) && typeof v.configDir === 'string' && v.configDir.trim())
    .map(([k, v]) => [k.trim().toLowerCase(), v.configDir.trim()]))
}

// What the router needs for windows of a second account in mode "switch" (/__account): the mode, the names in
// accounts (/__account also holds a name to SAFE_NAME), their configDir (dirs) and whether claudeUrl is Anthropic itself.
// anyClaudeUrl is for tests only: the router sets it from a global that only a `node --require` preload can define.
function accountView(raw, anyClaudeUrl = false) {
  const dirs = accountDirs(raw)
  let href = ''
  try {
    href = new URL(bareCfg(raw).claudeUrl).href
  } catch {}
  return { mode: accountMode(raw), names: new Set(dirs.keys()), dirs, claudeIsAnthropic: anyClaudeUrl || href === ANTHROPIC_API }
}

// "~" and "~/x" from the home directory; anything else resolved as it is
const expandHome = (given, home) => path.resolve(given === '~' || given.startsWith('~/') ? path.join(home, given.slice(1)) : given)

// The login file Claude Code keeps for a config dir, chosen by path and never by environment: the default dir
// <home>/.claude keeps it at <home>/.claude.json, any other dir inside itself
const loginFile = (dir, home) => (home && sameDir(dir, path.join(home, '.claude')) ? path.join(home, '.claude.json') : path.join(dir, '.claude.json'))

// A login file as a JSON object, or null. Only a regular file is read: it is opened without blocking and checked after
// opening, so a directory or a FIFO put there is never read (and never hangs the caller)
function readLoginJson(file) {
  let fd
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0))
    if (!fs.fstatSync(fd).isFile()) return null
    const j = JSON.parse(fs.readFileSync(fd, 'utf8'))
    return isObj(j) ? j : null
  } catch {
    return null
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}
const uuidOf = (v) => (typeof v === 'string' && UUID_RE.test(v) ? v.toLowerCase() : null)
// oauthAccount's accountUuid and organizationUuid of a login file (those two fields only, lower case, null when absent),
// or null when the file cannot be read. cache (file -> { mtimeMs, ids }) skips the parse while the mtime holds.
function loginIds(file, cache = null) {
  let mtimeMs
  try {
    const st = fs.statSync(file)
    if (!st.isFile()) return null
    mtimeMs = st.mtimeMs
  } catch {
    return null
  }
  const hit = cache && cache.get(file)
  if (hit && hit.mtimeMs === mtimeMs) return hit.ids
  const j = readLoginJson(file)
  const o = j && isObj(j.oauthAccount) ? j.oauthAccount : null
  const ids = j ? { accountUuid: uuidOf(o && o.accountUuid), orgUuid: uuidOf(o && o.organizationUuid) } : null
  if (cache) cache.set(file, { mtimeMs, ids })
  return ids
}

// metadata.user_id's account_uuid in a request body, lower case, or null: whose request it is
function bodyAccountUuid(bodyBuf) {
  try {
    const uid = JSON.parse(bodyBuf.toString('utf8')).metadata.user_id
    const u = typeof uid === 'string' ? JSON.parse(uid).account_uuid : undefined
    return typeof u === 'string' && UUID_RE.test(u) ? u.toLowerCase() : null
  } catch {
    return null
  }
}

// raw.retry: false (off) | undefined (use global) | { attempts, delayMs, backoff, maxDelayMs, failover } (partial override)
function resolveProviderRetry(raw, base) {
  if (raw === false) return null
  if (typeof raw !== 'object' || raw === null) return base
  if (raw.enabled === false) return null
  const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : d)
  return {
    attempts: Math.min(30, Math.floor(num(raw.attempts, base.attempts))),
    delayMs: Math.min(300000, num(raw.delayMs, base.delayMs)),
    backoff: Math.min(4, Math.max(1, num(raw.backoff, base.backoff))),
    maxDelayMs: Math.min(300000, num(raw.maxDelayMs, base.maxDelayMs)),
    failover: typeof raw.failover === 'boolean' ? raw.failover : base.failover,
    enabled: true,
  }
}

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
const lowerNames = (list) => (Array.isArray(list) ? list : []).map((n) => String(n).trim().toLowerCase()).filter((n) => n && n !== 'claude')
const dedupe = (list) => [...new Set(list)]
const DEFAULT_COOLDOWN_MS = 600000

// The settings that do not depend on any provider. An older config (no "format": 2) gets only these: the router keeps
// its port and sends everything to Claude until "setup.mjs migrate --go" rewrites the file.
function bareCfg(raw) {
  const r = isObj(raw) ? raw : {}
  const fo = isObj(r.failover) ? r.failover : {}
  const cooldownMs = typeof fo.cooldownMs === 'number' && fo.cooldownMs >= 0 ? fo.cooldownMs : DEFAULT_COOLDOWN_MS
  return {
    providers: Object.create(null),
    failoverChain: [],
    failoverProvider: null,
    port: isPort(r.port) ? r.port : 8950,
    claudeUrl: httpUrl(r.claudeUrl) || 'https://api.anthropic.com',
    failoverEnabled: fo.enabled !== false,
    cooldownMs: Math.min(7200000, Math.max(60000, cooldownMs)),
    // How long an upstream may stay silent (no bytes either way) before the request is treated as failed
    idleTimeoutMs: typeof r.idleTimeoutMs === 'number' && r.idleTimeoutMs > 0 ? Math.min(3600000, Math.max(1000, r.idleTimeoutMs)) : 300000,
    retry: parseRetryCfg(r.retry),
    proxy: parseProxyCfg(r.proxy),
  }
}

function parseCfg(raw, env = process.env) {
  if (!isFormat2(raw)) return null
  const base = bareCfg(raw)
  // No prototype: names arrive from config files, sticky state and /__session, and "constructor" or "toString"
  // must never look up an inherited Object.prototype member as if it were a provider.
  const providers = Object.create(null)
  for (const [k, v] of Object.entries(isObj(raw.providers) ? raw.providers : {})) {
    const key = k.trim().toLowerCase()
    if (!key || key === 'claude') continue
    const p = parseProvider(key, v, env, base.retry)
    if (p) providers[key] = p
  }
  if (Object.keys(providers).length === 0) return null
  // The chain is the order providers are used when Claude is out of quota; names that are not configured are skipped.
  // Without one, a 429 from Claude is passed back as it is.
  const failoverChain = dedupe(lowerNames(raw.failover?.chain).filter((n) => providers[n]))
  return {
    ...base,
    providers,
    failoverChain,
    failoverProvider: failoverChain[0] || null, // the first link; kept as its own field for callers that show a single target
  }
}

// Every env:VAR counts as set, so a config is judged by its shape alone and never by this shell's keys
const ANY_ENV = new Proxy({}, { get: () => 'set' })
const parseShape = (raw) => parseCfg(raw, ANY_ENV)

// HTTPS proxy mode: Claude Code keeps talking to api.anthropic.com (Remote Control insists on it) and uses the
// router as its HTTPS proxy. Only this host is opened up and routed; every other host is a plain byte tunnel.
const PROXY_MITM_HOST = 'api.anthropic.com'

// raw.proxy: { enabled: true } turns it on; anything else leaves it off, so the router is never an open CONNECT proxy by accident.
// `setup.mjs proxy enable` writes the setting; `proxy disable` clears it.
function parseProxyCfg(raw) {
  return { enabled: typeof raw === 'object' && raw !== null && raw.enabled === true }
}

// "host:port" from a CONNECT request line; null when it is not a usable target
function parseConnectTarget(authority) {
  const m = /^(?:\[([0-9a-f:.]+)\]|([a-z0-9._-]+)):(\d{1,5})$/i.exec(String(authority || '').trim())
  if (!m) return null
  const port = Number(m[3])
  if (port < 1 || port > 65535) return null
  return { host: (m[1] || m[2]).toLowerCase(), port }
}

// What to do with a CONNECT: answer for it ('mitm'), pass the bytes through untouched ('tunnel'), or turn it away.
// Without a usable certificate even api.anthropic.com is tunnelled, so Claude Code keeps working, just unrouted.
function proxyAction(proxyCfg, target, haveCert) {
  if (!proxyCfg || !proxyCfg.enabled || !target) return 'refuse'
  return target.host === PROXY_MITM_HOST && target.port === 443 && haveCert ? 'mitm' : 'tunnel'
}

// The plain-HTTP side of the router serves only local programs (Claude Code, the plugin, setup.mjs), none of which
// is a browser. A web page can still reach 127.0.0.1: a simple text/plain POST needs no preflight, an <img> GET
// carries no Origin, and DNS rebinding puts a foreign name on our address. So the Host header must name 127.0.0.1 or
// localhost on the port actually bound, and a browser marker (Origin, Sec-Fetch-Site) is refused, even from another
// local server such as localhost:3000. Browsers send Sec-Fetch-Site on every request to a loopback URL; Sec-Fetch-Mode
// is not a browser marker, because Node's built-in fetch sends "sec-fetch-mode: cors" on every request.
const LOCAL_HOST_RE = /^(127\.0\.0\.1|localhost):(\d{1,5})$/i
function isLocalRequest(headers, port) {
  const m = LOCAL_HOST_RE.exec(String((headers && headers.host) || ''))
  if (!m || Number(m[2]) !== port) return false
  return headers.origin === undefined && headers['sec-fetch-site'] === undefined
}

// Inside the opened-up tunnel only model calls are for the router. Token refresh, profile lookups, Remote Control
// and anything else must reach Anthropic unchanged: running them through decide() could send them to a provider.
function isRoutedRequest(method, url) {
  return method === 'POST' && /^\/v1\/messages(?:\/|\?|$)/.test(String(url || ''))
}

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504, 529])

function parseRetryCfg(raw) {
  const r = typeof raw === 'object' && raw !== null ? raw : {}
  const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : d)
  return {
    enabled: r.enabled !== false, // the global switch: false means no provider is ever retried
    attempts: Math.min(30, Math.floor(num(r.attempts, 3))), // 0 = unlimited: keep retrying until it answers
    delayMs: Math.min(60000, num(r.delayMs, 2000)),
    backoff: Math.min(4, Math.max(1, num(r.backoff, 2))),
    maxDelayMs: Math.min(300000, num(r.maxDelayMs, 10000)),
    failover: r.failover === true,
  }
}

// How long to wait before retrying the SAME provider, or null when retrying cannot help
// (status not retryable, or attempts exhausted — never when attempts is 0, the unlimited setting).
// Retry-After within budget is honoured; a longer one keeps polling at maxDelayMs instead of giving up.
function retryWaitMs(status, headers, attempt, cfg) {
  if (!RETRYABLE_STATUSES.has(status)) return null
  if (cfg.attempts > 0 && attempt >= cfg.attempts) return null
  const ra = headers && headers['retry-after']
  const raText = Array.isArray(ra) ? ra[0] : ra
  const raSec = Number(raText)
  if (Number.isFinite(raSec) && raSec > 0) {
    return Math.min(Math.max(raSec * 1000, cfg.delayMs), cfg.maxDelayMs)
  }
  return Math.min(cfg.maxDelayMs, cfg.delayMs * Math.pow(cfg.backoff, attempt))
}

// The provider that takes over when `providerName` cannot answer: its own `fallback` list, else the failover chain,
// skipping itself and every provider already tried for this request. null when nobody is left.
function nextFallback(cfg, providerName, tried = []) {
  if (!cfg || !cfg.providers) return null
  const own = cfg.providers[providerName] && cfg.providers[providerName].fallback
  if (own === null) return null
  const skip = new Set([providerName, ...tried])
  const next = (own || cfg.failoverChain || []).find((n) => !skip.has(n) && cfg.providers[n])
  return next ? cfg.providers[next] : null
}

function matchProviderByModel(cfg, model) {
  if (typeof model !== 'string' || !model || !cfg || !cfg.providers) return null
  const clean = wireModel(model)
  const all = Object.values(cfg.providers)
  // A provider's own model wins over another provider's pattern, whichever comes first in the file
  const own = all.find((p) => clean.toLowerCase() === wireModel(p.model).toLowerCase())
  if (own) return own.name
  const byPattern = all.find((p) => p.matchRegexes && p.matchRegexes.some((re) => re.test(model) || re.test(clean)))
  return byPattern ? byPattern.name : null
}

// Claude's three model tiers and their full model IDs. When a provider's matchModels catches one of these (for
// example "haiku" on glm), the router must also rewrite the body's `model` field to the provider's model ID so
// providers that do not recognize "claude-haiku-*" still accept the request.
const ALIAS_SLOTS = {
  haiku: 'claude-haiku-5-5',
  sonnet: 'claude-sonnet-5-5',
  opus: 'claude-opus-5-5',
}

function isClaudeModel(model) {
  return typeof model === 'string' && /^(claude[-_]|claude$|haiku\b|sonnet\b|opus\b)/i.test(wireModel(model).trim())
}

// Which provider (if any) currently claims each Claude model tier (`haiku`, `sonnet`, `opus`) via matchModels.
function detectAliases(cfg) {
  const out = {}
  if (!cfg || !cfg.providers) return out
  for (const [slot, sample] of Object.entries(ALIAS_SLOTS)) {
    const target = matchProviderByModel(cfg, sample)
    if (target) out[slot] = target
  }
  return out
}

// Subscription usage limits come back as 429 with the unified rate-limit status
// "rejected"; the message wording is the fallback signal.
function isUsageLimit(status, headers, bodyText) {
  if (status !== 429) return false
  if (String((headers && headers['anthropic-ratelimit-unified-status']) || '').toLowerCase() === 'rejected') return true
  return /usage limit|limit reached|hit your limit|limit (will )?resets?/i.test(bodyText || '')
}

// `sticky` maps sessionId -> { provider, at }. Session ids come from request headers and /__session, so the map has
// no prototype: a sid of "__proto__" is an ordinary entry instead of replacing the object's prototype.
function emptyState() {
  return { failoverSince: 0, nextClaudeTry: 0, sticky: Object.create(null) }
}

function parseState(raw) {
  const s = emptyState()
  if (typeof raw !== 'object' || raw === null) return s
  if (typeof raw.failoverSince === 'number') s.failoverSince = raw.failoverSince
  if (typeof raw.nextClaudeTry === 'number') s.nextClaudeTry = raw.nextClaudeTry

  const sticky = Object.create(null)
  if (typeof raw.sticky === 'object' && raw.sticky !== null) {
    for (const [sid, v] of Object.entries(raw.sticky)) {
      if (v && typeof v === 'object' && typeof v.provider === 'string' && typeof v.at === 'number') {
        sticky[sid] = { provider: v.provider.toLowerCase(), at: v.at }
      }
    }
  }
  return { failoverSince: s.failoverSince, nextClaudeTry: s.nextClaudeTry, sticky }
}

const STICKY_TTL_MS = 7 * 24 * 3600e3

// The hook rewrites its session's status file (model-relay-status/<session id>) at least daily, so a regular file
// untouched for a week belongs to a session that ended; anything else in the directory is left alone
function staleStatusFiles(entries, now) {
  return entries.filter((e) => e.isFile && now - e.mtimeMs >= STICKY_TTL_MS).map((e) => e.name)
}

function pruneSticky(state, now) {
  const base = parseState(state)
  const sticky = Object.create(null)
  for (const [sid, entry] of Object.entries(base.sticky)) {
    if (now - entry.at < STICKY_TTL_MS) sticky[sid] = entry
  }
  return { ...base, sticky }
}

function setSticky(state, sid, provider, now) {
  if (!sid) return state
  const base = parseState(state)
  const sticky = Object.assign(Object.create(null), base.sticky)
  if (!provider || provider === 'claude') {
    delete sticky[sid]
  } else {
    sticky[sid] = { provider: provider.toLowerCase(), at: now }
  }
  return { ...base, sticky }
}

function getSessionProvider(state, cfg, sid) {
  if (!sid) return 'claude'
  const base = parseState(state)
  const p = base.sticky[sid]?.provider
  if (p && cfg?.providers?.[p]) return p
  return 'claude'
}

// Where a request goes for a sid registered as a second account's window (reg = { account, registeredAt }), in place of
// decide: the account's own Claude requests never meet main's failover. A provider's model goes to that provider, as
// in decide; a /provider pin made after this registration goes to that provider; everything else goes to Claude as the
// caller sent it ({ claude: true }). Automatic pins from before the registration are ignored, not removed, and neither
// decide's cooldown nor its trial is ever reached.
function accountRoute(state, cfg, model, sid, reg) {
  const byModel = matchProviderByModel(cfg, model)
  if (byModel) return { route: routeLabel(byModel, false) }
  const pinned = getSessionProvider(state, cfg, sid)
  const at = state && state.sticky && state.sticky[sid] ? state.sticky[sid].at : 0
  if (pinned !== 'claude' && at > reg.registeredAt) return { route: routeLabel(pinned, true) }
  return { claude: true }
}

function routeLabel(providerName, rewrite) {
  return rewrite ? `${providerName}-rewrite` : providerName
}

function parseRoute(route, cfg) {
  if (route === 'claude' || route === 'claude-trial') {
    return { kind: 'claude', trial: route === 'claude-trial', provider: null, rewrite: false }
  }
  const rewrite = route.endsWith('-rewrite')
  const name = rewrite ? route.slice(0, -8) : route
  const provider = cfg?.providers?.[name] || null
  return { kind: 'provider', name, provider, rewrite }
}

function decide(state, cfg, model, sid, now) {
  const byModel = matchProviderByModel(cfg, model)
  if (byModel) return routeLabel(byModel, false)

  const stickyProvider = getSessionProvider(state, cfg, sid)
  if (stickyProvider !== 'claude') {
    const tierMatch = cfg.providers[stickyProvider].tierModelIds?.includes(wireModel(model).toLowerCase())
    return routeLabel(stickyProvider, !tierMatch)
  }

  if (!cfg.failoverEnabled || !state.failoverSince || !cfg.failoverProvider) return 'claude'
  return now >= state.nextClaudeTry ? 'claude-trial' : routeLabel(cfg.failoverProvider, true)
}

function onLimited(state, cfg, now) {
  return { ...state, failoverSince: state.failoverSince || now, nextClaudeTry: now + cfg.cooldownMs }
}

function onClaudeOk(state) {
  return { ...state, failoverSince: 0, nextClaudeTry: 0 }
}

// Claude Code strips its own suffixes such as [1m] before sending; a rewrite must too.
const wireModel = (model) => String(model || '').replace(/\[[^\]]*\]$/, '')

// Claude Code's tool search on a provider other than Anthropic. Anthropic turns a `tool_reference` in a ToolSearch
// result into the deferred tool it names; no other provider does, and z.ai swaps a tool named ToolSearch for its own
// search and hides every other tool. So the provider gets the search under another name, every loaded tool as an
// ordinary one and each reference as text, and its calls to that name go back to Claude Code as ToolSearch.
const TOOL_SEARCH = 'ToolSearch'
const SEARCH_ALIAS = 'load_deferred_tools'
const PLACEHOLDER = 'DeferredToolPlaceholder'
const ALIAS_CALL = new RegExp(`("name"\\s*:\\s*)"${SEARCH_ALIAS}"`, 'g')

const loadedText = (c) => ({ type: 'text', text: `Tool ${c.tool_name} is loaded and can be called now.` })

// Rewrites j in place when it carries tool search: null when it does not, else whether it offers the search by alias
function adaptToolSearch(j) {
  if (!Array.isArray(j.tools) || !j.tools.some((t) => t && (t.name === TOOL_SEARCH || t.defer_loading === true))) return null
  j.tools = j.tools.filter((t) => !(t && t.name === PLACEHOLDER)).map((t) => {
    if (!isObj(t)) return t
    const { defer_loading: _deferred, ...tool } = t
    return tool.name === TOOL_SEARCH ? { ...tool, name: SEARCH_ALIAS } : tool
  })
  if (isObj(j.tool_choice) && j.tool_choice.name === TOOL_SEARCH) j.tool_choice = { ...j.tool_choice, name: SEARCH_ALIAS }
  for (const m of Array.isArray(j.messages) ? j.messages : []) {
    for (const b of Array.isArray(m && m.content) ? m.content : []) {
      if (b && b.type === 'tool_use' && b.name === TOOL_SEARCH) b.name = SEARCH_ALIAS
      if (b && b.type === 'tool_result' && Array.isArray(b.content)) b.content = b.content.map((c) => (c && c.type === 'tool_reference' ? loadedText(c) : c))
    }
  }
  return { aliased: j.tools.some((t) => t && t.name === SEARCH_ALIAS) }
}

// Claude Code announces tools that arrive or go mid-session (an MCP server that reconnected) as tool_addition and
// tool_removal blocks in system messages, not in tools[]. Anthropic applies them in order; no other provider does, so
// they are applied here: tools[] ends up as the session's tools stand now, and the blocks leave the messages, along
// with any system message they leave empty. Rewrites j in place; whether anything changed.
function applyToolChanges(j) {
  if (!Array.isArray(j.messages)) return false
  const isChange = (b) => b && (b.type === 'tool_addition' || b.type === 'tool_removal')
  if (!j.messages.some((m) => Array.isArray(m && m.content) && m.content.some(isChange))) return false
  const tools = new Map((Array.isArray(j.tools) ? j.tools : []).map((t) => [t && t.name, t]))
  for (const m of j.messages) {
    for (const b of Array.isArray(m && m.content) ? m.content : []) {
      if (b && b.type === 'tool_addition' && isObj(b.tool && b.tool.definition)) tools.set(b.tool.definition.name, b.tool.definition)
      if (b && b.type === 'tool_removal' && b.tool) tools.delete(b.tool.name)
    }
  }
  j.tools = [...tools.values()]
  j.messages = j.messages.flatMap((m) => {
    if (!Array.isArray(m && m.content) || !m.content.some(isChange)) return [m]
    const content = m.content.filter((b) => !isChange(b))
    return content.length ? [{ ...m, content }] : []
  })
  return true
}

// The usage windows Anthropic reports on a response, for statusline tools: Claude Code hands its statusline only the
// 5-hour and 7-day windows, and the per-model weekly one (7d_oi, shown as "Fable" in /usage) arrives only in these
// headers, and only on a response from that model. So a session's windows are merged over what it saw before, and a
// window is dropped once its reset passes. utilization is a 0..1 ratio, reset is epoch seconds.
const LIMIT_UTILIZATION = /^anthropic-ratelimit-unified-([a-z0-9_]+)-utilization$/
function limitWindows(prev, headers, nowSec) {
  const next = Object.create(null)
  for (const [name, w] of Object.entries(prev || {})) {
    if (w.reset > nowSec) next[name] = w
  }
  for (const [key, raw] of Object.entries(headers || {})) {
    const m = LIMIT_UTILIZATION.exec(key)
    if (!m || raw === '') continue
    const utilization = Number(raw)
    const reset = Number(headers[`anthropic-ratelimit-unified-${m[1]}-reset`])
    if (!Number.isFinite(utilization) || utilization < 0 || !Number.isInteger(reset) || reset <= nowSec) continue
    next[m[1]] = { percent: Math.round(utilization * 100), reset }
  }
  return next
}

// The limits file of a session: <status dir>/<session id>.limits, one line "window<TAB>percent<TAB>reset" per window,
// sorted by name. null for a session id that is not a plain file name; text is empty with no window to report.
function limitsFile(statusDir, sid, windows) {
  if (!/^[A-Za-z0-9._-]+$/.test(sid) || sid === '.' || sid === '..') return null
  const names = Object.keys(windows).sort()
  return {
    path: path.join(statusDir, `${sid}.limits`),
    text: names.map((n) => `${n}\t${windows[n].percent}\t${windows[n].reset}\n`).join(''),
  }
}

// The windows a limits file holds, for a router that restarted and no longer remembers what the session saw
function parseLimits(text) {
  const windows = Object.create(null)
  for (const line of String(text).split('\n')) {
    const [name, percent, reset] = line.split('\t')
    if (/^[a-z0-9_]+$/.test(name) && /^\d+$/.test(percent || '') && /^\d+$/.test(reset || '')) windows[name] = { percent: Number(percent), reset: Number(reset) }
  }
  return windows
}

// A provider's answer with its calls to the alias named ToolSearch again; works line by line, so a name cut across two
// chunks is still found, and decodes UTF-8 as a stream so a character cut across two chunks stays whole
function toolSearchRestorer() {
  const decoder = new StringDecoder('utf8')
  const restore = (text) => text.replace(ALIAS_CALL, `$1"${TOOL_SEARCH}"`)
  let carry = ''
  return new Transform({
    transform(chunk, _enc, done) {
      const text = carry + decoder.write(chunk)
      const cut = text.lastIndexOf('\n') + 1
      carry = text.slice(cut)
      done(null, restore(text.slice(0, cut)))
    },
    flush(done) {
      done(null, restore(carry + decoder.end()))
    },
  })
}

function stripCache(v) {
  if (Array.isArray(v)) v.forEach(stripCache)
  else if (v && typeof v === 'object') {
    delete v.cache_control
    Object.values(v).forEach(stripCache)
  }
}

function rewriteBody(bodyBuf, opts = {}) {
  const model = opts.model || null
  const defaultModel = opts.defaultModel || null
  const noCache = Boolean(opts.stripCacheControl)
  const effort = typeof opts.effort === 'string' && EFFORT_RE.test(opts.effort) ? opts.effort : null
  const j = JSON.parse(bodyBuf.toString('utf8'))
  if (!isObj(j)) return { body: bodyBuf, restoreToolSearch: false }
  if (noCache) stripCache(j)
  const changedTools = applyToolChanges(j)
  // Some providers reject per-turn effort updates even when they accept request-level effort.
  let changedEffort = false
  if (Array.isArray(j.messages)) {
    j.messages = j.messages.filter((m) => {
      if (m?.role !== 'system' || !isObj(m.output_config) || !Object.hasOwn(m.output_config, 'effort')) return true
      changedEffort = true
      delete m.output_config.effort
      if (Object.keys(m.output_config).length) return true
      delete m.output_config
      return !(m.content == null || m.content === '' || (Array.isArray(m.content) && !m.content.length))
    })
  }
  const search = adaptToolSearch(j)
  const restoreToolSearch = Boolean(search && search.aliased)
  const targetModel = model || (defaultModel && isClaudeModel(j.model) ? defaultModel : null)
  const strippedSame = !targetModel && typeof j.model === 'string' && wireModel(j.model) !== j.model ? wireModel(j.model) : null
  if (!targetModel && !strippedSame && !search && !noCache && !changedTools && !changedEffort && !effort) return { body: bodyBuf, restoreToolSearch }
  if (targetModel) j.model = wireModel(targetModel)
  else if (strippedSame) j.model = strippedSame
  if (effort) j.output_config = isObj(j.output_config) ? { ...j.output_config, effort } : { effort }
  return { body: Buffer.from(JSON.stringify(j), 'utf8'), restoreToolSearch }
}

// Session id safe as a plain file name in model-relay-status/: starts with ASCII alnum, up to 128 chars,
// and never ends with the reserved .limits or .tmp suffixes.
function isSafeStatusSid(sid) {
  return typeof sid === 'string' && STATUS_SID_RE.test(sid) && !STATUS_RESERVED_SUFFIX_RE.test(sid)
}

function formatStatusLine(kind, label, effort = null) {
  const clean = (s) => String(s ?? '').replace(/[\t\r\n]+/g, ' ')
  const k = clean(kind)
  const l = clean(label)
  const e = typeof effort === 'string' ? effort.trim().toLowerCase() : ''
  return e && EFFORT_RE.test(e) ? `${k}\t${l}\t${e}\n` : `${k}\t${l}\n`
}

function extractRequestEffort(bodyBuf) {
  try {
    const j = JSON.parse(bodyBuf.toString('utf8'))
    if (!isObj(j) || !isObj(j.output_config) || typeof j.output_config.effort !== 'string') return null
    const e = j.output_config.effort.trim().toLowerCase()
    return EFFORT_RE.test(e) ? e : null
  } catch {
    return null
  }
}

const CTRL_RE = /[\x00-\x1f\x7f]/

function resolveProviderModel(provider, rawModel) {
  if (!provider || typeof rawModel !== 'string' || CTRL_RE.test(rawModel)) return null
  const q = rawModel.trim()
  if (!MODEL_ID_RE.test(q)) return null
  const ql = q.toLowerCase()
  const list = Array.isArray(provider.models) && provider.models.length
    ? provider.models
    : (provider.model ? [{ model: provider.model, efforts: Array.isArray(provider.efforts) ? provider.efforts : [] }] : [])
  if (!list.length) return null
  const exact = list.find((e) => e.model.toLowerCase() === ql)
  if (exact) return exact
  const wireExact = list.filter((e) => wireModel(e.model).toLowerCase() === ql)
  if (wireExact.length === 1) return wireExact[0]
  if (wireExact.length > 1) return null
  const noPrefix = list.filter((e) => {
    const w = wireModel(e.model).toLowerCase()
    const dash = w.indexOf('-')
    return dash >= 0 && w.slice(dash + 1) === ql
  })
  if (noPrefix.length === 1) return noPrefix[0]
  if (noPrefix.length > 1) return null
  const sub = list.filter((e) => wireModel(e.model).toLowerCase().includes(ql) || e.model.toLowerCase().includes(ql))
  return sub.length === 1 ? sub[0] : null
}

function resolveProviderEffort(provider, modelEntry, rawEffort) {
  if (!provider) return null
  if (rawEffort === '' || rawEffort === null || rawEffort === undefined) return { clear: true, effort: null }
  if (typeof rawEffort !== 'string' || CTRL_RE.test(rawEffort)) return null
  const val = rawEffort.trim().toLowerCase()
  if (!val || val === 'auto') return { clear: true, effort: null }
  if (!EFFORT_RE.test(val)) return null
  const allowed = modelEntry && Array.isArray(modelEntry.efforts)
    ? modelEntry.efforts
    : (Array.isArray(provider.efforts) ? provider.efforts : [])
  return allowed.includes(val) ? { clear: false, effort: val } : null
}

const STICKY_MAX = 512

function capMapByAt(map, max = STICKY_MAX) {
  const entries = Object.entries(map)
  if (entries.length <= max) return map
  entries.sort((a, b) => b[1].at - a[1].at)
  const out = Object.create(null)
  for (const [k, v] of entries.slice(0, Math.max(0, max))) out[k] = v
  return out
}

function capSticky(state, max = STICKY_MAX) {
  const base = parseState(state)
  return { ...base, sticky: capMapByAt(base.sticky, max) }
}

function parseSessionPins(raw) {
  const pins = Object.create(null)
  if (isObj(raw) && isObj(raw.sessionPins)) {
    for (const [sid, v] of Object.entries(raw.sessionPins)) {
      if (!sid || !isObj(v) || typeof v.provider !== 'string' || !v.provider.trim() || typeof v.at !== 'number' || !Number.isFinite(v.at)) continue
      const provider = v.provider.trim().toLowerCase()
      const m = typeof v.model === 'string' ? v.model.trim() : ''
      const e = typeof v.effort === 'string' ? v.effort.trim().toLowerCase() : ''
      const model = MODEL_ID_RE.test(m) ? m : null
      const effort = EFFORT_RE.test(e) ? e : null
      pins[sid] = { provider, at: v.at, ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
    }
  }
  return capMapByAt(pins, STICKY_MAX)
}

function pruneSessionPins(pins, now) {
  const out = Object.create(null)
  if (isObj(pins)) {
    for (const [sid, entry] of Object.entries(pins)) {
      if (isObj(entry) && typeof entry.at === 'number' && now - entry.at < STICKY_TTL_MS) out[sid] = entry
    }
  }
  return capMapByAt(out, STICKY_MAX)
}

function setSessionPin(pins, sid, provider, model, effort, now) {
  const next = Object.assign(Object.create(null), isObj(pins) ? pins : {})
  if (!sid) return capMapByAt(next, STICKY_MAX)
  const p = typeof provider === 'string' ? provider.trim().toLowerCase() : ''
  const m = typeof model === 'string' && MODEL_ID_RE.test(model.trim()) ? model.trim() : null
  const e = typeof effort === 'string' && EFFORT_RE.test(effort.trim().toLowerCase()) ? effort.trim().toLowerCase() : null
  if (!p || p === 'claude' || (!m && !e)) {
    delete next[sid]
  } else {
    next[sid] = { provider: p, at: now, ...(m ? { model: m } : {}), ...(e ? { effort: e } : {}) }
  }
  return capMapByAt(next, STICKY_MAX)
}

function getSessionPin(state, pins, cfg, sid) {
  const provider = getSessionProvider(state, cfg, sid)
  const p = cfg?.providers?.[provider]
  if (provider === 'claude' || !p) return { provider, model: null, effort: null }
  const pin = isObj(pins) && Object.hasOwn(pins, sid) ? pins[sid] : null
  if (!pin || pin.provider !== provider) return { provider, model: p.model, effort: null }
  const list = Array.isArray(p.models) && p.models.length ? p.models : [{ model: p.model, efforts: Array.isArray(p.efforts) ? p.efforts : [] }]
  const matchedEntry = pin.model ? list.find((e) => e.model.toLowerCase() === pin.model.toLowerCase()) : null
  const entry = matchedEntry || list.find((e) => e.model.toLowerCase() === p.model.toLowerCase()) || list[0]
  const validModel = matchedEntry ? matchedEntry.model : p.model
  const allowedEfforts = entry && Array.isArray(entry.efforts) ? entry.efforts : (Array.isArray(p.efforts) ? p.efforts : [])
  const validEffort = pin.effort && allowedEfforts.includes(pin.effort) ? pin.effort : null
  return { provider, model: validModel, effort: validEffort }
}

// Message Threads (anthropic-beta "message-threads-*"): Claude Code keeps the conversation on Anthropic's server and
// sends each later turn as only the new messages, without system prompt or tools. No provider holds that thread, so a
// provider would answer the last message alone. Refusing the beta the way Anthropic refuses an unknown one makes
// Claude Code drop threading for the session and resend the whole conversation.
function threadBetaRefusal(headers) {
  const raw = headers && headers['anthropic-beta']
  const betas = (Array.isArray(raw) ? raw.join(',') : String(raw || '')).split(',').map((b) => b.trim())
  const threads = betas.filter((b) => b.startsWith('message-threads'))
  if (!threads.length) return null
  return `Unexpected value(s) ${threads.map((b) => `\`${b}\``).join(', ')} for the \`anthropic-beta\` header: this provider keeps no message threads, send the full conversation`
}

function upstreamPath(base, reqUrl) {
  return new URL(base).pathname.replace(/\/$/, '') + reqUrl
}

module.exports = {
  isPort,
  realDir,
  sameDir,
  PRESETS,
  isFormat2,
  isObj,
  lowerNames,
  bareCfg,
  ANY_ENV,
  parseShape,
  wireModel,
  resolveToken,
  retryWaitMs,
  parseProvider,
  parseCfg,
  ACCOUNT_MODES,
  accountMode,
  SAFE_NAME,
  UUID_RE,
  accountView,
  accountRoute,
  expandHome,
  loginFile,
  readLoginJson,
  loginIds,
  bodyAccountUuid,
  unresolvedEnv,
  cfgMissingMessage,
  nextFallback,
  matchProviderByModel,
  ALIAS_SLOTS,
  isClaudeModel,
  detectAliases,
  setSticky,
  getSessionProvider,
  isUsageLimit,
  limitWindows,
  limitsFile,
  parseLimits,
  emptyState,
  parseState,
  pruneSticky,
  staleStatusFiles,
  decide,
  parseRoute,
  onLimited,
  onClaudeOk,
  rewriteBody,
  isSafeStatusSid,
  formatStatusLine,
  extractRequestEffort,
  resolveProviderModel,
  resolveProviderEffort,
  STICKY_MAX,
  capSticky,
  parseSessionPins,
  pruneSessionPins,
  setSessionPin,
  getSessionPin,
  toolSearchRestorer,
  threadBetaRefusal,
  upstreamPath,
  PROXY_MITM_HOST,
  parseProxyCfg,
  parseConnectTarget,
  proxyAction,
  isRoutedRequest,
  isLocalRequest,
}
