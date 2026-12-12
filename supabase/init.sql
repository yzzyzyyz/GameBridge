-- ============================================================================
-- GameBridge · Supabase 数据库与安全策略初始化脚本（加固版，可重复执行）
--
-- 安全提示：请将本脚本【复制到 Supabase 网页端 SQL Editor】中修改邮箱后执行，
--          不要把真实邮箱、QQ 群号或密码提交到公开的 GitHub 仓库中！
--          社团 QQ 群号无需写在此脚本里——初始化完成后，直接用管理员账号登录网页，
--          在右上角「站点与群号设置」中可视化设置即可。
-- ============================================================================

do $$
declare
  -- ======================== 【必填：在 Supabase 网页编辑器中修改】 ========================
  -- 管理员邮箱白名单（可填 1 个 5 人共用的管理员邮箱，也可填最多 5 个各自的邮箱）
  v_admin_emails text[] := array[
    'CHANGE_ME_ADMIN@example.com'
  ];
  -- =====================================================================================
  v_email text;
begin
  if 'CHANGE_ME_ADMIN@example.com' = any(v_admin_emails) then
    raise exception '请先在 Supabase SQL Editor 顶部将 CHANGE_ME_ADMIN@example.com 替换为你创建的真实管理员邮箱，再点击 Run！';
  end if;

  create table if not exists public.admin_users (
    email text primary key,
    created_at timestamptz not null default now()
  );

  delete from public.admin_users;
  foreach v_email in array v_admin_emails loop
    if trim(coalesce(v_email, '')) <> '' then
      insert into public.admin_users (email)
      values (lower(trim(v_email)))
      on conflict (email) do nothing;
    end if;
  end loop;

  create table if not exists public.private_settings (
    id int primary key default 1 check (id = 1),
    access_code_hash text not null default '',
    updated_at timestamptz not null default now()
  );

  insert into public.private_settings (id, access_code_hash, updated_at)
  values (1, '', now())
  on conflict (id) do nothing;
end $$;

-- ----------------------------------------------------------------------------
-- 1. 业务数据表定义与严格字段约束
-- ----------------------------------------------------------------------------

create table if not exists public.site_settings (
  id int primary key default 1 check (id = 1),
  notice_title text not null default '需要发布内推信息？' check (char_length(trim(notice_title)) between 1 and 80),
  notice_body text not null default '内推信息由社团管理团队统一维护发布；如需提供内推机会，请在社团群内联系管理员。' check (char_length(trim(notice_body)) between 1 and 500),
  qr_image text not null default '',
  qr_caption text not null default '社团群二维码' check (char_length(trim(qr_caption)) between 1 and 40),
  updated_at timestamptz not null default now()
);

-- 禁止外部 https:// 外链图片，仅允许本地重编码后的 Base64 图片（阻断第三方追踪像素获取访客 IP）
alter table public.site_settings drop constraint if exists site_settings_qr_image_check;
alter table public.site_settings add constraint site_settings_qr_image_check check (
  char_length(qr_image) <= 220000
  and (
    qr_image = ''
    or qr_image ~ '^data:image/(webp|png|jpeg);base64,[A-Za-z0-9+/=]+$'
  )
);

insert into public.site_settings (id)
values (1)
on conflict (id) do nothing;

-- 访客群号验证防爆破限流表（仅存客户端 IP 哈希及 __global__ 全局熔断计数，不存原始 IP）
create table if not exists public.access_attempt_logs (
  ip_hash text primary key,
  failed_count int not null default 0,
  window_start timestamptz not null default now()
);

