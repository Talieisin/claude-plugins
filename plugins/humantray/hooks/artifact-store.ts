// The artifact store adapter (#33): every call humantray makes to the
// repository's artifact and its database goes through here, as the mod's own
// `$.tool.call` on the built-in `Artifact`, `ArtifactData` and
// `ArtifactComments` tools; or, in a session where the claude-artifacts MCP
// server replaced them, on that server's tools (artifact-mcp.ts). Each call
// below picks the route; what it returns is the same either way.
//
// Their replies are text, not records, and the wording is the tools' own and
// unversioned (#31). So every reply is parsed defensively: a shape this file
// does not recognise reads as "unavailable", never as "not found", and so can
// never lead to a second artifact being created. The shapes below were seen
// from Claude Code 2.1.326; the test fixtures carry them with made-up ids.

import type { EngineInterface } from 'claude-code'

import {
  deleteDocs as mcpDeleteDocs,
  getDoc as mcpGetDoc,
  listPage as mcpListPage,
  publishPage as mcpPublishPage,
  queryDocs as mcpQueryDocs,
  rulesAre as mcpRulesAre,
  setDoc as mcpSetDoc,
  stopWatch as mcpStopWatch,
  routeOf,
} from './artifact-mcp'
import { type Reply, callTool } from './call'
import type { Item, ItemRow, MetaPage, ResponseRow } from '../types'
import { type RowRead, ROW_SCHEMA, checkItemRow, checkMeta, checkResponseRow, countsAsAnswer, isTitleFor, itemToRow, pickArtifact, titleFor } from './rows'

export { CALL_MS, type Reply, callTool, withDeadline } from './call'

/**
 * The MCP route's tool prefix, set once the engine rejected a built-in call
 * and the session's tool list offers the claude-artifacts server's tools in
 * place of the built-in ones; from then on every call takes that route. Per
 * module instance: a reload starts on the built-in tools again. A session
 * whose built-in calls are answered never lists its tools; one with neither
 * set lists them on each rejected call, within `CALL_MS`.
 */
let mcpPrefix: string | undefined

/** A built-in call whose tool is missing where the MCP route is there: the caller starts again on that route. */
const MISSING = Symbol('the built-in tool is missing')

/** Calls a built-in tool as `callTool` does; MISSING when the engine rejected the call and the MCP route is there. */
async function builtin($: EngineInterface, input: Record<string, unknown> & { tool: string }): Promise<Reply | typeof MISSING> {
  const reply = await callTool($, input)
  if (reply.kind !== 'unavailable' || reply.thrown !== true) return reply
  const route = await routeOf($)
  if (route.kind !== 'mcp') return reply
  mcpPrefix = route.prefix
  return MISSING
}

/** One document as a read gives it. */
export type Doc = { id: string; data: Record<string, unknown>; version: number }

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * Reads the documents in a `get`, `list` or `query` reply: the JSON lines
 * between `=== BEGIN ARTIFACT DB <nonce> …` and `=== END ARTIFACT DB
 * <nonce> ===`, or none for a reply that says no document matched. Any other
 * shape is undefined: unavailable.
 */
export function parseDocs(text: string): Doc[] | undefined {
  const trimmed = text.trim()
  if (/^No documents? /.test(trimmed) && !trimmed.includes('=== BEGIN ARTIFACT DB')) return []
  const begin = /^=== BEGIN ARTIFACT DB ([0-9A-Za-z]+) .*===$/m.exec(trimmed)
  if (begin === null) return undefined
  const nonce = begin[1]
  const endMark = `=== END ARTIFACT DB ${nonce} ===`
  const start = begin.index + begin[0].length
  const end = trimmed.indexOf(endMark, start)
  if (end < 0) return undefined
  const docs: Doc[] = []
  for (const line of trimmed.slice(start, end).split('\n')) {
    if (line.trim() === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return undefined
    }
    if (!isRecord(parsed) || typeof parsed.id !== 'string' || !isRecord(parsed.data) || typeof parsed.version !== 'number') {
      return undefined
    }
    docs.push({ id: parsed.id, data: parsed.data, version: parsed.version })
  }
  return docs
}

