-- ============================================================================
-- 【已废弃】第一轮安全补丁已被 supabase/security-patch-2.sql 完全取代。
-- 为防止误重复执行旧脚本导致 get_portal_data(text) 重载复活、联系方式全量泄露、
-- 全局熔断 DoS 与令牌版本轮换失效，本脚本仅保留防误跑守卫。
-- 请直接使用最新补丁：supabase/security-patch-2.sql
-- ============================================================================

do $$
begin
  raise exception 'security-patch.sql 已废弃，请改为运行 supabase/security-patch-2.sql（幂等且包含全部第一轮修复）';
end;
$$;
