-- 旧期次保持 NULL，继续按旧清单回查。索引只保存选稿所需的标题、来源和时间。
alter table newsroom.source_states add column if not exists category text;
alter table newsroom.editions add column if not exists editorial_index jsonb;
create index if not exists idx_articles_revision_time on newsroom.articles (updated_at) where revision > 1;
