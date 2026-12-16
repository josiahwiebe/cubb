import type { D1Database, R2Bucket } from "@cloudflare/workers-types"
import { Effect, Layer, Schema as S } from "effect"
import { Asset, Problem, Receipt } from "../core/contracts"
import { problem } from "../core/files"
import { Registry, Blobs, versionConflict, type Site, type Operation } from "../core/store"

export type Storage = { DB: D1Database; FILES: R2Bucket }
type Row = Omit<Site, "archived"> & { archived: number }
const siteFromRow = ({ archived, ...row }: Row): Site => ({ ...row, archived: archived === 1 })
const columns = "id, actor, title, version, revision, visibility, archived"
const unavailable = problem(
  "unavailable",
  "Storage unavailable. Retry writes with the same request ID and input.",
)
function store<A>(run: () => Promise<A>) {
  return Effect.tryPromise({ try: run, catch: (e) => (S.is(Problem)(e) ? e : unavailable) })
}
const decodeManifest = S.decodeUnknownSync(S.Array(Asset))
const decodeReceipt = S.decodeUnknownSync(Receipt)
export function storage({ DB, FILES }: Storage) {
  const query = (sql: string, ...args: unknown[]) => DB.prepare(sql).bind(...args)
  async function replay({ actor, requestId, digest }: Operation) {
    const row = await query(
      "SELECT digest,receipt FROM operations WHERE actor=? AND request=?",
      actor,
      requestId,
    ).first<{ digest: string; receipt: string }>()
    if (!row) return null
    if (row.digest !== digest) throw problem("conflict", "Request ID already used for different input.")
    return decodeReceipt(JSON.parse(row.receipt))
  }
  return Layer.merge(
    Layer.succeed(Registry)({
      replay: (op) => store(() => replay(op)),
      current: (actor, id) =>
        store(async () => {
          const row = await query(
            "SELECT " + columns + " FROM sites WHERE actor=? AND id=?",
            actor,
            id,
          ).first<Row>()
          return row ? siteFromRow(row) : null
        }),
      list: (actor, q, offset) =>
        store(async () => {
          const rows = await query(
            "SELECT " +
              columns +
              " FROM sites WHERE actor=? AND (instr(lower(title),lower(?)) OR instr(id,lower(?))) ORDER BY updated DESC,id LIMIT 21 OFFSET ?",
            actor,
            q,
            q,
            offset,
          ).all<Row>()
          return rows.results.map(siteFromRow)
        }),
      history: (site, revision, offset) =>
        store(
          async () =>
            (
              await query(
                `SELECT revision,created FROM revisions WHERE site=? AND rowid <=
                  (SELECT rowid FROM revisions WHERE site=? AND revision=?)
                  ORDER BY rowid DESC LIMIT 21 OFFSET ?`,
                site,
                site,
                revision,
                offset,
              ).all<{ revision: string; created: number }>()
            ).results,
        ),
      manifest: (id, revision) =>
        store(async () => {
          const raw = await query(
            "SELECT manifest FROM revisions WHERE site=? AND revision=?",
            id,
            revision,
          ).first<string>("manifest")
          return raw ? decodeManifest(JSON.parse(raw)) : null
        }),
      commit: (op) =>
        store(async () => {
          const { site: s, manifest, prefix = null } = op
          const now = Date.now()
          const statements = [
            s.version === 1
              ? query(
                  "INSERT INTO sites (" + columns + ", updated) VALUES (?,?,?,?,?,?,?,?)",
                  s.id,
                  s.actor,
                  s.title,
                  s.version,
                  s.revision,
                  s.visibility,
                  Number(s.archived),
                  now,
                )
              : query(
                  "UPDATE sites SET version=?,revision=?,visibility=?,archived=?,updated=? WHERE id=? AND actor=? AND version=?",
                  s.version,
                  s.revision,
                  s.visibility,
                  Number(s.archived),
                  now,
                  s.id,
                  s.actor,
                  s.version - 1,
                ),
          ]
          // A failed version guard or expired upload must fail the batch, even for metadata-only edits.
          statements.push(
            query(
              `INSERT INTO operations (actor,request,digest,site,version,action,receipt,created)
          VALUES (?,?,?,CASE WHEN changes()=1 AND (? IS NULL OR EXISTS(
            SELECT 1 FROM uploads WHERE prefix=? AND started>0)) THEN ? ELSE NULL END,?,?,?,?)`,
              s.actor,
              op.requestId,
              op.digest,
              prefix,
              prefix,
              s.id,
              s.version,
              op.action,
              JSON.stringify(op.receipt),
              now,
            ),
          )
          if (manifest)
            statements.push(
              query(
                "INSERT INTO revisions VALUES (?,?,?,?)",
                s.id,
                s.revision,
                JSON.stringify(manifest),
                now,
              ),
            )
          if (prefix) statements.push(query("DELETE FROM uploads WHERE prefix=?", prefix))
          try {
            await DB.batch(statements)
            return op.receipt
          } catch {
            const prior = await replay(op)
            if (prior) return prior
            const current = await query(
              "SELECT " + columns + " FROM sites WHERE id=? AND actor=?",
              s.id,
              s.actor,
            ).first<Row>()
            if (current && current.version >= s.version) throw versionConflict(siteFromRow(current))
            throw unavailable
          }
        }),
    }),
    Layer.succeed(Blobs)({
      stage: (prefix, items) =>
        store(async () => {
          await query("INSERT INTO uploads(prefix) VALUES (?)", prefix).run()
          for (let i = 0; i < items.length; i += 4)
            await Promise.all(
              items.slice(i, i + 4).map(async ({ hash, bytes }) => {
                if (!(await FILES.put(prefix + hash, bytes, { sha256: hash }))) throw unavailable
              }),
            )
        }),
      text: (key) =>
        store(async () => {
          const blob = await FILES.get(key)
          if (!blob) throw unavailable
          return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
            await blob.arrayBuffer(),
          )
        }),
    }),
  )
}

export async function sweep({ DB, FILES }: Storage) {
  const abandoned = await DB.prepare(`UPDATE uploads SET started=-1 WHERE prefix IN
    (SELECT prefix FROM uploads WHERE started<unixepoch()-86400 ORDER BY started LIMIT 10)
    RETURNING prefix`).all<{ prefix: string }>()
  for (const { prefix } of abandoned.results) {
    const list = await FILES.list({ prefix })
    if (list.objects.length) await FILES.delete(list.objects.map((o) => o.key))
    if (!list.truncated)
      await DB.prepare("DELETE FROM uploads WHERE prefix=? AND started=-1").bind(prefix).run()
  }
}

export async function resolveSite({ DB }: Storage, id: string, path: string) {
  const row =
    await DB.prepare(`SELECT s.visibility, CASE WHEN s.visibility='private' AND lower(?1) LIKE '%.html'
    THEN r.manifest END AS dependencies, (SELECT value FROM json_each(r.manifest)
    WHERE json_extract(value,'$.path') IN (?1,?2)
    ORDER BY json_extract(value,'$.path')=?1 DESC LIMIT 1) AS asset
    FROM sites s JOIN revisions r ON r.site=s.id AND r.revision=s.revision
    WHERE s.id=?3 AND s.archived=0`)
      .bind(path, path + "/index.html", id)
      .first<{ visibility: string; asset: string | null; dependencies: string | null }>()
  return (
    row && {
      visibility: row.visibility,
      dependencies: row.dependencies ? decodeManifest(JSON.parse(row.dependencies)) : [],
      asset: row.asset ? S.decodeUnknownSync(Asset)(JSON.parse(row.asset)) : null,
    }
  )
}
