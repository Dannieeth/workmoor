import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS project_knowledge_chunks (
      project_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      name TEXT NOT NULL,
      byte_offset INTEGER NOT NULL DEFAULT 0,
      byte_length INTEGER NOT NULL DEFAULT 0,
      content TEXT NOT NULL,
      cjk_bigrams TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, kind, entry_id, chunk_index)
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS project_knowledge_chunks_project_idx
      ON project_knowledge_chunks (project_id, kind, entry_id)
  `;

  const ftsCreated = yield* sql`
    CREATE VIRTUAL TABLE IF NOT EXISTS project_knowledge_fts USING fts5(
      name,
      content,
      cjk_bigrams,
      content = 'project_knowledge_chunks',
      content_rowid = 'rowid',
      tokenize = 'unicode61'
    )
  `.pipe(
    Effect.as(true),
    Effect.catchIf(
      (cause) =>
        Predicate.hasProperty(cause.reason.cause, "errcode") && cause.reason.cause.errcode === 1,
      (cause) =>
        Effect.logWarning(
          "Project knowledge FTS5 unavailable; search will fall back to SQL LIKE scan.",
          cause,
        ).pipe(Effect.as(false)),
    ),
  );

  if (!ftsCreated) return;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS project_knowledge_chunks_ai AFTER INSERT ON project_knowledge_chunks BEGIN
      INSERT INTO project_knowledge_fts(rowid, name, content, cjk_bigrams)
      VALUES (new.rowid, new.name, new.content, new.cjk_bigrams);
    END
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS project_knowledge_chunks_ad AFTER DELETE ON project_knowledge_chunks BEGIN
      INSERT INTO project_knowledge_fts(project_knowledge_fts, rowid, name, content, cjk_bigrams)
      VALUES ('delete', old.rowid, old.name, old.content, old.cjk_bigrams);
    END
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS project_knowledge_chunks_au AFTER UPDATE ON project_knowledge_chunks BEGIN
      INSERT INTO project_knowledge_fts(project_knowledge_fts, rowid, name, content, cjk_bigrams)
      VALUES ('delete', old.rowid, old.name, old.content, old.cjk_bigrams);
      INSERT INTO project_knowledge_fts(rowid, name, content, cjk_bigrams)
      VALUES (new.rowid, new.name, new.content, new.cjk_bigrams);
    END
  `;
});
