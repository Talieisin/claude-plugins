// The artifact store's second route: the claude-artifacts MCP server's tools,
// for a session where that server replaced the built-in `Artifact`,
// `ArtifactData` and `ArtifactComments` tools (they are then not there to
// call). artifact-store.ts takes this route once a built-in call finds its
// tool missing; everything above it sees the same results either way.
//
// The server's tools name an artifact by its slug, a UUID, where the rest of
// humantray holds its link; so each link is resolved once, by a listing or by
// `get_artifact`, and kept. Their replies are JSON: a summary object first,
// then, for documents, one JSON object per line inside an
// `<untrusted-document-…>` tag the summary's notice names, then a reminder.
// An error is the server's JSON error object, sometimes after a sentence. As
// on the built-in route, a reply of any other shape is "unavailable", never
// "not found". The shapes were seen from the server against a throwaway
// private artifact; the test fixtures carry them with made-up ids.

import type { EngineInterface } from 'claude-code'

import { CALL_MS, type Reply, callTool, withDeadline } from './call'
import { artifactId } from './envelope'

/** The tools of the server this route needs, each by its name on the server. */
const NEEDED = ['db_get', 'db_query', 'db_write', 'db_rules_get', 'list_artifacts', 'get_artifact', 'publish_files', 'declare_capabilities', 'unwatch'] as const

/**
 * The claude-artifacts server, by the prefix its tools carry. Only that
 * server is used: another server offering tools of the same names is never
 * sent the items or the page.
 */
const SERVER = /^mcp__claude[-_](?:ai[-_])?artifacts__$/

/** Publishing uploads the page and declaring republishes it: both get longer than a read. */
const PUBLISH_MS = 20_000

/** Which tools reach the artifact store in this session. */
export type Route = { kind: 'builtin' } | { kind: 'mcp'; prefix: string }

const BUILTIN: Route = { kind: 'builtin' }

/**
 * The route for this session: the built-in tools while `ArtifactData` is
 * there; otherwise the claude-artifacts server, when it offers every tool
 * this route needs; otherwise the built-in tools, whose calls then fail as
 * they always did. artifact-store.ts asks only when the engine rejects a
 * built-in call, so a server that connected late is found then. The list is
 * waited for at most `CALL_MS`.
 */
