export const CANVASES_SQL = `
CREATE TABLE IF NOT EXISTS canvases (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  html TEXT NOT NULL DEFAULT '',
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'public')),
  public_token TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_canvases_agent_updated ON canvases(agent_id, updated_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_canvases_user_updated ON canvases(user_id, updated_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_canvases_public_token ON canvases(public_token);

CREATE TABLE IF NOT EXISTS canvas_annotations (
  id TEXT PRIMARY KEY,
  canvas_id TEXT NOT NULL REFERENCES canvases(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  x_pct REAL NOT NULL,
  y_pct REAL NOT NULL,
  selector TEXT NOT NULL DEFAULT '',
  comment TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_canvas_annotations_canvas ON canvas_annotations(canvas_id, created_at_ms ASC);`;

export const PINS_AND_DOCS_SQL = `
CREATE TABLE IF NOT EXISTS library_pins (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('file', 'doc', 'canvas', 'message', 'link')),
  target_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  subtitle TEXT NOT NULL DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  pinned_at_ms INTEGER NOT NULL,
  UNIQUE(agent_id, target_kind, target_id)
);
CREATE INDEX IF NOT EXISTS idx_library_pins_agent ON library_pins(agent_id, pinned_at_ms);

CREATE TABLE IF NOT EXISTS library_docs (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  format TEXT NOT NULL DEFAULT 'markdown',
  version INTEGER NOT NULL DEFAULT 1,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_library_docs_agent ON library_docs(agent_id, updated_at_ms);`;

export const LINKS_PAGES_AND_TEMPLATES_SQL = `
CREATE TABLE IF NOT EXISTS library_links (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  url TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  hostname TEXT NOT NULL DEFAULT '',
  site_name TEXT NOT NULL DEFAULT '',
  favicon_data_url TEXT,
  image_data_url TEXT,
  source_entry_id TEXT,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_library_links_agent ON library_links(agent_id, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS library_pages (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  is_public INTEGER NOT NULL DEFAULT 0,
  public_token TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_library_pages_agent ON library_pages(agent_id, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS bot_templates (
  id TEXT PRIMARY KEY,
  share_id TEXT UNIQUE,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL,
  is_public INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bot_templates_user ON bot_templates(user_id, updated_at_ms DESC);`;
