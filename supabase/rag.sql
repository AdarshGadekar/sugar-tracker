-- RAG for "Ask the vendor": knowledge chunks (pgvector + full-text), retrieval functions,
-- per-user daily quota, and a trace log for monitoring.
--
-- Everything here is reachable ONLY by the Edge Functions (service_role).
-- Browsers can't read the tables or call the functions directly.

create extension if not exists vector with schema extensions;

-- ---------------------------------------------------------------- knowledge chunks
create table if not exists public.kb_chunks (
  id         text primary key,                        -- "doc:section-slug", stable across re-ingests
  doc        text not null,
  title      text not null,
  heading    text not null,
  content    text not null,
  hash       text not null,                           -- content hash: re-embed only when it changes
  embedding  extensions.vector(384) not null,         -- gte-small, normalised
  fts        tsvector generated always as (to_tsvector('english', title || ' ' || heading || ' ' || content)) stored,
  updated_at timestamptz not null default now()
);
create index if not exists kb_chunks_embedding_idx on public.kb_chunks
  using hnsw (embedding extensions.vector_cosine_ops);
create index if not exists kb_chunks_fts_idx on public.kb_chunks using gin (fts);
create index if not exists kb_chunks_doc_idx on public.kb_chunks (doc);

alter table public.kb_chunks enable row level security;          -- no policies: service_role only
revoke all on public.kb_chunks from anon, authenticated;

-- Vector search: cosine similarity = 1 - cosine distance (<=>).
create or replace function public.match_chunks_vector(query_embedding extensions.vector(384), match_count int default 5)
returns table (id text, doc text, title text, heading text, content text, similarity double precision)
language sql stable
set search_path = public, extensions
as $$
  select c.id, c.doc, c.title, c.heading, c.content, 1 - (c.embedding <=> query_embedding) as similarity
  from public.kb_chunks c
  order by c.embedding <=> query_embedding
  limit least(greatest(match_count, 1), 50);
$$;

-- Keyword search: OR of the question's stemmed words, ranked by ts_rank_cd.
-- (websearch_to_tsquery would AND every word, which is too strict for natural questions.)
create or replace function public.match_chunks_keyword(query_text text, match_count int default 5)
returns table (id text, doc text, title text, heading text, content text, rank real)
language sql stable
set search_path = public, extensions
as $$
  with q as (
    select to_tsquery('simple', string_agg(quote_literal(t.lexeme), ' | ')) as tsq
    from unnest(to_tsvector('english', coalesce(query_text, ''))) as t
  )
  select c.id, c.doc, c.title, c.heading, c.content, ts_rank_cd(c.fts, q.tsq) as rank
  from public.kb_chunks c, q
  where q.tsq is not null and c.fts @@ q.tsq
  order by rank desc, c.id
  limit least(greatest(match_count, 1), 50);
$$;

-- ---------------------------------------------------------------- per-user daily quota
create table if not exists public.rag_usage (
  user_id uuid not null references auth.users(id) on delete cascade,
  day     date not null,
  n       int  not null default 0,
  primary key (user_id, day)
);
alter table public.rag_usage enable row level security;
revoke all on public.rag_usage from anon, authenticated;

-- Atomically count one question; true while the user is within the limit.
create or replace function public.rag_take_quota(p_user uuid, p_limit int)
returns boolean
language plpgsql
set search_path = public
as $$
declare v int;
begin
  insert into public.rag_usage as u (user_id, day, n) values (p_user, (now() at time zone 'utc')::date, 1)
  on conflict (user_id, day) do update set n = u.n + 1
  returning n into v;
  return v <= p_limit;
end;
$$;

-- ---------------------------------------------------------------- traces (monitoring)
create table if not exists public.rag_traces (
  id          bigint generated always as identity primary key,
  created_at  timestamptz not null default now(),
  user_id     uuid references auth.users(id) on delete set null,
  is_eval     boolean not null default false,
  pipeline    text not null,
  question    text not null,
  queries     jsonb not null default '[]',          -- after rewrite / multi-query
  chunk_ids   text[] not null default '{}',         -- final context, in rank order
  best_sim    double precision,
  answered    boolean not null,
  answer      text,
  cited_ids   text[] not null default '{}',
  model       text,
  timings_ms  jsonb not null default '{}',
  error       text,
  feedback    smallint                              -- reserved for 👍 (1) / 👎 (-1)
);
create index if not exists rag_traces_created_idx on public.rag_traces (created_at desc);
alter table public.rag_traces enable row level security;
revoke all on public.rag_traces from anon, authenticated;