export async function routeOf($: EngineInterface): Promise<Route> {
  let names: string[]
  try {
    const listed = await withDeadline($, $.tool.list(), CALL_MS)
    if (listed === 'timeout') return BUILTIN
    names = listed.map(tool => tool.name)
  } catch {
    return BUILTIN
  }
  if (names.includes('ArtifactData')) return BUILTIN
  const have = new Set(names)
  const prefix = names
    .map(name => /^(mcp__.+__)db_get$/.exec(name)?.[1])
    .filter((each): each is string => each !== undefined && SERVER.test(each) && NEEDED.every(tool => have.has(each + tool)))
    .sort()[0]
  return prefix === undefined ? BUILTIN : { kind: 'mcp', prefix }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * The first JSON object in a reply: the summary a reply opens with, or the
 * error object an error carries after its sentence. Tried at each `{` before
 * any data block (so never a document inside one), up to the end of its
 * line, the next `<` (the tag that follows a summary) or the end of the text.
 */
export function firstJson(text: string): Record<string, unknown> | undefined {
  const block = text.search(/<untrusted-document-/)
  const before = block < 0 ? text.length : block
  for (let at = text.indexOf('{'); at >= 0 && at < before; at = text.indexOf('{', at + 1)) {
    const ends = [text.indexOf('\n', at), text.indexOf('<', at), text.length].filter(end => end > at)
    for (const end of ends) {
      try {
        const parsed: unknown = JSON.parse(text.slice(at, end))
        if (isRecord(parsed)) return parsed
      } catch {
        // Not a whole object here; try the next end, then the next `{`.
      }
    }
  }
  return undefined
}

/**
 * The lines of the reply's data block: those between the first
 * `<untrusted-document-…>` tag and its own closing tag, where the summary's
 * notice names that tag. None when the reply has no block; undefined when the
 * block is not whole or not the one the notice names.
 */
export function dataLines(text: string, summary: Record<string, unknown>): string[] | 'none' | undefined {
  const open = /<(untrusted-document-[0-9A-Za-z]+)>/.exec(text)
  if (open === null) return 'none'
  const tag = open[1] ?? ''
  if (typeof summary.notice !== 'string' || !summary.notice.includes(tag)) return undefined
  const start = open.index + open[0].length
  const end = text.indexOf(`</${tag}>`, start)
  if (end < 0) return undefined
  return text
    .slice(start, end)
    .split('\n')
    .filter(line => line.trim() !== '')
}

/** The error object of an error reply (`{"error":{"code",…}}`), or undefined. */
export function errorOf(text: string): Record<string, unknown> | undefined {
  const parsed = firstJson(text)
  return parsed !== undefined && isRecord(parsed.error) ? parsed.error : undefined
}

/** One document as a read gives it (as artifact-store.ts's `Doc`). */
export type McpDoc = { id: string; data: Record<string, unknown>; version: number }

/** What a read came to, before artifact-store.ts maps it; `next`, a query's cursor when more follow. */
export type McpRead = { kind: 'ok'; docs: McpDoc[]; next?: string } | { kind: 'gone' } | { kind: 'unavailable'; why: string } | { kind: 'needs-person' }

/** An error that says the artifact, or its database, is not there. */
function isGone(text: string): boolean {
  const error = errorOf(text)
  if (error !== undefined) return error.code === 'not_declared'
  return /^\s*(?:error:\s*)?not found\b/i.test(text)
}

function readFailed(reply: Exclude<Reply, { kind: 'ok' }>): McpRead {
  if (reply.kind === 'needs-person') return { kind: 'needs-person' }
  if (reply.kind === 'unavailable') return reply
  if (reply.kind === 'error' && isGone(reply.text)) return { kind: 'gone' }
  return { kind: 'unavailable', why: reply.text }
}

/** Reads a `db_get` reply for document `id`. */
export function parseGet(reply: Reply, id: string): McpRead {
  if (reply.kind !== 'ok') return readFailed(reply)
  const summary = firstJson(reply.text)
  if (summary === undefined) return { kind: 'unavailable', why: 'an unrecognised read reply' }
  const lines = dataLines(reply.text, summary)
  if (summary.exists === false && lines === 'none') return { kind: 'ok', docs: [] }
  if (summary.exists !== true || typeof summary.version !== 'number' || (typeof summary.nextCursor === 'string' && summary.nextCursor !== '')) {
    return { kind: 'unavailable', why: 'an unrecognised read reply' }
  }
  if (lines === undefined || lines === 'none' || lines.length !== 1) return { kind: 'unavailable', why: 'an unrecognised read reply' }
  let data: unknown
  try {
    data = JSON.parse(lines[0] ?? '')
  } catch {
    return { kind: 'unavailable', why: 'an unrecognised read reply' }
  }
  if (!isRecord(data)) return { kind: 'unavailable', why: 'an unrecognised read reply' }
  return { kind: 'ok', docs: [{ id, data, version: summary.version }] }
}

/**
 * Reads a `db_query` reply. A document sent without its data (too large) is
 * kept with none, so the caller counts it unreadable; any other line of
 * another shape, or a count that does not match the lines, is unavailable.
 */
export function parseQuery(reply: Reply): McpRead {
  if (reply.kind !== 'ok') return readFailed(reply)
  const summary = firstJson(reply.text)
  if (summary === undefined) return { kind: 'unavailable', why: 'an unrecognised read reply' }
  const lines = dataLines(reply.text, summary)
  const next = summary.nextCursor
  if (next !== undefined && typeof next !== 'string') return { kind: 'unavailable', why: 'an unrecognised read reply' }
  const more = next === undefined || next === '' ? {} : { next }
  if (Array.isArray(summary.docs) && summary.docs.length === 0 && lines === 'none') return { kind: 'ok', docs: [], ...more }
  if (lines === undefined || lines === 'none' || summary.count !== lines.length) return { kind: 'unavailable', why: 'an unrecognised read reply' }
  const docs: McpDoc[] = []
  for (const line of lines) {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return { kind: 'unavailable', why: 'an unrecognised read reply' }
    }
    if (!isRecord(parsed) || typeof parsed.id !== 'string' || typeof parsed.version !== 'number') {
      return { kind: 'unavailable', why: 'an unrecognised read reply' }
    }
    if (parsed.data !== undefined && !isRecord(parsed.data)) return { kind: 'unavailable', why: 'an unrecognised read reply' }
    docs.push({ id: parsed.id, data: isRecord(parsed.data) ? parsed.data : {}, version: parsed.version })
  }
  return { kind: 'ok', docs, ...more }
}

