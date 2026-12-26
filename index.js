/**
 * Task board Host half.
 *
 * Owns exactly one small JSON document — the board pointer table — and serves it
 * over the connection's exact-route RPC carrier:
 *
 *   POST /api/dsh-task-board   { type:'client-request', rpcId, method, payload:{method,payload} }
 *
 * The document holds only what cannot be derived: the pinned set, the draft
 * cards (with their unsent prompt and preset / model picks), the card ->
 * session mapping, and the last picks a new draft starts from. Session
 * bodies stay in the Session log, never here.
 */
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { statSync } from 'node:fs'

const ENDPOINT = 'dsh-task-board'
/** The external task window's title ends with this mark and the card id; the OS window is found by it. */
const POPOUT_MARK = 'dsh-task-board'
const ROUTE = `/api/${ENDPOINT}`
const DOC_VERSION = 1

/** Resolve the board document beside the other DSH storages. */
function boardFile() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'storages', ENDPOINT, 'board.json')
}

/** Reject anything that cannot be a board document, then fill the defaults. */
function normalize(input) {
  const doc = input !== null && typeof input === 'object' ? input : {}
  const cards = Array.isArray(doc.cards) ? doc.cards : []
  return {
    version: DOC_VERSION,
    pinned: Array.isArray(doc.pinned) ? doc.pinned.filter((id) => typeof id === 'string') : [],
    partitions: Array.isArray(doc.partitions)
      ? doc.partitions.filter((id) => typeof id === 'string')
      : [],
    laneRows: doc.laneRows === 2 || doc.laneRows === 3 ? doc.laneRows : 1,
    draftDefaults: normalizeDraftDefaults(doc.draftDefaults),
    cards: cards
      .filter((card) => card !== null && typeof card === 'object' && typeof card.id === 'string')
      .map((card, index) => ({
        id: card.id,
        title: typeof card.title === 'string' ? card.title : '',
        state: typeof card.state === 'string' ? card.state : 'draft',
        sessionId: typeof card.sessionId === 'string' ? card.sessionId : null,
        workspaceId: typeof card.workspaceId === 'string' ? card.workspaceId : null,
        workspacePath: typeof card.workspacePath === 'string' ? card.workspacePath : '',
        draftPrompt: typeof card.draftPrompt === 'string' ? card.draftPrompt : '',
        // A draft's preset / model picks; empty means the Host default.
        draftPreset: typeof card.draftPreset === 'string' ? card.draftPreset.slice(0, 200) : '',
        draftModel: normalizeModelSelection(card.draftModel),
        slot: Number.isInteger(card.slot) ? card.slot : index,
        createdAt: Number.isFinite(card.createdAt) ? card.createdAt : 0,
        // The classified Turn ending travels with the card so a restarted Host
        // never has to re-derive it from a session log.
        outcome: normalizeOutcome(card.outcome),
        lastText: typeof card.lastText === 'string' ? card.lastText.slice(0, 400) : '',
      })),
  }
}

/**
 * One persisted model route, or null when the Host default routes the Session.
 * Same shape as DSH's `ModelSelection`: provider, provider-owned model id, and
 * an optional adapter-owned reasoning effort.
 */
function normalizeModelSelection(value) {
  if (value === null || typeof value !== 'object') return null
  if (typeof value.provider !== 'string' || typeof value.model !== 'string') return null
  if (value.provider === '' || value.model === '') return null
  const selection = { provider: value.provider.slice(0, 200), model: value.model.slice(0, 200) }
  if (typeof value.reasoningEffort === 'string') selection.reasoningEffort = value.reasoningEffort.slice(0, 100)
  return selection
}

/** The last preset / model picked in a draft; every new draft starts from it. */
function normalizeDraftDefaults(value) {
  const source = value !== null && typeof value === 'object' ? value : {}
  return {
    preset: typeof source.preset === 'string' ? source.preset.slice(0, 200) : '',
    model: normalizeModelSelection(source.model),
  }
}

/** One persisted `turn/end` classification, or null. */
function normalizeOutcome(value) {
  if (value === null || typeof value !== 'object') return null
  if (typeof value.kind !== 'string') return null
  const outcome = { kind: value.kind }
  if (typeof value.cause === 'string') outcome.cause = value.cause
  if (typeof value.code === 'string') outcome.code = value.code
  if (typeof value.message === 'string') outcome.message = value.message.slice(0, 400)
  if (Number.isFinite(value.turn)) outcome.turn = value.turn
  if (Number.isFinite(value.at)) outcome.at = value.at
  if (typeof value.text === 'string' && value.text !== '') outcome.text = value.text.slice(0, 400)
  return outcome
}

/**
 * Serialized access to the board document.
 *
 * Deliberately NOT memoized: `save()` never refreshed the cached copy, so a
 * second read (a page reload, an HMR re-apply, or a second window) was served
 * the document as of the FIRST read and silently reverted everything written
 * since. Reads always go to disk; the file is a few kilobytes.
 *
 * Writes are temp-file + atomic rename, and both directions share one queue so
 * a read can never interleave with a half-finished write.
 */
