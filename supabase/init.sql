-- ============================================================================
-- GameBridge · Supabase 数据库与安全策略初始化脚本（第二轮加固版，可重复执行）
--
-- 安全提示：请将本脚本【复制到 Supabase 网页端 SQL Editor】中修改邮箱后执行，
--          不要把真实邮箱、QQ 群号或密码提交到公开的 GitHub 仓库中！
--          组织 QQ 群号无需写在此脚本里——初始化完成后，直接用管理员账号登录网页，
--          在右上角「站点与群号设置」中可视化设置即可。
-- 说明：已上线项目请直接运行 supabase/security-patch-2.sql（无需修改邮箱，不清空白名单）。
-- ============================================================================

set search_path = public, extensions;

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
    visitor_secret text not null default encode(gen_random_bytes(32), 'hex'),
    code_version text not null default encode(gen_random_bytes(8), 'hex'),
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
  notice_body text not null default '内推信息由组织管理团队统一维护发布；如需提供内推机会，请在组织群内联系管理员。' check (char_length(trim(notice_body)) between 1 and 500),
  qr_image text not null default '',
  qr_caption text not null default '组织群二维码' check (char_length(trim(qr_caption)) between 1 and 40),
  updated_at timestamptz not null default now()
);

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

-- 访客验证限流表（仅存客户端 IP 哈希、失败计数、成功请求配额及 __global__ 错误熔断计数）
create table if not exists public.access_attempt_logs (
  ip_hash text primary key,
  failed_count int not null default 0,
  window_start timestamptz not null default now(),
  list_count int not null default 0,
  list_window_start timestamptz not null default now(),
  detail_count int not null default 0,
  detail_window_start timestamptz not null default now()
);