/** What a write came to (as artifact-store.ts's `Written`). */
export type McpWritten =
  | { kind: 'ok'; version: number }
  | { kind: 'exists' }
  | { kind: 'stale' }
  | { kind: 'missing' }
  | { kind: 'refused' }
  | { kind: 'needs-person' }
  | { kind: 'unavailable'; why: string }

/**
 * Reads a one-op `db_write` reply. A version mismatch is "exists" when the
 * write carried no version (`required`), "stale" when the document is at
 * another version, and "missing" when it names none (a pinned write to a
 * document that is not there). `not-found` is the server's answer to a write
 * the database's rules refuse at its path.
 */
export function parseWrite(reply: Reply): McpWritten {
  if (reply.kind === 'needs-person') return { kind: 'needs-person' }
  if (reply.kind === 'unavailable') return reply
  if (reply.kind === 'denied') return { kind: 'unavailable', why: `denied: ${reply.text}` }
  if (reply.kind === 'ok') {
    const results = firstJson(reply.text)?.results
    const first: unknown = Array.isArray(results) && results.length === 1 ? results[0] : undefined
    if (isRecord(first) && typeof first.version === 'number') return { kind: 'ok', version: first.version }
    return { kind: 'unavailable', why: 'an unrecognised write reply' }
  }
  const error = errorOf(reply.text)
  if (error?.code === 'version_mismatch') {
    if (error.required === true) return { kind: 'exists' }
    return typeof error.version === 'number' ? { kind: 'stale' } : { kind: 'missing' }
  }
  if (error?.code === 'not-found') return { kind: 'refused' }
  return { kind: 'unavailable', why: 'an unrecognised write error' }
}

/** One artifact of the person's, as a listing names it. */
export type McpListed = { title: string; url: string; slug: string }

const LINK = /^https:\/\/claude\.ai\/(?:code\/)?artifact\/[A-Za-z0-9-]+$/

/**
 * Reads one page of `list_artifacts`: the person's own artifacts (`rel`
 * "mine"; shared ones are left out, as humantray only uses an artifact the
 * person owns), and the cursor for the next page when more follow. Any entry
 * of another shape makes the page unreadable, never "no match".
 */
export function parseListing(text: string): { listed: McpListed[]; next?: string } | undefined {
  const page = firstJson(text)
  if (page === undefined || !Array.isArray(page.artifacts)) return undefined
  const listed: McpListed[] = []
  for (const entry of page.artifacts as unknown[]) {
    if (!isRecord(entry)) return undefined
    const { title, url, slug, rel } = entry
    if (typeof title !== 'string' || typeof url !== 'string' || typeof slug !== 'string' || typeof rel !== 'string') return undefined
    if (!LINK.test(url) || slug === '') return undefined
    if (rel === 'mine') listed.push({ title, url, slug })
  }
  const next = page.next_cursor
  if (next !== undefined && typeof next !== 'string') return undefined
  return next === undefined || next === '' ? { listed } : { listed, next }
}

/** Each artifact's slug, by its id (the link's last part), as listings and lookups found it. */
const slugs = new Map<string, string>()