function createStore(file) {
  let queue = Promise.resolve()
  const chain = (run) => {
    queue = run.then(() => undefined, () => undefined)
    return run
  }

  const load = () => chain(queue.then(async () => {
    try {
      return normalize(JSON.parse(await readFile(file, 'utf8')))
    } catch (error) {
      if (error?.code === 'ENOENT') return normalize(null)
      throw error
    }
  }))

  const save = (next) => chain(queue.then(async () => {
    await mkdir(dirname(file), { recursive: true })
    // Keep the pre-shrink document. A client that rolled back to an older read
    // must never be able to shrink a larger board without a recoverable copy.
    try {
      const previous = normalize(JSON.parse(await readFile(file, 'utf8')))
      if (next.cards.length < previous.cards.length) {
        await writeFile(`${file}.bak`, `${JSON.stringify(previous, null, 2)}\n`, 'utf8')
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        // An unreadable previous document is not a reason to refuse the write.
      }
    }
    const temp = `${file}.${process.pid}.tmp`
    const handle = await open(temp, 'w')
    try {
      await handle.writeFile(`${JSON.stringify(next, null, 2)}\n`, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temp, file)
    return next
  }))

  return { load, save }
}

function reply(rpcId, result) {
  return Response.json({ type: 'server-response', rpcId, result })
}

function failure(rpcId, code, message) {
  return reply(rpcId, { ok: false, error: { code, message, details: {} } })
}

export const name = ENDPOINT

/** `connection` supplies the exact-route carrier; without it persistence is off. */
export const inject = ['connection']

/** Keep the outcome table bounded; only recent cards are ever asked about. */
const OUTCOME_LIMIT = 400

/**
 * Last terminal Turn outcome per Session, folded from the Host `session/event`
 * feed. `turn/end` carries the whole `TurnEndReason`: completed / aborted (with
 * its AgentCancelCause) / blocked / error / max-tokens / interrupted / forked.
 *
 * Recorded Host-side on purpose: the Client must not subscribe to a parked
 * Session's stream, and the framework's Client status feed only carries a
 * boolean `running` — so "failed" and "stopped" are indistinguishable there.
 */
function createOutcomes() {
  const table = new Map()
  return {
    record(session, event, digest) {
      if (event?.type !== 'turn/end') return
      const reason = event.data?.reason
      if (reason === null || reason === undefined) return
      const sessionId = session?.id
      if (typeof sessionId !== 'string') return
      const entry = {
        kind: typeof reason.kind === 'string' ? reason.kind : 'unknown',
        turn: Number.isFinite(event.data?.turn) ? event.data.turn : null,
        at: Number.isFinite(event.time) ? event.time : Date.now(),
      }
      if (reason.kind === 'aborted') entry.cause = reason.reason?.kind ?? null
      if (reason.kind === 'error') {
        entry.code = reason.error?.code ?? null
        entry.message = reason.error?.message ?? null
      }
      // Carry the last visible output with the outcome: it is the only digest
      // field worth keeping after this Host process goes away.
      if (typeof digest?.text === 'string' && digest.text !== '') entry.text = digest.text
      table.delete(sessionId)
      table.set(sessionId, entry)
      if (table.size > OUTCOME_LIMIT) {
        const oldest = table.keys().next().value
        if (oldest !== undefined) table.delete(oldest)
      }
    },
    read(sessionIds) {
      const value = {}
      for (const id of sessionIds) {
        if (typeof id === 'string' && table.has(id)) value[id] = table.get(id)
      }
      return value
    },
    /** One entry, for the log-recall merge. */
    get(sessionId) {
      return table.get(sessionId)
    },
  }
}

/**
 * A compact live digest per Session, folded from the same Host `session/event`
 * feed: what the Turn is doing right now, and the last thing it produced.
 *
 * This exists because a parked board card has no Session stream of its own. The
 * Host folds one small record per Session and the Client polls it in one batch
 * (only while something is running), so the card can say "Bash · asar.mjs list"
 * or "正在写：…" without any Client-side subscription.
 */
const DIGEST_LIMIT = 400
const HINT_PREVIEW = 48
const TEXT_PREVIEW = 180

/** Collapse whitespace and cut to a readable preview. */
function clip(value, limit) {
  if (typeof value !== 'string') return ''
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat
}

const HINT_KEYS = [
  'command', 'path', 'file_path', 'filePath', 'pattern', 'query', 'url',
  'name', 'description', 'prompt', 'text', 'title', 'goal',
]

/** The most meaningful short string inside a Tool call's arguments JSON. */
function toolHint(argumentsJson) {
  if (typeof argumentsJson !== 'string' || argumentsJson === '') return ''
  try {
    const parsed = JSON.parse(argumentsJson)
    if (parsed !== null && typeof parsed === 'object') {
      for (const key of HINT_KEYS) {
        const value = parsed[key]
        if (typeof value === 'string' && value.trim() !== '') return clip(value, HINT_PREVIEW)
        if (Array.isArray(value) && value.length > 0) {
          const joined = value.filter((item) => typeof item === 'string').join(' ')
          if (joined.trim() !== '') return clip(joined, HINT_PREVIEW)
        }
      }
      const first = Object.values(parsed).find((value) => typeof value === 'string' && value.trim() !== '')
      if (typeof first === 'string') return clip(first, HINT_PREVIEW)
    }
  } catch {
    // Arguments that are still streaming are not JSON yet; fall through to raw text.
  }
  return clip(argumentsJson, HINT_PREVIEW)
}

/** Joined `text` blocks of one Message. */
function messageText(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join(' ')
}

// --- session-content search ----------------------------------------------
//
// The board searches only the sessions its cards already point at. That is a
// deliberate scope: those sessions exist, they have a window to open, and the
// search never turns the board into a second session browser.
//
// The query itself is a literal, case-insensitive, whitespace-flexible scan
// over the semantic text of user/assistant messages. It goes through
// `ctx.sessionQuery.filterEvents`, which is a full-log read with no FTS index
// — so it works with the default `openAt: never` deployment, at the price of
// reading each card's log per distinct query (memoized briefly below).

const SEARCH_MIN_CHARS = 2
const SEARCH_LIMIT = 40
const SEARCH_PER_SESSION = 4
const SEARCH_MAX_SESSIONS = 40
const SEARCH_SESSION_TIMEOUT_MS = 5000
const SEARCH_TOTAL_BUDGET_MS = 8000
const SEARCH_CACHE_TTL_MS = 15000
const SEARCH_CACHE_LIMIT = 24

/** Escape a literal for use inside a RegExp. */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/** Literal, case-insensitive, whitespace-flexible query pattern. */
function searchPattern(query) {
  const parts = query.trim().split(/\s+/u).map(escapeRegExp)
  return new RegExp(parts.join('\\s+'), 'iu')
}

/** Collapse all whitespace runs to one space. */
function collapseText(value) {
  return value.replace(/\s+/gu, ' ').trim()
}

/** A short excerpt centred on the first match, or null when it does not match. */
function snippetAround(text, pattern) {
  const match = pattern.exec(text)
  if (match === null) return null
  const start = Math.max(0, match.index - 70)
  const end = Math.min(text.length, match.index + match[0].length + 90)
  const head = start > 0 ? '…' : ''
  const tail = end < text.length ? '…' : ''
  return `${head}${collapseText(text.slice(start, end))}${tail}`
}

/** Semantic prose of one event, for the no-sessionQuery fallback. */
function eventProse(event) {
  if (event?.type === 'user/message') return messageText({ content: event.data?.content })
  if (event?.type === 'assistant/message') return messageText(event.data?.message)
  return ''
}

/** Reject after `ms`; the losing promise is left to settle on its own. */
function withTimeout(promise, ms) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error('search timed out'), { code: 'taskboard/search-timeout' }))
    }, ms)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Search the sessions parked on the board.
 *
 * Cards are the authorization boundary: a session id reaches this function
 * only because a card on the board already carries it, and the card's
 * workspace decides which lane-scoped query can see it.
 */