/** What a write came to. */
export type Written =
  | { kind: 'ok'; version: number }
  /** An unpinned write to a document that exists. */
  | { kind: 'exists' }
  /** A pinned write to a document at another version. */
  | { kind: 'stale' }
  /** An update or pinned write to a document that is not there. */
  | { kind: 'missing' }
  /** A write the database's access rules refuse at that path. */
  | { kind: 'refused' }
  | { kind: 'needs-person' }
  | { kind: 'unavailable'; why: string }

/** Reads a write's reply. */
export function parseWrite(reply: Reply): Written {
  if (reply.kind === 'needs-person') return { kind: 'needs-person' }
  if (reply.kind === 'unavailable') return reply
  if (reply.kind === 'denied') return { kind: 'unavailable', why: `denied: ${reply.text}` }
  if (reply.kind === 'ok') {
    const committed = /^Database (?:set|update) committed\b[\s\S]*?\bnow at version (\d+)/.exec(reply.text.trim())
    if (committed?.[1] !== undefined) return { kind: 'ok', version: Number(committed[1]) }
    return { kind: 'unavailable', why: 'an unrecognised write reply' }
  }
  const text = reply.text
  if (/\(version_mismatch\)/.test(text) && /already exists and this write carried no if_version/.test(text)) return { kind: 'exists' }
  if (/\(version_mismatch\)/.test(text) && /no longer at version/.test(text)) return { kind: 'stale' }
  if (/\(invalid_argument\)/.test(text) && /no such artifact, collection, or document/.test(text)) return { kind: 'missing' }
  if (/\(invalid_argument\)/.test(text) && /refused this write at its path/.test(text)) return { kind: 'refused' }
  return { kind: 'unavailable', why: 'an unrecognised write error' }
}

/** A read's documents, or why there are none to act on. */
export type Read =
  | { kind: 'ok'; docs: Doc[] }
  /** The artifact is not there (deleted), or this person cannot reach it. */
  | { kind: 'gone' }
  | { kind: 'unavailable'; why: string }
  | { kind: 'needs-person' }

function readOf(reply: Reply): Read {
  if (reply.kind === 'needs-person') return { kind: 'needs-person' }
  if (reply.kind === 'error' && /\(invalid_argument\)/.test(reply.text) && /no such artifact/.test(reply.text)) {
    return { kind: 'gone' }
  }
  if (reply.kind !== 'ok') return { kind: 'unavailable', why: reply.kind === 'unavailable' ? reply.why : reply.text }
  const docs = parseDocs(reply.text)
  return docs === undefined ? { kind: 'unavailable', why: 'an unrecognised read reply' } : { kind: 'ok', docs }
}

/** One document, or none. */
export async function getDoc($: EngineInterface, url: string, collection: string, id: string): Promise<Read> {
  if (mcpPrefix !== undefined) return mcpGetDoc($, mcpPrefix, url, collection, id)
  const reply = await builtin($, { tool: 'ArtifactData', action: 'get', url, collection, doc_id: id })
  return reply === MISSING ? getDoc($, url, collection, id) : readOf(reply)
}

/** A filtered read of one page of up to `limit` documents. */
export async function queryDocs(
  $: EngineInterface,
  url: string,
  collection: string,
  query: { where?: unknown[][]; order_by?: { field: string; direction?: 'asc' | 'desc' }; limit?: number },
): Promise<Read> {
  if (mcpPrefix !== undefined) return mcpQueryDocs($, mcpPrefix, url, collection, query)
  const reply = await builtin($, { tool: 'ArtifactData', action: 'query', url, collection, query })
  return reply === MISSING ? queryDocs($, url, collection, query) : readOf(reply)
}