/** Keeps a slug found for a link. */
export function noteSlug(url: string, slug: string): void {
  slugs.set(artifactId(url), slug)
}

/**
 * Looks an artifact up by its link: its slug, live version and who it is
 * shared with, or `gone` when the server finds no artifact of that link. By
 * its slug once a listing or an earlier look-up found it; by the link itself
 * only before then, as `get_artifact` takes either.
 */
async function lookUp(
  $: EngineInterface,
  prefix: string,
  url: string,
): Promise<{ kind: 'ok'; slug: string; version: string; read: string; title: string } | { kind: 'gone' } | { kind: 'unavailable'; why: string }> {
  const reply = await callTool($, { tool: `${prefix}get_artifact`, slug: slugs.get(artifactId(url)) ?? url })
  if (reply.kind === 'error' && isGone(reply.text)) return { kind: 'gone' }
  if (reply.kind !== 'ok') return { kind: 'unavailable', why: reply.kind === 'unavailable' ? reply.why : reply.text }
  const found = firstJson(reply.text)
  const { slug, version, read, title } = found ?? {}
  if (typeof slug !== 'string' || slug === '' || typeof version !== 'string' || typeof read !== 'string' || typeof title !== 'string') {
    return { kind: 'unavailable', why: 'an unrecognised artifact reply' }
  }
  noteSlug(url, slug)
  return { kind: 'ok', slug, version, read, title }
}

/** The slug for a link: kept, or looked up once. */
async function slugOf($: EngineInterface, prefix: string, url: string): Promise<{ slug: string } | { kind: 'gone' } | { kind: 'unavailable'; why: string }> {
  const kept = slugs.get(artifactId(url))
  if (kept !== undefined) return { slug: kept }
  const found = await lookUp($, prefix, url)
  return found.kind === 'ok' ? { slug: found.slug } : found
}

/** One document, or none. */
export async function getDoc($: EngineInterface, prefix: string, url: string, collection: string, id: string): Promise<McpRead> {
  const target = await slugOf($, prefix, url)
  if (!('slug' in target)) return target
  return parseGet(await callTool($, { tool: `${prefix}db_get`, slug: target.slug, path: `${collection}/${id}` }), id)
}

/**
 * A filtered read of up to `limit` documents (100 unless told), in the
 * built-in route's query shape. A page that stops short with more to follow
 * is followed, at most 50 pages, so a read is never cut silently below the
 * limit the caller asked for.
 */
export async function queryDocs(
  $: EngineInterface,
  prefix: string,
  url: string,
  collection: string,
  query: { where?: unknown[][]; order_by?: { field: string; direction?: 'asc' | 'desc' }; limit?: number },
): Promise<McpRead> {
  const target = await slugOf($, prefix, url)
  if (!('slug' in target)) return target
  const input: Record<string, unknown> & { tool: string } = { tool: `${prefix}db_query`, slug: target.slug, collection }
  if (query.where !== undefined) input.where = query.where.map(([field, op, value]) => ({ field, op, value }))
  if (query.order_by !== undefined) input.orderBy = query.order_by
  const limit = query.limit ?? 100
  input.limit = limit
  const docs: McpDoc[] = []
  for (let page = 0; page < 50; page++) {
    const read = parseQuery(await callTool($, input))
    if (read.kind !== 'ok') return read
    docs.push(...read.docs)
    if (read.next === undefined || docs.length >= limit) return { kind: 'ok', docs: docs.slice(0, limit) }
    // The next page is asked for with the same arguments, as the server's cursors expect.
    input.cursor = read.next
  }
  return { kind: 'unavailable', why: 'the query did not end within 50 pages' }
}

