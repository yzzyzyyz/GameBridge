# GameBridge 零成本安全上线指南（GitHub Pages + Supabase）

本指南带你以 **0 元成本** 完成数据库初始化、安全策略加固与 GitHub Pages 上线，全程约 5～8 分钟。

---

## 第 1 步：创建免费 Supabase 项目（约 2 分钟）

1. 打开 [https://supabase.com](https://supabase.com)，使用 GitHub 账号登录，点击 **New project**。
2. 填写项目信息：
   - **Name**：`gamebridge`
   - **Database Password**：点击自动生成并妥善保存
   - **Region（地区）**：选择 **Northeast Asia (Tokyo)** 或 **Southeast Asia (Singapore)**（国内校园网直连延迟更低）
   - **Pricing Plan**：保持 **Free（0 元，无需绑卡）**
3. 点击 **Create new project**，等待约 1 分钟初始化完成。

---

## 第 2 步：关闭公开注册并创建管理员账号（关键安全步骤）

1. **禁止外部人员自行注册**：
   - 左侧菜单进入 **Authentication** -> **Sign In / Providers**（新版面板在 **Authentication -> Sign In / Up**）；
   - 将 **Allow new users to sign up** 设为 **关闭（OFF）**，点击 **Save**。
2. **创建管理团队账号**：
   - 左侧菜单进入 **Authentication** -> **Users** -> 右上角 **Add user** -> **Create new user**；
   - 填入你们 5 人共用的 **管理员邮箱** 与 **16 位以上随机强密码**；
   - 勾选 **Auto Confirm User**，点击 **Create user**。
   - *（进阶可选：你也可以在这里为 5 位管理员各建一个独立邮箱账号，下一步把 5 个邮箱都加进白名单即可，方便日后换届单独回收权限。）*

---

## 第 3 步：执行数据库与行级安全（RLS）初始化脚本

1. 打开本项目中的 `supabase/init.sql`，复制全部 SQL 内容。
2. 回到 Supabase 左侧菜单 **SQL Editor** -> **New query**，将脚本粘贴到网页编辑器中。
3. **仅在 Supabase 网页编辑器里**，将脚本顶部的 `'CHANGE_ME_ADMIN@example.com'` 替换为你刚才创建的真实管理员邮箱（如有多个管理员邮箱，用英文逗号分隔）：
   ```sql
   v_admin_emails text[] := array[
     'your-team-admin@example.com'
   ];
   ```
   > **安全提醒**：请直接在网页编辑器中修改并运行，**不要**把真实邮箱、密码或 QQ 群号写进本地文件再提交到公开 GitHub 仓库。
4. 点击右下角 **Run**，底部提示 `Success` 即完成建表与权限锁死。

---

## 第 4 步：填写公开连接配置 `config.js`

1. 在 Supabase 左侧菜单底部点击 **Project Settings（齿轮图标）** -> **Data API / API Keys**（或 **API**）：
   - 复制 **Project URL**（形如 `https://xxxxxxxxxxxx.supabase.co`）
   - 复制 **`anon` (`public`) key**
   > **切记**：只填公开的 `anon` key，**绝对不要**把 `service_role` / `secret` key 放进前端代码！
2. 打开本项目根目录的 `config.js`，填入这两项：
   ```js
   window.GAMEBRIDGE_CONFIG = {
     SUPABASE_URL: 'https://你的项目ID.supabase.co',
     SUPABASE_ANON_KEY: '你的anon_public_key'
   };
   ```

---

## 第 5 步：推送并开启 GitHub Pages（免费域名）

1. 将代码提交并推送到 GitHub：
   ```bash
   git add .
   git commit -m "feat: production GameBridge with Supabase RLS and QQ group gate"
   git push
   ```
2. 打开 GitHub 仓库设置页 `https://github.com/yzzyzyyz/GameBridge/settings`：
   - **可见性**：免费账号开启 GitHub Pages 需在底部 **Danger Zone -> Change repository visibility** 将仓库改为 **Public**（若你的账号已认证南大邮箱免费的 GitHub Education Pro，保持 Private 也可直接开 Pages）。前端代码无任何密码与明文群号，公开仓库完全安全。
   - **开启 Pages**：左侧点击 **Pages** -> **Build and deployment**：
     - **Source** 选择 `Deploy from a branch`
     - **Branch** 选择 `main`，目录选择 `/ (root)`，点击 **Save**。
3. 等待约 1 分钟构建完成，即可访问你的正式地址：
   **`https://yzzyzyyz.github.io/GameBridge/`**

---

## 第 6 步：首次登录配置准入 QQ 群号与发布内推

1. 打开上线后的网页（或本地运行 `npm run dev` 打开 `http://localhost:7100/`），点击 **「管理员登录」**。
2. 输入第 2 步创建的管理员邮箱与密码登录。
3. 首次登录会自动弹出 **「站点与群号设置」**：
   - 在 **更新准入 QQ 群号** 中输入你们组织的 QQ 群号（服务端自动加盐 SHA-256 哈希存储，旧群号或未设置状态立即更新）；
   - 按需修改首页组织信息栏说明、管理员联系方式及组织群二维码图片，点击 **保存设置**。
4. 点击页面右上角 **「+ 发布内推」**，即可开始发布、编辑、上下架或删除内推信息，所有修改秒级同步。

---

## 已上线项目：执行第二轮安全终审补丁（约 1 分钟）

如果你的 Supabase 项目之前已经运行过旧版 `init.sql` 或 `security-patch.sql`，**无需重建项目、无需修改邮箱，也不会清空已有管理员白名单、群号或内推数据**：

1. 打开本仓库 `supabase/security-patch-2.sql`，复制全部内容。
2. 进入 Supabase 左侧菜单 **SQL Editor** -> **New query**，粘贴后点击 **Run**，提示 `Success` 即完成升级。
3. 本轮补丁包含的核心加固：
   - **消除全局熔断 DoS**：改为“先验证、后限流”，攻击者恶意刷错群号触发 `__global__` 熔断时，正常输入正确群号的同学仍可正常进入。
   - **阻断超长输入哈希放大攻击**：超过 64 字符的输入在进入 4096 轮哈希前直接熔断；群号统一为 5～20 位数字，自动兼容全角数字与空格。
   - **短期签名访客令牌**：同学设备本地不再保存明文 QQ 群号，仅保存 HMAC 签名令牌；管理员修改群号后所有旧令牌立即失效。
   - **原子化站点设置**：新增 `admin_save_settings` RPC，群号与公告在同一事务内提交，失败整体回滚。
   - **节省 90%+ 免费流量与校友隐私保护**：列表接口仅下发轻量缩略图与基础字段，新增 `get_opportunity_detail` 按需加载单条高清封面与联系方式，并带独立频次限制。
   - **函数权限默认拒绝**：自动收回 `public` schema 下所有函数的匿名/登录执行权后按需放行，并通知 PostgREST 热刷新缓存。
4. 将最新前端代码提交并推送到 `main` 分支（前端兼容新旧两版后端，推送顺序不会导致线上白屏，但建议先执行 SQL 补丁再推送）。

> **运维提示**：若线上首次访问提示“平台尚未设置准入群号”，说明管理员尚未在网页端配置群号。请使用管理员账号登录，在自动弹出的「站点与群号设置」中填入 5～20 位组织 QQ 群号即可对同学开放。
