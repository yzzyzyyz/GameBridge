-- ============================================================================
-- GameBridge · 线上数据库安全加固升级补丁（无需修改任何参数，直接粘贴点 Run 即可）
-- 适用对象：已运行过初版 init.sql 的 Supabase 项目（不会清空现有管理员白名单、群号或内推数据）
-- ============================================================================

-- 1. 收紧图片与数组字段约束（禁止外部 https:// 外链图片，阻断第三方追踪像素获取访客 IP）
update public.site_settings
set qr_image = ''
where qr_image <> ''
  and qr_image !~ '^data:image/(webp|png|jpeg);base64,[A-Za-z0-9+/=]+$';

update public.opportunities
set cover = ''
where cover <> ''
  and cover !~ '^data:image/(webp|png|jpeg);base64,[A-Za-z0-9+/=]+$';

alter table public.site_settings drop constraint if exists site_settings_qr_image_check;
alter table public.site_settings add constraint site_settings_qr_image_check check (
  char_length(qr_image) <= 220000
  and (
    qr_image = ''
    or qr_image ~ '^data:image/(webp|png|jpeg);base64,[A-Za-z0-9+/=]+$'
  )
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

-- 2. 封闭内部辅助函数的 PostgREST RPC 匿名调用暴露面
revoke all on function public.touch_updated_at() from public, anon, authenticated;
revoke all on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated;

-- 3. 升级群号哈希为 4096 轮迭代加盐 SHA-256 密钥拉伸，并收回外部直接调用权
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

revoke all on function public.hash_access_code(text) from public, anon, authenticated;

-- 4. 升级 get_portal_data：修复 X-Forwarded-For 伪造绕过、增加全局爆破熔断与返回条数上限，并无感升级旧哈希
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

-- 5. 升级 admin_update_access_code：修改群号时同步清理历史限流记录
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

  delete from public.access_attempt_logs;

  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.admin_update_access_code(text) from public, anon;
grant execute on function public.admin_update_access_code(text) to authenticated;