/** Writes a whole document: a create when `ifVersion` is absent, else pinned. `asLevel` tests the rules as a lower role. */
export async function setDoc(
  $: EngineInterface,
  prefix: string,
  url: string,
  collection: string,
  id: string,
  data: Record<string, unknown>,
  ifVersion?: number,
  asLevel?: 'admin',
): Promise<McpWritten> {
  const target = await slugOf($, prefix, url)
  if (!('slug' in target)) return target.kind === 'gone' ? { kind: 'unavailable', why: 'the artifact is gone' } : target
  const op: Record<string, unknown> = { op: 'set', path: `${collection}/${id}`, data }
  if (ifVersion !== undefined) op.ifVersion = ifVersion
  const input: Record<string, unknown> & { tool: string } = { tool: `${prefix}db_write`, slug: target.slug, ops: [op] }
  if (asLevel !== undefined) input.asLevel = asLevel
  return parseWrite(await callTool($, input))
}

/** Deletes documents, each pinned, in one atomic call of at most 50. */
export async function deleteDocs(
  $: EngineInterface,
  prefix: string,
  url: string,
  docs: Array<{ collection: string; id: string; version: number }>,
): Promise<'ok' | 'failed'> {
  const target = await slugOf($, prefix, url)
  if (!('slug' in target)) return 'failed'
  const ops = docs.slice(0, 50).map(doc => ({ op: 'delete', path: `${doc.collection}/${doc.id}`, ifVersion: doc.version }))
  const reply = await callTool($, { tool: `${prefix}db_write`, slug: target.slug, ops })
  const results = reply.kind === 'ok' ? firstJson(reply.text)?.results : undefined
  return Array.isArray(results) && results.length === ops.length ? 'ok' : 'failed'
}

/** One page of the person's artifacts whose title or description holds `query`. */
export async function listPage(
  $: EngineInterface,
  prefix: string,
  query: string,
  cursor: string | undefined,
): Promise<{ kind: 'ok'; listed: McpListed[]; next?: string } | { kind: 'unavailable'; why: string }> {
  const input: Record<string, unknown> & { tool: string } = { tool: `${prefix}list_artifacts`, query, limit: 100 }
  if (cursor !== undefined) input.cursor = cursor
  const reply = await callTool($, input)
  if (reply.kind !== 'ok') return { kind: 'unavailable', why: reply.kind === 'unavailable' ? reply.why : reply.text }
  const read = parseListing(reply.text)
  if (read === undefined) return { kind: 'unavailable', why: 'an unrecognised listing' }
  for (const each of read.listed) noteSlug(each.url, each.slug)
  return { kind: 'ok', ...read }
}

/** One rule as `path read write`, whatever the order of its keys; any other key makes it another rule. */
const ruleKey = (rule: unknown): string | undefined => {
  if (!isRecord(rule)) return undefined
  const keys = Object.keys(rule).sort().join(',')
  return keys === 'path,read,write' ? JSON.stringify([rule.path, rule.read, rule.write]) : undefined
}

/** Whether two lists of rules are the same rules in the same order. */
const sameRules = (rules: unknown, want: readonly unknown[]): boolean =>
  Array.isArray(rules) &&
  rules.length === want.length &&
  rules.every((rule, n) => {
    const key = ruleKey(rule)
    return key !== undefined && key === ruleKey(want[n])
  })

/** Whether a declaration is exactly the page's: the database under these rules, and the user. */
function declaresPage(capabilities: unknown, rules: readonly unknown[]): boolean {
  if (!isRecord(capabilities)) return false
  const keys = Object.keys(capabilities).sort()
  const db = capabilities.db
  return keys.join(',') === 'db,user' && isRecord(db) && sameRules(db.rules, rules) && isRecord(capabilities.user)
}

/** What a publish came to (as artifact-store.ts's `publishPage`). */
export type McpPublished =
  | { kind: 'ok'; url: string }
  | { kind: 'unviewed'; text: string }
  | { kind: 'refused'; text: string }
  | { kind: 'unavailable'; why: string }

/**
 * Publishes the page from `file`: a new private artifact titled `title`, or
 * a new version of `url` over the version live when it was looked up. Then
 * declares the page's capabilities (the database under `rules`, and the
 * user), unless the publish already carried exactly those. Whether the rules
 * keep the database the owner's is for the caller's checks to say, not here.
 *
 * An artifact shared with anyone but its owner is refused before anything is
 * published: the server asks a republish of a shared page to say who sees
 * it, and that is the person's call, not the mod's. A conflict, the server's
 * refusal because another version went live since the look-up, is
 * `unviewed`, as on the built-in route; this never retries by itself.
 */