function createSearch(ctx, store) {
  const cache = new Map()

  const remember = (key, value) => {
    cache.delete(key)
    cache.set(key, { at: Date.now(), value })
    if (cache.size > SEARCH_CACHE_LIMIT) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
  }

  const cached = (key) => {
    const entry = cache.get(key)
    if (entry === undefined) return undefined
    if (Date.now() - entry.at > SEARCH_CACHE_TTL_MS) {
      cache.delete(key)
      return undefined
    }
    return entry.value
  }

  /** Matching user/assistant documents for one session, live-first and surface-aware. */
  const documents = async (sessionId, query) => {
    const sessionQuery = ctx.get('sessionQuery')
    if (typeof sessionQuery?.filterEvents === 'function') {
      const docs = await sessionQuery.filterEvents(sessionId, [{ kind: 'text', text: query }])
      if (!Array.isArray(docs)) return []
      return docs.filter((doc) => doc.surface === 'current'
        && (doc.type === 'user/message' || doc.type === 'assistant/message'))
    }

    // Fallback for a deployment without the session-query service: read the
    // log through the persistence seam the board already uses for recall.
    const persistence = ctx.get('sessionPersistence')
    if (typeof persistence?.open !== 'function' || typeof persistence?.stat !== 'function') {
      throw new Error('session search is unavailable')
    }
    const snapshot = await persistence.stat(sessionId)
    if (snapshot === null || snapshot === undefined) return []
    const handle = await persistence.open(sessionId, 'read')
    try {
      const { events } = await handle.read()
      if (!Array.isArray(events)) return []
      const pattern = searchPattern(query)
      const hits = []
      for (const event of events) {
        const text = eventProse(event)
        if (text === '' || !pattern.test(text)) continue
        hits.push({ sessionId, seq: event.seq, type: event.type, time: event.time, text })
      }
      return hits
    } finally {
      await handle.close()
    }
  }

  return async function search(payload) {
    const query = typeof payload?.query === 'string' ? payload.query.trim() : ''
    const requested = Array.isArray(payload?.workspaceIds)
      ? payload.workspaceIds.filter((id) => typeof id === 'string')
      : []
    const workspaceIds = requested.length > 0 ? requested : null
    if (query.length < SEARCH_MIN_CHARS) {
      return { items: [], scanned: 0, truncated: false, failed: 0 }
    }

    const doc = await store.load()
    const eligible = doc.cards.filter((card) => typeof card.sessionId === 'string'
      && (workspaceIds === null || workspaceIds.includes(card.workspaceId)))

    // One search per session even if two cards somehow point at it.
    const targets = []
    const seen = new Set()
    for (const card of eligible) {
      if (seen.has(card.sessionId)) continue
      seen.add(card.sessionId)
      targets.push(card)
      if (targets.length >= SEARCH_MAX_SESSIONS) break
    }

    const key = JSON.stringify([query.toLowerCase(), workspaceIds === null ? null : [...workspaceIds].sort()])
    const hit = cached(key)
    if (hit !== undefined) return hit

    const pattern = searchPattern(query)
    const items = []
    let scanned = 0
    let failed = 0
    let truncated = targets.length < eligible.length
    const startedAt = Date.now()

    for (const card of targets) {
      if (items.length >= SEARCH_LIMIT) {
        truncated = true
        break
      }
      if (Date.now() - startedAt > SEARCH_TOTAL_BUDGET_MS) {
        truncated = true
        break
      }
      scanned += 1
      let docs
      try {
        docs = await withTimeout(documents(card.sessionId, query), SEARCH_SESSION_TIMEOUT_MS)
      } catch (error) {
        failed += 1
        ctx.logger?.warn?.(`[dsh-task-board] search skipped ${card.sessionId}: ${error?.message ?? error}`)
        continue
      }
      const total = docs.length
      for (const item of docs.slice(0, SEARCH_PER_SESSION)) {
        if (items.length >= SEARCH_LIMIT) {
          truncated = true
          break
        }
        const snippet = snippetAround(item.text, pattern)
        if (snippet === null) continue
        items.push({
          cardId: card.id,
          sessionId: card.sessionId,
          seq: item.seq,
          type: item.type,
          time: Number.isFinite(item.time) ? item.time : null,
          snippet,
          total,
        })
      }
    }

    const value = { items, scanned, truncated, failed }
    remember(key, value)
    return value
  }
}