-- Functions are callable by service_role only.
revoke execute on function public.match_chunks_vector(extensions.vector, int) from public, anon, authenticated;
revoke execute on function public.match_chunks_keyword(text, int)             from public, anon, authenticated;
revoke execute on function public.rag_take_quota(uuid, int)                   from public, anon, authenticated;
grant  execute on function public.match_chunks_vector(extensions.vector, int) to service_role;
grant  execute on function public.match_chunks_keyword(text, int)             to service_role;
grant  execute on function public.rag_take_quota(uuid, int)                   to service_role;

-- ================================================================ RUNTIME MONITORING
-- Columns filled while the app is live (no reference answers needed):
--   checks   groundedness (citation coverage), answer relevance, inline guardrail result, inline faithfulness
--   sampled  queued for the background judge (rag-monitor), which writes `judged` + `judged_at`
--   feedback / feedback_reason   👍 (1) / 👎 (-1) from the player, via rag_feedback()
alter table public.rag_traces add column if not exists refused_by      text;
alter table public.rag_traces add column if not exists draft           text;     -- the model's answer, even if the guardrail blocked it
alter table public.rag_traces add column if not exists checks          jsonb not null default '{}';
alter table public.rag_traces add column if not exists tokens          jsonb;
alter table public.rag_traces add column if not exists sampled         boolean not null default false;
alter table public.rag_traces add column if not exists judged          jsonb;
alter table public.rag_traces add column if not exists judged_at       timestamptz;
alter table public.rag_traces add column if not exists feedback_reason text;
create index if not exists rag_traces_pending_idx on public.rag_traces (created_at)
  where judged_at is null and draft is not null and (sampled or feedback = -1);

-- A player can rate only their own answers.
create or replace function public.rag_feedback(p_trace bigint, p_value smallint, p_reason text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_value not in (1, -1) then raise exception 'value must be 1 or -1'; end if;
  update public.rag_traces
     set feedback = p_value, feedback_reason = left(p_reason, 80)
   where id = p_trace and user_id = auth.uid();
  if not found then raise exception 'trace not found'; end if;
end;
$$;
revoke execute on function public.rag_feedback(bigint, smallint, text) from public, anon;
grant  execute on function public.rag_feedback(bigint, smallint, text) to authenticated;

-- Daily runtime dashboard (service role / SQL editor only):  select * from rag_daily order by day desc;
create or replace view public.rag_daily with (security_invoker = true) as
select date_trunc('day', created_at)::date                                        as day,
       pipeline, model,
       count(*)                                                                    as questions,
       round(avg(answered::int)::numeric, 3)                                       as answer_rate,
       round(avg((checks->'groundedness'->>'coverage')::float)::numeric, 3)        as groundedness,
       round(avg((checks->>'relevance')::float)::numeric, 3)                       as relevance,
       round(avg(coalesce((judged->'faithfulness'->>'score')::float,
                          (checks->'faithfulness'->>'score')::float))::numeric, 3) as faithfulness,
       round(avg((judged->>'contextPrecision')::float)::numeric, 3)                as context_precision,
       count(*) filter (where refused_by = 'guardrail')                            as guardrail_blocks,
       count(*) filter (where feedback = 1)                                        as thumbs_up,
       count(*) filter (where feedback = -1)                                       as thumbs_down,
       percentile_cont(0.95) within group (order by (timings_ms->>'total')::float) as p95_ms
from public.rag_traces
where not is_eval
group by 1, 2, 3;
revoke all on public.rag_daily from anon, authenticated;

-- Background judge, hourly. Run ONCE after deploying the rag-monitor function (needs the pg_cron and pg_net
-- extensions). Keep the secret in Supabase Vault rather than pasting it here if you prefer.
-- select cron.schedule('rag-monitor-hourly', '0 * * * *', $$
--   select net.http_post(
--     url     := 'https://<project-ref>.supabase.co/functions/v1/rag-monitor',
--     headers := jsonb_build_object('content-type', 'application/json', 'x-eval-secret', '<RAG_EVAL_SECRET>'),
--     body    := '{}'::jsonb)
-- $$);
