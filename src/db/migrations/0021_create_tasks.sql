-- Tasks (devhq v2, Phase 1): a unit of work under a ticket, in devhq.db.
-- A Chrome annotation is a task, and so is a step of an agent's own plan
-- (docs/VISION.md §2), so these two tables replace chrome-threads.db's
-- threads and thread_messages. `devhq db import-chrome-threads` copies those
-- in, keeping every id, column and timestamp (core/tasks.ts).
--
-- tasks:
--   ticket_slug     The ticket it is under, by slug, as chrome-threads.db
--                   kept it. No foreign key: a thread imported from there
--                   may name a ticket since removed, and keeps its slug.
--   source          human (his pin, or a task he made) or agent (a step the
--                   workspace's agent logged).
--   kind            task for a plain task; element, region and note are a
--                   Chrome annotation's kinds.
--   status          todo, doing, review (an agent finished his pin and he
--                   hasn't checked it), done. Chrome's open, acknowledged,
--                   done and resolved, one for one.
--   blocked_reason  Why it is blocked; NULL when it isn't.
--   position        Its place among its ticket's tasks.
--   page_url … anchor_json  Where a pin sits on its page; NULL for a task
--                   with no page.
--   delivery_state, queued_prompt, queued_brief_paths
--                   A pin saved while its session waited on a prompt, and
--                   what it waits to send (#48).
--   *_at            Epoch ms.
--
-- task_messages: its conversation, oldest first; attachments_json lists the
-- screenshots saved with a message.
--
-- Tables only, no rows: rehearsing it counts every other table the same.
-- Additive only, so v1 can still open a migrated file.

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  ticket_slug TEXT,
  title TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'human' CHECK (source IN ('human', 'agent')),
  kind TEXT NOT NULL DEFAULT 'task' CHECK (kind IN ('task', 'element', 'region', 'note')),
  status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'doing', 'review', 'done')),
  blocked_reason TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  session_id TEXT,
  page_url TEXT,
  page_key TEXT,
  page_title TEXT NOT NULL DEFAULT '',
  selector TEXT,
  target_text TEXT,
  anchor_json TEXT,
  delivery_state TEXT NOT NULL DEFAULT 'sent' CHECK (delivery_state IN ('sent', 'queued')),
  queued_prompt TEXT,
  queued_brief_paths TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  resolved_at INTEGER
);

CREATE INDEX idx_tasks_ticket_status ON tasks(ticket_slug, status, position, created_at);
CREATE INDEX idx_tasks_page_key_status ON tasks(page_key, status);
CREATE INDEX idx_tasks_updated_at ON tasks(updated_at DESC);

CREATE TABLE task_messages (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  author TEXT NOT NULL CHECK (author IN ('user', 'agent')),
  body TEXT NOT NULL,
  author_label TEXT,
  created_at INTEGER NOT NULL,
  attachments_json TEXT
);

CREATE INDEX idx_task_messages_task_id ON task_messages(task_id, created_at ASC);