/** Writes a whole document: a create when `ifVersion` is absent, else pinned. */
export async function setDoc(
  $: EngineInterface,
  url: string,
  collection: string,
  id: string,
  data: Record<string, unknown>,
  ifVersion?: number,
): Promise<Written> {
  if (mcpPrefix !== undefined) return mcpSetDoc($, mcpPrefix, url, collection, id, data, ifVersion)
  const input: Record<string, unknown> & { tool: string } = { tool: 'ArtifactData', action: 'set', url, collection, doc_id: id, data }
  if (ifVersion !== undefined) input.if_version = ifVersion
  const reply = await builtin($, input)
  return reply === MISSING ? setDoc($, url, collection, id, data, ifVersion) : parseWrite(reply)
}

/** Deletes documents, each pinned, in one batch of at most 50. */
export async function deleteDocs(
  $: EngineInterface,
  url: string,
  docs: Array<{ collection: string; id: string; version: number }>,
): Promise<'ok' | 'failed'> {
  if (docs.length === 0) return 'ok'
  if (mcpPrefix !== undefined) return mcpDeleteDocs($, mcpPrefix, url, docs)
  const writes = docs.slice(0, 50).map(doc => ({ op: 'delete', collection: doc.collection, doc_id: doc.id, if_version: doc.version }))
  const reply = await builtin($, { tool: 'ArtifactData', action: 'batch', url, writes })
  if (reply === MISSING) return deleteDocs($, url, docs)
  return reply.kind === 'ok' && /\bcommitted\b|\bapplied\b|\bdeleted\b/i.test(reply.text) ? 'ok' : 'failed'
}

/** What pushing one item came to. */
export type Pushed =
  | { kind: 'ok'; version: number }
  | { kind: 'needs-person' }
  | { kind: 'unavailable'; why: string }

/**
 * Writes an item's row. A row never written here is created; a row that
 * exists is always read first and rewritten pinned to the version read,
 * starting from the row as read so that the fields this version does not know
 * (a newer writer's) are kept. "Already exists" on a create (a row this file
 * never recorded) and "no longer at version" both lead to one more read and
 * one more pinned write. The asker is the only writer of its rows, so what it
 * holds wins.
 */
export async function pushItem(
  $: EngineInterface,
  url: string,
  item: Item & Required<Pick<Item, 'remote'>>,
  version: number | undefined,
): Promise<Pushed> {
  const fresh = itemToRow(item) as unknown as Record<string, unknown>
  for (let attempt = 0; attempt < 2; attempt++) {
    let written: Written
    if (attempt === 0 && version === undefined) {
      written = await setDoc($, url, 'items', item.id, fresh)
    } else {
      const read = await getDoc($, url, 'items', item.id)
      if (read.kind === 'needs-person') return read
      if (read.kind === 'unavailable') return read
      if (read.kind === 'gone') return { kind: 'unavailable', why: 'the artifact is gone' }
      const doc = read.docs[0]
      written =
        doc === undefined
          ? await setDoc($, url, 'items', item.id, fresh)
          : await setDoc($, url, 'items', item.id, itemToRow(item, doc.data) as unknown as Record<string, unknown>, doc.version)
    }
    if (written.kind === 'ok' || written.kind === 'needs-person' || written.kind === 'unavailable') return written
    if (written.kind === 'refused') return { kind: 'unavailable', why: 'the store refused the write' }
    // exists, stale or missing: read again and write once more.
  }
  return { kind: 'unavailable', why: 'the row kept changing' }
}

/** The response rows for some items, read in chunks of 30 (the `in` limit). */
export async function readResponses(
  $: EngineInterface,
  url: string,
  ids: string[],
): Promise<{ kind: 'ok'; rows: Map<string, RowRead<ResponseRow>> } | { kind: 'unavailable'; why: string }> {
  const rows = new Map<string, RowRead<ResponseRow>>()
  for (let at = 0; at < ids.length; at += 30) {
    const chunk = ids.slice(at, at + 30)
    const read = await queryDocs($, url, 'responses', { where: [['id', 'in', chunk]], limit: 100 })
    if (read.kind !== 'ok') return { kind: 'unavailable', why: read.kind === 'unavailable' ? read.why : read.kind }
    for (const doc of read.docs) {
      if (!chunk.includes(doc.id)) continue
      rows.set(doc.id, checkResponseRow(doc.data))
    }
  }
  return { kind: 'ok', rows }
}