/** The text produced so far by one Assistant stream record list. */
function streamText(stream) {
  if (!Array.isArray(stream)) return ''
  const parts = []
  for (const record of stream) {
    if (record?.type === 'text-chunks' && Array.isArray(record.texts)) {
      for (const text of record.texts) if (typeof text === 'string') parts.push(text)
    }
  }
  return parts.join('')
}

/**
 * Reveal one local path in the operating system's file manager.
 *
 * Reveal — not "run with the default application" — on purpose. This machine's
 * `.js` association is `JSFile → WScript.exe "%1"`, so handing a script to the
 * shell executes it silently instead of opening an editor; a code path that
 * claims to "open a file" must never run the file. Selecting the item in the
 * file manager is safe for every extension and leaves the choice of application
 * to the user.
 *
 * The Harness Web client exposes no path bridge of its own: the desktop preload
 * publishes only locale, a directory picker and `getPathForFile`, and
 * `/api/present.open` addresses only files a Tool present-ed inside a Session.
 * A plugin Host half is an ordinary Node process next to the user, so it asks
 * the shell directly.
 *
 * `ctx.subprocess` is deliberately not used: it is a managed-child seam whose
 * handles this process owns and would tear down on dispose, while a file-manager
 * window must outlive the request. argv is passed as a vector, never a shell
 * string, so a path with spaces or quotes cannot become command syntax.
 */
function revealerFor(platform) {
  if (platform === 'win32') {
    // `/select,` takes the path as ONE argument; explorer keeps its window.
    return { command: 'explorer.exe', args: ['/select,'] }
  }
  if (platform === 'darwin') return { command: 'open', args: ['-R'] }
  // Most Linux file managers have no portable reveal verb; the directory is the
  // closest honest equivalent.
  return { command: 'xdg-open', args: [], revealDirectory: true }
}

/**
 * Turn the text a file chip exposes into a real filesystem path.
 *
 * A Markdown file link hands over its `title` verbatim, and that text is not
 * always something `explorer.exe` accepts:
 *   `/D:/work/a.md`      a drive path with a leading slash (the chip's href form)
 *   `file:///D:/a.md`    a file URL
 *   `src/a.ts:12`        a line suffix (`:12`, `:12-20`, `:12:5`) or `#L12`
 * On Windows `path.isAbsolute('/D:/x')` is true, so the path skipped the
 * base-join and reached Explorer unchanged; Explorer cannot resolve it and
 * falls back to a default folder — the "wrong window" the board showed.
 */
