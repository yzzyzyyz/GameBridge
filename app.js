(() => {
  'use strict';

  const SESSION_KEY = 'gamebridge.admin.session.v1';
  const REFRESH_LOCK_KEY = 'gamebridge.admin.refresh.lock.v1';
  const ADMIN_CHANNEL_NAME = 'gamebridge.admin.session.v1';
  const ADMIN_PULSE_KEY = 'gamebridge.admin.pulse.v1';
  const VISITOR_TOKEN_LOCAL_KEY = 'gamebridge.visitor.token.v1';
  const VISITOR_TOKEN_SESSION_KEY = 'gamebridge.visitor.token.session.v1';
  const PORTAL_CACHE_KEY = 'gamebridge.portal.cache.v1';
  const BOOKMARK_KEY = 'gamebridge.bookmarks.v1';
  const LEGACY_PASSCODE_KEYS = ['gamebridge.visitor.code.v1', 'gamebridge.visitor.code.session.v1'];
  const MAX_PERSIST_SECONDS = 3 * 24 * 3600;
  const VISITOR_PERSIST_SECONDS = 24 * 3600;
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

  const PRESET_CITIES = ['上海', '北京', '深圳', '杭州', '广州', '成都', '南京', '远程'];

  const BASE_GROUPS = {
    roleCategory: { title: '岗位', options: ['策划', '技术', '产品', '设计', '运营', '市场', '职能', '其他'] },
    cities: { title: 'Base', options: [...PRESET_CITIES, '其他'] },
    recruitment: { title: '招聘类型', options: ['实习', '校招', '社招', '其他'] }
  };

  const DEFAULT_SETTINGS = {
    notice_title: '需要发布内推信息？',
    notice_body: '内推信息由组织管理团队统一维护发布；如需提供内推机会，请在组织群内联系管理员。',
    qr_image: '',
    qr_caption: '组织群二维码'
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
  let pendingRouteDetailId = '';
  let savedListScrollY = 0;
  let backNavInFlight = false;
  let adminStatusFilter = 'all';
  let sortBy = 'newest';
  let bookmarkOnly = false;
  let query = '';
  let filters = { roleCategory: [], cities: [], recruitment: [] };
  let openDropdownKey = '';
  let bookmarks = new Set();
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
  let detailLoadSeq = 0;
  let editLoadSeq = 0;
  let toastTimer = null;
  let searchTimer = null;
  let lastFocus = null;
  const tabId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const detailCache = new Map();
  const copyFeedbackTimers = new WeakMap();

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

  function scrollToY(top, smooth = false) {
    const y = Math.max(0, Number(top) || 0);
    if (smooth) {
      try {
        window.scrollTo({ top: y, behavior: 'smooth' });
        return;
      } catch {
        /* fallback for older WebViews */
      }
    }
    window.scrollTo(0, y);
  }

  async function copyText(value, triggerBtn = null, toastMessage = '已复制到剪贴板') {
    const str = String(value ?? '');
    if (!str) return;
    let copied = false;
    try {
      await navigator.clipboard.writeText(str);
      copied = true;
    } catch {
      const area = document.createElement('textarea');
      area.value = str;
      area.className = 'sr-only';
      area.setAttribute('readonly', '');
      document.body.appendChild(area);
      try {
        area.select();
        copied = Boolean(document.execCommand('copy'));
      } catch {
        copied = false;
      } finally {
        area.remove();
      }
    }
    if (!copied) {
      showToast('当前环境不支持自动复制，请长按手动复制');
      return;
    }
    if (triggerBtn && triggerBtn instanceof HTMLElement) {
      const labelEl = triggerBtn.querySelector('[data-copy-label]') || triggerBtn;
      if (!triggerBtn.dataset.origLabel) {
        triggerBtn.dataset.origLabel = labelEl.textContent || '复制';
      }
      clearTimeout(copyFeedbackTimers.get(triggerBtn));
      labelEl.textContent = '已复制';
      triggerBtn.classList.add('is-copied');
      const timer = setTimeout(() => {
        labelEl.textContent = triggerBtn.dataset.origLabel || '复制';
        triggerBtn.classList.remove('is-copied');
      }, 1500);
      copyFeedbackTimers.set(triggerBtn, timer);
    }
    showToast(toastMessage);
  }

  function parseTimeMs(iso) {
    const ms = Date.parse(String(iso || ''));
    return Number.isFinite(ms) ? ms : 0;
  }

  function formatDetailDate(iso, includeTime = false) {
    const ms = parseTimeMs(iso);
    if (!ms) return '—';
    const d = new Date(ms);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    if (!includeTime) return `${yyyy}-${mm}-${dd}`;
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
  }

  function normalizeApplyUrl(raw) {
    let text = String(raw || '').trim();
    if (!text) return '';
    if (!/^https?:\/\//i.test(text) && /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+([/?#].*)?$/.test(text)) {
      text = `https://${text}`;
    }
    try {
      const parsed = new URL(text);
      if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && !parsed.username && !parsed.password && parsed.hostname.includes('.')) {
        return parsed.href;
      }
    } catch {
      /* invalid */
    }
    return null;
  }

  function safeExternalUrl(raw) {
    return normalizeApplyUrl(raw) || '';
  }

  function formatShortUrl(url) {
    const short = String(url || '').replace(/^https?:\/\//i, '').replace(/\/$/, '');
    return short.length > 24 ? `${short.slice(0, 22)}…` : short;
  }

  function parseRouteHash() {
    const h = String(window.location.hash || '');
    if (h === '#admin') return { type: 'admin', id: '' };
    const m = h.match(/^#item-([0-9a-zA-Z-]{1,64})$/);
    if (m) return { type: 'detail', id: m[1].toLowerCase() };
    return { type: 'home', id: '' };
  }

  function clearRouteHash(prefix = '#item-') {
    if (window.location.hash.startsWith(prefix)) {
      history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    }
  }

  function clearItemRouteHash() {
    clearRouteHash('#item-');
  }

  function readBookmarks() {
    try {
      const raw = JSON.parse(localStorage.getItem(BOOKMARK_KEY) || '[]');
      if (!Array.isArray(raw)) return new Set();
      return new Set(
        raw
          .filter((id) => typeof id === 'string' && id.length > 0 && id.length <= 64)
          .slice(-500)
      );
    } catch {
      return new Set();
    }
  }

  function writeBookmarks() {
    try {
      localStorage.setItem(BOOKMARK_KEY, JSON.stringify([...bookmarks].slice(-500)));
    } catch {
      /* ignore */
    }
  }

  function bookmarkSvg() {
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><path class="bookmark-shape" d="M6 4h12a1 1 0 0 1 1 1v15l-7-4-7 4V5a1 1 0 0 1 1-1z"/></svg>';
  }

  function chevronSvg() {
    return '<svg class="filter-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
  }

  function checkSvg() {
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4.5 4.5L19 7"/></svg>';
  }

  function externalLinkSvg() {
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 17 17 7M9 7h8v8"/></svg>';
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
    const now = Date.now();
    const clamped = Math.min(Number(atMs) || now, now);
    [sessionStorage, localStorage].forEach((store) => {
      try {
        const raw = store.getItem(SESSION_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (!parsed?.access_token) return;
        parsed.last_active_at = clamped;
        store.setItem(SESSION_KEY, JSON.stringify(parsed));
      } catch {
        /* ignore */
      }
    });
  }

  function readSession() {
    try {
      const nowMs = Date.now();
      const pulse = readSharedPulse();
      const validateRecord = (parsed, store, persisted) => {
        if (!parsed || !parsed.access_token || !parsed.refresh_token) return null;
        if (persisted) {
          const nowSec = Math.floor(nowMs / 1000);
          if (parsed.persisted_until && nowSec > parsed.persisted_until) {
            store.removeItem(SESSION_KEY);
            return null;
          }
        }
        const startedAt = Math.min(Number(parsed.started_at) || nowMs, nowMs);
        if (pulse?.type === 'logout' && pulse.at >= startedAt - 1000) {
          store.removeItem(SESSION_KEY);
          return null;
        }
        const localActive = Math.min(Number(parsed.last_active_at) || startedAt, nowMs);
        const effectiveActive = pulse?.type === 'activity' ? Math.max(localActive, pulse.at) : localActive;
        if (nowMs - effectiveActive > IDLE_TIMEOUT_MS) {
          store.removeItem(SESSION_KEY);
          return null;
        }
        return { ...parsed, started_at: startedAt, last_active_at: effectiveActive, persisted };
      };

      const fromSession = validateRecord(JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null'), sessionStorage, false);
      if (fromSession) return fromSession;

      const fromLocal = validateRecord(JSON.parse(localStorage.getItem(SESSION_KEY) || 'null'), localStorage, true);
      if (fromLocal) return fromLocal;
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
        : (existing ? Boolean(existing.persisted) : true);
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
      const now = Math.floor(Date.now() / 1000);
      const raw = localStorage.getItem(VISITOR_TOKEN_LOCAL_KEY) || sessionStorage.getItem(VISITOR_TOKEN_SESSION_KEY);
      if (!raw) return null;
      if (raw.startsWith('{')) {
        const parsed = JSON.parse(raw);
        if (!parsed?.token || !isVisitorTokenFresh(parsed.token)) {
          clearSavedVisitorToken();
          return null;
        }
        if (parsed.saved_until && now > Number(parsed.saved_until)) {
          clearSavedVisitorToken();
          return null;
        }
        return {
          token: parsed.token,
          savedUntil: Number(parsed.saved_until) || (now + VISITOR_PERSIST_SECONDS),
          persisted: true
        };
      }
      if (isVisitorTokenFresh(raw)) {
        return { token: raw, savedUntil: now + VISITOR_PERSIST_SECONDS, persisted: true };
      }
      clearSavedVisitorToken();
    } catch {
      /* ignore */
    }
    return null;
  }

  function saveVisitorToken(token, { resetExpiry = false } = {}) {
    if (!isVisitorTokenFresh(token)) return;
    currentVisitorToken = token;
    legacySessionCode = '';
    try {
      const now = Math.floor(Date.now() / 1000);
      const existing = resetExpiry ? null : readSavedVisitorToken();
      const savedUntil = existing?.savedUntil || (now + VISITOR_PERSIST_SECONDS);
      localStorage.setItem(VISITOR_TOKEN_LOCAL_KEY, JSON.stringify({
        token,
        saved_until: savedUntil
      }));
      sessionStorage.removeItem(VISITOR_TOKEN_SESSION_KEY);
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

  function clearPortalCache() {
    try {
      localStorage.removeItem(PORTAL_CACHE_KEY);
    } catch {
      /* ignore */
    }
  }

  function writePortalCache() {
    if (!unlocked) return;
    const buildSnapshot = (includeThumbs) => JSON.stringify({
      v: 1,
      saved_at: Date.now(),
      is_admin: isAdmin,
      settings: {
        notice_title: siteSettings.notice_title,
        notice_body: siteSettings.notice_body,
        qr_caption: siteSettings.qr_caption,
        qr_image: includeThumbs ? siteSettings.qr_image : ''
      },
      opportunities: records.map((r) => ({
        id: r.id,
        company: r.company,
        role_category: r.roleCategory,
        role: r.role,
        recruitment: r.recruitment,
        cities: r.cities,
        code: r.code,
        apply_url: r.applyUrl,
        description: r.description,
        cover_thumb: includeThumbs ? r.coverThumb : '',
        has_cover: r.hasCover,
        status: r.status,
        created_at: r.createdAt,
        updated_at: r.updatedAt
      }))
    });

    try {
      localStorage.setItem(PORTAL_CACHE_KEY, buildSnapshot(true));
    } catch {
      try {
        localStorage.setItem(PORTAL_CACHE_KEY, buildSnapshot(false));
      } catch {
        /* ignore quota errors */
      }
    }
  }

  function readPortalCache({ asAdmin = false } = {}) {
    try {
      const raw = localStorage.getItem(PORTAL_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      const savedAt = Number(parsed?.saved_at);
      if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.opportunities) || !Number.isFinite(savedAt)) {
        clearPortalCache();
        return null;
      }
      if (Date.now() - savedAt > MAX_PERSIST_SECONDS * 1000) {
        clearPortalCache();
        return null;
      }
      if (asAdmin && !parsed.is_admin) return null;
      const opportunities = asAdmin
        ? parsed.opportunities
        : parsed.opportunities.filter((item) => item && item.status === 'active');
      return {
        settings: parsed.settings || {},
        opportunities
      };
    } catch {
      return null;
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
    if (/company_type|apply_url|opportunities_(role_category|recruitment|description|apply_url|cover|cover_thumb)_check/i.test(text)) return '云端数据库表结构尚未升级，请先在 Supabase SQL Editor 运行最新迁移 SQL';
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

  function clearPortalDom() {
    ['cards', 'detailContent', 'detailMemberActions', 'detailAdminActions', 'filterBar', 'activeFilters', 'resultCount'].forEach((id) => {
      const el = $(id);
      if (el) el.innerHTML = '';
    });
    $('activeFilters').hidden = true;
    $('resetAll').hidden = true;
  }

  function exitVisitorPortal() {
    sessionEpoch += 1;
    detailLoadSeq += 1;
    currentDetailId = '';
    pendingRouteDetailId = '';
    savedListScrollY = 0;
    backNavInFlight = false;
    openDropdownKey = '';
    clearSavedVisitorToken();
    clearPortalCache();
    clearItemRouteHash();
    unlocked = false;
    records = [];
    detailCache.clear();
    if (!$('lightbox').hidden) closeLightbox();
    if (!$('loginOverlay').hidden) closeOverlay('loginOverlay');
    clearPortalDom();
    $('gateError').hidden = true;
    syncChromeState();
    showGateView();
  }

  function resetAdminLocalState() {
    sessionEpoch += 1;
    detailLoadSeq += 1;
    editLoadSeq += 1;
    lastFocus = null;
    currentDetailId = '';
    pendingRouteDetailId = '';
    savedListScrollY = 0;
    backNavInFlight = false;
    sessionStartedAt = 0;
    openDropdownKey = '';
    clearPortalCache();
    clearItemRouteHash();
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
    clearPortalDom();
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
      roleCategory: String(row.role_category ?? row.roleCategory ?? '').trim(),
      role: String(row.role || '').trim(),
      recruitment: Array.isArray(row.recruitment) ? row.recruitment.map((v) => String(v).trim()).filter(Boolean) : [],
      cities: Array.isArray(row.cities) ? row.cities.map((v) => String(v).trim()).filter(Boolean) : [],
      code: String(row.code || '').trim(),
      applyUrl: safeExternalUrl(row.apply_url ?? row.applyUrl ?? ''),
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

  function applyPortalPayload(data, { resetExpiry = false, preserveOpenDetail = false } = {}) {
    isAdmin = Boolean(data.is_admin);
    const session = readSession();
    if (isAdmin) {
      sessionStartedAt = session?.started_at || sessionStartedAt || Date.now();
      lastAdminActivityAt = session?.last_active_at || Date.now();
      touchSessionActivity(lastAdminActivityAt);
    }
    adminEmail = isAdmin ? (session?.email || '') : '';
    if (!isAdmin && typeof data.visitor_token === 'string' && data.visitor_token) {
      saveVisitorToken(data.visitor_token, { resetExpiry });
    }
    siteSettings = {
      ...DEFAULT_SETTINGS,
      ...(data.settings || {}),
      qr_image: safeImageSrc(data.settings?.qr_image || '')
    };
    const nextRecords = Array.isArray(data.opportunities)
      ? data.opportunities.map(normalizeRecord)
      : [];
    if (preserveOpenDetail && currentDetailId && detailCache.has(currentDetailId)) {
      const cachedFull = detailCache.get(currentDetailId);
      records = nextRecords.map((r) => (r.id === currentDetailId ? { ...cachedFull, ...r, contact: cachedFull.contact, cover: cachedFull.cover } : r));
    } else {
      records = nextRecords;
      detailCache.clear();
    }
    unlocked = true;
    writePortalCache();
    syncChromeState();
    renderCommunityBox();
    render();

    if (isAdmin && data.access_code_configured === false) {
      setTimeout(() => {
        openSettingsModal();
        showToast('首次登录：请先设置访客准入组织 QQ 群号');
      }, 150);
    }
  }

  function hydrateFromPortalCache({ asAdmin = false, visitorToken = '' } = {}) {
    const cached = readPortalCache({ asAdmin });
    if (!cached) return false;
    isAdmin = Boolean(asAdmin);
    const session = asAdmin ? readSession() : null;
    if (isAdmin) {
      sessionStartedAt = session?.started_at || Date.now();
      lastAdminActivityAt = session?.last_active_at || Date.now();
      adminEmail = session?.email || '';
    } else {
      adminEmail = '';
      currentVisitorToken = visitorToken;
    }
    siteSettings = {
      ...DEFAULT_SETTINGS,
      ...(cached.settings || {}),
      qr_image: safeImageSrc(cached.settings?.qr_image || '')
    };
    records = cached.opportunities.map(normalizeRecord);
    detailCache.clear();
    unlocked = true;
    syncChromeState();
    renderCommunityBox();
    render();
    if (!consumePendingRoute()) {
      showHomeView();
    }
    return true;
  }

  function formatPortalError(result) {
    const base = result?.message || '组织 QQ 群号不正确，请确认后重试';
    const wait = Number(result?.retry_after || 0);
    if (wait > 0) {
      const mins = Math.ceil(wait / 60);
      return `${base}（约 ${mins} 分钟后可重试）`;
    }
    return base;
  }

  function consumePendingRoute() {
    const route = parseRouteHash();
    const targetId = pendingRouteDetailId || (route.type === 'detail' ? route.id : '');
    pendingRouteDetailId = '';
    if (!targetId) return false;
    const match = records.find((r) => r.id.toLowerCase() === targetId && (isAdmin || r.status === 'active'));
    if (match) {
      savedListScrollY = 0;
      openDetail(match.id, { pushHistory: false });
      return true;
    }
    clearItemRouteHash();
    showToast('该内推链接已下架或不存在');
    return false;
  }

  async function unlockPortal({
    accessCode = '',
    visitorToken = '',
    remember = true,
    resetExpiry = false,
    silent = false,
    useAdminAuth = false,
    backgroundRevalidate = false
  } = {}) {
    const reqEpoch = sessionEpoch;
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

    if (reqEpoch !== sessionEpoch) return false;

    if (!result || !result.ok) {
      if (cleanToken && result?.error === 'INVALID_CODE') {
        clearSavedVisitorToken();
        clearPortalCache();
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

    if (backgroundRevalidate && unlocked) {
      applyPortalPayload(result, { resetExpiry, preserveOpenDetail: true });
      if (currentDetailId) {
        const match = records.find((r) => r.id === currentDetailId && (isAdmin || r.status === 'active'));
        if (!match) {
          goHome();
          showToast('该内推已下架或不存在');
        } else if (!detailCache.has(currentDetailId)) {
          renderDetailContent(match, { loading: match.contact === null || (match.hasCover && !match.cover) });
        }
      }
      return true;
    }

    savedListScrollY = 0;
    applyPortalPayload(result, { resetExpiry });
    if (!consumePendingRoute()) {
      showHomeView();
    }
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
          exitVisitorPortal();
          $('gateError').textContent = '验证状态已过期或群号已更新，请重新输入组织 QQ 群号';
          $('gateError').hidden = false;
        }
        throw new ApiError(formatPortalError(result), { code: String(result?.error || '') });
      }
      if (result.visitor_token) {
        saveVisitorToken(result.visitor_token, { resetExpiry: false });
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

  function drawSteppedCanvas(source, srcX, srcY, srcW, srcH, targetW, targetH, crisp = false) {
    let curSource = source;
    let curX = srcX;
    let curY = srcY;
    let curW = srcW;
    let curH = srcH;

    while (!crisp && (curW > targetW * 2 || curH > targetH * 2)) {
      const nextW = Math.max(targetW, Math.round(curW * 0.5));
      const nextH = Math.max(targetH, Math.round(curH * 0.5));
      const step = document.createElement('canvas');
      step.width = nextW;
      step.height = nextH;
      const sctx = step.getContext('2d');
      sctx.imageSmoothingEnabled = true;
      sctx.imageSmoothingQuality = 'high';
      sctx.drawImage(curSource, curX, curY, curW, curH, 0, 0, nextW, nextH);
      curSource = step;
      curX = 0;
      curY = 0;
      curW = nextW;
      curH = nextH;
    }

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = !crisp;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.drawImage(curSource, curX, curY, curW, curH, 0, 0, targetW, targetH);
    return canvas;
  }

  function encodeCanvasToDataUrl(canvas, quality, preferLossless = false, maxChars = Infinity) {
    if (preferLossless) {
      const losslessWebp = canvas.toDataURL('image/webp', 1);
      const png = canvas.toDataURL('image/png');
      const bestLossless = losslessWebp.startsWith('data:image/webp') && losslessWebp.length <= png.length
        ? losslessWebp
        : png;
      if (bestLossless.length <= maxChars) return bestLossless;
    }

    let out = canvas.toDataURL('image/webp', quality);
    if (!out.startsWith('data:image/webp')) {
      out = canvas.toDataURL(preferLossless ? 'image/png' : 'image/jpeg', quality);
    }
    return out;
  }

  function encodeImageVariant(img, {
    maxWidth = 1600,
    maxHeight = 2560,
    cropAspect = 0,
    quality = 0.92,
    maxChars = 750000,
    crisp = false
  }) {
    const natW = img.naturalWidth || img.width;
    const natH = img.naturalHeight || img.height;
    let srcX = 0;
    let srcY = 0;
    let srcW = natW;
    let srcH = natH;

    if (cropAspect > 0) {
      const currentAspect = natW / natH;
      if (currentAspect > cropAspect) {
        srcW = Math.max(1, Math.round(natH * cropAspect));
        srcX = Math.floor((natW - srcW) / 2);
      } else if (currentAspect < cropAspect) {
        srcH = Math.max(1, Math.round(natW / cropAspect));
        srcY = Math.floor((natH - srcH) / 2);
      }
    }

    const fitScale = Math.min(1, maxWidth / srcW, maxHeight / srcH);
    const baseW = Math.max(1, Math.round(srcW * fitScale));
    const baseH = Math.max(1, Math.round(srcH * fitScale));

    const dimensionScales = [1, 0.85, 0.7];
    const qualities = crisp
      ? [quality, 0.88, 0.8]
      : [quality, Math.max(0.8, quality - 0.06), Math.max(0.74, quality - 0.12)];

    let candidate = '';
    for (let s = 0; s < dimensionScales.length; s += 1) {
      const scale = dimensionScales[s];
      const w = Math.max(1, Math.round(baseW * scale));
      const h = Math.max(1, Math.round(baseH * scale));
      const canvas = drawSteppedCanvas(img, srcX, srcY, srcW, srcH, w, h, crisp && s === 0);

      for (let qi = 0; qi < qualities.length; qi += 1) {
        candidate = encodeCanvasToDataUrl(canvas, qualities[qi], crisp && s === 0 && qi === 0, maxChars);
        if (candidate.length <= maxChars) {
          const clean = safeImageSrc(candidate);
          if (!clean) throw new Error('图片编码格式异常');
          return clean;
        }
      }
    }

    throw new Error('图片内容过于复杂，压缩后仍超出大小限制，请裁剪后重试');
  }

  async function compressImageFile(file, { maxSide = 960, quality = 0.92, maxChars = 220000, crisp = false } = {}) {
    const img = await decodeSafeImageFile(file);
    if (!img) return '';
    return encodeImageVariant(img, { maxWidth: maxSide, maxHeight: maxSide, quality, maxChars, crisp });
  }

  async function prepareCoverImages(file) {
    const img = await decodeSafeImageFile(file);
    if (!img) return { cover: '', coverThumb: '' };
    return {
      cover: encodeImageVariant(img, { maxWidth: 1600, maxHeight: 2560, quality: 0.92, maxChars: 750000 }),
      coverThumb: encodeImageVariant(img, { maxWidth: 640, maxHeight: 360, cropAspect: 16 / 9, quality: 0.85, maxChars: 120000 })
    };
  }

  /* -------------------- View & Rendering -------------------- */

  function syncBodyModalClass() {
    const anyOverlayOpen = [...document.querySelectorAll('.overlay')].some((el) => !el.hidden);
    const lightboxOpen = !$('lightbox').hidden;
    document.body.classList.toggle('modal-open', anyOverlayOpen || lightboxOpen);
  }

  function openOverlay(id) {
    openDropdownKey = '';
    if (unlocked) renderFilterBar(activeBookmarkCount());
    lastFocus = document.activeElement;
    $(id).hidden = false;
    syncBodyModalClass();
    setTimeout(() => {
      const target = $(id).querySelector('.dialog-body input:not([type="hidden"]), .dialog-body select, .dialog-body textarea')
        || $(id).querySelector('.dialog-footer .btn.primary, .dialog-footer .btn.danger, button');
      target?.focus();
    }, 0);
  }

  function closeOverlay(id) {
    $(id).hidden = true;
    if (id === 'loginOverlay') {
      $('loginPassword').value = '';
    }
    if (id === 'editorOverlay') {
      editLoadSeq += 1;
    }
    syncBodyModalClass();
    if (lastFocus && lastFocus.isConnected) {
      lastFocus.focus?.();
    }
    lastFocus = null;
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

  function showActiveView(view) {
    $('bootView').hidden = view !== 'boot';
    $('gateView').hidden = view !== 'gate';
    $('homeView').hidden = view !== 'home';
    $('detailView').hidden = view !== 'detail';
  }

  function showGateView() {
    detailLoadSeq += 1;
    $('gateCodeInput').value = '';
    showActiveView('gate');
    currentDetailId = '';
  }

  function showHomeView() {
    showActiveView('home');
    currentDetailId = '';
  }

  function syncChromeState() {
    $('visitorLogoutBtn').hidden = !unlocked || isAdmin;
    $('adminTopbar').hidden = !isAdmin;
    $('detailAdminActions').hidden = !isAdmin;
    const masked = maskEmail(adminEmail);
    $('adminBadge').textContent = masked ? `管理模式 · ${masked}` : '管理员模式';
  }

  function renderCommunityBox() {
    $('communityTitle').textContent = siteSettings.notice_title || DEFAULT_SETTINGS.notice_title;
    $('communityBody').textContent = siteSettings.notice_body || DEFAULT_SETTINGS.notice_body;

    const qrBtn = $('communityQrBtn');
    const qrSrc = safeImageSrc(siteSettings.qr_image);
    if (qrSrc) {
      qrBtn.classList.add('has-image');
      qrBtn.innerHTML = `<img src="${esc(qrSrc)}" alt="${esc(siteSettings.qr_caption || '组织群二维码')}">`;
    } else {
      qrBtn.classList.remove('has-image');
      qrBtn.textContent = siteSettings.qr_caption || '组织群二维码';
    }
  }

  function itemMatchesGroupValue(item, key, val) {
    if (key === 'roleCategory') {
      return item.roleCategory === val || item.roleCategory === '岗位不限';
    }
    if (key === 'cities') {
      if (item.cities.includes('Base不限')) return true;
      if (val === '其他') {
        return item.cities.some((c) => c === '其他' || !PRESET_CITIES.includes(c));
      }
      return item.cities.includes(val);
    }
    return item[key].includes(val) || item[key].includes('招聘类型不限');
  }

  function baseScopedRecords() {
    return records.filter((item) => {
      if (!isAdmin && item.status !== 'active') return false;
      if (isAdmin && adminStatusFilter !== 'all' && item.status !== adminStatusFilter) return false;
      return true;
    });
  }

  function matches(item, { ignoreGroup = '', ignoreStatus = false, filterSource = filters } = {}) {
    if (!isAdmin && item.status !== 'active') return false;
    if (!ignoreStatus && isAdmin && adminStatusFilter !== 'all' && item.status !== adminStatusFilter) return false;
    if (bookmarkOnly && !bookmarks.has(item.id)) return false;

    if (query) {
      const haystack = [
        item.company,
        item.recruitment.join(' '),
        item.role,
        item.roleCategory,
        item.cities.join(' '),
        item.description,
        item.code,
        item.applyUrl
      ].join(' ').toLowerCase();
      if (!haystack.includes(query.toLowerCase())) return false;
    }

    return Object.entries(filterSource).every(
      ([key, selected]) => key === ignoreGroup || !selected.length || selected.some((val) => itemMatchesGroupValue(item, key, val))
    );
  }

  function sortRecords(list) {
    return [...list].sort((a, b) => {
      if (sortBy === 'updated') {
        const diff = parseTimeMs(b.updatedAt || b.createdAt) - parseTimeMs(a.updatedAt || a.createdAt);
        if (diff !== 0) return diff;
      }
      return parseTimeMs(b.createdAt) - parseTimeMs(a.createdAt);
    });
  }

  function visibleRecords(filterSource = filters) {
    return sortRecords(records.filter((item) => matches(item, { filterSource })));
  }

  function activeFilterCount() {
    return Object.values(filters).reduce((sum, list) => sum + list.length, 0);
  }

  function activeBookmarkCount() {
    let count = 0;
    baseScopedRecords().forEach((r) => {
      if (bookmarks.has(r.id)) count += 1;
    });
    return count;
  }

  function toggleBookmark(id) {
    if (!id) return;
    const saved = bookmarks.has(id);
    if (saved) {
      bookmarks.delete(id);
    } else {
      bookmarks.add(id);
    }
    writeBookmarks();
    render();
    if (currentDetailId === id) {
      const item = records.find((r) => r.id === id);
      if (item) renderDetailTopActions(item);
    }
    showToast(saved ? '已移出收藏夹' : '已加入本机收藏夹');
  }

  function closeFilterDropdowns() {
    if (!openDropdownKey) return;
    openDropdownKey = '';
    if (unlocked) renderFilterBar(activeBookmarkCount());
  }

  function renderFilterBar(activeSaved) {
    const el = $('filterBar');
    if (!el) return;
    const prevScrollTop = el.querySelector('.filter-dropdown.is-open .filter-menu')?.scrollTop || 0;
    const parts = [];

    Object.entries(BASE_GROUPS).forEach(([key, group]) => {
      const selectedList = filters[key] || [];
      const isOpen = openDropdownKey === key;
      const isActive = selectedList.length > 0;
      const label = !selectedList.length
        ? group.title
        : (selectedList.length === 1
          ? `${group.title}：${selectedList[0]}`
          : `${group.title}：${selectedList[0]} +${selectedList.length - 1}`);

      let menuHtml = '';
      if (isOpen) {
        const groupPool = records.filter((item) => matches(item, { ignoreGroup: key }));
        const allChecked = selectedList.length === 0;
        const optionsHtml = group.options.map((value) => {
          const checked = selectedList.includes(value);
          const optionCount = groupPool.filter((item) => itemMatchesGroupValue(item, key, value)).length;
          const zeroClass = optionCount === 0 ? ' is-zero' : '';
          return `<button class="dropdown-option${zeroClass}" type="button" role="menuitemcheckbox" aria-checked="${checked}" data-dd-group="${esc(key)}" data-dd-val="${esc(value)}">
            <span class="dropdown-option-main"><span class="dropdown-check">${checkSvg()}</span><span>${esc(value)}</span></span>
            <span class="option-count">${optionCount}</span>
          </button>`;
        }).join('');

        menuHtml = `<div class="filter-menu" role="menu" aria-label="${esc(group.title)}筛选">
          <button class="dropdown-option" type="button" role="menuitemcheckbox" aria-checked="${allChecked}" data-dd-group="${esc(key)}" data-dd-val="">
            <span class="dropdown-option-main"><span class="dropdown-check">${checkSvg()}</span><span>全部</span></span>
            <span class="option-count">${groupPool.length}</span>
          </button>
          <div class="filter-menu-divider" role="separator"></div>
          ${optionsHtml}
        </div>`;
      }

      parts.push(`<div class="filter-dropdown${isOpen ? ' is-open' : ''}">
        <button class="filter-select-btn${isActive ? ' is-active' : ''}" type="button" data-dd-trigger="${esc(key)}" aria-haspopup="menu" aria-expanded="${isOpen}">
          <span>${esc(label)}</span>${chevronSvg()}
        </button>
        ${menuHtml}
      </div>`);
    });

    if (isAdmin) {
      const isOpen = openDropdownKey === 'status';
      const statusLabels = { all: '全部', active: '上架中', archived: '已下架' };
      const label = adminStatusFilter === 'all'
        ? '上架状态'
        : `上架状态：${statusLabels[adminStatusFilter] || '全部'}`;
      let menuHtml = '';
      if (isOpen) {
        const statusPool = records.filter((item) => matches(item, { ignoreStatus: true }));
        const statusOpts = [
          { value: 'all', text: '全部', count: statusPool.length },
          { value: 'active', text: '上架中', count: statusPool.filter((r) => r.status === 'active').length },
          { value: 'archived', text: '已下架', count: statusPool.filter((r) => r.status === 'archived').length }
        ];
        menuHtml = `<div class="filter-menu" role="menu" aria-label="上架状态筛选">
          ${statusOpts.map((opt) => {
            const checked = adminStatusFilter === opt.value;
            const zeroClass = opt.value !== 'all' && opt.count === 0 ? ' is-zero' : '';
            return `<button class="dropdown-option is-radio${zeroClass}" type="button" role="menuitemradio" aria-checked="${checked}" data-dd-status="${esc(opt.value)}">
              <span class="dropdown-option-main"><span class="dropdown-check">${checkSvg()}</span><span>${esc(opt.text)}</span></span>
              <span class="option-count">${opt.count}</span>
            </button>`;
          }).join('')}
        </div>`;
      }
      parts.push(`<div class="filter-dropdown${isOpen ? ' is-open' : ''}">
        <button class="filter-select-btn${adminStatusFilter !== 'all' ? ' is-active' : ''}" type="button" data-dd-trigger="status" aria-haspopup="menu" aria-expanded="${isOpen}">
          <span>${esc(label)}</span>${chevronSvg()}
        </button>
        ${menuHtml}
      </div>`);
    }

    const sortOpen = openDropdownKey === 'sort';
    const sortLabel = sortBy === 'updated' ? '排序方式：最近更新' : '排序方式：最新发布';
    const sortMenu = sortOpen
      ? `<div class="filter-menu" role="menu" aria-label="排序方式">
          <button class="dropdown-option is-radio" type="button" role="menuitemradio" aria-checked="${sortBy === 'newest'}" data-dd-sort="newest">
            <span class="dropdown-option-main"><span class="dropdown-check">${checkSvg()}</span><span>按最新发布</span></span>
          </button>
          <button class="dropdown-option is-radio" type="button" role="menuitemradio" aria-checked="${sortBy === 'updated'}" data-dd-sort="updated">
            <span class="dropdown-option-main"><span class="dropdown-check">${checkSvg()}</span><span>按最近更新</span></span>
          </button>
        </div>`
      : '';

    parts.push(`<div class="filter-dropdown${sortOpen ? ' is-open' : ''}">
      <button class="filter-select-btn${sortBy === 'updated' ? ' is-active' : ''}" type="button" data-dd-trigger="sort" aria-haspopup="menu" aria-expanded="${sortOpen}">
        <span>${esc(sortLabel)}</span>${chevronSvg()}
      </button>
      ${sortMenu}
    </div>`);

    parts.push(`<button class="filter-select-btn" type="button" data-toggle-bookmark="1" aria-pressed="${bookmarkOnly}">
      ${bookmarkSvg()}<span>收藏</span>${activeSaved ? `<span class="filter-count">${activeSaved}</span>` : ''}
    </button>`);

    el.innerHTML = parts.join('');

    const openMenu = el.querySelector('.filter-dropdown.is-open .filter-menu');
    if (openMenu) {
      if (prevScrollTop) openMenu.scrollTop = prevScrollTop;
      const rect = openMenu.getBoundingClientRect();
      if (rect.right > window.innerWidth - 12) {
        openMenu.classList.add('align-right');
      }
    }
  }

  function renderActiveFilters() {
    const el = $('activeFilters');
    if (!el) return;
    const chips = [];
    const closeIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 7 10 10M17 7 7 17"/></svg>';

    if (bookmarkOnly) {
      chips.push(`<button class="active-chip" type="button" data-clear-bookmark="1" aria-label="取消仅看收藏">仅看收藏${closeIcon}</button>`);
    }
    if (isAdmin && adminStatusFilter !== 'all') {
      const statusText = adminStatusFilter === 'active' ? '上架中' : '已下架';
      chips.push(`<button class="active-chip" type="button" data-clear-status="1" aria-label="取消上架状态筛选">状态：${statusText}${closeIcon}</button>`);
    }
    if (query) {
      chips.push(`<button class="active-chip" type="button" data-clear-query="1" aria-label="清除搜索关键词">搜索：${esc(query)}${closeIcon}</button>`);
    }
    Object.entries(filters).forEach(([groupKey, list]) => {
      list.forEach((val) => {
        chips.push(`<button class="active-chip" type="button" data-remove-group="${esc(groupKey)}" data-remove-val="${esc(val)}" aria-label="移除筛选 ${esc(val)}">${esc(val)}${closeIcon}</button>`);
      });
    });

    if (!chips.length) {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    el.hidden = false;
    el.innerHTML = `<span class="active-filters-label">已选：</span>${chips.join('')}`;
  }

  function coverMarkup(item, { list = false } = {}) {
    const themeClass = coverThemeClass(item.company);
    const safeCover = safeImageSrc(list ? (item.coverThumb || item.cover) : (item.cover || item.coverThumb));
    const visual = safeCover
      ? `<img src="${esc(safeCover)}" alt="${esc(item.company)}内推封面"${list ? ' loading="lazy"' : ''}>`
      : `<span class="cover-company">${esc(item.company || 'GameBridge')}</span><span class="cover-word">GAMEBRIDGE · 内推机会</span>`;

    return `<div class="cover ${themeClass}${safeCover ? ' has-image' : ''}">${visual}</div>`;
  }

  function cardCodeRowMarkup(item) {
    const codeRow = `<div class="code-row">
      <span class="code-label">内推码</span>
      <span class="code">${esc(item.code)}</span>
      <button class="copy-btn" type="button" data-copy="${esc(item.code)}" data-copy-toast="内推码已复制">复制</button>
    </div>`;

    const urlRow = item.applyUrl
      ? `<div class="code-row">
          <span class="code-label">投递链接</span>
          <span class="code is-url" title="${esc(item.applyUrl)}">${esc(formatShortUrl(item.applyUrl))}</span>
          <div class="code-actions">
            <a class="copy-btn" href="${esc(item.applyUrl)}" target="_blank" rel="noopener noreferrer" aria-label="打开${esc(item.company)}投递链接">直达${externalLinkSvg()}</a>
            <button class="copy-btn ghost" type="button" data-copy="${esc(item.applyUrl)}" data-copy-toast="投递链接已复制">复制</button>
          </div>
        </div>`
      : '';

    return `<div class="code-stack">${codeRow}${urlRow}</div>`;
  }

  function render() {
    if (!unlocked) return;

    const list = visibleRecords();
    const count = activeFilterCount();
    const hasAnyFilter = Boolean(count || query || bookmarkOnly || (isAdmin && adminStatusFilter !== 'all'));
    $('resetAll').hidden = !hasAnyFilter;

    const activeSaved = activeBookmarkCount();
    renderFilterBar(activeSaved);
    renderActiveFilters();

    if (isAdmin) {
      const activeTotal = records.filter((r) => r.status === 'active').length;
      const archivedTotal = records.filter((r) => r.status === 'archived').length;
      $('resultCount').innerHTML = `当前显示 <strong>${list.length}</strong> 条（上架中 ${activeTotal} · 已下架 ${archivedTotal}）`;
    } else if (bookmarkOnly) {
      $('resultCount').innerHTML = `本机收藏中共匹配 <strong>${list.length}</strong> 条内推`;
    } else {
      $('resultCount').innerHTML = `共找到 <strong>${list.length}</strong> 条内推`;
    }

    if (!list.length) {
      const hasAnyRecords = baseScopedRecords().length > 0;
      if (bookmarkOnly && hasAnyRecords) {
        const hasSavedInScope = activeSaved > 0;
        const emptyTitle = hasSavedInScope ? '当前筛选下没有匹配的收藏' : '还没有收藏任何内推';
        const emptyDesc = hasSavedInScope
          ? '试试清除部分筛选条件，或切回全部机会列表。'
          : '浏览卡片或详情时点击右上角书签图标，即可把心仪岗位暂存在本机。';
        $('cards').innerHTML = `<div class="empty">
          ${bookmarkSvg()}
          <h2>${emptyTitle}</h2>
          <p>${emptyDesc}</p>
          <button class="btn" type="button" id="emptyExitBookmark">查看全部机会</button>
        </div>`;
        return;
      }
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
      const statusTag = item.status === 'archived'
        ? '<span class="meta-tag warn">已下架</span>'
        : '<span class="meta-tag status-active">上架中</span>';
      const saved = bookmarks.has(item.id);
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
          <div class="card-head">
            <div class="card-titles">
              <h3 class="card-title">${esc(item.company)}</h3>
              <span class="card-role">${esc(item.role)}</span>
            </div>
            <button class="bookmark-icon-btn" type="button" data-bookmark="${esc(item.id)}" aria-pressed="${saved}" aria-label="${saved ? '取消收藏' : '收藏'}${esc(item.company)}${esc(item.role)}">${bookmarkSvg()}</button>
          </div>
          <div class="card-meta">
            ${statusTag}
            <span class="meta-tag">${esc(item.roleCategory)}</span>
            ${item.recruitment.map((val) => `<span class="meta-tag">${esc(val)}</span>`).join('')}
          </div>
          ${item.description ? `<p class="card-desc">${esc(item.description)}</p>` : ''}
          ${cardCodeRowMarkup(item)}
          ${adminBar}
        </div>
      </article>`;
    }).join('');
  }

  function renderDetailTopActions(item) {
    const saved = bookmarks.has(item.id);
    $('detailMemberActions').innerHTML = `
      <button class="btn small" type="button" data-bookmark="${esc(item.id)}" aria-pressed="${saved}">
        ${bookmarkSvg()}${saved ? '已收藏' : '收藏'}
      </button>
      <button class="btn small" type="button" data-share-id="${esc(item.id)}">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg><span data-copy-label>分享链接</span>
      </button>
    `;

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
  }

  function renderDetailContent(item, { loading = false } = {}) {
    renderDetailTopActions(item);

    const statusText = item.status === 'archived' ? '已下架' : '上架中';
    const contactReady = typeof item.contact === 'string' && item.contact.length > 0;
    const contactMarkup = contactReady
      ? `<div class="info-value-row">
          <strong>${esc(item.contact)}</strong>
          <button class="copy-btn" type="button" data-copy="${esc(item.contact)}" data-copy-toast="联系方式已复制">复制</button>
        </div>`
      : `<strong>${loading ? '加载中…' : '暂不可用'}</strong>`;
    const applyUrlMarkup = item.applyUrl
      ? `<div class="info-value-row">
          <strong class="code is-url" title="${esc(item.applyUrl)}">${esc(formatShortUrl(item.applyUrl))}</strong>
          <a class="copy-btn" href="${esc(item.applyUrl)}" target="_blank" rel="noopener noreferrer">直达${externalLinkSvg()}</a>
          <button class="copy-btn ghost" type="button" data-copy="${esc(item.applyUrl)}" data-copy-toast="投递链接已复制">复制</button>
        </div>`
      : '<strong>无</strong>';
    const createdMs = parseTimeMs(item.createdAt);
    const updatedMs = parseTimeMs(item.updatedAt);
    const showUpdated = isAdmin && updatedMs && createdMs && Math.abs(updatedMs - createdMs) > 60 * 1000;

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
          <h1>${esc(item.company)}</h1>
          <div class="info-grid">
            <div class="info-item"><span>具体岗位</span><strong>${esc(item.role)}</strong></div>
            <div class="info-item"><span>岗位类别</span><strong>${esc(item.roleCategory)}</strong></div>
            <div class="info-item"><span>招聘类型</span><strong>${esc(item.recruitment.join(' / '))}</strong></div>
            <div class="info-item"><span>Base</span><strong>${esc(item.cities.join('、'))}</strong></div>
            <div class="info-item">
              <span>内推码</span>
              <div class="info-value-row">
                <strong class="code">${esc(item.code)}</strong>
                <button class="copy-btn" type="button" data-copy="${esc(item.code)}" data-copy-toast="内推码已复制">复制</button>
              </div>
            </div>
            <div class="info-item"><span>上架状态</span><strong>${esc(statusText)}</strong></div>
            <div class="info-item">
              <span>联系方式</span>
              ${contactMarkup}
            </div>
            <div class="info-item">
              <span>投递链接</span>
              ${applyUrlMarkup}
            </div>
            <div class="info-item"><span>发布时间</span><strong class="card-date">${esc(formatDetailDate(item.createdAt, isAdmin))}</strong></div>
            ${showUpdated ? `<div class="info-item"><span>最近更新</span><strong class="card-date">${esc(formatDetailDate(item.updatedAt, true))}</strong></div>` : ''}
            <div class="info-item full">
              <span>具体描述</span>
              <strong class="info-desc">${esc(item.description || '无')}</strong>
            </div>
          </div>
        </article>
      </div>
    `;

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

  function openDetail(id, { pushHistory = true } = {}) {
    const item = records.find((record) => record.id === id);
    if (!item || (!isAdmin && item.status !== 'active')) return;
    const fromHome = !$('homeView').hidden;
    if (fromHome) {
      savedListScrollY = window.scrollY;
    }
    const targetHash = `#item-${encodeURIComponent(item.id)}`;
    if (pushHistory && window.location.hash !== targetHash) {
      if (fromHome) {
        history.pushState({ gbView: 'detail', id: item.id }, '', targetHash);
      } else {
        const keepMarker = history.state?.gbView === 'detail';
        history.replaceState(keepMarker ? { gbView: 'detail', id: item.id } : null, '', targetHash);
      }
    }

    const seq = ++detailLoadSeq;
    openDropdownKey = '';
    currentDetailId = item.id;
    showActiveView('detail');

    const needsLoad = item.contact === null || (item.hasCover && !item.cover);
    renderDetailContent(item, { loading: needsLoad });
    scrollToY(0, false);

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

  function goHome({ fromPopState = false, scrollToTop = false } = {}) {
    if (!unlocked) {
      backNavInFlight = false;
      clearItemRouteHash();
      showGateView();
      return;
    }
    if (scrollToTop) {
      savedListScrollY = 0;
    }
    if (!fromPopState && !$('detailView').hidden && window.location.hash.startsWith('#item-')) {
      if (history.state?.gbView === 'detail') {
        if (backNavInFlight) return;
        backNavInFlight = true;
        history.back();
        setTimeout(() => {
          if (backNavInFlight) {
            backNavInFlight = false;
            clearItemRouteHash();
            goHome({ fromPopState: true, scrollToTop });
          }
        }, 450);
        return;
      }
      clearItemRouteHash();
    }
    backNavInFlight = false;
    detailLoadSeq += 1;
    currentDetailId = '';
    const targetY = scrollToTop ? 0 : savedListScrollY;
    showHomeView();
    scrollToY(targetY, scrollToTop);
  }

  function resetSearchFilters() {
    clearTimeout(searchTimer);
    query = '';
    bookmarkOnly = false;
    adminStatusFilter = 'all';
    openDropdownKey = '';
    $('searchInput').value = '';
    Object.keys(filters).forEach((key) => {
      filters[key] = [];
    });
    render();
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
    editLoadSeq += 1;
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

    const seq = ++editLoadSeq;
    let item = base;
    try {
      const full = await loadFullOpportunity(id, { force: true });
      if (seq !== editLoadSeq || !isAdmin) return;
      if (full) item = full;
    } catch (err) {
      if (seq !== editLoadSeq) return;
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
    $('roleCategory').value = item.roleCategory;
    $('role').value = item.role;
    $('cities').value = item.cities.join('、');
    $('statusSelect').value = item.status;
    $('code').value = item.code;
    $('applyUrl').value = item.applyUrl || '';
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
    return supabaseRequest(path, { method, body: payload, prefer: 'return=representation' });
  }

  async function handleEditorSubmit(event) {
    event.preventDefault();
    if (!isAdmin || isEmbeddedInFrame()) return;

    const errWrap = $('editorErrorWrap');
    const errEl = $('editorError');
    errWrap.hidden = true;

    const formData = new FormData(event.target);
    const rawRecruitment = formData.getAll('recruitment').map(String);
    const recruitment = rawRecruitment.includes('招聘类型不限') ? ['招聘类型不限'] : rawRecruitment;
    if (!recruitment.length) {
      errEl.textContent = '请至少勾选一种招聘类型（实习 / 校招 / 社招 / 其他 / 招聘类型不限）';
      errWrap.hidden = false;
      return;
    }

    const rawCities = String(formData.get('cities') || '')
      .split(/[、,，/;\s]+/)
      .map((v) => v.trim().slice(0, 24))
      .filter(Boolean)
      .map((v) => (/^(base)?不限$/i.test(v) ? 'Base不限' : v));
    const dedupCities = [...new Set(rawCities)].slice(0, 20);
    const cities = dedupCities.includes('Base不限') ? ['Base不限'] : dedupCities;
    if (!cities.length) {
      errEl.textContent = '请至少填写一个工作城市';
      errWrap.hidden = false;
      return;
    }

    const rawApplyUrl = String(formData.get('applyUrl') || '').trim();
    const normalizedApplyUrl = normalizeApplyUrl(rawApplyUrl);
    if (normalizedApplyUrl === null) {
      errEl.textContent = '投递链接格式不正确，请填写有效的 http(s) 网址（不填请留空）';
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
        role_category: String(formData.get('roleCategory') || '').trim(),
        role: String(formData.get('role') || '').trim(),
        recruitment,
        cities,
        code: String(formData.get('code') || '').trim(),
        apply_url: normalizedApplyUrl,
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
      writePortalCache();
      closeOverlay('editorOverlay');
      render();
      if (editingId && currentDetailId === editingId) {
        openDetail(editingId, { pushHistory: false });
      } else if (!editingId && currentDetailId) {
        goHome({ scrollToTop: true });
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
      writePortalCache();
      render();
      if (currentDetailId === id) openDetail(id, { pushHistory: false });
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
        writePortalCache();
        closeOverlay('confirmOverlay');
        const wasViewingDeleted = currentDetailId === id;
        render();
        if (wasViewingDeleted) {
          goHome();
        }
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
      writePortalCache();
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
      goHome({ scrollToTop: !$('homeView').hidden });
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
          remember: true,
          resetExpiry: true,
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

    // Submit Admin Login
    $('loginForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      const errEl = $('loginError');
      errEl.hidden = true;

      const email = String($('loginEmail').value || '').trim();
      const password = String($('loginPassword').value || '');
      // 立即清空密码框 DOM 值，缩短明文密码在页面内存中的驻留窗口
      $('loginPassword').value = '';

      const btn = $('loginSubmitBtn');
      btn.disabled = true;
      btn.textContent = '登录中…';

      try {
        await adminSignIn(email, password, true);
        const ok = await unlockPortal({ useAdminAuth: true, silent: true });
        if (!ok || !isAdmin) {
          await adminSignOut(true);
          throw new ApiError('该账号不在管理员白名单（admin_users）中');
        }
        closeOverlay('loginOverlay');
        clearRouteHash('#admin');
        showToast('已进入管理员模式');
      } catch (err) {
        errEl.textContent = err.message || '登录失败';
        errEl.hidden = false;
      } finally {
        btn.disabled = false;
        btn.textContent = '登录';
      }
    });

    // Admin topbar & visitor logout buttons
    $('visitorLogoutBtn').addEventListener('click', () => {
      exitVisitorPortal();
      showToast('已退出');
    });
    $('openCreate').addEventListener('click', openCreateModal);
    $('openSettings').addEventListener('click', openSettingsModal);
    $('adminLogoutBtn').addEventListener('click', () => adminSignOut(false));

    // Community QR lightbox
    $('communityQrBtn').addEventListener('click', () => {
      const qrSrc = safeImageSrc(siteSettings.qr_image);
      if (qrSrc) {
        openLightbox(qrSrc, siteSettings.qr_caption || '组织群二维码');
      } else if (isAdmin) {
        openSettingsModal();
      } else {
        showToast('管理员暂未上传群二维码');
      }
    });

    // Search & Dropdown Filter Bar
    $('searchInput').addEventListener('input', (event) => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        query = event.target.value.trim();
        render();
      }, 120);
    });

    $('filterBar').addEventListener('click', (event) => {
      const trigger = event.target.closest('[data-dd-trigger]');
      if (trigger) {
        const key = trigger.dataset.ddTrigger;
        openDropdownKey = openDropdownKey === key ? '' : key;
        renderFilterBar(activeBookmarkCount());
        return;
      }

      const groupOpt = event.target.closest('[data-dd-group]');
      if (groupOpt) {
        const key = groupOpt.dataset.ddGroup;
        const val = groupOpt.dataset.ddVal;
        if (!filters[key]) return;
        if (!val) {
          filters[key] = [];
          openDropdownKey = '';
        } else {
          filters[key] = filters[key].includes(val)
            ? filters[key].filter((item) => item !== val)
            : [...filters[key], val];
          openDropdownKey = key;
        }
        render();
        return;
      }

      const statusOpt = event.target.closest('[data-dd-status]');
      if (statusOpt) {
        adminStatusFilter = statusOpt.dataset.ddStatus || 'all';
        openDropdownKey = '';
        render();
        return;
      }

      const sortOpt = event.target.closest('[data-dd-sort]');
      if (sortOpt) {
        sortBy = sortOpt.dataset.ddSort === 'updated' ? 'updated' : 'newest';
        openDropdownKey = '';
        render();
        return;
      }

      if (event.target.closest('[data-toggle-bookmark]')) {
        bookmarkOnly = !bookmarkOnly;
        openDropdownKey = '';
        render();
      }
    });

    $('resetAll').addEventListener('click', resetSearchFilters);
    $('detailBack').addEventListener('click', () => goHome());

    $('activeFilters').addEventListener('click', (event) => {
      if (event.target.closest('[data-clear-bookmark]')) {
        bookmarkOnly = false;
        render();
        return;
      }
      if (event.target.closest('[data-clear-status]')) {
        adminStatusFilter = 'all';
        render();
        return;
      }
      if (event.target.closest('[data-clear-query]')) {
        query = '';
        $('searchInput').value = '';
        render();
        return;
      }
      const chip = event.target.closest('[data-remove-group]');
      if (!chip) return;
      const group = chip.dataset.removeGroup;
      const val = chip.dataset.removeVal;
      if (!filters[group]) return;
      filters[group] = filters[group].filter((v) => v !== val);
      render();
    });

    // Editor & Settings Forms
    $('editorForm').addEventListener('change', (event) => {
      const box = event.target;
      if (!(box instanceof HTMLInputElement) || box.name !== 'recruitment' || !box.checked) return;
      const allBoxes = [...document.querySelectorAll('#editorForm input[name="recruitment"]')];
      if (box.value === '招聘类型不限') {
        allBoxes.forEach((other) => {
          if (other !== box) other.checked = false;
        });
      } else {
        allBoxes.forEach((other) => {
          if (other.value === '招聘类型不限') other.checked = false;
        });
      }
    });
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
      if (openDropdownKey) {
        const insideDropdown = event.composedPath().some(
          (node) => node instanceof Element && node.classList.contains('filter-dropdown')
        );
        if (!insideDropdown) closeFilterDropdowns();
      }
      if (event.target.closest('#emptyReset')) {
        resetSearchFilters();
        return;
      }
      if (event.target.closest('#emptyExitBookmark')) {
        bookmarkOnly = false;
        render();
        return;
      }
      if (event.target.closest('#emptyCreateBtn')) {
        openCreateModal();
        return;
      }
      const bookmarkBtn = event.target.closest('[data-bookmark]');
      if (bookmarkBtn) {
        toggleBookmark(bookmarkBtn.dataset.bookmark);
        return;
      }
      const shareBtn = event.target.closest('[data-share-id]');
      if (shareBtn) {
        const shareId = shareBtn.dataset.shareId;
        const shareUrl = `${window.location.origin}${window.location.pathname}${window.location.search}#item-${encodeURIComponent(shareId)}`;
        copyText(shareUrl, shareBtn, '内推直达链接已复制，可发至组织群');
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
        copyText(copy.dataset.copy, copy, copy.dataset.copyToast || '已复制到剪贴板');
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
      if (event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey) {
        const tag = document.activeElement?.tagName || '';
        const anyModal = [...document.querySelectorAll('.overlay')].some((el) => !el.hidden) || !$('lightbox').hidden;
        if (!anyModal && !$('homeView').hidden && !/^(INPUT|TEXTAREA|SELECT)$/.test(tag)) {
          event.preventDefault();
          $('searchInput').focus();
        }
        return;
      }
      if (event.key !== 'Escape') return;
      if (!$('lightbox').hidden) {
        closeLightbox();
        return;
      }
      const openModal = [...document.querySelectorAll('.overlay')].find((item) => !item.hidden);
      if (openModal) {
        closeOverlay(openModal.id);
        return;
      }
      if (openDropdownKey) {
        const closedKey = openDropdownKey;
        closeFilterDropdowns();
        document.querySelector(`[data-dd-trigger="${closedKey}"]`)?.focus();
      }
    });

    const handleRouteStateChange = () => {
      backNavInFlight = false;
      openDropdownKey = '';
      if (!$('lightbox').hidden) closeLightbox();
      document.querySelectorAll('.overlay').forEach((overlay) => {
        if (!overlay.hidden) closeOverlay(overlay.id);
      });
      const route = parseRouteHash();
      if (route.type === 'admin' && !isAdmin) {
        openOverlay('loginOverlay');
        return;
      }
      if (!unlocked) {
        if (route.type === 'detail') pendingRouteDetailId = route.id;
        return;
      }
      if (route.type === 'detail') {
        const match = records.find((r) => r.id.toLowerCase() === route.id && (isAdmin || r.status === 'active'));
        if (match) {
          if (currentDetailId !== match.id) {
            openDetail(match.id, { pushHistory: false });
          }
        } else {
          clearItemRouteHash();
          goHome({ fromPopState: true });
          showToast('该内推不存在或已下架');
        }
        return;
      }
      if (!$('detailView').hidden) {
        goHome({ fromPopState: true });
      }
    };

    window.addEventListener('popstate', handleRouteStateChange);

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
      if (event.key === BOOKMARK_KEY) {
        bookmarks = readBookmarks();
        if (unlocked) {
          render();
          if (currentDetailId) {
            const item = records.find((r) => r.id === currentDetailId);
            if (item) renderDetailTopActions(item);
          }
        }
        return;
      }
      if (event.key === ADMIN_PULSE_KEY && event.newValue) {
        handleAdminPacket(event.newValue);
        return;
      }
      if (event.key === VISITOR_TOKEN_LOCAL_KEY && !event.newValue && unlocked && !isAdmin) {
        exitVisitorPortal();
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

    if ('scrollRestoration' in history) {
      history.scrollRestoration = 'manual';
    }
    purgeLegacyPasscodes();
    bookmarks = readBookmarks();
    const initialRoute = parseRouteHash();
    if (initialRoute.type === 'detail') {
      pendingRouteDetailId = initialRoute.id;
    }
    bindEvents();
    syncChromeState();

    if (!isConfigured()) {
      $('setupNotice').hidden = false;
      showGateView();
      return;
    }

    // 1) 若存在管理员登录态，优先快照秒开并后台静默校验（网络异常时保留会话，绝不误删）
    if (readSession()) {
      const bootEpoch = sessionEpoch;
      const hydrated = hydrateFromPortalCache({ asAdmin: true });
      if (!hydrated) showActiveView('boot');

      try {
        const ok = await unlockPortal({ useAdminAuth: true, silent: true, backgroundRevalidate: hydrated });
        if (bootEpoch !== sessionEpoch) return;
        if (ok && isAdmin) {
          if (window.location.hash === '#admin') clearRouteHash('#admin');
          return;
        }
        resetAdminLocalState();
      } catch (err) {
        if (bootEpoch !== sessionEpoch) return;
        if (err instanceof ApiError && err.isNetwork) {
          if (hydrated) {
            showToast('网络较慢，当前显示上次缓存内容');
            return;
          }
          showGateView();
          $('gateError').textContent = '网络连接异常，管理员登录态已保留，恢复网络后刷新页面即可重试';
          $('gateError').hidden = false;
          return;
        }
        if (!readSession() || err.status === 401 || err.status === 403 || err.code === 'AUTH_EXPIRED') {
          resetAdminLocalState();
        } else if (hydrated) {
          showToast('服务暂时繁忙，当前显示上次缓存内容');
          return;
        } else {
          showGateView();
          $('gateError').textContent = err.message || '服务暂时不可用，请稍后刷新重试';
          $('gateError').hidden = false;
          return;
        }
      }
    }

    // 2) 若本机保存了短期签名访客令牌，优先快照秒开并后台静默刷新（不保存明文群号）
    const saved = readSavedVisitorToken();
    if (saved) {
      const bootEpoch = sessionEpoch;
      const hydrated = hydrateFromPortalCache({ asAdmin: false, visitorToken: saved.token });
      if (!hydrated) showActiveView('boot');
      if (hydrated && window.location.hash === '#admin' && !isAdmin) {
        openOverlay('loginOverlay');
      }

      try {
        const ok = await unlockPortal({
          visitorToken: saved.token,
          remember: saved.persisted,
          silent: true,
          backgroundRevalidate: hydrated
        });
        if (bootEpoch !== sessionEpoch) return;
        if (ok) {
          if (window.location.hash === '#admin' && !isAdmin && $('loginOverlay').hidden) {
            openOverlay('loginOverlay');
          }
          return;
        }
        exitVisitorPortal();
        showToast('验证状态已过期或组织群号已更新，请重新验证');
        return;
      } catch {
        if (bootEpoch !== sessionEpoch) return;
        if (hydrated) {
          showToast('网络较慢，当前显示上次缓存内容');
          return;
        }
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