/** How many of a session's rows one read returns at most; a read that reaches it may have left some out. */
export const SESSION_ROWS_LIMIT = 1000

/** The item rows of one routable session, as read, with how many could not be read. */
export async function readSessionRows(
  $: EngineInterface,
  url: string,
  routable: string,
): Promise<{ kind: 'ok'; rows: Array<{ row: ItemRow; version: number }>; skipped: number } | { kind: 'unavailable'; why: string }> {
  const read = await queryDocs($, url, 'items', { where: [['session_id', '==', routable]], limit: SESSION_ROWS_LIMIT })
  if (read.kind !== 'ok') return { kind: 'unavailable', why: read.kind === 'unavailable' ? read.why : read.kind }
  return rowsOf(read.docs)
}

/** The finished item rows, newest answer first, up to `limit` (1000 by default). */
export async function readFinishedRows(
  $: EngineInterface,
  url: string,
  limit = 1000,
): Promise<{ kind: 'ok'; rows: Array<{ row: ItemRow; version: number }>; skipped: number } | { kind: 'unavailable'; why: string }> {
  const read = await queryDocs($, url, 'items', {
    where: [['status', 'in', ['acknowledged', 'done', 'answered']]],
    order_by: { field: 'response_at', direction: 'desc' },
    limit,
  })
  if (read.kind !== 'ok') return { kind: 'unavailable', why: read.kind === 'unavailable' ? read.why : read.kind }
  return rowsOf(read.docs)
}

/** The open item rows of every session, up to 1000 (the viewer, #32). */
export async function readOpenRows(
  $: EngineInterface,
  url: string,
): Promise<{ kind: 'ok'; rows: Array<{ row: ItemRow; version: number }>; skipped: number } | { kind: 'unavailable'; why: string }> {
  const read = await queryDocs($, url, 'items', { where: [['status', '==', 'open']], limit: 1000 })
  if (read.kind !== 'ok') return { kind: 'unavailable', why: read.kind === 'unavailable' ? read.why : read.kind }
  return rowsOf(read.docs)
}

/**
 * The item rows with these ids, read in chunks of 30 (the `in` limit), and
 * the ids the store answered without: a successful read that lacks an id is
 * the store's own "no such document" for it. Rows that cannot be read are
 * neither found nor missing.
 */
export async function readRowsByIds(
  $: EngineInterface,
  url: string,
  ids: string[],
): Promise<
  | { kind: 'ok'; rows: Map<string, { row: ItemRow; version: number }>; missing: Set<string>; unreadable: Set<string> }
  | { kind: 'unavailable'; why: string }
> {
  const rows = new Map<string, { row: ItemRow; version: number }>()
  const seen = new Set<string>()
  const unreadable = new Set<string>()
  for (let at = 0; at < ids.length; at += 30) {
    const chunk = ids.slice(at, at + 30)
    const read = await queryDocs($, url, 'items', { where: [['id', 'in', chunk]], limit: 100 })
    if (read.kind !== 'ok') return { kind: 'unavailable', why: read.kind === 'unavailable' ? read.why : read.kind }
    for (const doc of read.docs) {
      if (!chunk.includes(doc.id)) continue
      seen.add(doc.id)
      const row = checkItemRow(doc.data)
      if ('ok' in row && row.ok.id === doc.id) rows.set(doc.id, { row: row.ok, version: doc.version })
      else unreadable.add(doc.id)
    }
  }
  const missing = new Set(ids.filter(id => !seen.has(id)))
  return { kind: 'ok', rows, missing, unreadable }
}

/** What writing an answer under rule 4 came to. */
export type ResponseWritten =
  /** This answer is now the response row. */
  | { kind: 'written'; version: number }
  /** An answer that counts was there already: nothing was written. */
  | { kind: 'counted' }
  | { kind: 'needs-person' }
  | { kind: 'unavailable'; why: string }