function normalizePathText(raw, platform) {
  let value = raw.trim().replace(/^@/, '').replace(/^"(.*)"$/, '$1')
  if (/^file:\/\//i.test(value)) {
    try {
      value = fileURLToPath(value)
    } catch {
      value = value.replace(/^file:\/\/\/?/i, '')
    }
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    // Any other URL (dsh-resource://, http://…) is not a local path.
    return null
  }
  // Drop a line/column suffix; `#L12` is kept out of the path as well.
  value = value.replace(/#.*$/, '').replace(/:(\d+)(?::\d+|-\d+)?$/, '')
  if (platform === 'win32') {
    // `/D:/x` and `\D:\x` → `D:\x`
    value = value.replace(/^[/\\]+(?=[a-z]:[\\/])/i, '').replace(/\//g, '\\')
  }
  return value
}

function createOpener(ctx) {
  return function openPath(request) {
    const target = typeof request === 'string' ? request : request?.path
    const base = typeof request === 'object' && request !== null ? request.base : undefined
    const normalized = typeof target === 'string' ? normalizePathText(target, process.platform) : null
    if (normalized === null || normalized === '') {
      throw new Error('open: a path is required')
    }
    // A file mention often carries a path relative to the Session directory.
    const absolute = isAbsolute(normalized)
      ? normalized
      : (typeof base === 'string' && base !== '' ? join(base, normalized) : normalized)
    if (!isAbsolute(absolute)) {
      throw new Error(`open: cannot resolve "${target}" without a working directory`)
    }
    const { command, args, revealDirectory } = revealerFor(process.platform)
    const target_ = revealDirectory ? dirname(absolute) : absolute
    const child = spawn(command, [...args, target_], { detached: true, stdio: 'ignore' })
    child.on('error', (error) => {
      ctx.logger?.warn?.(`[dsh-task-board] reveal failed -> ${error?.message ?? error}`)
    })
    child.unref()
    ctx.logger?.warn?.(`[dsh-task-board] reveal -> ${absolute}`)
    return { opened: true, path: absolute }
  }
}

const CARD_ID = /^[A-Za-z0-9_-]{1,80}$/u
/** Browsers that support the chromeless `--app=` window. */
const APP_MODE_BROWSERS = new Set(['chrome.exe', 'chromium.exe', 'msedge.exe', 'brave.exe', 'vivaldi.exe'])
const POWERSHELL = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

/** One `REG_SZ` value of a registry key (`name` empty for its default value), or undefined. */
function registryString(key, name = '') {
  const result = spawnSync('reg.exe', ['query', key, ...(name === '' ? ['/ve'] : ['/v', name])], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
  })
  if (result.status !== 0 || typeof result.stdout !== 'string') return undefined
  // A value line: `    (Default)    REG_SZ    value` for the default value, else `    Name    REG_SZ    value`.
  // The default label is localised ("(默认)" on a Chinese Windows, in the OEM code
  // page), so the default-value query is recognised by its only REG_ line instead.
  return result.stdout.split(/\r?\n/)
    .find((line) => (name === '' ? /\bREG_\w+\s+/.test(line) : new RegExp(`^\\s*${name}\\s+REG_`).test(line)))
    ?.replace(/^\s*(\(Default\)|\S+)?\s*REG_\w+\s+/, '').trim() || undefined
}

function isAppBrowser(executable) {
  return APP_MODE_BROWSERS.has(executable.split(/[\\/]/).pop()?.toLowerCase() ?? '')
}

/** The executable of a `shell\open\command` registry value: the quoted path, else the first word. */
function commandExecutable(command) {
  const quoted = /^"([^"]+)"/.exec(command)
  return quoted === null ? command.split(/\s+/)[0] : quoted[1]
}

/** Names of the subkeys of a registry key, or an empty list when the key is absent. */
function registrySubkeys(key) {
  const result = spawnSync('reg.exe', ['query', key], { encoding: 'utf8', windowsHide: true, timeout: 8000 })
  if (result.status !== 0 || typeof result.stdout !== 'string') return []
  // Key lines carry a backslash and no value; the header line repeats the queried key
  // under its long hive name (HKCU comes back as HKEY_CURRENT_USER).
  const root = key.trim().split('\\').pop()
  return result.stdout.split(/\r?\n/)
    .filter((line) => /^HKEY_\S+\\/.test(line.trim()) && !line.includes('REG_'))
    .map((line) => line.trim().split('\\').pop())
    .filter((name) => name !== undefined && name !== '' && name !== root)
}

function fileExists(executable) {
  try {
    return statSync(executable).isFile()
  } catch {
    return false
  }
}

/**
 * Chromium-family browsers from the registry only, which is where Windows
 * itself lists them: the default http handler first, then every browser the
 * user registered (the "Default apps" list), then App Paths. Nothing on disk
 * is searched and no running process is inspected. Each path is checked to
 * exist before it is returned.
 */
function knownAppBrowsers() {
  const found = []
  const add = (executable) => {
    if (executable !== undefined && isAppBrowser(executable) && fileExists(executable) && !found.includes(executable)) found.push(executable)
  }
  const progId = registryString('HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Shell\\Associations\\UrlAssociations\\http\\UserChoice', 'ProgId')
  if (progId !== undefined) {
    const command = registryString(`HKCU\\SOFTWARE\\Classes\\${progId}\\shell\\open\\command`)
      ?? registryString(`HKLM\\SOFTWARE\\Classes\\${progId}\\shell\\open\\command`)
    if (command !== undefined) add(commandExecutable(command))
  }
  for (const name of APP_MODE_BROWSERS) {
    for (const hive of ['HKLM', 'HKCU']) {
      const path = registryString(`${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${name}`)
      if (path !== undefined) add(path)
    }
  }
  for (const hive of ['HKCU', 'HKLM']) {
    const root = `${hive}\\SOFTWARE\\Clients\\StartMenuInternet`
    for (const id of registrySubkeys(root)) {
      const command = registryString(`${root}\\${id}\\shell\\open\\command`)
      if (command !== undefined) add(commandExecutable(command))
    }
  }
  return found
}

/**
 * The browser an external task window is opened in: the first one the
 * registry names. Throws a usable message when it names none.
 */
function findAppBrowser() {
  const candidates = knownAppBrowsers()
  if (candidates.length === 0) {
    throw new Error('no Chromium-based browser (Chrome, Edge, Chromium) is registered with Windows; set one as the default browser')
  }
  return candidates[0]
}