create table if not exists public.opportunities (
  id uuid primary key default gen_random_uuid(),
  company text not null check (char_length(trim(company)) between 1 and 80),
  role_category text not null,
  role text not null check (char_length(trim(role)) between 1 and 100),
  recruitment text[] not null,
  cities text[] not null,
  code text not null check (char_length(trim(code)) between 1 and 120),
  apply_url text not null default '',
  contact text not null check (char_length(trim(contact)) between 1 and 160),
  description text not null default '',
  cover text not null default '',
  cover_thumb text not null default '',
  status text not null default 'active' check (status in ('active', 'archived')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.opportunities drop column if exists company_type;
alter table public.opportunities add column if not exists apply_url text not null default '';
alter table public.opportunities alter column description set default '';

do $$
declare
  r record;
begin
  for r in
    select distinct c.conname
    from pg_constraint c
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
    where c.conrelid = 'public.opportunities'::regclass
      and c.contype = 'c'
      and a.attname in ('role_category', 'recruitment', 'description', 'apply_url')
  loop
    execute format('alter table public.opportunities drop constraint if exists %I', r.conname);
  end loop;
end $$;

update public.opportunities set role_category = '岗位不限' where role_category = '不限';
update public.opportunities set recruitment = array_replace(recruitment, '不限', '招聘类型不限') where '不限' = any(recruitment);
update public.opportunities set cities = array_replace(cities, '不限', 'Base不限') where '不限' = any(cities);

alter table public.opportunities add constraint opportunities_role_category_check check (
  role_category in ('策划', '技术', '产品', '设计', '运营', '市场', '职能', '其他', '岗位不限')
);

alter table public.opportunities add constraint opportunities_recruitment_check check (
  cardinality(recruitment) between 1 and 5
  and recruitment <@ array['实习', '校招', '社招', '其他', '招聘类型不限']::text[]
);

alter table public.opportunities add constraint opportunities_description_check check (
  char_length(description) <= 4000
);

alter table public.opportunities add constraint opportunities_apply_url_check check (
  char_length(apply_url) <= 500
  and (
    apply_url = ''
    or apply_url ~* '^https?://[^\s<>"]+$'
  )
);

alter table public.opportunities drop constraint if exists opportunities_cities_check;
alter table public.opportunities add constraint opportunities_cities_check check (
  cardinality(cities) between 1 and 20
  and octet_length(array_to_string(cities, ',')) between 1 and 400
);

alter table public.opportunities drop constraint if exists opportunities_cover_check;
alter table public.opportunities add constraint opportunities_cover_check check (
  char_length(cover) <= 800000
  and (
    cover = ''
    or cover ~ '^data:image/(webp|png|jpeg);base64,[A-Za-z0-9+/=]+$'
  )
);

alter table public.opportunities drop constraint if exists opportunities_cover_thumb_check;
alter table public.opportunities add constraint opportunities_cover_thumb_check check (
  char_length(cover_thumb) <= 160000
  and (
    cover_thumb = ''
    or cover_thumb ~ '^data:image/(webp|png|jpeg);base64,[A-Za-z0-9+/=]+$'
  )
);

create index if not exists idx_opportunities_status_created
  on public.opportunities (status, created_at desc);

create index if not exists idx_access_attempt_logs_window_start
  on public.access_attempt_logs (window_start);

-- 自动维护 updated_at 时间戳
create or replace function public.touch_updated_at()
returns trigger
language plpgsql
set search_path = public, extensions, pg_temp
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists trg_opportunities_updated_at on public.opportunities;
create trigger trg_opportunities_updated_at
before update on public.opportunities
for each row execute function public.touch_updated_at();

drop trigger if exists trg_site_settings_updated_at on public.site_settings;
create trigger trg_site_settings_updated_at
before update on public.site_settings
for each row execute function public.touch_updated_at();

-- 全面开启 RLS 与最小化策略
alter table public.admin_users enable row level security;
alter table public.private_settings enable row level security;
alter table public.site_settings enable row level security;
alter table public.access_attempt_logs enable row level security;
alter table public.opportunities enable row level security;

-- ----------------------------------------------------------------------------
-- 2. 内部安全辅助函数（全部禁止外部 API 角色直接调用）
-- ----------------------------------------------------------------------------

-- 2.1 群号归一化：全角数字转半角，去除空白与连字符（兼容同学从 QQ 复制带空格的群号）
create or replace function public.normalize_access_code(p_code text)
returns text
language plpgsql
immutable
set search_path = public, extensions, pg_temp
as $$
declare
  v_raw text := trim(coalesce(p_code, ''));
begin
  if char_length(v_raw) > 128 then
    return v_raw;
  end if;
  v_raw := translate(v_raw, '０１２３４５６７８９－—–', '0123456789---');
  return regexp_replace(v_raw, '[\s\-]+', '', 'g');
end;
$$;

-- 2.2 4096 轮加盐 SHA-256 拉伸（前置长度熔断 + 循环外预计算后缀，阻断超长输入 CPU/内存放大攻击）
create or replace function public.hash_access_code(p_code text)
returns text
language plpgsql
immutable
set search_path = public, extensions, pg_temp
as $$
declare
  v_clean text := public.normalize_access_code(p_code);
  v_digest bytea;
  v_suffix bytea;
  i int;
begin
  if char_length(v_clean) > 64 then
    return 'v2$rejected-too-long';
  end if;
  v_digest := convert_to('gamebridge-access-v2:' || v_clean, 'UTF8');
  v_suffix := convert_to(':' || v_clean, 'UTF8');
  for i in 1..4096 loop
    v_digest := sha256(v_digest || v_suffix);
  end loop;
  return 'v2$' || encode(v_digest, 'hex');
end;
$$;

-- 2.3 提取可信客户端 IP 哈希（优先 Cloudflare 可信头，回退 XFF 最右侧）
create or replace function public.client_ip_hash()
returns text
language plpgsql
stable
set search_path = public, extensions, pg_temp
as $$
declare
  v_headers jsonb := '{}'::jsonb;
  v_xff_arr text[];
  v_raw_ip text;
begin
  begin
    v_headers := coalesce(nullif(current_setting('request.headers', true), ''), '{}')::jsonb;
  exception when others then
    v_headers := '{}'::jsonb;
  end;

  v_xff_arr := regexp_split_to_array(coalesce(v_headers ->> 'x-forwarded-for', ''), '\s*,\s*');
  v_raw_ip := coalesce(
    nullif(trim(v_headers ->> 'cf-connecting-ip'), ''),
    nullif(trim(v_headers ->> 'x-real-ip'), ''),
    nullif(trim(v_xff_arr[array_upper(v_xff_arr, 1)]), ''),
    'unknown'
  );
  return encode(sha256(convert_to('gamebridge-client-ip:' || left(v_raw_ip, 64), 'UTF8')), 'hex');
end;
$$;

-- 2.4 签发 HMAC-SHA256 短期访客令牌（替代前端本地明文保存 QQ 群号）
create or replace function public.mint_visitor_token(p_secret text, p_version text, p_ttl_seconds int)
returns text
language plpgsql
immutable
set search_path = public, extensions, pg_temp
as $$
declare
  v_expires bigint := extract(epoch from now())::bigint + greatest(60, least(coalesce(p_ttl_seconds, 43200), 604800));
  v_payload text := 'gbv1.' || v_expires::text || '.' || p_version;
begin
  return v_payload || '.' || encode(
    hmac(convert_to(v_payload, 'UTF8'), convert_to(p_secret, 'UTF8'), 'sha256'),
    'hex'
  );
end;
$$;

-- 2.5 管理员邮箱白名单鉴权
create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public, extensions, pg_temp
as $$
  select
    auth.role() = 'authenticated'
    and exists (
      select 1
      from public.admin_users
      where email = lower(coalesce(auth.jwt() ->> 'email', ''))
    );
$$;

-- ----------------------------------------------------------------------------
-- 3. 统一准入校验核心（验证前置：输入正确群号的同学不受攻击者错误爆破锁定影响）
-- ----------------------------------------------------------------------------
create or replace function public.verify_portal_access(
  p_access_code text default '',
  p_visitor_token text default '',
  p_remember boolean default false,
  p_scope text default 'list'
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_is_admin boolean := public.is_admin();
  v_expected_hash text;
  v_secret text;
  v_version text;
  v_settings jsonb;
  v_ip_hash text;
  v_method text := coalesce(current_setting('request.method', true), 'POST');
  v_query text := coalesce(pg_catalog.current_query(), '');
  v_outer text := '';
  v_raw_headers jsonb := '{}'::jsonb;
  v_clean_code text := '';
  v_code_matched boolean := false;
  v_token_valid boolean := false;
  v_parts text[];
  v_payload text;
  v_sig text;
  v_row public.access_attempt_logs%rowtype;
  v_global public.access_attempt_logs%rowtype;
  v_now timestamptz := now();
  v_limit int := case when p_scope = 'detail' then 120 else 40 end;
  v_ttl int := 86400;
begin
  -- 1) 入口最顶部拒绝一切非 POST 请求：阻断 HEAD/GET 在 PostgREST 只读事务中跑哈希后因写入回滚而不计数的 DoS 绕过
  if v_method <> 'POST' then
    return jsonb_build_object(
      'ok', false,
      'error', 'METHOD_NOT_ALLOWED',
      'message', '仅支持通过平台页面提交请求'
    );
  end if;

  -- 2) 拒绝携带任何 PostgREST URL 外层过滤/JSON投影/非文本类型强转子句（如 ?or=...like.*\ 或 ?select=pgrst_scalar::int）：
  --    仅截取外层 AS response_status 之后的 FROM (...) _postgrest_t 子句，放行 PostgREST 自身的 ::text/::json 与 LIMIT/OFFSET $n::bigint
  if strpos(lower(v_query), 'as response_status') > 0 then
    v_outer := coalesce(
      substring(split_part(lower(v_query), 'as response_status', 2) from '(?s)from\s*\(.*$'),
      ''
    );
    if v_outer <> '' and (
         v_outer ~ '\m(where|like|ilike|similar)\M'
         or v_outer ~ '(->>?\s*''|#>)'
         or v_outer ~* 'pgrst_scalar[^,)]*::\s*(int|integer|bigint|smallint|numeric|decimal|real|float|double|bool|boolean|uuid|date|time|interval|inet|cidr|macaddr|bytea|xml|money|bit|varbit|reg)'
       ) then
      return jsonb_build_object(
        'ok', false,
        'error', 'BAD_REQUEST',
        'message', '非法请求参数'
      );
    end if;
  end if;

  begin
    v_raw_headers := coalesce(nullif(current_setting('request.headers', true), ''), '{}')::jsonb;
  exception when others then
    v_raw_headers := '{}'::jsonb;
  end;

  if coalesce(v_raw_headers ->> 'prefer', '') ~* 'rollback'
     or coalesce(v_raw_headers ->> 'accept', '') ~* '(text/csv|vnd\.pgrst\.(plan|object|array))' then
    return jsonb_build_object(
      'ok', false,
      'error', 'BAD_REQUEST',
      'message', '非法请求头'
    );
  end if;

  select access_code_hash, visitor_secret, code_version
    into v_expected_hash, v_secret, v_version
  from public.private_settings
  where id = 1;

  if v_is_admin then
    select to_jsonb(s) into v_settings
    from (
      select notice_title, notice_body, qr_image, qr_caption, updated_at
      from public.site_settings
      where id = 1
    ) s;
    return jsonb_build_object(
      'ok', true,
      'is_admin', true,
      'access_code_configured', coalesce(v_expected_hash, '') <> '',
      'visitor_token', null,
      'settings', coalesce(v_settings, '{}'::jsonb)
    );
  end if;

  if coalesce(v_expected_hash, '') = '' or coalesce(v_secret, '') = '' or coalesce(v_version, '') = '' then
    return jsonb_build_object(
      'ok', false,
      'error', 'NOT_INITIALIZED',
      'message', '平台尚未设置准入群号，请管理员先登录并在“站点与群号设置”中配置'
    );
  end if;

  v_ip_hash := public.client_ip_hash();

  -- 5% 概率抽样清理过期记录，避免每次请求都执行 DELETE 造成写放大与锁竞争
  if random() < 0.05 then
    delete from public.access_attempt_logs
    where window_start < v_now - interval '15 minutes'
      and list_window_start < v_now - interval '15 minutes'
      and detail_window_start < v_now - interval '15 minutes';
  end if;

  -- 单 IP 独立成功配额：列表全量拉取收紧至 40 次/5 分钟（防刷爆免费出站流量），详情 120 次/5 分钟（兼容宿舍/课堂共享 NAT 集中浏览）
  select * into v_row
  from public.access_attempt_logs
  where ip_hash = v_ip_hash;

  if found and p_scope = 'detail' and v_row.detail_window_start > v_now - interval '5 minutes' and v_row.detail_count >= v_limit then
    return jsonb_build_object(
      'ok', false,
      'error', 'TOO_MANY_REQUESTS',
      'message', '当前网络浏览详情过于频繁，请稍后再试',
      'retry_after', greatest(1, ceil(extract(epoch from (v_row.detail_window_start + interval '5 minutes' - v_now)))::int)
    );
  end if;

  if found and p_scope <> 'detail' and v_row.list_window_start > v_now - interval '5 minutes' and v_row.list_count >= v_limit then
    return jsonb_build_object(
      'ok', false,
      'error', 'TOO_MANY_REQUESTS',
      'message', '当前网络刷新列表过于频繁，请稍后再试',
      'retry_after', greatest(1, ceil(extract(epoch from (v_row.list_window_start + interval '5 minutes' - v_now)))::int)
    );
  end if;

  -- 1) 校验短期访客签名令牌（单次 HMAC，O(1) 开销）
  if coalesce(p_visitor_token, '') <> '' and char_length(p_visitor_token) <= 200 then
    v_parts := regexp_split_to_array(p_visitor_token, '\.');
    if array_length(v_parts, 1) = 4
       and v_parts[1] = 'gbv1'
       and v_parts[3] = v_version
       and v_parts[2] ~ '^\d{9,12}$'
       and v_parts[4] ~ '^[0-9a-f]{64}$' then
      if v_parts[2]::bigint > extract(epoch from v_now)::bigint then
        v_payload := v_parts[1] || '.' || v_parts[2] || '.' || v_parts[3];
        v_sig := encode(hmac(convert_to(v_payload, 'UTF8'), convert_to(v_secret, 'UTF8'), 'sha256'), 'hex');
        v_token_valid := (v_parts[4] = v_sig);
      end if;
    end if;
  end if;

  -- 2) 校验群号（先做长度熔断，再跑拉伸哈希；命中旧版 v1 哈希时自动无感升级）
  if not v_token_valid then
    v_clean_code := public.normalize_access_code(p_access_code);
    if v_clean_code <> '' and char_length(v_clean_code) <= 64 then
      if v_expected_hash like 'v2$%' then
        v_code_matched := (public.hash_access_code(v_clean_code) = v_expected_hash);
      else
        v_code_matched := (
          char_length(coalesce(p_access_code, '')) <= 128
          and encode(sha256(convert_to('gamebridge-access-v1:' || trim(coalesce(p_access_code, '')), 'UTF8')), 'hex') = v_expected_hash
        );
        if v_code_matched then
          update public.private_settings
          set access_code_hash = public.hash_access_code(v_clean_code),
              updated_at = v_now
          where id = 1;
        end if;
      end if;
    end if;
  end if;

  -- 3) 验证通过：在失败锁定判断之前放行，彻底消除攻击者恶意触发 __global__ 导致的全站 DoS
  if v_token_valid or v_code_matched then
    insert into public.access_attempt_logs (ip_hash, failed_count, window_start, list_count, list_window_start, detail_count, detail_window_start)
    values (
      v_ip_hash, 0, v_now,
      case when p_scope = 'detail' then 0 else 1 end, v_now,
      case when p_scope = 'detail' then 1 else 0 end, v_now
    )
    on conflict (ip_hash) do update
      set failed_count = 0,
          list_count = case
            when p_scope = 'detail' then public.access_attempt_logs.list_count
            when public.access_attempt_logs.list_window_start < v_now - interval '5 minutes' then 1
            else public.access_attempt_logs.list_count + 1
          end,
          list_window_start = case
            when p_scope <> 'detail' and public.access_attempt_logs.list_window_start < v_now - interval '5 minutes' then v_now
            else public.access_attempt_logs.list_window_start
          end,
          detail_count = case
            when p_scope <> 'detail' then public.access_attempt_logs.detail_count
            when public.access_attempt_logs.detail_window_start < v_now - interval '5 minutes' then 1
            else public.access_attempt_logs.detail_count + 1
          end,
          detail_window_start = case
            when p_scope = 'detail' and public.access_attempt_logs.detail_window_start < v_now - interval '5 minutes' then v_now
            else public.access_attempt_logs.detail_window_start
          end;

    select to_jsonb(s) into v_settings
    from (
      select notice_title, notice_body, qr_image, qr_caption, updated_at
      from public.site_settings
      where id = 1
    ) s;

    return jsonb_build_object(
      'ok', true,
      'is_admin', false,
      'access_code_configured', true,
      'visitor_token', case
        when p_scope = 'detail' and v_token_valid then null
        else public.mint_visitor_token(v_secret, v_version, v_ttl)
      end,
      'settings', coalesce(v_settings, '{}'::jsonb)
    );
  end if;

  -- 4) 空输入不落库、不计数
  if v_clean_code = '' and coalesce(p_visitor_token, '') = '' then
    return jsonb_build_object(
      'ok', false,
      'error', 'INVALID_CODE',
      'message', '请输入组织 QQ 群号'
    );
  end if;

  -- 5) 失败限流：仅拦截错误尝试（单 IP 8 次/5 分钟，全局错误熔断 50 次/5 分钟）
  if found and v_row.window_start > v_now - interval '5 minutes' and v_row.failed_count >= 8 then
    return jsonb_build_object(
      'ok', false,
      'error', 'TOO_MANY_ATTEMPTS',
      'message', '当前网络错误尝试次数过多，请稍后再试',
      'retry_after', greatest(1, ceil(extract(epoch from (v_row.window_start + interval '5 minutes' - v_now)))::int)
    );
  end if;

  select * into v_global
  from public.access_attempt_logs
  where ip_hash = '__global__';

  if found and v_global.window_start > v_now - interval '5 minutes' and v_global.failed_count >= 50 then
    return jsonb_build_object(
      'ok', false,
      'error', 'TOO_MANY_ATTEMPTS',
      'message', '检测到异常高频错误尝试，请稍后再试',
      'retry_after', greatest(1, ceil(extract(epoch from (v_global.window_start + interval '5 minutes' - v_now)))::int)
    );
  end if;

  -- 统一加锁顺序：先 __global__ 行、后单 IP 行，降低并发死锁概率
  insert into public.access_attempt_logs (ip_hash, failed_count, window_start)
  values ('__global__', 1, v_now)
  on conflict (ip_hash) do update
    set failed_count = case
          when public.access_attempt_logs.window_start < v_now - interval '5 minutes' then 1
          else public.access_attempt_logs.failed_count + 1
        end,
        window_start = case
          when public.access_attempt_logs.window_start < v_now - interval '5 minutes' then v_now
          else public.access_attempt_logs.window_start
        end;

  insert into public.access_attempt_logs (ip_hash, failed_count, window_start)
  values (v_ip_hash, 1, v_now)
  on conflict (ip_hash) do update
    set failed_count = case
          when public.access_attempt_logs.window_start < v_now - interval '5 minutes' then 1
          else public.access_attempt_logs.failed_count + 1
        end,
        window_start = case
          when public.access_attempt_logs.window_start < v_now - interval '5 minutes' then v_now
          else public.access_attempt_logs.window_start
        end;

  return jsonb_build_object(
    'ok', false,
    'error', 'INVALID_CODE',
    'message', '组织 QQ 群号不正确，请确认后重试'
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 4. 对外受控 RPC（旧签名同步删除，避免遗留可绕过的重载函数）
-- ----------------------------------------------------------------------------

-- 4.1 门户列表：仅返回列表必需字段 + 轻量缩略图，不下发高清大图与明文联系方式
drop function if exists public.get_portal_data(text);
create or replace function public.get_portal_data(
  p_access_code text default '',
  p_visitor_token text default '',
  p_remember boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_auth jsonb;
  v_items jsonb;
begin
  v_auth := public.verify_portal_access(p_access_code, p_visitor_token, p_remember, 'list');
  if not coalesce((v_auth ->> 'ok')::boolean, false) then
    return v_auth;
  end if;

  if coalesce((v_auth ->> 'is_admin')::boolean, false) then
    select coalesce(jsonb_agg(to_jsonb(o) order by o.created_at desc), '[]'::jsonb)
    into v_items
    from (
      select id, company, role_category, role, recruitment,
             cities, code, apply_url, description, cover_thumb, (cover <> '') as has_cover,
             status, created_at, updated_at
      from public.opportunities
      order by created_at desc
      limit 500
    ) o;
  else
    select coalesce(jsonb_agg(to_jsonb(o) order by o.created_at desc), '[]'::jsonb)
    into v_items
    from (
      select id, company, role_category, role, recruitment,
             cities, code, apply_url, description, cover_thumb, (cover <> '') as has_cover,
             status, created_at, updated_at
      from public.opportunities
      where status = 'active'
      order by created_at desc
      limit 500
    ) o;
  end if;

  return v_auth || jsonb_build_object('opportunities', v_items);
end;
$$;

-- 4.2 单条内推详情：按需拉取高清封面与联系方式（带单 IP 详情频次限制，抑制批量爬取校友隐私）
create or replace function public.get_opportunity_detail(
  p_id uuid,
  p_access_code text default '',
  p_visitor_token text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_auth jsonb;
  v_item jsonb;
begin
  v_auth := public.verify_portal_access(p_access_code, p_visitor_token, false, 'detail');
  if not coalesce((v_auth ->> 'ok')::boolean, false) then
    return v_auth;
  end if;

  if coalesce((v_auth ->> 'is_admin')::boolean, false) then
    select to_jsonb(o) into v_item
    from (
      select id, company, role_category, role, recruitment,
             cities, code, apply_url, contact, description, cover, cover_thumb,
             (cover <> '') as has_cover, status, created_at, updated_at
      from public.opportunities
      where id = p_id
    ) o;
  else
    select to_jsonb(o) into v_item
    from (
      select id, company, role_category, role, recruitment,
             cities, code, apply_url, contact, description, cover, cover_thumb,
             (cover <> '') as has_cover, status, created_at, updated_at
      from public.opportunities
      where id = p_id and status = 'active'
    ) o;
  end if;

  if v_item is null then
    return jsonb_build_object(
      'ok', false,
      'error', 'NOT_FOUND',
      'message', '该内推不存在或已下架'
    );
  end if;

  return v_auth || jsonb_build_object('opportunity', v_item);
end;
$$;

-- 4.3 管理员原子保存站点设置与准入群号（单事务提交，任一步失败整体回滚）
create or replace function public.admin_save_settings(
  p_new_code text default '',
  p_notice_title text default '',
  p_notice_body text default '',
  p_qr_caption text default '',
  p_qr_image text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_clean text := public.normalize_access_code(p_new_code);
  v_settings jsonb;
begin
  if not public.is_admin() then
    raise exception 'FORBIDDEN';
  end if;

  if v_clean <> '' then
    if v_clean !~ '^\d{5,20}$' then
      raise exception '准入 QQ 群号需为 5 到 20 位数字';
    end if;

    insert into public.private_settings (id, access_code_hash, code_version, updated_at)
    values (1, public.hash_access_code(v_clean), encode(gen_random_bytes(8), 'hex'), now())
    on conflict (id) do update
      set access_code_hash = excluded.access_code_hash,
          code_version = excluded.code_version,
          updated_at = excluded.updated_at;

    delete from public.access_attempt_logs;
  end if;

  insert into public.site_settings (id, notice_title, notice_body, qr_caption, qr_image)
  values (1, trim(coalesce(p_notice_title, '')), trim(coalesce(p_notice_body, '')), trim(coalesce(p_qr_caption, '')), coalesce(p_qr_image, ''))
  on conflict (id) do update
    set notice_title = excluded.notice_title,
        notice_body = excluded.notice_body,
        qr_caption = excluded.qr_caption,
        qr_image = excluded.qr_image
  returning to_jsonb(site_settings.*) into v_settings;

  return jsonb_build_object(
    'ok', true,
    'access_code_configured', true,
    'settings', v_settings
  );
end;
$$;

-- 4.4 兼容保留：单独更新准入群号（同步轮换令牌版本号）
create or replace function public.admin_update_access_code(p_new_code text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_clean text := public.normalize_access_code(p_new_code);
begin
  if not public.is_admin() then
    raise exception 'FORBIDDEN';
  end if;

  if v_clean !~ '^\d{5,20}$' then
    raise exception '准入 QQ 群号需为 5 到 20 位数字';
  end if;

  insert into public.private_settings (id, access_code_hash, code_version, updated_at)
  values (1, public.hash_access_code(v_clean), encode(gen_random_bytes(8), 'hex'), now())
  on conflict (id) do update
    set access_code_hash = excluded.access_code_hash,
        code_version = excluded.code_version,
        updated_at = excluded.updated_at;

  delete from public.access_attempt_logs;

  return jsonb_build_object('ok', true);
end;
$$;

-- 行级安全策略（依赖上方 public.is_admin()）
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
-- 5. 函数权限默认拒绝（Default-Deny）：收回 public 下所有函数外部执行权后按需放行
-- ----------------------------------------------------------------------------
do $$
declare
  r record;
begin
  for r in
    select p.oid::regprocedure as sig
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
  loop
    execute format('revoke all on function %s from public, anon, authenticated', r.sig);
  end loop;
end $$;

grant execute on function public.get_portal_data(text, text, boolean) to anon, authenticated;
grant execute on function public.get_opportunity_detail(uuid, text, text) to anon, authenticated;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.admin_save_settings(text, text, text, text, text) to authenticated;
grant execute on function public.admin_update_access_code(text) to authenticated;

-- 确保表级权限保持收紧
revoke all on public.private_settings from anon, authenticated;
revoke all on public.access_attempt_logs from anon, authenticated;
revoke all on public.admin_users from anon, authenticated;
revoke all on public.opportunities from anon;
revoke all on public.site_settings from anon;
grant select on public.admin_users to authenticated;
grant select, insert, update, delete on public.opportunities to authenticated;
grant select, insert, update on public.site_settings to authenticated;

-- 刷新 PostgREST Schema 缓存，使新函数与字段立即生效
notify pgrst, 'reload schema';