/**
 * Writes an answer to `responses/<id>` under #33's rule 4, as a mod does: read
 * it; when absent, create it (an unpinned set, which the server makes
 * create-only); when present but not an answer that counts (malformed, a newer
 * schema's, or the one the item refused), replace it pinned to the version
 * read; when an answer that counts is there, write nothing. A create that
 * loses a race ("already exists") or a pinned write that finds the row moved
 * reads again, up to three times.
 */
export async function writeResponse(
  $: EngineInterface,
  url: string,
  row: Record<string, unknown> & { id: string },
  refused: { answer_id: string } | undefined,
): Promise<ResponseWritten> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const read = await getDoc($, url, 'responses', row.id)
    if (read.kind === 'needs-person') return read
    if (read.kind === 'unavailable') return read
    if (read.kind === 'gone') return { kind: 'unavailable', why: 'the artifact is gone' }
    const doc = read.docs[0]
    if (doc !== undefined && countsAsAnswer(checkResponseRow(doc.data), { response_refused: refused })) {
      return { kind: 'counted' }
    }
    const written = await setDoc($, url, 'responses', row.id, { ...row, schema: ROW_SCHEMA }, doc?.version)
    if (written.kind === 'ok') return { kind: 'written', version: written.version }
    if (written.kind === 'needs-person' || written.kind === 'unavailable') return written
    if (written.kind === 'refused') return { kind: 'unavailable', why: 'the store refused the write' }
    // exists, stale or missing: someone else wrote it; read again.
  }
  return { kind: 'unavailable', why: 'the response row kept changing' }
}

function rowsOf(docs: Doc[]): { kind: 'ok'; rows: Array<{ row: ItemRow; version: number }>; skipped: number } {
  const rows: Array<{ row: ItemRow; version: number }> = []
  let skipped = 0
  for (const doc of docs) {
    const read = checkItemRow(doc.data)
    if ('ok' in read && read.ok.id === doc.id) rows.push({ row: read.ok, version: doc.version })
    else skipped += 1
  }
  return { kind: 'ok', rows, skipped }
}

/** One artifact the person owns, as the listing names it. */
export type Listed = { title: string; url: string }

const LISTED = /^- \((mine|shared)\) (.+) — (https:\/\/claude\.ai\/(?:code\/)?artifact\/[A-Za-z0-9-]+) — updated \S+\s*$/
const MORE = /\(More exist: pass `page_token` "([^"]+)"/

/**
 * Reads one page of `Artifact list`: the person's own artifacts, and the
 * token for the next page when more exist. Shared artifacts are left out:
 * humantray only uses an artifact the person owns. A page is read only when
 * every row is one of those two kinds and their number is the one the page
 * declares; anything else (a cut-off reply, a row of another shape) is
 * undefined, unreadable, and never "no match".
 */
export function parseListing(text: string): { listed: Listed[]; next?: string } | undefined {
  const lines = text.trim().split('\n')
  const head = lines[0] ?? ''
  if (/^No (?:published )?artifacts\b/i.test(head)) return lines.length === 1 ? { listed: [] } : undefined
  const declared = /^(\d+) published artifacts?\b/.exec(head)
  if (declared?.[1] === undefined) return undefined
  const listed: Listed[] = []
  let rows = 0
  let next: string | undefined
  for (const line of lines.slice(1)) {
    if (line.trim() === '') continue
    const more = MORE.exec(line)
    if (more?.[1] !== undefined) {
      next = more[1]
      continue
    }
    if (next !== undefined) return undefined // nothing may follow the next-page line
    const row = LISTED.exec(line)
    if (row?.[1] === undefined || row[2] === undefined || row[3] === undefined) return undefined
    rows += 1
    if (row[1] === 'mine') listed.push({ title: row[2], url: row[3] })
  }
  if (rows !== Number(declared[1])) return undefined
  return next === undefined ? { listed } : { listed, next }
}

