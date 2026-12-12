// ============================================================================
// GameBridge 前端公开配置
// 说明：
//   1. 这里填写的 Publishable key 是 Supabase 官方设计的公开访客凭证（可安全提交到公开 GitHub 仓库）。
//   2. 真正的数据权限由 supabase/init.sql 中的数据库行级安全策略（RLS）与群号哈希校验函数严格保护；
//      切勿将 Secret key / service_role key 或管理员密码填入此文件！
// ============================================================================

window.GAMEBRIDGE_CONFIG = {
  SUPABASE_URL: 'https://fnfkmmwhranqvwrtdhgq.supabase.co',
  SUPABASE_ANON_KEY: 'sb_publishable_MbNNdEYW63yki34hDhIkDQ_OBClHQgI'
};
