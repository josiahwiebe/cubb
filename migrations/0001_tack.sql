CREATE TABLE sites (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  title TEXT NOT NULL,
  version INTEGER NOT NULL,
  revision TEXT NOT NULL,
  visibility TEXT NOT NULL CHECK (visibility IN ('public','private')),
  archived INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL
);
CREATE INDEX sites_owner ON sites(actor, updated DESC, id);

CREATE TABLE revisions (
  site TEXT NOT NULL REFERENCES sites(id),
  revision TEXT NOT NULL,
  manifest TEXT NOT NULL CHECK (json_valid(manifest)),
  created INTEGER NOT NULL,
  PRIMARY KEY (site, revision)
);

-- A single writer can claim a site's next version. A conflict aborts the whole batch.
CREATE TABLE operations (
  actor TEXT NOT NULL,
  request TEXT NOT NULL,
  digest TEXT NOT NULL,
  site TEXT NOT NULL REFERENCES sites(id),
  version INTEGER NOT NULL,
  action TEXT NOT NULL,
  receipt TEXT NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY (actor, request),
  UNIQUE (site, version)
);

-- Each attempt uses a fresh object prefix. Only committed prefixes survive cleanup.
CREATE TABLE uploads (
  prefix TEXT PRIMARY KEY,
  started INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX uploads_by_age ON uploads(started);