/**
 * Every artifact of the person's whose title `keep` accepts, or why the
 * listing could not be read to its end. The MCP route lists only the
 * artifacts whose title or description holds "humantray", which every title
 * kept here does.
 */
async function listOwn(
  $: EngineInterface,
  keep: (title: string) => boolean,
): Promise<{ kind: 'ok'; listed: Listed[] } | { kind: 'unavailable'; why: string }> {
  const found: Listed[] = []
  let token: string | undefined
  for (let page = 0; page < 25; page++) {
    let read: { listed: Listed[]; next?: string }
    if (mcpPrefix !== undefined) {
      const listed = await mcpListPage($, mcpPrefix, 'humantray', token)
      if (listed.kind !== 'ok') return listed
      read = listed
    } else {
      const input: Record<string, unknown> & { tool: string } = { tool: 'Artifact', action: 'list', limit: 200, scope: 'mine' }
      if (token !== undefined) input.page_token = token
      const reply = await builtin($, input)
      if (reply === MISSING) return listOwn($, keep)
      if (reply.kind !== 'ok') return { kind: 'unavailable', why: reply.kind === 'unavailable' ? reply.why : reply.text }
      const parsed = parseListing(reply.text)
      if (parsed === undefined) return { kind: 'unavailable', why: 'an unrecognised listing' }
      read = parsed
    }
    for (const each of read.listed) if (keep(each.title)) found.push({ title: each.title, url: each.url })
    if (read.next === undefined) return { kind: 'ok', listed: found }
    token = read.next
  }
  return { kind: 'unavailable', why: 'the listing did not end within 25 pages' }
}

/** Every artifact of the person's whose title is this repository's, or why the listing could not be read to its end. */
export function listTitled($: EngineInterface, repo: string): Promise<{ kind: 'ok'; listed: Listed[] } | { kind: 'unavailable'; why: string }> {
  return listOwn($, title => isTitleFor(title, repo))
}

/**
 * Every artifact of the person's whose title begins `humantray: `, any
 * repository (the viewer, #32), or why the listing could not be read to its end.
 */
export function listHumantrays($: EngineInterface): Promise<{ kind: 'ok'; listed: Listed[] } | { kind: 'unavailable'; why: string }> {
  return listOwn($, title => /^humantray: \S/i.test(title.trim()))
}

/**
 * Reads `meta/page` for any repository (the viewer, #32): the record when it
 * is a humantray store, none when absent or not one, or unavailable.
 */
export async function readAnyMeta(
  $: EngineInterface,
  url: string,
): Promise<{ kind: 'ok'; meta: MetaPage | undefined } | { kind: 'unavailable'; why: string }> {
  const read = await getDoc($, url, 'meta', 'page')
  if (read.kind === 'gone') return { kind: 'ok', meta: undefined }
  if (read.kind !== 'ok') return { kind: 'unavailable', why: read.kind === 'unavailable' ? read.why : 'needs a person' }
  const data = read.docs[0]?.data
  const repo = data !== undefined && typeof data.repo === 'string' ? data.repo : ''
  return { kind: 'ok', meta: repo === '' ? undefined : checkMeta(data, repo) }
}

/**
 * Reads `meta/page`: the record, none (absent or not humantray's for this
 * repository), or unavailable. A read that found no artifact is none too, and
 * says `gone`, so `/humantray-page <link>` can refuse a link nobody can reach.
 */
export async function readMeta(
  $: EngineInterface,
  url: string,
  repo: string,
): Promise<{ kind: 'ok'; meta: MetaPage | undefined; version?: number; gone?: true } | { kind: 'unavailable'; why: string }> {
  const read = await getDoc($, url, 'meta', 'page')
  if (read.kind === 'gone') return { kind: 'ok', meta: undefined, gone: true }
  if (read.kind !== 'ok') return { kind: 'unavailable', why: read.kind === 'unavailable' ? read.why : 'needs a person' }
  const doc = read.docs[0]
  if (doc === undefined) return { kind: 'ok', meta: undefined }
  return { kind: 'ok', meta: checkMeta(doc.data, repo), version: doc.version }
}