export async function publishPage(
  $: EngineInterface,
  prefix: string,
  file: string,
  url: string | undefined,
  title: string,
  rules: readonly unknown[],
): Promise<McpPublished> {
  const input: Record<string, unknown> & { tool: string } = { tool: `${prefix}publish_files`, files: [{ as: 'index.html', path: file }] }
  if (url === undefined) {
    input.title = title
    input.icon = 'inbox'
  } else {
    const found = await lookUp($, prefix, url)
    if (found.kind === 'gone') return { kind: 'refused', text: 'the artifact could not be found from this account' }
    if (found.kind === 'unavailable') return found
    if (found.read !== 'owner') {
      return { kind: 'refused', text: `the artifact is shared (${found.read}), and humantray republishes only a page that is its owner's alone; stop sharing it, or link another` }
    }
    input.slug = found.slug
    input.base_version = found.version
  }
  const reply = await callTool($, input, PUBLISH_MS)
  if (reply.kind === 'unavailable') return reply
  if (reply.kind !== 'ok') {
    return reply.kind === 'error' && /"conflict":\s*true/.test(reply.text) ? { kind: 'unviewed', text: reply.text } : { kind: 'refused', text: reply.text }
  }
  const published = firstJson(reply.text)
  const { slug, version } = published ?? {}
  const link = published?.url
  if (typeof slug !== 'string' || typeof version !== 'string' || typeof link !== 'string' || !LINK.test(link)) {
    return { kind: 'unavailable', why: 'an unrecognised publish reply' }
  }
  noteSlug(link, slug)
  if (declaresPage(published?.capabilities, rules)) return { kind: 'ok', url: link }
  const declared = await callTool(
    $,
    { tool: `${prefix}declare_capabilities`, slug, base_version: version, capabilities: { db: { rules }, user: {} } },
    PUBLISH_MS,
  )
  if (declared.kind !== 'ok') {
    const why = declared.kind === 'unavailable' ? declared.why : declared.text
    return { kind: 'refused', text: `the page was published, but its database could not be declared (${why}). Run /humantray-page again` }
  }
  return { kind: 'ok', url: link }
}

/**
 * Whether the database's stored rules are exactly `rules`, as `db_rules_get`
 * reads them: one rule per line in the data block. Anything unreadable is
 * `unknown`, never a match.
 */
export async function rulesAre($: EngineInterface, prefix: string, url: string, rules: readonly unknown[]): Promise<'same' | 'other' | 'unknown'> {
  const target = await slugOf($, prefix, url)
  if (!('slug' in target)) return 'unknown'
  const reply = await callTool($, { tool: `${prefix}db_rules_get`, slug: target.slug })
  return parseRules(reply, rules)
}

/** Reads a `db_rules_get` reply against the rules wanted. */
export function parseRules(reply: Reply, rules: readonly unknown[]): 'same' | 'other' | 'unknown' {
  if (reply.kind !== 'ok') return 'unknown'
  const summary = firstJson(reply.text)
  if (summary === undefined) return 'unknown'
  const lines = dataLines(reply.text, summary)
  if (lines === undefined) return 'unknown'
  const stored: unknown[] = []
  for (const line of lines === 'none' ? [] : lines) {
    try {
      stored.push(JSON.parse(line))
    } catch {
      return 'unknown'
    }
  }
  if (summary.count !== stored.length) return 'unknown'
  return sameRules(stored, rules) ? 'same' : 'other'
}

/** Stops this session's watch on the artifact. Best effort: a local session has none to stop. */
export async function stopWatch($: EngineInterface, prefix: string, url: string): Promise<void> {
  const target = await slugOf($, prefix, url)
  if (!('slug' in target)) return
  await callTool($, { tool: `${prefix}unwatch`, slug: target.slug })
}