create table if not exists public.opportunities (
  id uuid primary key default gen_random_uuid(),
  company text not null check (char_length(trim(company)) between 1 and 80),
  company_type text not null check (company_type in ('游戏研发', '游戏发行', '独立工作室', '平台与服务')),
  role_category text not null check (role_category in ('技术', '产品', '设计', '运营', '市场', '职能')),
  role text not null check (char_length(trim(role)) between 1 and 100),
  recruitment text[] not null check (
    cardinality(recruitment) between 1 and 3
    and recruitment <@ array['实习', '校招', '社招']::text[]
  ),
  cities text[] not null,
  code text not null check (char_length(trim(code)) between 1 and 120),
  contact text not null check (char_length(trim(contact)) between 1 and 160),
  description text not null check (char_length(trim(description)) between 1 and 4000),
  cover text not null default '',
  status text not null default 'active' check (status in ('active', 'archived')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.opportunities drop constraint if exists opportunities_cities_check;
alter table public.opportunities add constraint opportunities_cities_check check (
  cardinality(cities) between 1 and 20
  and octet_length(array_to_string(cities, ',')) between 1 and 400
);

alter table public.opportunities drop constraint if exists opportunities_cover_check;
alter table public.opportunities add constraint opportunities_cover_check check (
  char_length(cover) <= 260000
  and (
    cover = ''
    or cover ~ '^data:image/(webp|png|jpeg);base64,[A-Za-z0-9+/=]+$'
  )
);

create index if not exists idx_opportunities_status_created
  on public.opportunities (status, created_at desc);

-- 自动维护 updated_at 时间戳
create or replace function public.touch_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

revoke all on function public.touch_updated_at() from public, anon, authenticated;

drop trigger if exists trg_opportunities_updated_at on public.opportunities;
create trigger trg_opportunities_updated_at
before update on public.opportunities
for each row execute function public.touch_updated_at();

drop trigger if exists trg_site_settings_updated_at on public.site_settings;
create trigger trg_site_settings_updated_at
before update on public.site_settings
for each row execute function public.touch_updated_at();

-- ----------------------------------------------------------------------------
-- 2. 核心鉴权函数与 RLS（行级安全策略）
-- ----------------------------------------------------------------------------

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select
    auth.role() = 'authenticated'
    and exists (
      select 1
      from public.admin_users
      where email = lower(coalesce(auth.jwt() ->> 'email', ''))
    );
$$;

-- 禁止匿名角色通过 PostgREST /rpc/is_admin 直接探测
revoke all on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated;

-- 4096 轮迭代加盐 SHA-256 密钥拉伸（大幅提高离线/在线暴力枚举成本）
create or replace function public.hash_access_code(p_code text)
returns text
language plpgsql
immutable
set search_path = public
as $$
declare
  v_clean text := trim(coalesce(p_code, ''));
  v_digest bytea := convert_to('gamebridge-access-v2:' || v_clean, 'UTF8');
  i int;
begin
  for i in 1..4096 loop
    v_digest := sha256(v_digest || convert_to(':' || v_clean, 'UTF8'));
  end loop;
  return 'v2$' || encode(v_digest, 'hex');
end;
$$;

-- 内部哈希函数禁止任何外部 API 角色直接通过 /rpc/hash_access_code 调用
revoke all on function public.hash_access_code(text) from public, anon, authenticated;

-- 全面开启 RLS
alter table public.admin_users enable row level security;
alter table public.private_settings enable row level security;
alter table public.site_settings enable row level security;
alter table public.access_attempt_logs enable row level security;
alter table public.opportunities enable row level security;

-- 收回默认直接表权限，仅按需授予
revoke all on public.private_settings from anon, authenticated;
revoke all on public.access_attempt_logs from anon, authenticated;
revoke all on public.admin_users from anon;
revoke all on public.opportunities from anon;
revoke all on public.site_settings from anon;

grant select on public.admin_users to authenticated;
grant select, insert, update, delete on public.opportunities to authenticated;
grant select, insert, update on public.site_settings to authenticated;

drop policy if exists admin_users_self_read on public.admin_users;
create policy admin_users_self_read
  on public.admin_users
  for select
  to authenticated
  using (email = lower(coalesce(auth.jwt() ->> 'email', '')));

drop policy if exists opportunities_admin_all on public.opportunities;
create policy opportunities_admin_all
  on public.opportunities
  for all
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

drop policy if exists site_settings_admin_all on public.site_settings;
create policy site_settings_admin_all
  on public.site_settings
  for all
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

-- ----------------------------------------------------------------------------
-- 3. 受控业务 RPC 接口
-- ----------------------------------------------------------------------------

create or replace function public.get_portal_data(p_access_code text default '')
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_is_admin boolean := public.is_admin();
  v_headers jsonb;
  v_xff text;
  v_xff_arr text[];
  v_xff_last text;
  v_raw_ip text;
  v_ip_hash text;
  v_attempt public.access_attempt_logs%rowtype;
  v_global_attempt public.access_attempt_logs%rowtype;
  v_expected_hash text;
  v_code_matched boolean := false;
  v_settings jsonb;
  v_items jsonb;
begin
  select access_code_hash into v_expected_hash
  from public.private_settings
  where id = 1;

  if not v_is_admin then
    if coalesce(v_expected_hash, '') = '' then
      return jsonb_build_object(
        'ok', false,
        'error', 'NOT_INITIALIZED',
        'message', '平台尚未设置准入群号，请管理员先登录并在“站点与群号设置”中配置'
      );
    end if;

    begin
      v_headers := coalesce(nullif(current_setting('request.headers', true), ''), '{}')::jsonb;
    exception when others then
      v_headers := '{}'::jsonb;
    end;

    -- 防 X-Forwarded-For 伪造：优先可信网关头 cf-connecting-ip / x-real-ip，回退取 XFF 最右侧代理追加 IP
    v_xff := coalesce(v_headers ->> 'x-forwarded-for', '');
    v_xff_arr := regexp_split_to_array(v_xff, '\s*,\s*');
    v_xff_last := nullif(trim(v_xff_arr[array_upper(v_xff_arr, 1)]), '');

    v_raw_ip := coalesce(
      nullif(trim(v_headers ->> 'cf-connecting-ip'), ''),
      nullif(trim(v_headers ->> 'x-real-ip'), ''),
      v_xff_last,
      'unknown'
    );
    v_ip_hash := encode(sha256(convert_to('gb-ip:' || v_raw_ip, 'UTF8')), 'hex');

    delete from public.access_attempt_logs
    where window_start < now() - interval '15 minutes';

    -- 1) 全局分布式爆破熔断保护（5 分钟内全站累计失败 >= 35 次则暂停群号验证）
    select * into v_global_attempt
    from public.access_attempt_logs
    where ip_hash = '__global__';

    if found and v_global_attempt.window_start > now() - interval '5 minutes' and v_global_attempt.failed_count >= 35 then
      return jsonb_build_object(
        'ok', false,
        'error', 'TOO_MANY_ATTEMPTS',
        'message', '当前访问验证请求过于频繁，请 5 分钟后再试'
      );
    end if;

    -- 2) 单 IP 防爆破限流（5 分钟内单 IP 失败 >= 8 次锁定）
    select * into v_attempt
    from public.access_attempt_logs
    where ip_hash = v_ip_hash;

    if found and v_attempt.window_start > now() - interval '5 minutes' and v_attempt.failed_count >= 8 then
      return jsonb_build_object(
        'ok', false,
        'error', 'TOO_MANY_ATTEMPTS',
        'message', '尝试次数过多，请 5 分钟后再试'
      );
    end if;

    -- 支持 v2$ 拉伸哈希并向下兼容旧版 v1 哈希（命中 v1 时自动无感升级为 v2$）
    if v_expected_hash like 'v2$%' then
      v_code_matched := (public.hash_access_code(p_access_code) = v_expected_hash);
    else
      v_code_matched := (
        encode(sha256(convert_to('gamebridge-access-v1:' || trim(coalesce(p_access_code, '')), 'UTF8')), 'hex') = v_expected_hash
      );
      if v_code_matched then
        update public.private_settings
        set access_code_hash = public.hash_access_code(p_access_code),
            updated_at = now()
        where id = 1;
      end if;
    end if;

    if not v_code_matched then
      insert into public.access_attempt_logs (ip_hash, failed_count, window_start)
      values (v_ip_hash, 1, now())
      on conflict (ip_hash) do update
        set failed_count = case
              when public.access_attempt_logs.window_start < now() - interval '5 minutes' then 1
              else public.access_attempt_logs.failed_count + 1
            end,
            window_start = case
              when public.access_attempt_logs.window_start < now() - interval '5 minutes' then now()
              else public.access_attempt_logs.window_start
            end;

      insert into public.access_attempt_logs (ip_hash, failed_count, window_start)
      values ('__global__', 1, now())
      on conflict (ip_hash) do update
        set failed_count = case
              when public.access_attempt_logs.window_start < now() - interval '5 minutes' then 1
              else public.access_attempt_logs.failed_count + 1
            end,
            window_start = case
              when public.access_attempt_logs.window_start < now() - interval '5 minutes' then now()
              else public.access_attempt_logs.window_start
            end;

      return jsonb_build_object(
        'ok', false,
        'error', 'INVALID_CODE',
        'message', '社团 QQ 群号不正确，请确认后重试'
      );
    end if;

    delete from public.access_attempt_logs where ip_hash = v_ip_hash;
  end if;

  select to_jsonb(s) into v_settings
  from (
    select notice_title, notice_body, qr_image, qr_caption, updated_at
    from public.site_settings
    where id = 1
  ) s;

  if v_is_admin then
    select coalesce(jsonb_agg(to_jsonb(o) order by o.created_at desc), '[]'::jsonb)
    into v_items
    from (
      select id, company, company_type, role_category, role, recruitment,
             cities, code, contact, description, cover, status, created_at, updated_at
      from public.opportunities
      order by created_at desc
      limit 500
    ) o;
  else
    select coalesce(jsonb_agg(to_jsonb(o) order by o.created_at desc), '[]'::jsonb)
    into v_items
    from (
      select id, company, company_type, role_category, role, recruitment,
             cities, code, contact, description, cover, status, created_at, updated_at
      from public.opportunities
      where status = 'active'
      order by created_at desc
      limit 500
    ) o;
  end if;

  return jsonb_build_object(
    'ok', true,
    'is_admin', v_is_admin,
    'access_code_configured', coalesce(v_expected_hash, '') <> '',
    'settings', coalesce(v_settings, '{}'::jsonb),
    'opportunities', coalesce(v_items, '[]'::jsonb)
  );
end;
$$;

revoke all on function public.get_portal_data(text) from public;
grant execute on function public.get_portal_data(text) to anon, authenticated;

create or replace function public.admin_update_access_code(p_new_code text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_clean text := trim(coalesce(p_new_code, ''));
begin
  if not public.is_admin() then
    raise exception 'FORBIDDEN';
  end if;

  if char_length(v_clean) < 4 or char_length(v_clean) > 32 then
    raise exception '群号长度需在 4 到 32 个字符之间';
  end if;

  insert into public.private_settings (id, access_code_hash, updated_at)
  values (1, public.hash_access_code(v_clean), now())
  on conflict (id) do update
    set access_code_hash = excluded.access_code_hash,
        updated_at = now();

  -- 更新群号后清空历史错误锁定记录
  delete from public.access_attempt_logs;

  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.admin_update_access_code(text) from public, anon;
grant execute on function public.admin_update_access_code(text) to authenticated;