/**
 * The most title matches whose `meta/page` is read. Every match is read, so
 * the earliest page always wins; more matches than this and the find is
 * unavailable, so nothing is chosen or created on a guess.
 */
export const MAX_CANDIDATES = 20

/** What finding the repository's artifact came to. */
export type Found = {
  kind: 'ok'
  /** The chosen page, its meta and the meta's version. */
  url?: string
  meta?: MetaPage
  metaVersion?: number
  /** Title matches with no `meta/page` at all: only the command may take one over. */
  unqualified: string[]
}

/**
 * Finds the repository's artifact by its title. Only an artifact whose
 * `meta/page` qualifies is chosen, and among several the earliest
 * `created_at`. A title match whose `meta/page` exists but is not this
 * repository's (another repository's, or a newer schema's) is never chosen
 * or taken over.
 */
export async function findArtifact($: EngineInterface, repo: string): Promise<Found | { kind: 'unavailable'; why: string }> {
  // A repository with no remote has no title to be found by.
  if (titleFor(repo) === undefined) return { kind: 'ok', unqualified: [] }
  const listed = await listTitled($, repo)
  if (listed.kind !== 'ok') return listed
  if (listed.listed.length > MAX_CANDIDATES) {
    return { kind: 'unavailable', why: `${listed.listed.length} artifacts carry this repository's title; link one with /humantray-page <link>` }
  }
  const qualified: Array<{ url: string; meta: MetaPage; version: number }> = []
  const unqualified: string[] = []
  for (const each of listed.listed) {
    const meta = await readMeta($, each.url, repo)
    if (meta.kind !== 'ok') return meta
    if (meta.meta !== undefined) qualified.push({ url: each.url, meta: meta.meta, version: meta.version ?? 0 })
    else if (meta.version === undefined) unqualified.push(each.url)
  }
  const chosen = pickArtifact(qualified)
  if (chosen === undefined) return { kind: 'ok', unqualified }
  const version = qualified.find(each => each.url === chosen.url)?.version
  return { kind: 'ok', url: chosen.url, meta: chosen.meta, metaVersion: version, unqualified }
}

/** The page's rules: the whole database is the owner's alone. */
export const PAGE_RULES = [{ path: '', read: 'owner', write: 'owner' }] as const

