(() => {
  'use strict';

  const SESSION_KEY = 'gamebridge.admin.session.v1';
  const REFRESH_LOCK_KEY = 'gamebridge.admin.refresh.lock.v1';
  const ADMIN_CHANNEL_NAME = 'gamebridge.admin.session.v1';
  const ADMIN_PULSE_KEY = 'gamebridge.admin.pulse.v1';
  const VISITOR_TOKEN_LOCAL_KEY = 'gamebridge.visitor.token.v1';
  const VISITOR_TOKEN_SESSION_KEY = 'gamebridge.visitor.token.session.v1';
  const LEGACY_PASSCODE_KEYS = ['gamebridge.visitor.code.v1', 'gamebridge.visitor.code.session.v1'];
  const MAX_PERSIST_SECONDS = 7 * 24 * 3600;
  const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
  const REQUEST_TIMEOUT_MS = 15000;
  const MAX_IMAGE_PIXELS = 40 * 1000 * 1000;

  class ApiError extends Error {
    constructor(message, { status = 0, code = '', isNetwork = false } = {}) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
      this.code = code;
      this.isNetwork = isNetwork;
    }
  }

  function isEmbeddedInFrame() {
    try {
      return window.top !== window.self;
    } catch {
      return true;
    }
  }

  function normalizeAccessCodeInput(value) {
    return String(value || '')
      .trim()
      .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
      .replace(/[\s\-－—–]+/g, '');
  }

  const BASE_GROUPS = {
    companyType: { title: '公司类型', options: ['游戏研发', '游戏发行', '独立工作室', '平台与服务'] },
    roleCategory: { title: '招聘岗位', options: ['技术', '产品', '设计', '运营', '市场', '职能'] },
    cities: { title: 'Base / 工作城市', options: ['上海', '北京', '深圳', '杭州', '广州', '成都', '南京', '远程'] },
    recruitment: { title: '招聘类型', options: ['实习', '校招', '社招'] }
  };

  const DEFAULT_SETTINGS = {
    notice_title: '需要发布内推信息？',
    notice_body: '内推信息由社团管理团队统一维护发布；如需提供内推机会，请在社团群内联系管理员。',
    qr_image: '',
    qr_caption: '社团群二维码'
  };

  const rawConfig = window.GAMEBRIDGE_CONFIG || {};
  const SUPABASE_URL = String(rawConfig.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const SUPABASE_ANON_KEY = String(rawConfig.SUPABASE_ANON_KEY || '').trim();

  let records = [];
  let siteSettings = { ...DEFAULT_SETTINGS };
  let isAdmin = false;
  let adminEmail = '';
  let unlocked = false;
  let currentVisitorToken = '';
  let legacySessionCode = '';
  let currentDetailId = '';
  let adminStatusFilter = 'all';
  let query = '';
  let filters = { companyType: [], roleCategory: [], cities: [], recruitment: [] };
  let editorCoverDraft = '';
  let editorCoverThumbDraft = '';
  let settingsQrDraft = '';
  let pendingConfirmAction = null;
  let refreshInFlight = null;
  let idleLogoutInFlight = false;
  let sessionEpoch = 0;
  let sessionStartedAt = 0;
  let lastAdminActivityAt = Date.now();
  let lastActivityBroadcastAt = 0;
  let lastPulseReadAt = 0;
  let adminChannel = null;
  let detailContactRevealed = false;
  let detailLoadSeq = 0;
  let toastTimer = null;
  let searchTimer = null;
  let lastFocus = null;
  const tabId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const detailCache = new Map();

  const $ = (id) => document.getElementById(id);

  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    }[ch]));
  }

  function safeImageSrc(value) {
    const str = String(value || '').trim();
    if (!str) return '';
    // 仅允许本地 Canvas 重编码后的安全 Base64 图片，禁止第三方外链以防访客真实 IP 泄露
    if (/^data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(str)) return str;
    return '';
  }

  function maskEmail(email) {
    const raw = String(email || '').trim();
    const at = raw.indexOf('@');
    if (at <= 0) return '';
    const local = raw.slice(0, at);
    const domain = raw.slice(at);
    const prefix = local.slice(0, Math.min(2, local.length));
    return `${prefix}***${domain}`;
  }

  function maskContact(contact) {
    const raw = String(contact || '').trim();
    if (!raw) return '';
    const sepMatch = raw.match(/^([^:：]{1,8}[:：]\s*)(.+)$/);
    const prefix = sepMatch ? sepMatch[1] : '';
    const body = sepMatch ? sepMatch[2].trim() : raw;
    if (body.includes('@')) {
      return prefix + maskEmail(body);
    }
    if (body.length <= 3) {
      return `${prefix}${body.slice(0, 1)}***`;
    }
    if (body.length <= 6) {
      return `${prefix}${body.slice(0, 2)}***${body.slice(-1)}`;
    }
    return `${prefix}${body.slice(0, 2)}****${body.slice(-2)}`;
  }

  function isConfigured() {
    return Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);
  }

  function coverThemeClass(company) {
    let hash = 0;
    const text = String(company || 'G');
    for (const ch of text) {
      hash = ((hash * 31) + ch.codePointAt(0)) >>> 0;
    }
    return `cover-t${hash % 12}`;
  }

  function showToast(message = '操作成功') {
    clearTimeout(toastTimer);
    const el = $('toast');
    el.textContent = message;
    el.classList.add('show');
    toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
  }

  async function copyText(value) {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      const area = document.createElement('textarea');
      area.value = value;
      area.className = 'sr-only';
      area.setAttribute('readonly', '');
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
    showToast('已复制到剪贴板');
  }

  /* -------------------- Storage Helpers -------------------- */

  function readSharedPulse() {
    try {
      const raw = localStorage.getItem(ADMIN_PULSE_KEY);
      if (!raw) return null;
      const msg = JSON.parse(raw);
      const now = Date.now();
      const rawAt = Number(msg?.at);
      if (!msg || !Number.isFinite(rawAt) || rawAt <= 0 || rawAt > now + 5000) return null;
      return {
        type: String(msg.type || ''),
        at: Math.min(rawAt, now),
        sender: String(msg.sender || '')
      };
    } catch {
      return null;
    }
  }

  function touchSessionActivity(atMs) {
    try {
      const raw = sessionStorage.getItem(SESSION_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed?.access_token) return;
      const now = Date.now();
      parsed.last_active_at = Math.min(Number(atMs) || now, now);
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(parsed));
    } catch {
      /* ignore */
    }
  }

  function readSession() {
    try {
      const nowMs = Date.now();
      const pulse = readSharedPulse();
      const fromSession = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null');
      if (fromSession && fromSession.access_token && fromSession.refresh_token) {
        const startedAt = Math.min(Number(fromSession.started_at) || nowMs, nowMs);
        if (pulse?.type === 'logout' && pulse.at >= startedAt - 1000) {
          sessionStorage.removeItem(SESSION_KEY);
          return null;
        }
        const localActive = Math.min(Number(fromSession.last_active_at) || startedAt, nowMs);
        const effectiveActive = pulse?.type === 'activity' ? Math.max(localActive, pulse.at) : localActive;
        if (nowMs - effectiveActive > IDLE_TIMEOUT_MS) {
          sessionStorage.removeItem(SESSION_KEY);
          return null;
        }
        return { ...fromSession, started_at: startedAt, last_active_at: effectiveActive, persisted: false };
      }
      const fromLocal = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
      if (fromLocal && fromLocal.access_token && fromLocal.refresh_token) {
        const nowSec = Math.floor(nowMs / 1000);
        if (fromLocal.persisted_until && nowSec > fromLocal.persisted_until) {
          localStorage.removeItem(SESSION_KEY);
          return null;
        }
        const startedAt = Math.min(Number(fromLocal.started_at) || nowMs, nowMs);
        return { ...fromLocal, started_at: startedAt, persisted: true };
      }
    } catch {
      /* ignore */
    }
    return null;
  }

  function writeSession(session, persistOption) {
    try {
      if (!session) {
        sessionStorage.removeItem(SESSION_KEY);
        localStorage.removeItem(SESSION_KEY);
        return;
      }
      const existing = readSession();
      const shouldPersist = typeof persistOption === 'boolean'
        ? persistOption
        : Boolean(existing?.persisted);
      const nowMs = Date.now();
      const now = Math.floor(nowMs / 1000);
      const expiresAt = session.expires_at
        || (now + Number(session.expires_in || 3600));
      const persistedUntil = shouldPersist
        ? (existing?.persisted_until || (now + MAX_PERSIST_SECONDS))
        : 0;
      const startedAt = existing?.started_at || sessionStartedAt || nowMs;
      const lastActiveAt = Math.min(lastAdminActivityAt || existing?.last_active_at || nowMs, nowMs);

      const record = JSON.stringify({
        access_token: session.access_token,
        refresh_token: session.refresh_token,
        expires_at: expiresAt,
        email: session.user?.email || session.email || existing?.email || '',
        persisted: shouldPersist,
        persisted_until: persistedUntil,
        started_at: startedAt,
        last_active_at: lastActiveAt
      });

      if (shouldPersist) {
        localStorage.setItem(SESSION_KEY, record);
        sessionStorage.removeItem(SESSION_KEY);
      } else {
        sessionStorage.setItem(SESSION_KEY, record);
        localStorage.removeItem(SESSION_KEY);
      }
    } catch {
      /* ignore */
    }
  }

  function purgeLegacyPasscodes() {
    try {
      LEGACY_PASSCODE_KEYS.forEach((key) => {
        localStorage.removeItem(key);
        sessionStorage.removeItem(key);
      });
    } catch {
      /* ignore */
    }
  }

  function isVisitorTokenFresh(token) {
    const parts = String(token || '').split('.');
    if (parts.length !== 4 || parts[0] !== 'gbv1' || !/^\d{9,12}$/.test(parts[1])) return false;
    const expires = Number(parts[1]);
    return Number.isFinite(expires) && expires > Math.floor(Date.now() / 1000) + 15;
  }

  function readSavedVisitorToken() {
    try {
      const fromSession = sessionStorage.getItem(VISITOR_TOKEN_SESSION_KEY);
      if (isVisitorTokenFresh(fromSession)) return { token: fromSession, persisted: false };
      const fromLocal = localStorage.getItem(VISITOR_TOKEN_LOCAL_KEY);
      if (isVisitorTokenFresh(fromLocal)) return { token: fromLocal, persisted: true };
    } catch {
      /* ignore */
    }
    return null;
  }

  function saveVisitorToken(token, remember) {
    if (!isVisitorTokenFresh(token)) return;
    currentVisitorToken = token;
    legacySessionCode = '';
    try {
      if (remember) {
        localStorage.setItem(VISITOR_TOKEN_LOCAL_KEY, token);
        sessionStorage.removeItem(VISITOR_TOKEN_SESSION_KEY);
      } else {
        sessionStorage.setItem(VISITOR_TOKEN_SESSION_KEY, token);
        localStorage.removeItem(VISITOR_TOKEN_LOCAL_KEY);
      }
    } catch {
      /* ignore */
    }
  }

  function clearSavedVisitorToken() {
    currentVisitorToken = '';
    legacySessionCode = '';
    try {
      localStorage.removeItem(VISITOR_TOKEN_LOCAL_KEY);
      sessionStorage.removeItem(VISITOR_TOKEN_SESSION_KEY);
    } catch {
      /* ignore */
    }
  }

  /* -------------------- Supabase HTTP Client -------------------- */

  function broadcastAdmin(message) {
    const packet = JSON.stringify({
      ...message,
      sender: tabId,
      nonce: Math.random().toString(36).slice(2)
    });
    try {
      adminChannel?.postMessage(packet);
    } catch {
      /* ignore */
    }
    try {
      localStorage.setItem(ADMIN_PULSE_KEY, packet);
    } catch {
      /* ignore */
    }
  }

  function handleAdminPacket(raw) {
    if (!raw) return;
    let msg;
    try {
      msg = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      return;
    }
    const now = Date.now();
    const rawAt = Number(msg?.at);
    if (!msg || msg.sender === tabId || !Number.isFinite(rawAt) || rawAt <= 0 || rawAt > now + 5000) return;
    const at = Math.min(rawAt, now);
    if (msg.type === 'activity' && at > lastAdminActivityAt) {
      lastAdminActivityAt = at;
      return;
    }
    if (msg.type === 'logout' && isAdmin && at >= sessionStartedAt - 1000) {
      resetAdminLocalState();
      restoreVisitorOrGate().then(() => showToast('管理员账号已在其他标签页退出'));
    }
  }

  function syncSharedActivity() {
    const now = Date.now();
    if (now - lastPulseReadAt < 2000) return;
    lastPulseReadAt = now;
    const pulse = readSharedPulse();
    if (!pulse) return;
    if (pulse.type === 'logout') {
      handleAdminPacket(pulse);
      return;
    }
    if (pulse.type === 'activity' && pulse.at > lastAdminActivityAt) {
      lastAdminActivityAt = pulse.at;
    }
  }

  async function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new ApiError('请求超时，请检查网络后重试', { isNetwork: true, code: 'TIMEOUT' });
      }
      throw new ApiError('网络连接失败，请检查网络后重试', { isNetwork: true });
    } finally {
      clearTimeout(timer);
    }
  }

  function isAdminIdleExpired() {
    return isAdmin && Date.now() - lastAdminActivityAt > IDLE_TIMEOUT_MS;
  }

  async function withCrossTabRefreshLock(task) {
    if (navigator.locks?.request) {
      return navigator.locks.request(REFRESH_LOCK_KEY, { mode: 'exclusive' }, task);
    }
    const owner = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      try {
        const raw = JSON.parse(localStorage.getItem(REFRESH_LOCK_KEY) || 'null');
        if (!raw || raw.until < Date.now()) {
          localStorage.setItem(REFRESH_LOCK_KEY, JSON.stringify({ owner, until: Date.now() + 8000 }));
          const confirmed = JSON.parse(localStorage.getItem(REFRESH_LOCK_KEY) || 'null');
          if (confirmed?.owner === owner) {
            try {
              return await task();
            } finally {
              const current = JSON.parse(localStorage.getItem(REFRESH_LOCK_KEY) || 'null');
              if (current?.owner === owner) localStorage.removeItem(REFRESH_LOCK_KEY);
            }
          }
        }
      } catch {
        return task();
      }
      await new Promise((resolve) => setTimeout(resolve, 60 + Math.random() * 80));
    }
    return task();
  }

  async function refreshAdminSession(session) {
    if (!session?.refresh_token) return null;
    if (refreshInFlight) return refreshInFlight;
    const epoch = sessionEpoch;

    refreshInFlight = withCrossTabRefreshLock(async () => {
      if (epoch !== sessionEpoch) {
        throw new ApiError('管理员会话已退出', { status: 401, code: 'SIGNED_OUT' });
      }
      const latest = readSession();
      const now = Math.floor(Date.now() / 1000);
      if (latest && latest.refresh_token !== session.refresh_token && latest.expires_at - now > 60) {
        return latest;
      }
      const target = latest || session;
      const res = await fetchWithTimeout(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_ANON_KEY,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ refresh_token: target.refresh_token })
      });

      if (epoch !== sessionEpoch) {
        throw new ApiError('管理员会话已退出', { status: 401, code: 'SIGNED_OUT' });
      }

      if (res.status === 400 || res.status === 401 || res.status === 403) {
        writeSession(null);
        throw new ApiError('管理员登录已过期，请重新登录', { status: res.status, code: 'AUTH_EXPIRED' });
      }
      if (!res.ok) {
        throw new ApiError(`认证服务暂时不可用 (${res.status})，请稍后重试`, { status: res.status });
      }

      const next = await res.json().catch(() => null);
      if (!next?.access_token || !next?.refresh_token) {
        throw new ApiError('认证服务返回异常，请稍后重试', { status: res.status });
      }
      if (epoch !== sessionEpoch) {
        throw new ApiError('管理员会话已退出', { status: 401, code: 'SIGNED_OUT' });
      }
      writeSession(next, Boolean(target.persisted));
      return readSession();
    }).finally(() => {
      refreshInFlight = null;
    });

    return refreshInFlight;
  }

  async function getAuthBearer(forceRefresh = false) {
    syncSharedActivity();
    if (isAdminIdleExpired()) {
      void handleIdleLogout();
      throw new ApiError('因超过 30 分钟未操作，已自动退出管理模式', { status: 401, code: 'IDLE_TIMEOUT' });
    }
    let session = readSession();
    if (!session) {
      if (isAdmin) {
        resetAdminLocalState();
        void restoreVisitorOrGate();
        throw new ApiError('管理员会话已过期或已退出，请重新登录', { status: 401, code: 'AUTH_EXPIRED' });
      }
      return '';
    }
    const now = Math.floor(Date.now() / 1000);
    if (forceRefresh || (session.expires_at && session.expires_at - now < 60)) {
      session = await refreshAdminSession(session);
    }
    return session?.access_token || '';
  }

  async function supabaseRequest(path, { method = 'GET', body, prefer, useAdminAuth = true } = {}) {
    if (!isConfigured()) {
      throw new ApiError('尚未配置 SUPABASE_URL 与 SUPABASE_ANON_KEY，请先编辑 config.js');
    }

    const doFetch = async (bearer) => {
      const headers = {
        apikey: SUPABASE_ANON_KEY
      };
      if (bearer) {
        headers.Authorization = `Bearer ${bearer}`;
      } else if (SUPABASE_ANON_KEY.startsWith('eyJ')) {
        headers.Authorization = `Bearer ${SUPABASE_ANON_KEY}`;
      }
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (prefer) headers.Prefer = prefer;

      return fetchWithTimeout(`${SUPABASE_URL}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined
      });
    };

    let bearer = useAdminAuth ? await getAuthBearer(false) : '';
    let res = await doFetch(bearer);

    if (res.status === 401 && useAdminAuth && bearer && readSession()) {
      bearer = await getAuthBearer(true);
      res = await doFetch(bearer);
    }

    const text = await res.text();
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = text;
      }
    }

    if (!res.ok) {
      const msg = payload?.message || payload?.msg || payload?.error_description || payload?.error || `请求失败 (${res.status})`;
      if ((res.status === 401 || res.status === 403) && useAdminAuth && bearer) {
        writeSession(null);
      }
      throw new ApiError(translateErrorMessage(msg), {
        status: res.status,
        code: String(payload?.code || '')
      });
    }

    return payload;
  }

  function translateErrorMessage(raw) {
    const text = String(raw || '');
    if (/Invalid login credentials/i.test(text)) return '邮箱或密码错误，请检查后重试';
    if (/Email not confirmed/i.test(text)) return '该管理员邮箱尚未确认，请在 Supabase 后台勾选 Auto Confirm User';
    if (/FORBIDDEN|row-level security|permission denied/i.test(text)) return '当前账号不在管理员白名单中或登录已过期';
    if (/5 到 20 位数字/.test(text)) return '准入 QQ 群号需为 5～20 位数字';
    if (/rate limit|too many requests|TOO_MANY/i.test(text)) return '请求过于频繁，请稍后再试';
    if (/violates check constraint/i.test(text)) return '填写内容未通过长度或格式校验，请检查必填项与图片大小';
    if (/Could not find the function/i.test(text)) return '云端数据库尚未执行最新安全补丁，请先在 Supabase SQL Editor 运行 security-patch-2.sql';
    if (/Failed to fetch|NetworkError/i.test(text)) return '网络连接失败，请检查网络或 config.js 中的 SUPABASE_URL';
    return text;
  }

  async function adminSignIn(email, password, persist = false) {
    if (isEmbeddedInFrame()) throw new ApiError('禁止在嵌入式框架中登录');
    if (!isConfigured()) {
      throw new ApiError('尚未配置 SUPABASE_URL 与 SUPABASE_ANON_KEY，请先完成 config.js 配置');
    }
    const res = await fetchWithTimeout(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_ANON_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ email, password })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data?.msg || data?.error_description || data?.message || '登录失败';
      throw new ApiError(translateErrorMessage(msg), { status: res.status, code: String(data?.error || '') });
    }
    sessionEpoch += 1;
    lastAdminActivityAt = Date.now();
    sessionStartedAt = lastAdminActivityAt;
    broadcastAdmin({ type: 'activity', at: lastAdminActivityAt });
    writeSession(data, Boolean(persist));
    return data;
  }

  function resetAdminLocalState() {
    sessionEpoch += 1;
    detailLoadSeq += 1;
    currentDetailId = '';
    detailContactRevealed = false;
    sessionStartedAt = 0;
    writeSession(null);
    isAdmin = false;
    adminEmail = '';
    adminStatusFilter = 'all';
    records = [];
    unlocked = false;
    editorCoverDraft = '';
    editorCoverThumbDraft = '';
    settingsQrDraft = '';
    detailCache.clear();
    ['editorOverlay', 'settingsOverlay', 'confirmOverlay', 'loginOverlay'].forEach((id) => {
      if (!$(id).hidden) closeOverlay(id);
    });
    $('editorForm').reset();
    $('settingsForm').reset();
    syncCoverPreviewUI();
    syncQrPreviewUI();
    $('detailContent').innerHTML = '';
    $('detailAdminActions').innerHTML = '';
    $('cards').innerHTML = '';
    syncChromeState();
    showGateView();
  }

  async function restoreVisitorOrGate() {
    records = [];
    unlocked = false;
    const saved = readSavedVisitorToken();
    if (saved) {
      try {
        const ok = await unlockPortal({ visitorToken: saved.token, remember: saved.persisted, silent: true });
        if (ok) {
          syncChromeState();
          return;
        }
      } catch {
        /* fall through to gate */
      }
    } else if (legacySessionCode) {
      try {
        const ok = await unlockPortal({ accessCode: legacySessionCode, silent: true });
        if (ok) {
          syncChromeState();
          return;
        }
      } catch {
        /* fall through to gate */
      }
    }
    syncChromeState();
    showGateView();
  }

  async function adminSignOut(silent = false) {
    const session = readSession();
    const bearer = session?.access_token || '';
    resetAdminLocalState();
    broadcastAdmin({ type: 'logout', at: Date.now() });
    if (bearer && isConfigured()) {
      fetchWithTimeout(`${SUPABASE_URL}/auth/v1/logout`, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${bearer}`
        }
      }, 5000).catch(() => {});
    }
    await restoreVisitorOrGate();
    if (!silent) showToast('已退出管理员模式');
  }

  async function handleIdleLogout() {
    if (!isAdmin || idleLogoutInFlight) return;
    idleLogoutInFlight = true;
    try {
      await adminSignOut(true);
      showToast('因超过 30 分钟未操作，已自动退出管理模式');
    } finally {
      idleLogoutInFlight = false;
    }
  }

  /* -------------------- Data Normalization & Loading -------------------- */

  function normalizeRecord(row) {
    return {
      id: String(row.id || ''),
      company: String(row.company || '').trim(),
      companyType: String(row.company_type ?? row.companyType ?? '').trim(),
      roleCategory: String(row.role_category ?? row.roleCategory ?? '').trim(),
      role: String(row.role || '').trim(),
      recruitment: Array.isArray(row.recruitment) ? row.recruitment.map((v) => String(v).trim()).filter(Boolean) : [],
      cities: Array.isArray(row.cities) ? row.cities.map((v) => String(v).trim()).filter(Boolean) : [],
      code: String(row.code || '').trim(),
      contact: row.contact === undefined || row.contact === null ? null : String(row.contact || '').trim(),
      description: String(row.description || '').trim(),
      cover: safeImageSrc(row.cover || ''),
      coverThumb: safeImageSrc(row.cover_thumb || ''),
      hasCover: Boolean(row.has_cover ?? Boolean(row.cover)),
      status: row.status === 'archived' ? 'archived' : 'active',
      createdAt: String(row.created_at || ''),
      updatedAt: String(row.updated_at || '')
    };
  }

  function applyPortalPayload(data, { remember = false } = {}) {
    isAdmin = Boolean(data.is_admin);
    const session = readSession();
    if (isAdmin) {
      sessionStartedAt = session?.started_at || sessionStartedAt || Date.now();
      lastAdminActivityAt = session?.persisted
        ? Date.now()
        : (session?.last_active_at || Date.now());
      touchSessionActivity(lastAdminActivityAt);
    }
    adminEmail = isAdmin ? (session?.email || '') : '';
    if (!isAdmin && typeof data.visitor_token === 'string' && data.visitor_token) {
      const keepPersisted = remember || Boolean(readSavedVisitorToken()?.persisted);
      saveVisitorToken(data.visitor_token, keepPersisted);
    }
    siteSettings = {
      ...DEFAULT_SETTINGS,
      ...(data.settings || {}),
      qr_image: safeImageSrc(data.settings?.qr_image || '')
    };
    records = Array.isArray(data.opportunities)
      ? data.opportunities.map(normalizeRecord)
      : [];
    detailCache.clear();
    unlocked = true;
    syncChromeState();
    renderCommunityBox();
    render();
    renderFilters();

    if (isAdmin && data.access_code_configured === false) {
      setTimeout(() => {
        openSettingsModal();
        showToast('首次登录：请先设置访客准入社团 QQ 群号');
      }, 150);
    }
  }

  function formatPortalError(result) {
    const base = result?.message || '社团 QQ 群号不正确，请确认后重试';
    const wait = Number(result?.retry_after || 0);
    if (wait > 0) {
      const mins = Math.ceil(wait / 60);
      return `${base}（约 ${mins} 分钟后可重试）`;
    }
    return base;
  }

  async function unlockPortal({ accessCode = '', visitorToken = '', remember = false, silent = false, useAdminAuth = false } = {}) {
    const cleanCode = normalizeAccessCodeInput(accessCode);
    const cleanToken = String(visitorToken || '').trim();
    let result;
    try {
      result = await supabaseRequest('/rest/v1/rpc/get_portal_data', {
        method: 'POST',
        body: { p_access_code: cleanCode, p_visitor_token: cleanToken, p_remember: Boolean(remember) },
        useAdminAuth
      });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'PGRST202') {
        result = await supabaseRequest('/rest/v1/rpc/get_portal_data', {
          method: 'POST',
          body: { p_access_code: cleanCode },
          useAdminAuth
        });
      } else {
        throw err;
      }
    }

    if (!result || !result.ok) {
      if (cleanToken && result?.error === 'INVALID_CODE') {
        clearSavedVisitorToken();
      }
      if (!silent) {
        const errEl = $('gateError');
        errEl.textContent = formatPortalError(result);
        errEl.hidden = false;
      }
      return false;
    }

    if (!result.is_admin && !result.visitor_token && cleanCode) {
      legacySessionCode = cleanCode;
    }
    $('gateError').hidden = true;
    applyPortalPayload(result, { remember });
    showHomeView();
    return true;
  }

  async function loadFullOpportunity(id, { force = false } = {}) {
    if (!force && detailCache.has(id)) return detailCache.get(id);
    const wasAdmin = isAdmin;
    const epoch = sessionEpoch;

    let full = null;
    if (wasAdmin) {
      const rows = await supabaseRequest(`/rest/v1/opportunities?id=eq.${encodeURIComponent(id)}&select=*`);
      if (!isAdmin || epoch !== sessionEpoch) {
        throw new ApiError('已退出管理模式', { status: 401, code: 'SIGNED_OUT' });
      }
      if (!Array.isArray(rows) || !rows[0]) {
        throw new ApiError('记录不存在或当前账号已无管理员权限，请重新登录', { status: 403, code: 'RLS_BLOCKED' });
      }
      full = normalizeRecord(rows[0]);
    } else {
      let result;
      try {
        result = await supabaseRequest('/rest/v1/rpc/get_opportunity_detail', {
          method: 'POST',
          body: { p_id: id, p_access_code: legacySessionCode, p_visitor_token: currentVisitorToken },
          useAdminAuth: false
        });
      } catch (err) {
        if (err instanceof ApiError && err.code === 'PGRST202') return null;
        throw err;
      }
      if (isAdmin !== wasAdmin || epoch !== sessionEpoch) {
        throw new ApiError('会话状态已变更，请重新打开', { code: 'STALE_REQUEST' });
      }
      if (!result?.ok || !result.opportunity) {
        if (result?.error === 'INVALID_CODE') {
          clearSavedVisitorToken();
          unlocked = false;
          records = [];
          syncChromeState();
          showGateView();
          $('gateError').textContent = '验证状态已过期或群号已更新，请重新输入社团 QQ 群号';
          $('gateError').hidden = false;
        }
        throw new ApiError(formatPortalError(result), { code: String(result?.error || '') });
      }
      if (result.visitor_token) {
        saveVisitorToken(result.visitor_token, Boolean(readSavedVisitorToken()?.persisted));
      }
      full = normalizeRecord(result.opportunity);
    }

    detailCache.set(id, full);
    records = records.map((r) => (r.id === id ? { ...r, ...full } : r));
    return full;
  }

  /* -------------------- Image Compression (Client-Side WebP) -------------------- */

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('读取图片文件失败'));
      reader.readAsDataURL(file);
    });
  }

  function loadImageElement(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('不支持的图片格式或图片已损坏'));
      img.src = src;
    });
  }

  async function decodeSafeImageFile(file) {
    if (!file) return null;
    if (file.size > 10 * 1024 * 1024) {
      throw new Error('原始图片不能超过 10 MB');
    }
    const rawDataUrl = await readFileAsDataUrl(file);
    const img = await loadImageElement(rawDataUrl);
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (!width || !height) throw new Error('无法识别图片尺寸');
    if (width * height > MAX_IMAGE_PIXELS) {
      throw new Error('图片分辨率过大（超过 4000 万像素），请缩小后再上传');
    }
    return img;
  }

  function encodeImageVariant(img, { maxSide, quality, maxChars, crisp = false }) {
    const encodeAt = (limitSide, q, preferLossless = false) => {
      let width = img.naturalWidth || img.width;
      let height = img.naturalHeight || img.height;
      if (Math.max(width, height) > limitSide) {
        const ratio = limitSide / Math.max(width, height);
        width = Math.max(1, Math.round(width * ratio));
        height = Math.max(1, Math.round(height * ratio));
      }

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = !crisp;
      ctx.imageSmoothingQuality = 'high';
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);

      if (preferLossless) {
        const losslessWebp = canvas.toDataURL('image/webp', 1);
        const png = canvas.toDataURL('image/png');
        const bestLossless = losslessWebp.startsWith('data:image/webp') && losslessWebp.length <= png.length
          ? losslessWebp
          : png;
        if (bestLossless.length <= maxChars) return bestLossless;
      }

      let out = canvas.toDataURL('image/webp', q);
      if (!out.startsWith('data:image/webp')) {
        out = canvas.toDataURL(preferLossless ? 'image/png' : 'image/jpeg', q);
      }
      return out;
    };

    let compressed = encodeAt(maxSide, quality, crisp);
    if (compressed.length > maxChars) {
      compressed = encodeAt(Math.round(maxSide * 0.72), Math.min(quality, 0.68), false);
    }
    if (compressed.length > maxChars) {
      throw new Error('图片内容过于复杂，压缩后仍超出大小限制，请裁剪后重试');
    }
    const clean = safeImageSrc(compressed);
    if (!clean) throw new Error('图片编码格式异常');
    return clean;
  }

  async function compressImageFile(file, { maxSide = 960, quality = 0.82, maxChars = 220000, crisp = false } = {}) {
    const img = await decodeSafeImageFile(file);
    if (!img) return '';
    return encodeImageVariant(img, { maxSide, quality, maxChars, crisp });
  }

  async function prepareCoverImages(file) {
    const img = await decodeSafeImageFile(file);
    if (!img) return { cover: '', coverThumb: '' };
    return {
      cover: encodeImageVariant(img, { maxSide: 960, quality: 0.82, maxChars: 240000 }),
      coverThumb: encodeImageVariant(img, { maxSide: 360, quality: 0.72, maxChars: 50000 })
    };
  }

  /* -------------------- View & Rendering -------------------- */

  function syncBodyModalClass() {
    const anyOverlayOpen = [...document.querySelectorAll('.overlay')].some((el) => !el.hidden);
    const lightboxOpen = !$('lightbox').hidden;
    document.body.classList.toggle('modal-open', anyOverlayOpen || lightboxOpen);
  }

  function openOverlay(id) {
    lastFocus = document.activeElement;
    $(id).hidden = false;
    syncBodyModalClass();
    setTimeout(() => $(id).querySelector('input, select, textarea, button')?.focus(), 0);
  }

  function closeOverlay(id) {
    $(id).hidden = true;
    if (id === 'loginOverlay') {
      $('loginPassword').value = '';
    }
    syncBodyModalClass();
    lastFocus?.focus?.();
  }

  function openLightbox(src, altText = '大图预览') {
    const safe = safeImageSrc(src);
    if (!safe) return;
    $('lightboxImage').src = safe;
    $('lightboxImage').alt = altText;
    $('lightbox').hidden = false;
    syncBodyModalClass();
  }

  function closeLightbox() {
    $('lightbox').hidden = true;
    $('lightboxImage').removeAttribute('src');
    syncBodyModalClass();
  }

  function showGateView() {
    detailLoadSeq += 1;
    $('gateCodeInput').value = '';
    $('gateView').hidden = false;
    $('homeView').hidden = true;
    $('detailView').hidden = true;
    currentDetailId = '';
  }

  function showHomeView() {
    $('gateView').hidden = true;
    $('detailView').hidden = true;
    $('homeView').hidden = false;
    currentDetailId = '';
  }

  function syncChromeState() {
    $('adminTopbar').hidden = !isAdmin;
    $('adminStatusTabs').hidden = !isAdmin;
    $('detailAdminActions').hidden = !isAdmin;
    const masked = maskEmail(adminEmail);
    $('adminBadge').textContent = masked ? `管理模式 · ${masked}` : '管理员模式';
    $('footerAdminBtn').textContent = isAdmin ? '已登录管理端' : '管理员入口';
    $('visitorLockBtn').hidden = !unlocked || isAdmin;

    document.querySelectorAll('[data-status-tab]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.statusTab === adminStatusFilter);
    });
  }

  function renderCommunityBox() {
    $('communityTitle').textContent = siteSettings.notice_title || DEFAULT_SETTINGS.notice_title;
    $('communityBody').textContent = siteSettings.notice_body || DEFAULT_SETTINGS.notice_body;

    const qrBtn = $('communityQrBtn');
    const qrSrc = safeImageSrc(siteSettings.qr_image);
    if (qrSrc) {
      qrBtn.classList.add('has-image');
      qrBtn.innerHTML = `<img src="${esc(qrSrc)}" alt="${esc(siteSettings.qr_caption || '社团群二维码')}">`;
    } else {
      qrBtn.classList.remove('has-image');
      qrBtn.textContent = siteSettings.qr_caption || '社团群二维码';
    }
  }

  function dynamicGroups() {
    const citySet = new Set(BASE_GROUPS.cities.options);
    records.forEach((item) => {
      if (!isAdmin && item.status !== 'active') return;
      item.cities.forEach((c) => {
        if (c) citySet.add(c);
      });
    });
    return {
      ...BASE_GROUPS,
      cities: { title: BASE_GROUPS.cities.title, options: [...citySet] }
    };
  }

  function matches(item) {
    if (!isAdmin && item.status !== 'active') return false;
    if (isAdmin && adminStatusFilter !== 'all' && item.status !== adminStatusFilter) return false;

    if (query) {
      const haystack = [
        item.company,
        item.companyType,
        item.recruitment.join(' '),
        item.role,
        item.roleCategory,
        item.cities.join(' '),
        item.description,
        item.code
      ].join(' ').toLowerCase();
      if (!haystack.includes(query.toLowerCase())) return false;
    }

    return Object.entries(filters).every(
      ([key, selected]) => !selected.length || selected.some((val) => item[key].includes(val))
    );
  }

  function visibleRecords() {
    return records.filter(matches);
  }

  function activeFilterCount() {
    return Object.values(filters).reduce((sum, list) => sum + list.length, 0);
  }

  function coverMarkup(item, { list = false } = {}) {
    const themeClass = coverThemeClass(item.company);
    const safeCover = safeImageSrc(list ? (item.coverThumb || item.cover) : (item.cover || item.coverThumb));
    const visual = safeCover
      ? `<img src="${esc(safeCover)}" alt="${esc(item.company)}内推封面"${list ? ' loading="lazy"' : ''}>`
      : `<span class="cover-initial">${esc(item.company.slice(0, 1) || 'G')}</span><span class="cover-word">GAMEBRIDGE · 内推机会</span>`;

    const leftTag = item.status === 'archived'
      ? '<span class="corner-tag archived-pill">已下架</span>'
      : `<span class="corner-tag">${esc(item.recruitment.join(' / '))}</span>`;

    return `<div class="cover ${themeClass}">${visual}<div class="corner-tags">${leftTag}<span class="corner-tag">${esc(item.cities.join(' · '))}</span></div></div>`;
  }

  function render() {
    if (!unlocked) return;

    const list = visibleRecords();
    const count = activeFilterCount();
    $('filterCount').hidden = !count;
    $('filterCount').textContent = String(count);
    $('resetAll').hidden = !count && !query;

    if (isAdmin) {
      const activeTotal = records.filter((r) => r.status === 'active').length;
      const archivedTotal = records.filter((r) => r.status === 'archived').length;
      $('resultCount').innerHTML = `当前显示 <strong>${list.length}</strong> 条（上架中 ${activeTotal} · 已下架 ${archivedTotal}）`;
    } else {
      $('resultCount').innerHTML = `共找到 <strong>${list.length}</strong> 条有效内推`;
    }

    if (!list.length) {
      const hasAnyRecords = isAdmin ? records.length > 0 : records.some((r) => r.status === 'active');
      $('cards').innerHTML = hasAnyRecords
        ? `<div class="empty">
            <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.7"/><path d="m15.5 15.5 4.3 4.3M8 10.5h5"/></svg>
            <h2>暂时没有匹配的内推</h2>
            <p>试试减少筛选条件，或更换搜索关键词。</p>
            <button class="btn" type="button" id="emptyReset">清除搜索与筛选</button>
          </div>`
        : `<div class="empty">
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M8 12h8"/></svg>
            <h2>暂未发布内推机会</h2>
            <p>${isAdmin ? '点击右上角“发布内推”即可添加第一条内推信息。' : '管理员正在整理最新内推机会，请稍后再来查看。'}</p>
            ${isAdmin ? '<button class="btn primary" type="button" id="emptyCreateBtn">立即发布第一条内推</button>' : ''}
          </div>`;
      return;
    }

    $('cards').innerHTML = list.map((item) => {
      const archivedClass = item.status === 'archived' ? ' is-archived' : '';
      const toggleLabel = item.status === 'archived' ? '重新上架' : '下架';
      const adminBar = isAdmin
        ? `<div class="card-admin-bar">
            <button class="btn small" type="button" data-admin-edit="${esc(item.id)}">编辑</button>
            <button class="btn small" type="button" data-admin-toggle="${esc(item.id)}">${toggleLabel}</button>
            <button class="btn small danger" type="button" data-admin-delete="${esc(item.id)}">删除</button>
          </div>`
        : '';

      return `<article class="opportunity${archivedClass}">
        <button class="cover-button" type="button" data-detail="${esc(item.id)}" aria-label="查看${esc(item.company)}${esc(item.role)}详情">${coverMarkup(item, { list: true })}</button>
        <div class="card-body">
          <div class="company-line"><span>${esc(item.company)}</span><span>${esc(item.companyType)}</span></div>
          <button class="card-title" type="button" data-detail="${esc(item.id)}">${esc(item.role)}</button>
          <div class="card-meta">
            ${item.status === 'archived' ? '<span class="meta-tag warn">已下架</span>' : ''}
            <span class="meta-tag">${esc(item.roleCategory)}</span>
            ${item.recruitment.map((val) => `<span class="meta-tag">${esc(val)}</span>`).join('')}
          </div>
          <div class="code-row">
            <span class="code-label">内推码</span>
            <span class="code">${esc(item.code)}</span>
            <button class="copy-btn" type="button" data-copy="${esc(item.code)}">复制</button>
          </div>
          ${adminBar}
        </div>
      </article>`;
    }).join('');
  }

  function renderFilters() {
    const groups = dynamicGroups();
    $('filterGroups').innerHTML = Object.entries(groups).map(([key, group]) => `
      <section class="filter-group">
        <div class="filter-group-head"><h3>${esc(group.title)}</h3><span>多选 · 并集</span></div>
        <div class="filter-options">
          <button class="filter-option all" type="button" data-group="${esc(key)}" data-value="" aria-pressed="${!filters[key].length}">
            ${!filters[key].length ? '<svg viewBox="0 0 24 24"><path d="m5 12 4 4L19 6"/></svg>' : ''}全部
          </button>
          ${group.options.map((value) => {
            const selected = filters[key].includes(value);
            return `<button class="filter-option" type="button" data-group="${esc(key)}" data-value="${esc(value)}" aria-pressed="${selected}">
              ${selected ? '<svg viewBox="0 0 24 24"><path d="m5 12 4 4L19 6"/></svg>' : ''}${esc(value)}
            </button>`;
          }).join('')}
        </div>
      </section>
    `).join('');
    $('applyFilters').textContent = `查看 ${visibleRecords().length} 条结果`;
  }

  function renderDetailContent(item, { loading = false } = {}) {
    const detailAdmin = $('detailAdminActions');
    if (isAdmin) {
      const toggleLabel = item.status === 'archived' ? '重新上架' : '下架';
      detailAdmin.hidden = false;
      detailAdmin.innerHTML = `
        <button class="btn small" type="button" data-admin-edit="${esc(item.id)}">编辑</button>
        <button class="btn small" type="button" data-admin-toggle="${esc(item.id)}">${toggleLabel}</button>
        <button class="btn small danger" type="button" data-admin-delete="${esc(item.id)}">删除</button>
      `;
    } else {
      detailAdmin.hidden = true;
      detailAdmin.innerHTML = '';
    }

    const statusText = item.status === 'archived' ? '已下架（仅管理员可见）' : '社团管理团队维护';
    const contactReady = typeof item.contact === 'string';
    const contactText = contactReady
      ? (detailContactRevealed ? item.contact : maskContact(item.contact))
      : (loading ? '正在安全加载联系方式…' : '联系方式暂不可用');

    $('detailContent').innerHTML = `
      <div class="detail-layout">
        <div class="detail-poster">
          <button class="poster-open" type="button" id="openPoster" aria-label="放大查看内推封面">${coverMarkup(item)}</button>
          <span class="zoom-hint">
            <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.7"/><path d="m15.5 15.5 4.3 4.3M10.5 8v5M8 10.5h5"/></svg>
            点击封面放大查看
          </span>
        </div>
        <article class="detail-content">
          <p class="detail-company">${esc(item.company)} · ${esc(item.companyType)}</p>
          <h1>${esc(item.role)}</h1>
          <div class="info-grid">
            <div class="info-item"><span>招聘岗位</span><strong>${esc(item.roleCategory)}</strong></div>
            <div class="info-item"><span>招聘类型</span><strong>${esc(item.recruitment.join(' / '))}</strong></div>
            <div class="info-item"><span>Base</span><strong>${esc(item.cities.join('、'))}</strong></div>
            <div class="info-item"><span>状态来源</span><strong>${esc(statusText)}</strong></div>
          </div>
          <div class="detail-actions">
            <div class="copy-field">
              <label>内推码 / 投递链接</label>
              <div class="copy-field-row">
                <span class="copy-field-value code">${esc(item.code)}</span>
                <button class="copy-btn" type="button" data-copy="${esc(item.code)}">复制</button>
              </div>
            </div>
            <div class="copy-field">
              <label>联系方式（默认脱敏防窥屏）</label>
              <div class="copy-field-row">
                <span class="copy-field-value" id="detailContactText">${esc(contactText)}</span>
                <div class="copy-field-btns">
                  <button class="copy-btn ghost" type="button" id="toggleContactBtn"${contactReady ? '' : ' disabled'}>${detailContactRevealed ? '隐藏' : '显示'}</button>
                  <button class="copy-btn" type="button" data-copy="${esc(item.contact || '')}"${contactReady ? '' : ' disabled'}>复制</button>
                </div>
              </div>
            </div>
          </div>
          <section class="detail-section">
            <h2>具体描述</h2>
            <p>${esc(item.description)}</p>
          </section>
        </article>
      </div>
    `;

    if (contactReady) {
      $('toggleContactBtn').addEventListener('click', () => {
        detailContactRevealed = !detailContactRevealed;
        $('detailContactText').textContent = detailContactRevealed ? item.contact : maskContact(item.contact);
        $('toggleContactBtn').textContent = detailContactRevealed ? '隐藏' : '显示';
      });
    }

    $('openPoster').addEventListener('click', () => {
      if (item.cover) {
        openLightbox(item.cover, `${item.company}内推封面`);
      } else if (loading && item.hasCover) {
        showToast('高清封面加载中，请稍候');
      } else {
        showToast('当前为默认渐变封面，暂无大图');
      }
    });
  }

  function openDetail(id) {
    const item = records.find((record) => record.id === id);
    if (!item) return;
    const seq = ++detailLoadSeq;
    currentDetailId = item.id;
    detailContactRevealed = false;
    $('homeView').hidden = true;
    $('detailView').hidden = false;

    const needsLoad = item.contact === null || (item.hasCover && !item.cover);
    renderDetailContent(item, { loading: needsLoad });
    window.scrollTo({ top: 0, behavior: 'smooth' });

    if (needsLoad) {
      loadFullOpportunity(id).then((full) => {
        if (seq !== detailLoadSeq || currentDetailId !== id || !full) return;
        renderDetailContent(records.find((r) => r.id === id) || full);
      }).catch((err) => {
        if (seq !== detailLoadSeq) return;
        showToast(err.message || '详情加载失败');
        const latest = records.find((r) => r.id === id);
        if (latest && currentDetailId === id) renderDetailContent(latest, { loading: false });
      });
    }
  }

  function goHome() {
    detailLoadSeq += 1;
    currentDetailId = '';
    if (!unlocked) {
      showGateView();
      return;
    }
    showHomeView();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function resetSearchFilters() {
    query = '';
    $('searchInput').value = '';
    Object.keys(filters).forEach((key) => {
      filters[key] = [];
    });
    render();
    renderFilters();
  }

  /* -------------------- Admin CRUD Operations -------------------- */

  function syncCoverPreviewUI() {
    const safe = safeImageSrc(editorCoverDraft);
    if (safe) {
      $('coverPreviewImg').src = safe;
      $('coverPreviewRow').hidden = false;
    } else {
      $('coverPreviewImg').removeAttribute('src');
      $('coverPreviewRow').hidden = true;
    }
  }

  function openCreateModal() {
    if (!isAdmin || isEmbeddedInFrame()) return;
    $('editorForm').reset();
    $('editorId').value = '';
    $('editorTitle').textContent = '发布内推';
    $('editorSubmitBtn').textContent = '立即发布';
    $('statusSelect').value = 'active';
    $('editorErrorWrap').hidden = true;
    editorCoverDraft = '';
    editorCoverThumbDraft = '';
    syncCoverPreviewUI();
    openOverlay('editorOverlay');
  }

  async function openEditModal(id) {
    if (!isAdmin || isEmbeddedInFrame()) return;
    const base = records.find((r) => r.id === id);
    if (!base) return;

    let item = base;
    try {
      const full = await loadFullOpportunity(id, { force: true });
      if (full) item = full;
    } catch (err) {
      showToast(err.message || '加载最新内推数据失败');
      if (err instanceof ApiError && (err.status === 403 || err.code === 'RLS_BLOCKED')) {
        await adminSignOut(true);
      }
      return;
    }

    $('editorForm').reset();
    $('editorId').value = item.id;
    $('editorTitle').textContent = '编辑内推';
    $('editorSubmitBtn').textContent = '保存修改';
    $('company').value = item.company;
    $('companyType').value = item.companyType;
    $('roleCategory').value = item.roleCategory;
    $('role').value = item.role;
    $('cities').value = item.cities.join('、');
    $('statusSelect').value = item.status;
    $('code').value = item.code;
    $('contact').value = item.contact || '';
    $('description').value = item.description;

    document.querySelectorAll('#editorForm input[name="recruitment"]').forEach((box) => {
      box.checked = item.recruitment.includes(box.value);
    });

    $('editorErrorWrap').hidden = true;
    editorCoverDraft = item.cover || '';
    editorCoverThumbDraft = item.coverThumb || '';
    syncCoverPreviewUI();
    openOverlay('editorOverlay');
  }

  async function saveOpportunityRow(editingId, payload) {
    const path = editingId
      ? `/rest/v1/opportunities?id=eq.${encodeURIComponent(editingId)}`
      : '/rest/v1/opportunities';
    const method = editingId ? 'PATCH' : 'POST';
    try {
      return await supabaseRequest(path, { method, body: payload, prefer: 'return=representation' });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'PGRST204' && 'cover_thumb' in payload) {
        const { cover_thumb: _omit, ...legacyPayload } = payload;
        return supabaseRequest(path, { method, body: legacyPayload, prefer: 'return=representation' });
      }
      throw err;
    }
  }

  async function handleEditorSubmit(event) {
    event.preventDefault();
    if (!isAdmin || isEmbeddedInFrame()) return;

    const errWrap = $('editorErrorWrap');
    const errEl = $('editorError');
    errWrap.hidden = true;

    const formData = new FormData(event.target);
    const recruitment = formData.getAll('recruitment').map(String);
    if (!recruitment.length) {
      errEl.textContent = '请至少勾选一种招聘类型（实习 / 校招 / 社招）';
      errWrap.hidden = false;
      return;
    }

    const rawCities = String(formData.get('cities') || '')
      .split(/[、,，/;\s]+/)
      .map((v) => v.trim().slice(0, 24))
      .filter(Boolean);
    const cities = [...new Set(rawCities)].slice(0, 20);
    if (!cities.length) {
      errEl.textContent = '请至少填写一个工作城市';
      errWrap.hidden = false;
      return;
    }

    const submitBtn = $('editorSubmitBtn');
    const originalText = submitBtn.textContent;
    submitBtn.disabled = true;
    submitBtn.textContent = '保存中…';

    try {
      let cover = editorCoverDraft;
      let coverThumb = editorCoverThumbDraft;
      const newFile = $('coverImage').files[0];
      if (newFile) {
        const prepared = await prepareCoverImages(newFile);
        cover = prepared.cover;
        coverThumb = prepared.coverThumb;
      }

      const payload = {
        company: String(formData.get('company') || '').trim(),
        company_type: String(formData.get('companyType') || '').trim(),
        role_category: String(formData.get('roleCategory') || '').trim(),
        role: String(formData.get('role') || '').trim(),
        recruitment,
        cities,
        code: String(formData.get('code') || '').trim(),
        contact: String(formData.get('contact') || '').trim(),
        description: String(formData.get('description') || '').trim(),
        cover: cover || '',
        cover_thumb: cover ? (coverThumb || cover) : '',
        status: formData.get('status') === 'archived' ? 'archived' : 'active'
      };

      const editingId = String($('editorId').value || '').trim();
      const rows = await saveOpportunityRow(editingId, payload);
      if (!Array.isArray(rows) || !rows[0]) {
        throw new ApiError('保存未生效：记录不存在或管理员权限已失效，请重新登录后再试', { status: 403, code: 'RLS_BLOCKED' });
      }
      const savedRecord = normalizeRecord(rows[0]);
      detailCache.set(savedRecord.id, savedRecord);
      if (editingId) {
        records = records.map((r) => (r.id === editingId ? savedRecord : r));
      } else {
        records.unshift(savedRecord);
      }
      closeOverlay('editorOverlay');
      render();
      renderFilters();
      if (editingId && currentDetailId === editingId) {
        openDetail(editingId);
      } else if (!editingId && currentDetailId) {
        goHome();
      }
      showToast(editingId ? '内推信息已更新' : '新内推已发布');
    } catch (err) {
      errEl.textContent = err.message || '保存失败，请重试';
      errWrap.hidden = false;
      if (err instanceof ApiError && (err.status === 401 || err.status === 403 || err.code === 'RLS_BLOCKED')) {
        await adminSignOut(true);
      }
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = originalText;
    }
  }

  async function toggleOpportunityStatus(id) {
    if (!isAdmin || isEmbeddedInFrame()) return;
    const item = records.find((r) => r.id === id);
    if (!item) return;

    const nextStatus = item.status === 'archived' ? 'active' : 'archived';
    try {
      const rows = await supabaseRequest(`/rest/v1/opportunities?id=eq.${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: { status: nextStatus },
        prefer: 'return=representation'
      });
      if (!Array.isArray(rows) || !rows[0]) {
        throw new ApiError('操作未生效：记录不存在或管理员权限已失效，请重新登录', { status: 403, code: 'RLS_BLOCKED' });
      }
      const updated = normalizeRecord(rows[0]);
      detailCache.set(id, updated);
      records = records.map((r) => (r.id === id ? updated : r));
      render();
      if (currentDetailId === id) openDetail(id);
      showToast(nextStatus === 'active' ? '已重新上架' : '已下架隐藏');
    } catch (err) {
      showToast(err.message || '状态更新失败');
      if (err instanceof ApiError && (err.status === 401 || err.status === 403 || err.code === 'RLS_BLOCKED')) {
        await adminSignOut(true);
      }
    }
  }

  function confirmDeleteOpportunity(id) {
    if (!isAdmin || isEmbeddedInFrame()) return;
    const item = records.find((r) => r.id === id);
    if (!item) return;

    $('confirmMessage').textContent = `确定要彻底删除「${item.company} · ${item.role}」吗？`;
    pendingConfirmAction = async () => {
      const btn = $('confirmOkBtn');
      btn.disabled = true;
      btn.textContent = '删除中…';
      try {
        const rows = await supabaseRequest(`/rest/v1/opportunities?id=eq.${encodeURIComponent(id)}`, {
          method: 'DELETE',
          prefer: 'return=representation'
        });
        if (!Array.isArray(rows) || !rows[0]) {
          throw new ApiError('删除未生效：记录不存在或管理员权限已失效，请重新登录', { status: 403, code: 'RLS_BLOCKED' });
        }
        detailCache.delete(id);
        records = records.filter((r) => r.id !== id);
        closeOverlay('confirmOverlay');
        if (currentDetailId === id) showHomeView();
        render();
        renderFilters();
        showToast('已删除该条内推');
      } catch (err) {
        showToast(err.message || '删除失败');
        if (err instanceof ApiError && (err.status === 401 || err.status === 403 || err.code === 'RLS_BLOCKED')) {
          closeOverlay('confirmOverlay');
          await adminSignOut(true);
        }
      } finally {
        btn.disabled = false;
        btn.textContent = '确认删除';
      }
    };
    openOverlay('confirmOverlay');
  }

  /* -------------------- Admin Site & Passcode Settings -------------------- */

  function syncQrPreviewUI() {
    const safe = safeImageSrc(settingsQrDraft);
    if (safe) {
      $('qrPreviewImg').src = safe;
      $('qrPreviewRow').hidden = false;
    } else {
      $('qrPreviewImg').removeAttribute('src');
      $('qrPreviewRow').hidden = true;
    }
  }

  function openSettingsModal() {
    if (!isAdmin || isEmbeddedInFrame()) return;
    $('settingsForm').reset();
    $('newAccessCode').value = '';
    $('noticeTitleInput').value = siteSettings.notice_title || DEFAULT_SETTINGS.notice_title;
    $('noticeBodyInput').value = siteSettings.notice_body || DEFAULT_SETTINGS.notice_body;
    $('qrCaptionInput').value = siteSettings.qr_caption || DEFAULT_SETTINGS.qr_caption;
    $('settingsError').hidden = true;
    settingsQrDraft = siteSettings.qr_image || '';
    syncQrPreviewUI();
    openOverlay('settingsOverlay');
  }

  async function handleSettingsSubmit(event) {
    event.preventDefault();
    if (!isAdmin || isEmbeddedInFrame()) return;

    const errEl = $('settingsError');
    errEl.hidden = true;

    const newCode = normalizeAccessCodeInput($('newAccessCode').value);
    if (newCode && !/^\d{5,20}$/.test(newCode)) {
      errEl.textContent = '准入 QQ 群号需为 5～20 位数字';
      errEl.hidden = false;
      return;
    }

    const noticeTitle = String($('noticeTitleInput').value || '').trim();
    const noticeBody = String($('noticeBodyInput').value || '').trim();
    const qrCaption = String($('qrCaptionInput').value || '').trim();
    if (!noticeTitle || !noticeBody || !qrCaption) {
      errEl.textContent = '信息栏标题、说明与占位文字均不能为空';
      errEl.hidden = false;
      return;
    }

    const btn = $('settingsSubmitBtn');
    btn.disabled = true;
    btn.textContent = '保存中…';

    try {
      let qrImage = settingsQrDraft;
      const qrFile = $('qrImageInput').files[0];
      if (qrFile) {
        qrImage = await compressImageFile(qrFile, { maxSide: 640, quality: 0.92, maxChars: 200000, crisp: true });
      }

      let nextRow;
      try {
        const result = await supabaseRequest('/rest/v1/rpc/admin_save_settings', {
          method: 'POST',
          body: {
            p_new_code: newCode,
            p_notice_title: noticeTitle,
            p_notice_body: noticeBody,
            p_qr_caption: qrCaption,
            p_qr_image: qrImage || ''
          }
        });
        nextRow = result?.settings;
      } catch (err) {
        if (!(err instanceof ApiError && err.code === 'PGRST202')) throw err;
        if (newCode) {
          await supabaseRequest('/rest/v1/rpc/admin_update_access_code', {
            method: 'POST',
            body: { p_new_code: newCode }
          });
        }
        const settingsPayload = {
          id: 1,
          notice_title: noticeTitle,
          notice_body: noticeBody,
          qr_caption: qrCaption,
          qr_image: qrImage || ''
        };
        const saved = await supabaseRequest('/rest/v1/site_settings?on_conflict=id', {
          method: 'POST',
          body: settingsPayload,
          prefer: 'resolution=merge-duplicates,return=representation'
        });
        nextRow = Array.isArray(saved) && saved[0] ? saved[0] : settingsPayload;
      }

      siteSettings = {
        ...DEFAULT_SETTINGS,
        ...(nextRow || {}),
        qr_image: safeImageSrc(nextRow?.qr_image || '')
      };
      renderCommunityBox();
      closeOverlay('settingsOverlay');
      showToast(newCode ? '站点信息与准入群号已更新' : '站点信息已更新');
    } catch (err) {
      errEl.textContent = err.message || '保存设置失败';
      errEl.hidden = false;
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        await adminSignOut(true);
      }
    } finally {
      btn.disabled = false;
      btn.textContent = '保存设置';
    }
  }

  /* -------------------- Event Listeners -------------------- */

  function bindEvents() {
    $('brandHome').addEventListener('click', (event) => {
      event.preventDefault();
      goHome();
    });

    // Visitor Gate
    $('gateForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      $('gateError').hidden = true;
      const code = normalizeAccessCodeInput($('gateCodeInput').value);
      if (!code) return;

      const btn = $('gateSubmitBtn');
      btn.disabled = true;
      btn.textContent = '验证中…';
      try {
        const ok = await unlockPortal({
          accessCode: code,
          remember: $('gateRemember').checked,
          silent: false,
          useAdminAuth: false
        });
        if (ok) {
          $('gateCodeInput').value = '';
          showToast('验证通过，欢迎进入 GameBridge');
        }
      } catch (err) {
        $('gateError').textContent = err.message || '验证失败，请稍后再试';
        $('gateError').hidden = false;
      } finally {
        btn.disabled = false;
        btn.textContent = '验证并进入';
      }
    });

    // Visitor lock button
    $('visitorLockBtn').addEventListener('click', () => {
      clearSavedVisitorToken();
      detailCache.clear();
      detailLoadSeq += 1;
      records = [];
      unlocked = false;
      syncChromeState();
      showGateView();
      showToast('已清除本机验证状态');
    });

    // Open Admin Login
    const openLogin = () => {
      if (isAdmin) {
        showToast('当前已处于管理员模式');
        return;
      }
      $('gateCodeInput').value = '';
      $('loginForm').reset();
      $('loginError').hidden = true;
      openOverlay('loginOverlay');
    };
    $('gateAdminLoginBtn').addEventListener('click', openLogin);
    $('footerAdminBtn').addEventListener('click', openLogin);

    // Submit Admin Login
    $('loginForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      const errEl = $('loginError');
      errEl.hidden = true;

      const email = String($('loginEmail').value || '').trim();
      const password = String($('loginPassword').value || '');
      const persist = Boolean($('loginPersist').checked);
      // 立即清空密码框 DOM 值，缩短明文密码在页面内存中的驻留窗口
      $('loginPassword').value = '';

      const btn = $('loginSubmitBtn');
      btn.disabled = true;
      btn.textContent = '登录中…';

      try {
        await adminSignIn(email, password, persist);
        const ok = await unlockPortal({ useAdminAuth: true, silent: true });
        if (!ok || !isAdmin) {
          await adminSignOut(true);
          throw new ApiError('该账号不在管理员白名单（admin_users）中');
        }
        closeOverlay('loginOverlay');
        showToast('已进入管理员模式');
      } catch (err) {
        errEl.textContent = err.message || '登录失败';
        errEl.hidden = false;
      } finally {
        btn.disabled = false;
        btn.textContent = '登录';
      }
    });

    // Admin topbar buttons
    $('openCreate').addEventListener('click', openCreateModal);
    $('openSettings').addEventListener('click', openSettingsModal);
    $('adminLogoutBtn').addEventListener('click', () => adminSignOut(false));

    // Admin status tabs
    $('adminStatusTabs').addEventListener('click', (event) => {
      const tab = event.target.closest('[data-status-tab]');
      if (!tab) return;
      adminStatusFilter = tab.dataset.statusTab;
      syncChromeState();
      render();
      renderFilters();
    });

    // Community QR lightbox
    $('communityQrBtn').addEventListener('click', () => {
      const qrSrc = safeImageSrc(siteSettings.qr_image);
      if (qrSrc) {
        openLightbox(qrSrc, siteSettings.qr_caption || '社团群二维码');
      } else if (isAdmin) {
        openSettingsModal();
      } else {
        showToast('管理员暂未上传群二维码');
      }
    });

    // Search & Filter
    $('searchInput').addEventListener('input', (event) => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        query = event.target.value.trim();
        render();
        if (!$('filterOverlay').hidden) renderFilters();
      }, 120);
    });

    $('openFilters').addEventListener('click', () => {
      renderFilters();
      openOverlay('filterOverlay');
    });

    $('filterGroups').addEventListener('click', (event) => {
      const button = event.target.closest('[data-group]');
      if (!button) return;
      const key = button.dataset.group;
      const value = button.dataset.value;
      if (!value) {
        filters[key] = [];
      } else {
        filters[key] = filters[key].includes(value)
          ? filters[key].filter((item) => item !== value)
          : [...filters[key], value];
      }
      renderFilters();
    });

    $('applyFilters').addEventListener('click', () => {
      render();
      closeOverlay('filterOverlay');
    });

    $('clearFilters').addEventListener('click', () => {
      Object.keys(filters).forEach((key) => {
        filters[key] = [];
      });
      renderFilters();
    });

    $('resetAll').addEventListener('click', resetSearchFilters);
    $('detailBack').addEventListener('click', goHome);

    // Editor & Settings Forms
    $('editorForm').addEventListener('submit', handleEditorSubmit);
    $('clearCoverBtn').addEventListener('click', () => {
      editorCoverDraft = '';
      editorCoverThumbDraft = '';
      $('coverImage').value = '';
      syncCoverPreviewUI();
    });
    $('coverImage').addEventListener('change', async (event) => {
      const file = event.target.files[0];
      if (!file) return;
      try {
        const prepared = await prepareCoverImages(file);
        editorCoverDraft = prepared.cover;
        editorCoverThumbDraft = prepared.coverThumb;
        syncCoverPreviewUI();
      } catch (err) {
        event.target.value = '';
        showToast(err.message || '图片处理失败');
      }
    });

    $('settingsForm').addEventListener('submit', handleSettingsSubmit);
    $('clearQrBtn').addEventListener('click', () => {
      settingsQrDraft = '';
      $('qrImageInput').value = '';
      syncQrPreviewUI();
    });
    $('qrImageInput').addEventListener('change', async (event) => {
      const file = event.target.files[0];
      if (!file) return;
      try {
        settingsQrDraft = await compressImageFile(file, { maxSide: 640, quality: 0.92, maxChars: 200000, crisp: true });
        syncQrPreviewUI();
      } catch (err) {
        event.target.value = '';
        showToast(err.message || '二维码图片处理失败');
      }
    });

    $('confirmOkBtn').addEventListener('click', () => {
      if (typeof pendingConfirmAction === 'function') pendingConfirmAction();
    });

    // Global delegated clicks
    document.addEventListener('click', (event) => {
      if (event.target.closest('#emptyReset')) {
        resetSearchFilters();
        return;
      }
      if (event.target.closest('#emptyCreateBtn')) {
        openCreateModal();
        return;
      }
      const editBtn = event.target.closest('[data-admin-edit]');
      if (editBtn) {
        openEditModal(editBtn.dataset.adminEdit);
        return;
      }
      const toggleBtn = event.target.closest('[data-admin-toggle]');
      if (toggleBtn) {
        toggleOpportunityStatus(toggleBtn.dataset.adminToggle);
        return;
      }
      const deleteBtn = event.target.closest('[data-admin-delete]');
      if (deleteBtn) {
        confirmDeleteOpportunity(deleteBtn.dataset.adminDelete);
        return;
      }
      const detail = event.target.closest('[data-detail]');
      if (detail) {
        openDetail(detail.dataset.detail);
        return;
      }
      const copy = event.target.closest('[data-copy]');
      if (copy) {
        copyText(copy.dataset.copy);
        return;
      }
      const close = event.target.closest('[data-close]');
      if (close) {
        closeOverlay(close.dataset.close);
      }
    });

    document.querySelectorAll('.overlay').forEach((overlay) => {
      overlay.addEventListener('click', (event) => {
        if (event.target === overlay) closeOverlay(overlay.id);
      });
    });

    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      if (!$('lightbox').hidden) {
        closeLightbox();
        return;
      }
      const openModal = [...document.querySelectorAll('.overlay')].find((item) => !item.hidden);
      if (openModal) closeOverlay(openModal.id);
    });

    $('closeLightbox').addEventListener('click', closeLightbox);
    $('lightbox').addEventListener('click', (event) => {
      if (event.target === $('lightbox')) closeLightbox();
    });

    // 管理员 30 分钟空闲自动登出保护（跨标签共享活跃时间与登出广播，兼容 sessionStorage 隔离模式）
    if ('BroadcastChannel' in window) {
      adminChannel = new BroadcastChannel(ADMIN_CHANNEL_NAME);
      adminChannel.addEventListener('message', (event) => handleAdminPacket(event.data));
    }
    const markActivity = () => {
      if (!isAdmin) return;
      syncSharedActivity();
      if (isAdminIdleExpired()) {
        void handleIdleLogout();
        return;
      }
      lastAdminActivityAt = Date.now();
      if (lastAdminActivityAt - lastActivityBroadcastAt > 10000) {
        lastActivityBroadcastAt = lastAdminActivityAt;
        touchSessionActivity(lastAdminActivityAt);
        broadcastAdmin({ type: 'activity', at: lastAdminActivityAt });
      }
    };
    const checkIdleLogout = () => {
      lastPulseReadAt = 0;
      syncSharedActivity();
      if (isAdminIdleExpired()) void handleIdleLogout();
    };
    ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach((type) => {
      document.addEventListener(type, markActivity, { passive: true });
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) checkIdleLogout();
    });
    window.addEventListener('pageshow', checkIdleLogout);
    window.addEventListener('storage', (event) => {
      if (event.key === ADMIN_PULSE_KEY && event.newValue) {
        handleAdminPacket(event.newValue);
        return;
      }
      if (event.key === SESSION_KEY && !event.newValue && isAdmin) {
        resetAdminLocalState();
        restoreVisitorOrGate().then(() => showToast('管理员账号已在其他标签页退出'));
      }
    });
    setInterval(checkIdleLogout, 30 * 1000);
  }

  /* -------------------- Bootstrap -------------------- */

  async function init() {
    if (isEmbeddedInFrame()) {
      const main = document.querySelector('main');
      if (main) {
        main.innerHTML = `
          <div class="empty">
            <h1>安全提示：已阻止嵌入式访问</h1>
            <p>为防止点击劫持攻击，GameBridge 不允许在第三方网页框架中加载。请直接在浏览器地址栏访问官方站点。</p>
          </div>`;
      }
      return;
    }

    purgeLegacyPasscodes();
    bindEvents();
    syncChromeState();

    if (!isConfigured()) {
      $('setupNotice').hidden = false;
      showGateView();
      return;
    }

    // 1) 若存在管理员登录态，优先尝试自动恢复管理会话（网络异常时保留会话，绝不误删）
    if (readSession()) {
      try {
        const ok = await unlockPortal({ useAdminAuth: true, silent: true });
        if (ok && isAdmin) return;
        if (ok && !isAdmin) writeSession(null);
      } catch (err) {
        if (err instanceof ApiError && err.isNetwork) {
          showGateView();
          $('gateError').textContent = '网络连接异常，管理员登录态已保留，恢复网络后刷新页面即可重试';
          $('gateError').hidden = false;
          return;
        }
        if (!readSession() || err.status === 401 || err.status === 403 || err.code === 'AUTH_EXPIRED') {
          writeSession(null);
        }
      }
    }

    // 2) 若本机保存了短期签名访客令牌，尝试免密恢复（不保存明文群号）
    const saved = readSavedVisitorToken();
    if (saved) {
      try {
        const ok = await unlockPortal({ visitorToken: saved.token, remember: saved.persisted, silent: true });
        if (ok) return;
        clearSavedVisitorToken();
        showToast('验证状态已过期或社团群号已更新，请重新验证');
      } catch {
        showGateView();
        $('gateError').textContent = '网络连接异常，请检查网络后刷新重试';
        $('gateError').hidden = false;
        return;
      }
    }

    showGateView();

    // 支持直接访问 #admin 快捷拉起管理员登录弹窗
    if (window.location.hash === '#admin' && !isAdmin) {
      openOverlay('loginOverlay');
    }
  }

  init();
})();