/**
 * Find the external window of `cardId` by its title and act on it.
 *
 * One Windows PowerShell process with an in-memory C# type: EnumWindows for
 * the handle, then `topmost` (HWND_TOPMOST) or `close` (HWND_NOTOPMOST and
 * WM_CLOSE). The browser opens its window some time after it is started, so
 * the search is retried for a few seconds. The script travels base64-encoded
 * so no quoting layer sees it; the mark is passed by environment. The wait is
 * asynchronous on purpose: a synchronous one would stall this Host, and with
 * it all of DSH.
 */
function windowOperation(cardId, operation) {
  const flags = operation === 'topmost'
    ? '$after = [IntPtr](-1); $post = ""'
    : '$after = [IntPtr](-2); $post = "[void][TBWin]::PostMessage($found, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)"'
  const script = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class TBWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
}
'@
$prefix = $env:TB_WIN_MARK
$script:found = [IntPtr]::Zero
$callback = [TBWin+EnumProc]{
  param($h, $l)
  if ([TBWin]::IsWindowVisible($h)) {
    $text = New-Object System.Text.StringBuilder 1024
    [void][TBWin]::GetWindowText($h, $text, 1024)
    if ($text.ToString().Contains($prefix)) { $script:found = $h; return $false }
  }
  return $true
}
$deadline = (Get-Date).AddSeconds([int]$env:TB_WIN_WAIT)
while ($true) {
  [void][TBWin]::EnumWindows($callback, [IntPtr]::Zero)
  if ($script:found -ne [IntPtr]::Zero) { break }
  if ((Get-Date) -ge $deadline) { exit 2 }
  Start-Sleep -Milliseconds 400
}
${flags}
if ($post -ne '') { Invoke-Expression $post }
[void][TBWin]::SetWindowPos($script:found, $after, 0, 0, 0, 0, 0x0043)
exit 0
`
  return new Promise((resolve, reject) => {
    execFile(POWERSHELL, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
      env: {
        ...process.env,
        TB_WIN_MARK: `${POPOUT_MARK} ${cardId}`,
        TB_WIN_WAIT: operation === 'topmost' ? '15' : '3',
      },
    }, (error, stdout, stderr) => {
      // 0 = acted, 2 = no such window was found; anything else is a failure worth reading.
      const status = error === null ? 0 : typeof error.code === 'number' ? error.code : -1
      const failed = status !== 0 && status !== 2
      resolve({
        found: status === 0,
        status,
        ...(failed ? { detail: String(stderr || '').trim().slice(0, 400) || String(stdout || '').trim().slice(0, 400) || error?.message || '' } : {}),
      })
    })
  })
}

/**
 * External task windows, for the Client half's 📌.
 *
 * DSH Desktop creates no window for a page (it denies every `window.open`
 * and Document Picture-in-Picture), so the window comes from outside instead:
 * an application-mode window of the user's default browser — no address bar,
 * no bookmarks bar — showing this Host's own web client. That page is a
 * second Client, and its URL fragment tells the plugin which card to show.
 * The link is the one Desktop issues for "Open in Browser", loopback only.
 */
function createPopout(ctx, popoutClosed) {
  if (process.platform !== 'win32') {
    return async () => {
      throw new Error('external task windows are available on Windows only')
    }
  }
  return async function popout(request) {
    const action = request?.action ?? 'open'
    const cardId = request?.cardId
    if (typeof cardId !== 'string' || !CARD_ID.test(cardId)) throw new Error('popout: a card id is required')
    // The external page announces its close on pagehide; the DSH window asks
    // this state when it regains focus, so no polling or window scanning.
    if (action === 'status') return { open: !popoutClosed.has(cardId) }
    if (action === 'close') {
      popoutClosed.delete(cardId)
      const result = await windowOperation(cardId, 'close')
      return { closed: result.found, ...result }
    }
    if (action !== 'open') throw new Error(`popout: unknown action ${action}`)
    popoutClosed.delete(cardId)

    let url
    try {
      url = new URL(String(request?.url))
    } catch {
      throw new Error('popout: the web client address is missing')
    }
    // Only this machine's own client may be opened: the link is a login.
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.protocol !== 'http:') {
      throw new Error('popout: only the loopback web client can be opened in a task window')
    }
    url.hash = `${POPOUT_MARK}-popout=${cardId}`
    const executable = await findAppBrowser()
    const child = spawn(executable, [`--app=${url.href}`, '--window-size=820,760'], { detached: true, stdio: 'ignore' })
    child.on('error', (error) => {
      ctx.logger?.warn?.(`[dsh-task-board] popout could not start the browser -> ${error?.message ?? error}`)
    })
    child.unref()
    const result = await windowOperation(cardId, 'topmost')
    return { opened: true, topmost: result.found, browser: executable, ...result }
  }
}

function createDigests() {
  const table = new Map()

  const touch = (sessionId, next) => {
    table.delete(sessionId)
    table.set(sessionId, next)
    if (table.size > DIGEST_LIMIT) {
      const oldest = table.keys().next().value
      if (oldest !== undefined) table.delete(oldest)
    }
  }

  return {
    record(session, event) {
      const sessionId = session?.id
      if (typeof sessionId !== 'string') return
      const type = event?.type
      if (typeof type !== 'string') return
      const time = Number.isFinite(event.time) ? event.time : Date.now()
      const previous = table.get(sessionId) ?? {
        phase: 'idle', turn: null, startedAt: null, lastEventAt: null,
        tool: null, text: '', stream: '',
      }
      const next = { ...previous, lastEventAt: time }

      if (type === 'turn/start') {
        next.turn = Number.isFinite(event.data?.turn) ? event.data.turn : null
        next.startedAt = time
        next.phase = 'thinking'
        next.tool = null
        next.stream = ''
        next.text = ''
      } else if (type === 'step/start') {
        next.phase = 'thinking'
        next.stream = ''
      } else if (type === 'tool/call') {
        next.phase = 'tool'
        next.stream = ''
        next.tool = {
          name: typeof event.data?.name === 'string' ? event.data.name : 'tool',
          hint: toolHint(event.data?.arguments),
          at: time,
          status: 'running',
        }
      } else if (type === 'tool/result') {
        if (next.tool !== null && next.tool !== undefined) {
          next.tool = {
            ...next.tool,
            status: event.data?.error === undefined ? 'ok' : 'error',
            endedAt: time,
          }
        }
        next.phase = 'thinking'
      } else if (type === 'assistant/attempt') {
        const text = streamText(event.data?.stream)
        if (text !== '') {
          next.stream = clip(text.slice(-TEXT_PREVIEW * 2), TEXT_PREVIEW)
          next.phase = 'writing'
        }
      } else if (type === 'assistant/message') {
        const text = messageText(event.data?.message)
        if (text !== '') next.text = clip(text, TEXT_PREVIEW)
        next.stream = ''
        next.phase = 'thinking'
      } else if (type === 'turn/end') {
        next.phase = 'idle'
        next.stream = ''
        next.tool = null
      }

      touch(sessionId, next)
    },
    read(sessionIds) {
      const value = {}
      for (const id of sessionIds) {
        if (typeof id === 'string' && table.has(id)) value[id] = table.get(id)
      }
      return value
    },
    get(sessionId) {
      return table.get(sessionId)
    },
  }
}

/** One `turn/end` record reduced to what a card shows. */
function outcomeOf(event) {
  const reason = event?.data?.reason
  if (reason === null || reason === undefined) return null
  const entry = {
    kind: typeof reason.kind === 'string' ? reason.kind : 'unknown',
    turn: Number.isFinite(event.data?.turn) ? event.data.turn : null,
    at: Number.isFinite(event.time) ? event.time : null,
  }
  if (reason.kind === 'aborted') entry.cause = reason.reason?.kind ?? null
  if (reason.kind === 'error') {
    entry.code = reason.error?.code ?? null
    entry.message = reason.error?.message ?? null
  }
  return entry
}

/**
 * The durable fallback for anything the live feed missed.
 *
 * `turn/end` is how a Turn's real ending is recorded — including the synthetic
 * ending DSH appends when it restarts while a Turn was still open ("本轮已中止").
 * Those events land during session restore, often before this plugin row is
 * activated, so the live table can be empty. Reading the session log on demand
 * recovers both the ending and the last assistant text.
 *
 * `stat()` deliberately does not expose an event count on the JSONL backend
 * (`eventCount` is optional in the contract and this backend omits it), so the
 * window cannot be computed from metadata. The whole log is read and scanned
 * backwards instead; the result is cached per revision, and a scan stops at the
 * first hit for each of the two facts it needs.
 */
function createRecall(ctx, outcomes, digests) {
  const cache = new Map()

  const fromLog = async (id) => {
    const persistence = ctx.get('sessionPersistence')
    if (typeof persistence?.stat !== 'function' || typeof persistence?.open !== 'function') return null
    const snapshot = await persistence.stat(id)
    if (snapshot === null || snapshot === undefined) return null
    const revision = String(snapshot.revision)
    const cached = cache.get(id)
    if (cached !== undefined && cached.revision === revision) return cached
    const handle = await persistence.open(id, 'read')
    try {
      const { events } = await handle.read()
      if (!Array.isArray(events) || events.length === 0) return null
      let outcome = null
      let text = ''
      // Backwards: the last Turn ending and the last assistant text that actually
      // carries words (a pure tool-call message has none and must not win).
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const item = events[index]
        if (item === null || item === undefined) continue
        if (outcome === null && item.type === 'turn/end') {
          outcome = outcomeOf(item)
        } else if (text === '' && item.type === 'assistant/message') {
          const candidate = messageText(item.data?.message)
          if (candidate !== '') text = clip(candidate, TEXT_PREVIEW)
        }
        if (outcome !== null && text !== '') break
      }
      const record = { revision, outcome, text }
      cache.delete(id)
      cache.set(id, record)
      if (cache.size > OUTCOME_LIMIT) {
        const oldest = cache.keys().next().value
        if (oldest !== undefined) cache.delete(oldest)
      }
      return record
    } finally {
      await handle.close()
    }
  }

  /**
   * @param stored - card facts already persisted in board.json, by sessionId.
   *   Only for cards that are not mid-Turn: a running or settling card may
   *   still carry the previous Turn's ending, which must not be answered as
   *   the current one.
   */
  return async function recall(sessionIds, stored = new Map()) {
    const value = {}
    for (const id of sessionIds) {
      if (typeof id !== 'string') continue
      const saved = stored.get(id)
      // Reading the log costs a full zstd decode of the session; the card
      // already holds both facts once a Turn has been classified.
      let outcome = outcomes.get(id) ?? saved?.outcome ?? null
      let text = digests.get(id)?.text ?? (typeof saved?.lastText === 'string' ? saved.lastText : '')
      if (outcome === null || text === '') {
        try {
          const record = await fromLog(id)
          if (record !== null) {
            if (outcome === null) outcome = record.outcome
            if (text === '') text = record.text
          }
        } catch (error) {
          ctx.logger?.warn?.('[dsh-task-board] session log recall failed:', error?.code ?? error?.message ?? error)
        }
      }
      // Always answer for a requested id, even when both fields are empty: the
      // caller must be able to tell "asked, nothing there" from "not asked".
      value[id] = { outcome, text }
    }
    return value
  }
}

export function apply(ctx) {
  const outcomes = createOutcomes()
  const digests = createDigests()
  const recall = createRecall(ctx, outcomes, digests)
  const openPath = createOpener(ctx)
  const popoutClosed = new Set()
  const popout = createPopout(ctx, popoutClosed)
  ctx.effect(
    () => ctx.on('session/event', (session, event) => {
      digests.record(session, event)
      outcomes.record(session, event, digests.get(session?.id))
    }, { global: true }),
    'dsh-task-board: turn outcomes',
  )

  const registry = ctx.connection?.fetch
  if (typeof registry?.register !== 'function') {
    ctx.logger?.warn?.('[dsh-task-board] connection.fetch is unavailable; the board will not persist')
    return
  }

  const store = createStore(boardFile())
  const search = createSearch(ctx, store)

  const handle = async (method, payload) => {
    if (method === 'read') return { ok: true, value: await store.load() }
    if (method === 'search') return { ok: true, value: await search(payload) }
    if (method === 'write') {
      const next = normalize(payload?.doc)
      await store.save(next)
      return { ok: true, value: { saved: true } }
    }
    if (method === 'outcomes') {
      const sessionIds = Array.isArray(payload?.sessionIds) ? payload.sessionIds : []
      const stored = new Map()
      for (const card of (await store.load()).cards) {
        if (card.sessionId !== null && card.state !== 'running' && card.state !== 'settling') {
          stored.set(card.sessionId, card)
        }
      }
      return { ok: true, value: await recall(sessionIds, stored) }
    }
    if (method === 'digests') {
      const sessionIds = Array.isArray(payload?.sessionIds) ? payload.sessionIds : []
      return { ok: true, value: digests.read(sessionIds) }
    }
    if (method === 'recall') {
      const sessionIds = Array.isArray(payload?.sessionIds) ? payload.sessionIds : []
      return { ok: true, value: await recall(sessionIds) }
    }
    if (method === 'open') {
      return { ok: true, value: openPath(payload) }
    }
    if (method === 'popout') {
      return { ok: true, value: await popout(payload) }
    }
    // An external task window is a separate page whose console reaches no log;
    // it reports its own state here, where Desktop's log and diagnostics show it.
    if (method === 'report') {
      const stage = payload?.stage
      const card = payload?.detail?.card
      // The external page's pagehide notice / boot handshake for the pin state.
      if (stage === 'popout-closed' && typeof card === 'string' && CARD_ID.test(card)) popoutClosed.add(card)
      else if (stage === 'boot' && typeof card === 'string' && CARD_ID.test(card)) popoutClosed.delete(card)
      ctx.logger?.warn?.(`[dsh-task-board] external page ${String(payload?.stage ?? '?').slice(0, 40)}: ${JSON.stringify(payload?.detail ?? {}).slice(0, 1500)}`)
      return { ok: true, value: { logged: true } }
    }
    return { ok: false, error: { code: 'taskboard/bad-method', message: `unknown method ${method}`, details: {} } }
  }

  const dispose = registry.register({
    path: ROUTE,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 })
      const type = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
      if (type !== 'application/json') return new Response('content type must be application/json', { status: 415 })
      let message
      try {
        message = await request.json()
      } catch {
        return new Response('body is not JSON', { status: 400 })
      }
      const rpcId = typeof message?.rpcId === 'string' ? message.rpcId : 'invalid-request'
      const call = message?.payload
      if (message?.type !== 'client-request' || typeof message.rpcId !== 'string' || message.method !== ENDPOINT
        || call === null || typeof call !== 'object' || typeof call.method !== 'string') {
        return failure(rpcId, 'gateway/bad-request', 'Invalid task board request.')
      }
      try {
        return reply(rpcId, await handle(call.method, call.payload))
      } catch (error) {
        // The logger folds unknown objects to `{}`, which hid the real cause for
        // three debugging rounds: always surface the method and a flat message.
        const detail = error instanceof Error
          ? `${error.name}: ${error.message}`
          : (() => {
            try {
              return JSON.stringify(error)
            } catch {
              return String(error)
            }
          })()
        ctx.logger?.warn?.(`[dsh-task-board] ${call.method} failed -> ${detail}`)
        return failure(rpcId, 'taskboard/io', detail)
      }
    },
  })

  ctx.effect(() => () => {
    dispose()
    void rm(`${boardFile()}.${process.pid}.tmp`, { force: true })
  }, 'dsh-task-board: board route')
}