const PUBLISHED = /^Published .* at (https:\/\/claude\.ai\/(?:code\/)?artifact\/[A-Za-z0-9-]+) \(Version\b/m

/**
 * The Artifact tool's refusal of a publish over a version of the artifact this
 * session has not seen (#58), matched loosely: its kind (an error or a deny)
 * and its wording (a straight or a curly apostrophe) were not recorded.
 */
const UNVIEWED = /viewed the live version/i

/**
 * Publishes the page from `file`: a new private artifact titled `title` (the
 * built-in route takes the title from the file), or a new version of `url`.
 * Never pinned. Returns the artifact's URL.
 *
 * Over an existing artifact the tool publishes only once this session has
 * seen its live version, so the page is read first (#58). A failed read does
 * not stop the publish. A refusal because a version was not seen is
 * `unviewed`: a newer version may have been published since, so the caller
 * looks again before it publishes again; this never retries by itself.
 */
export async function publishPage(
  $: EngineInterface,
  file: string,
  url: string | undefined,
  title: string,
): Promise<
  { kind: 'ok'; url: string } | { kind: 'unviewed'; text: string } | { kind: 'refused'; text: string } | { kind: 'unavailable'; why: string }
> {
  if (mcpPrefix !== undefined) return mcpPublishPage($, mcpPrefix, file, url, title, PAGE_RULES)
  if (url !== undefined && (await builtin($, { tool: 'Artifact', action: 'read', url })) === MISSING) return publishPage($, file, url, title)
  const input: Record<string, unknown> & { tool: string } = {
    tool: 'Artifact',
    action: 'publish',
    file_path: file,
    description: "A repository's humantray: the asks its sessions raised, answered here when no tray is open.",
    capabilities: { db: { rules: PAGE_RULES }, user: {} },
  }
  if (url === undefined) input.icon = 'inbox'
  else input.url = url
  const reply = await builtin($, input)
  if (reply === MISSING) return publishPage($, file, url, title)
  if ((reply.kind === 'needs-person' || reply.kind === 'denied' || reply.kind === 'error') && UNVIEWED.test(reply.text)) {
    return { kind: 'unviewed', text: reply.text }
  }
  if (reply.kind === 'needs-person' || reply.kind === 'denied' || reply.kind === 'error') return { kind: 'refused', text: reply.text }
  if (reply.kind === 'unavailable') return reply
  const published = PUBLISHED.exec(reply.text)
  if (published?.[1] === undefined) return { kind: 'unavailable', why: 'an unrecognised publish reply' }
  return { kind: 'ok', url: published[1] }
}

/** Stops the watch a publish starts for this session. Best effort. */
export async function stopWatch($: EngineInterface, url: string): Promise<void> {
  if (mcpPrefix !== undefined) return mcpStopWatch($, mcpPrefix, url)
  if ((await builtin($, { tool: 'ArtifactComments', action: 'watch', url, on: false })) === MISSING) return stopWatch($, url)
}

/**
 * Checks that the rules keep the database the owner's: a write made as an
 * editor (`as_level: "admin"`) must be refused. A probe that was written is
 * deleted again.
 */
export async function checkRules($: EngineInterface, url: string): Promise<'owner-only' | 'open' | 'unknown'> {
  if (mcpPrefix !== undefined) {
    // The server's refusal is a bare not-found, so the stored rules are read too: owner-only needs both.
    const written = await mcpSetDoc($, mcpPrefix, url, 'meta', 'rules-probe', { probe: true }, undefined, 'admin')
    if (written.kind === 'ok') {
      await mcpDeleteDocs($, mcpPrefix, url, [{ collection: 'meta', id: 'rules-probe', version: written.version }])
      return 'open'
    }
    if (written.kind === 'exists') return 'open'
    if (written.kind !== 'refused') return 'unknown'
    const stored = await mcpRulesAre($, mcpPrefix, url, PAGE_RULES)
    return stored === 'same' ? 'owner-only' : stored === 'other' ? 'open' : 'unknown'
  }
  const reply = await builtin($, {
    tool: 'ArtifactData',
    action: 'set',
    url,
    collection: 'meta',
    doc_id: 'rules-probe',
    data: { probe: true },
    as_level: 'admin',
  })
  if (reply === MISSING) return checkRules($, url)
  const written = parseWrite(reply)
  if (written.kind === 'refused' || written.kind === 'missing') return 'owner-only'
  if (written.kind === 'ok') {
    await callTool($, { tool: 'ArtifactData', action: 'delete', url, collection: 'meta', doc_id: 'rules-probe', if_version: written.version })
    return 'open'
  }
  if (written.kind === 'exists') return 'open'
  return 'unknown'
}

/** The link to a repository's artifact, as this container keeps it. */
export type Link = { url: string; how: 'found' | 'created' | 'given'; at: number }

const linkKey = (repo: string) => `artifact:${repo.toLowerCase()}`

export async function loadLink($: EngineInterface, repo: string): Promise<Link | undefined> {
  try {
    const held = await $.store.get(linkKey(repo))
    if (isRecord(held) && typeof held.url === 'string' && typeof held.at === 'number') {
      const how = held.how === 'created' || held.how === 'given' ? held.how : 'found'
      return { url: held.url, how, at: held.at }
    }
  } catch {
    // An unreadable store is no link.
  }
  return undefined
}

export async function saveLink($: EngineInterface, repo: string, link: Link | undefined): Promise<void> {
  try {
    if (link === undefined) await $.store.delete(linkKey(repo))
    else await $.store.set(linkKey(repo), link)
  } catch {
    // The link is also kept in the process; a later start finds it by title.
  }
}
