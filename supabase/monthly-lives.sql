-- Lives per calendar month: every player gets 3 hearts each month, fresh on the 1st.
-- A 4th sugar day in a month locks the tracker for the rest of THAT month only:
-- days in other months can still be marked. Forgiven (gift) sugar days still cost nothing.
-- Replaces mark_day() and leaderboard() from diwali.sql / dm.sql. Safe to re-run.

create or replace function public.mark_day(p_day date, p_had_sugar boolean, p_tz text default 'UTC')
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid   uuid := auth.uid();
  v_count int;
  v_tz    text := 'UTC';
  v_today date;
  v_month date;
  v_mname text;
  v_name  text;
  v_run   int;
  v_left  int;
  max_sugar constant int := 3;
begin
  if v_uid is null then
    raise exception 'Not signed in' using errcode = '28000';
  end if;
  if p_day is null or p_had_sugar is null then
    raise exception 'Day and choice are required' using errcode = '22004';
  end if;

  if p_tz is not null and exists (select 1 from pg_timezone_names where name = p_tz) then
    v_tz := p_tz;
  end if;
  v_today := (now() at time zone v_tz)::date;
  v_month := date_trunc('month', p_day)::date;
  v_mname := trim(to_char(p_day, 'Month'));

  perform pg_advisory_xact_lock(hashtext(v_uid::text));

  -- Only sugar days in the month of the day being marked count.
  select count(*) into v_count
  from day_marks
  where user_id = v_uid and had_sugar and not forgiven
    and day >= v_month and day < (v_month + interval '1 month')::date;

  if v_count > max_sugar then
    raise exception '% is locked: you used all % chances that month. Fresh hearts on the 1st.', v_mname, max_sugar
      using errcode = 'P0001';
  end if;
  if p_day >= v_today then
    raise exception 'You can only mark a day once it''s over.' using errcode = 'P0001';
  end if;
  if exists (select 1 from day_marks where user_id = v_uid and day = p_day) then
    raise exception 'That day is already marked.' using errcode = 'P0001';
  end if;

  insert into day_marks (user_id, day, had_sugar) values (v_uid, p_day, p_had_sugar);
  if p_had_sugar then
    v_count := v_count + 1;
  end if;

  -- ----- milestone post (never blocks the mark itself) -----
  begin
    select coalesce(nullif(btrim(raw_user_meta_data->>'name'), ''), 'Player')
      into v_name from auth.users where id = v_uid;

    if p_had_sugar then
      v_left := greatest(0, max_sugar - v_count);
      insert into messages (user_id, name, body, kind) values (v_uid, v_name,
        case
          when v_count > max_sugar then '☠️ ' || v_name || ' is out of lives for ' || v_mname || ' — locked till the 1st. Thanks for playing honestly!'
          when v_left = 0 then '⚠️ ' || v_name || ' just used their last life for ' || v_mname || '. Cheer them on — no more sugar!'
          else '💔 ' || v_name || ' lost a life (' || v_left || ' left for ' || v_mname || '). Send some support!'
        end, 'system');
    elsif p_day = v_today - 1 then
      with recursive run(d) as (
        select p_day
        union all
        select run.d - 1 from run
        where exists (select 1 from day_marks m
                      where m.user_id = v_uid and m.day = run.d - 1 and not m.had_sugar)
      )
      select count(*) into v_run from run;
      if v_run in (3, 7, 14, 21, 30, 50, 100) then
        insert into messages (user_id, name, body, kind)
        values (v_uid, v_name, '🔥 ' || v_name || ' hit a ' || v_run || '-day no-sugar streak!', 'system');
      end if;
    end if;
  exception when others then
    null;
  end;

  return json_build_object('sugar_count', v_count, 'max_sugar', max_sugar, 'locked', v_count > max_sugar);
end;
$$;

-- Leaderboard: sugar_days and locked are for the CURRENT month (UTC, like the streak);
-- clean_days and the streak are all-time, as before.
create or replace function public.leaderboard()
returns table (name text, sugar_days int, clean_days int, streak int, locked boolean, is_me boolean, user_id uuid)
language sql
stable
security definer
set search_path = public
as $$
  with u as (
    select id, coalesce(nullif(trim(raw_user_meta_data->>'name'), ''), 'Player') as name
    from auth.users where email_confirmed_at is not null
  ),
  m as (
    select date_trunc('month', (now() at time zone 'UTC')::date)::date as start
  ),
  agg as (
    select user_id,
           count(*) filter (where had_sugar and not forgiven and day >= (select start from m)) as sugar_days,
           count(*) filter (where not had_sugar)                                               as clean_days,
           max(day)                                                                            as last_day
    from day_marks group by user_id
  ),
  islands as (
    select user_id, max(day) as end_day, count(*) as len
    from (
      select user_id, day, day - (row_number() over (partition by user_id order by day))::int as grp
      from day_marks where not had_sugar
    ) s
    group by user_id, grp
  ),
  streaks as (
    select i.user_id, i.len
    from islands i join agg a on a.user_id = i.user_id
    where i.end_day = a.last_day and a.last_day >= ((now() at time zone 'UTC')::date - 1)
  )
  select u.name,
         coalesce(a.sugar_days, 0)::int,
         coalesce(a.clean_days, 0)::int,
         coalesce(s.len, 0)::int,
         coalesce(a.sugar_days, 0) > 3,
         u.id = auth.uid(),
         u.id
  from u
  left join agg a on a.user_id = u.id
  left join streaks s on s.user_id = u.id
  where auth.uid() is not null
  order by (coalesce(a.sugar_days, 0) > 3), coalesce(s.len, 0) desc,
           coalesce(a.clean_days, 0) desc, coalesce(a.sugar_days, 0), u.name;
$$;
