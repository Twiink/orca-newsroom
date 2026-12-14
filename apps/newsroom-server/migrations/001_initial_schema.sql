-- Orca Newsroom（知讯）Server 端运行账本初始迁移
-- 与 Miniflux（默认 public schema）隔离，统一存放在 newsroom schema 下。

create schema if not exists newsroom;

create table if not exists newsroom.schema_migrations (
  version text primary key,
  applied_at timestamptz not null default now()
);

-- 1. 单活主力机租约（全局仅允许一条 primary 记录）
create table if not exists newsroom.client_leases (
  lease_key text primary key check (lease_key = 'primary'),
  client_id text not null,
  hostname text not null,
  os text not null,
  claimed_at timestamptz not null default now(),
  last_heartbeat_at timestamptz not null default now()
);

-- 2. 信源同步状态与故障记录
create table if not exists newsroom.source_states (
  source_id text primary key,
  adapter text not null,
  kind text not null check (kind in ('rss', 'brief', 'ranking', 'builder_feed', 'official_api')),
  name text not null,
  region text,
  language text,
  enabled boolean not null default true,
  cursor text,
  last_success_at timestamptz,
  last_error text,
  consecutive_failures integer not null default 0 check (consecutive_failures >= 0),
  updated_at timestamptz not null default now()
);

create index if not exists idx_source_states_adapter on newsroom.source_states (adapter);

-- 3. 候选文章与修订追踪（仅保留编排、去重与证据核验所需字段）
create table if not exists newsroom.articles (
  id bigint generated always as identity primary key,
  external_id text not null,
  source_id text not null,
  source_adapter text not null,
  title text not null,
  canonical_url text not null,
  author text,
  published_at timestamptz,
  ingested_at timestamptz not null default now(),
  content_hash text not null,
  readability text not null check (
    readability in ('full_text', 'summary_only', 'title_only', 'cached_only', 'access_restricted')
  ),
  summary text,
  content text,
  revision integer not null default 1 check (revision >= 1),
  topics text[] not null default '{}',
  entities text[] not null default '{}',
  updated_at timestamptz not null default now(),
  unique (source_adapter, external_id)
);

create index if not exists idx_articles_ingested_at on newsroom.articles (ingested_at desc);
create index if not exists idx_articles_source_id on newsroom.articles (source_id, ingested_at desc);
create index if not exists idx_articles_canonical_url on newsroom.articles (canonical_url);

-- 4. 期次清单与出刊/归档/投递账本
create table if not exists newsroom.editions (
  edition_id text primary key check (edition_id ~ '^\d{4}-\d{2}-\d{2}-(AM|PM)$'),
  edition_date date not null,
  edition text not null check (edition in ('morning', 'evening')),
  timezone text not null default 'Asia/Shanghai',
  window_start timestamptz not null,
  window_end timestamptz not null,
  manifest_json jsonb not null,
  draft_revision integer not null default 0 check (draft_revision >= 0),
  draft_sha256 text,
  preference_revision text,
  archive_status text not null default 'pending' check (archive_status in ('pending', 'archived', 'failed')),
  delivery_status text not null default 'pending' check (
    delivery_status in ('pending', 'delivered', 'partial', 'failed', 'unknown')
  ),
  delivery_mode text not null default 'full' check (delivery_mode in ('full', 'summary', 'preview')),
  finalized_at timestamptz,
  published_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_editions_date on newsroom.editions (edition_date desc, edition);
create index if not exists idx_editions_pending_delivery
  on newsroom.editions (edition_date desc)
  where delivery_status in ('pending', 'partial', 'failed');

-- 5. 早晚全量榜单快照
create table if not exists newsroom.ranking_snapshots (
  id bigint generated always as identity primary key,
  snapshot_id text not null,
  edition_id text not null,
  board_id text not null,
  board_name text not null,
  platform text not null,
  board_kind text not null,
  period text not null,
  adapter text not null,
  captured_at timestamptz not null,
  upstream_updated_at timestamptz,
  is_cached boolean,
  upstream_limit integer,
  status text not null check (status in ('ok', 'failed')),
  error_reason text,
  last_success_at timestamptz,
  items_json jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  unique (edition_id, board_id)
);

create index if not exists idx_ranking_snapshots_board on newsroom.ranking_snapshots (board_id, captured_at desc);
create index if not exists idx_ranking_snapshots_edition on newsroom.ranking_snapshots (edition_id);

-- 6. 原始简报原件与修订（iDaily / AIHOT 日报等）
create table if not exists newsroom.briefs (
  id bigint generated always as identity primary key,
  source text not null,
  channel text not null,
  issue_id text not null,
  revision integer not null default 1 check (revision >= 1),
  title text not null,
  published_at timestamptz,
  received_at timestamptz not null default now(),
  content_hash text not null,
  raw_markdown text not null,
  tags text[] not null default '{}',
  synced_at timestamptz,
  unique (source, channel, issue_id, revision)
);

create index if not exists idx_briefs_received_at on newsroom.briefs (received_at desc);
create index if not exists idx_briefs_unsynced on newsroom.briefs (received_at asc) where synced_at is null;

-- 7. 高优先级快讯候选与已推事实去重账本
create table if not exists newsroom.breaking_candidates (
  id bigint generated always as identity primary key,
  candidate_key text not null unique,
  source_id text not null,
  title text not null,
  canonical_url text not null,
  fact_hash text not null,
  detected_at timestamptz not null default now(),
  status text not null default 'pending' check (status in ('pending', 'dispatched', 'dismissed', 'superseded')),
  event_id text,
  payload_json jsonb not null default '{}'::jsonb
);

create index if not exists idx_breaking_candidates_pending
  on newsroom.breaking_candidates (detected_at asc)
  where status = 'pending';

create table if not exists newsroom.breaking_deliveries (
  id bigint generated always as identity primary key,
  event_id text not null,
  fact_hash text not null,
  channel text not null,
  delivered_at timestamptz not null default now(),
  summary text not null,
  evidence_urls text[] not null default '{}',
  unique (event_id, fact_hash, channel)
);

-- 8. 偏好与关注主题版本记录（仅存规则版本与摘要，不存私人批注正文）
create table if not exists newsroom.preference_revisions (
  id bigint generated always as identity primary key,
  revision_tag text not null unique,
  source_kind text not null check (source_kind in ('topics', 'preferences', 'combined')),
  summary text not null,
  effective_at timestamptz not null default now(),
  updated_by text not null
);

-- 9. 信源采集游标。Miniflux 以整个账号的条目 ID 翻页，订阅增删不影响进度。
create table if not exists newsroom.article_cursors (
  adapter text primary key,
  last_cursor text not null
);
