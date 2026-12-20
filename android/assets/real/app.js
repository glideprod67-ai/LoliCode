/* LoliCode — логика реального приложения (Supabase auth + OpenCode + файлы) */
(function () {
  'use strict';

  const SUPABASE_URL = 'https://jizkotefywpedkqnhafh.supabase.co';
  const SUPABASE_KEY = 'sb_publishable_AKZlQD6F02eFCBwXbMRouw_8J1n7o9K';
  const ROOT = '/storage/emulated/0';
  const DEFAULT_MODEL = {
    key: 'opencode/deepseek-v4.1-flash-free',
    providerID: 'opencode',
    id: 'deepseek-v4.1-flash-free',
    name: 'DeepSeek V4.1 Flash 1214 Free'
  };
  const PROVIDERS_KEY = 'loli_providers';
  const CHAT_DIRS_KEY = 'loli_chat_dirs';
  const LAST_DIR_KEY = 'loli_last_chat_dir';
  // Supabase Auth работает с email, поэтому логин превращается во внутренний адрес.
  // Пользователь видит и вводит только логин и пароль.
  const LOGIN_DOMAIN = '@lolicode.app';

  const $ = function (id) { return document.getElementById(id); };
  const native = window.LoliNative || null;

  const state = {
    session: null,
    authMode: 'login',
    screen: 'chats',
    device: null,
    allFiles: false,
    notifications: false,
    linux: null,
    logs: [],
    progress: '',
    model: DEFAULT_MODEL.key,
    models: [],
    modelsLoading: false,
    modelsError: '',
    providers: [],
    chatDirs: {},
    reasoningOpen: {},
    reasoningStarts: {},
    sessions: [],
    sessionsLoaded: false,
    sessionsLoading: false,
    sessionsError: '',
    creatingChat: false,
    currentSession: null,
    messages: [],
    chatLoading: false,
    chatError: '',
    chatPollSeq: 0,
    ocRawCount: 0,
    sending: false,
    stopReady: false,
    typing: false,
    sendingStartedAt: 0,
    attachments: [],
    attachBusy: false,
    attachSeq: 0,
    attachPending: '',
    folderPick: { active: false, path: '', entries: [], resolve: null, loading: false },
    filesPath: ROOT,
    filesEntries: [],
    filesTruncated: false,
    filesReqSeq: 0,
    filesPending: 0,
    navReady: false
  };

  /* ------------------------- утилиты ------------------------- */

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function parseJson(raw) {
    if (raw == null) return null;
    if (typeof raw === 'object') return raw;
    try { return JSON.parse(String(raw)); } catch (e) { return null; }
  }

  function nativeCall(name) {
    if (!native || typeof native[name] !== 'function') return null;
    try {
      return native[name].apply(native, Array.prototype.slice.call(arguments, 1));
    } catch (e) {
      console.warn('native.' + name + ' failed', e);
      return null;
    }
  }

  function fmtSize(bytes) {
    const b = Number(bytes) || 0;
    if (b < 1024) return b + ' Б';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' КБ';
    if (b < 1024 * 1024 * 1024) return (b / 1024 / 1024).toFixed(1) + ' МБ';
    return (b / 1024 / 1024 / 1024).toFixed(2) + ' ГБ';
  }

  function fmtTime(ts) {
    if (!ts) return '';
    try {
      return new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    } catch (e) { return ''; }
  }

  function fmtSessionTime(s) {
    const t = s && s.time ? Number(s.time.updated || s.time.created) : 0;
    if (!t) return 'Чат OpenCode';
    try {
      const d = new Date(t);
      const now = new Date();
      if (d.toDateString() === now.toDateString()) {
        return 'Сегодня, ' + d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
      }
      return d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' });
    } catch (e) { return ''; }
  }

  function linuxStateLabel(st) {
    switch (st) {
      case 'running': return 'Работает';
      case 'installing': return 'Установка…';
      case 'starting': return 'Запуск…';
      case 'stopped': return 'Остановлен';
      case 'not_installed': return 'Не установлен';
      case 'error': return 'Ошибка';
      default: return 'Неизвестно';
    }
  }

  let toastTimer = null;
  function toast(msg) {
    const el = $('toast');
    el.textContent = String(msg || '');
    el.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, 2800);
  }

  function updateScrollLock() {
    const locked = !$('chatView').hidden || !$('previewSheet').hidden || !$('inputModal').hidden || !$('confirmModal').hidden
      || !$('folderSheet').hidden || !$('providerSheet').hidden;
    document.body.classList.toggle('modal-open', locked);
  }

  /* ------------------------- Supabase ------------------------- */

  const refreshInFlight = { p: null };

  function normalizeSession(s) {
    if (!s || !s.access_token) return null;
    if (!s.expires_at && s.expires_in) {
      s.expires_at = Math.floor(Date.now() / 1000) + Number(s.expires_in);
    }
    return s;
  }

  function sessionFrom(data) {
    if (!data) return null;
    const candidate = data.session || (data.access_token ? data : null);
    const s = normalizeSession(candidate);
    if (s && !s.user && data.user) s.user = data.user;
    return s;
  }

  async function supaFetch(path, opts) {
    opts = opts || {};
    const headers = { 'apikey': SUPABASE_KEY, 'Content-Type': 'application/json' };
    if (opts.token) headers['Authorization'] = 'Bearer ' + opts.token;
    let res;
    try {
      res = await fetch(SUPABASE_URL + path, {
        method: opts.method || 'GET',
        headers: headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
      });
    } catch (e) {
      throw new Error('Нет связи с Supabase. Проверьте интернет и попробуйте ещё раз.');
    }
    let data = null;
    const text = await res.text();
    if (text) {
      try { data = JSON.parse(text); } catch (e) { data = { raw: text }; }
    }
    if (!res.ok) {
      let msg = '';
      if (data && typeof data === 'object') {
        msg = data.msg || data.error_description || data.message ||
          (typeof data.error === 'string' ? data.error : '') || '';
      }
      if (!msg) msg = 'Ошибка Supabase (' + res.status + ')';
      const err = new Error(String(msg));
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function loadStoredSession() {
    if (!native) return null;
    const raw = nativeCall('getSession');
    return parseJson(raw);
  }

  function saveSession(s) {
    state.session = s;
    if (native) nativeCall('saveSession', JSON.stringify(s));
  }

  function clearStoredSession() {
    state.session = null;
    if (native) nativeCall('clearSession');
  }

  async function refreshSession(s) {
    if (!s || !s.refresh_token) throw new Error('Нет токена обновления');
    const data = await supaFetch('/auth/v1/token?grant_type=refresh_token', {
      method: 'POST',
      body: { refresh_token: s.refresh_token }
    });
    const ns = normalizeSession(data);
    if (!ns) throw new Error('Не удалось обновить сессию');
    if (!ns.user) ns.user = s.user || null;
    if (!ns.user) {
      try { ns.user = await supaFetch('/auth/v1/user', { token: ns.access_token }); } catch (e) {}
    }
    return ns;
  }

  async function refreshUser() {
    let s = state.session;
    if (!s || !s.access_token) return;
    try {
      let u;
      try {
        u = await supaFetch('/auth/v1/user', { token: s.access_token });
      } catch (e) {
        if (e.status !== 401) return;
        if (refreshInFlight.p) { s = await refreshInFlight.p; }
        else {
          refreshInFlight.p = refreshSession(s);
          try { s = await refreshInFlight.p; } finally { refreshInFlight.p = null; }
        }
        saveSession(s);
        u = await supaFetch('/auth/v1/user', { token: s.access_token });
      }
      if (u && u.id) {
        s.user = Object.assign({}, s.user || {}, u);
        saveSession(s);
        if (state.screen === 'settings') renderSettings();
      }
    } catch (e) {
      if (e && (e.status === 401 || e.status === 400)) {
        clearStoredSession();
        closeChat();
        closePreview();
        $('appScreen').hidden = true;
        showAuth();
        setAuthNotice('Сессия истекла. Войдите снова.', 'error');
      }
    }
  }

  function setAuthNotice(text, kind) {
    const el = $('authNotice');
    if (!text) { el.hidden = true; el.textContent = ''; return; }
    el.hidden = false;
    el.className = 'notice' + (kind ? ' notice--' + kind : '');
    el.textContent = text;
  }

  function normalizeLogin(raw) {
    return String(raw == null ? '' : raw).trim().toLowerCase();
  }

  function validLogin(login) {
    return /^[a-z0-9_]{3,20}$/.test(login);
  }

  function loginToEmail(login) {
    return login + LOGIN_DOMAIN;
  }

  function usernameFromUser(user) {
    const meta = user && user.user_metadata;
    if (meta && typeof meta.username === 'string' && meta.username.trim()) {
      return meta.username.trim();
    }
    const email = user && user.email ? String(user.email) : '';
    if (email && email.indexOf(LOGIN_DOMAIN) > 0) {
      return email.slice(0, email.indexOf(LOGIN_DOMAIN));
    }
    return '';
  }

  function setAuthMode(mode) {
    state.authMode = mode === 'signup' ? 'signup' : 'login';
    const isLogin = state.authMode === 'login';
    $('tabLogin').classList.toggle('is-active', isLogin);
    $('tabSignup').classList.toggle('is-active', !isLogin);
    $('authSubmit').textContent = isLogin ? 'Войти' : 'Создать аккаунт';
    $('authLogin').placeholder = isLogin ? 'Ваш логин' : 'От 3 до 20: a-z, 0-9, _';
    $('authPassword').setAttribute('autocomplete', isLogin ? 'current-password' : 'new-password');
    $('authPassword').placeholder = isLogin ? 'Ваш пароль' : 'Минимум 6 символов';
    setAuthNotice('', '');
  }

  function setAuthBusy(busy) {
    $('authSubmit').disabled = !!busy;
    $('authLogin').disabled = !!busy;
    $('authPassword').disabled = !!busy;
    if (busy) {
      $('authSubmit').textContent = state.authMode === 'login' ? 'Вход…' : 'Создание…';
    } else {
      $('authSubmit').textContent = state.authMode === 'login' ? 'Войти' : 'Создать аккаунт';
    }
  }

  async function handleAuthSubmit(e) {
    if (e) e.preventDefault();
    const login = normalizeLogin($('authLogin').value);
    const password = $('authPassword').value;
    $('authLogin').value = login;
    setAuthNotice('', '');
    if (!validLogin(login)) {
      setAuthNotice('Логин: от 3 до 20 символов, только латинские буквы, цифры и _.', 'error');
      return;
    }
    if (password.length < 6) {
      setAuthNotice('Пароль должен быть не короче 6 символов.', 'error');
      return;
    }
    setAuthBusy(true);
    try {
      if (state.authMode === 'signup') {
        const data = await supaFetch('/auth/v1/signup', {
          method: 'POST',
          body: { email: loginToEmail(login), password: password, data: { username: login } }
        });
        const s = sessionFrom(data);
        if (s) {
          if (!s.user && data && data.user) s.user = data.user;
          if (s.user) s.user.user_metadata = Object.assign({}, s.user.user_metadata || {}, { username: login });
          saveSession(s);
          setAuthBusy(false);
          enterApp(s);
          toast('Аккаунт создан');
        } else {
          setAuthBusy(false);
          $('authPassword').value = '';
          setAuthMode('login');
          $('authLogin').value = login;
          setAuthNotice('Логин создан, но Supabase требует подтверждение email. Выключите Confirm email в Supabase (Authentication → Sign In / Providers → Email) и войдите снова.', 'error');
        }
      } else {
        const data = await supaFetch('/auth/v1/token?grant_type=password', {
          method: 'POST',
          body: { email: loginToEmail(login), password: password }
        });
        const s = sessionFrom(data);
        if (!s) throw new Error('Supabase не вернул сессию');
        if (!s.user) s.user = (data && data.user) || { email: loginToEmail(login) };
        s.user.user_metadata = Object.assign({ username: login }, s.user.user_metadata || {});
        saveSession(s);
        $('authPassword').value = '';
        setAuthBusy(false);
        enterApp(s);
      }
    } catch (err) {
      setAuthBusy(false);
      let msg = err && err.message ? err.message : 'Не удалось выполнить вход';
      if (/invalid login credentials/i.test(msg)) msg = 'Неверный логин или пароль.';
      else if (/email not confirmed/i.test(msg)) msg = 'В Supabase включено подтверждение email. Выключите Confirm email в настройках Supabase, чтобы входить по логину.';
      else if (/user already registered|already been registered/i.test(msg)) msg = 'Этот логин уже занят — войдите или выберите другой.';
      else if (/password should be at least|password is too short|weak.?password/i.test(msg)) msg = 'Пароль слишком простой или короткий — минимум 6 символов.';
      else if (/rate limit|too many requests|429/i.test(msg)) msg = 'Слишком много попыток. Подождите немного и попробуйте снова.';
      setAuthNotice(msg, 'error');
    }
  }

  async function doSignOut() {
    const ok = await confirmDialog('Выйти из аккаунта?', 'Сессия будет удалена с этого телефона.', 'Выйти');
    if (!ok) return;
    const s = state.session;
    if (s && s.access_token) {
      try { await supaFetch('/auth/v1/logout', { method: 'POST', token: s.access_token }); } catch (e) {}
    }
    clearStoredSession();
    state.sessions = []; state.sessionsLoaded = false; state.sessionsError = ''; state.creatingChat = false;
    state.models = []; state.modelsError = ''; state.modelsLoading = false;
    closeChat();
    $('appScreen').hidden = true;
    $('bootScreen').hidden = true;
    $('authScreen').hidden = false;
    setAuthMode('login');
    $('authPassword').value = '';
  }

  /* ------------------------- OpenCode bridge ------------------------- */

  let ocSeq = 0;
  const ocPending = new Map();

  function ocRequest(method, path, body, timeoutMs) {
    return new Promise(function (resolve, reject) {
      if (!native || typeof native.opencodeRequest !== 'function') {
        reject(new Error('Мост OpenCode недоступен'));
        return;
      }
      const id = ++ocSeq;
      const limit = timeoutMs || 120000;
      const timer = setTimeout(function () {
        if (!ocPending.has(id)) return;
        ocPending.delete(id);
        reject(new Error('OpenCode не ответил за ' + Math.max(1, Math.round(limit / 1000)) + ' с'));
      }, limit);
      function clearTimer() { clearTimeout(timer); }
      ocPending.set(id, {
        resolve: function (v) { clearTimer(); resolve(v); },
        reject: function (e) { clearTimer(); reject(e); }
      });
      try {
        native.opencodeRequest(id, method, path, body === undefined || body === null ? null : JSON.stringify(body));
      } catch (e) {
        ocPending.delete(id);
        clearTimer();
        reject(e);
      }
    });
  }

  function extractOcError(data, status) {
    if (data == null) return 'Ошибка OpenCode (' + status + ')';
    if (typeof data === 'string') return data || ('Ошибка OpenCode (' + status + ')');
    if (typeof data === 'object') {
      let msg = data.message || data.error || data.msg || data.name || '';
      if (typeof msg === 'object' && msg) msg = msg.message || msg.msg || JSON.stringify(msg);
      if (!msg && data.data && typeof data.data === 'object') {
        msg = data.data.message || (data.data.error && data.data.error.message) || '';
      }
      if (!msg) msg = 'Ошибка OpenCode (' + status + ')';
      return String(msg);
    }
    return String(data);
  }

  function rejectPending(reason) {
    const err = new Error(reason || 'Linux остановлен');
    ocPending.forEach(function (p) { try { p.reject(err); } catch (e) {} });
    ocPending.clear();
  }

  function handleOcResponse(ev) {
    if (!ev) return;
    const p = ocPending.get(ev.id);
    if (!p) return;
    ocPending.delete(ev.id);
    if (!ev.status) {
      p.reject(new Error(ev.error || 'OpenCode не ответил'));
      return;
    }
    let data = ev.body;
    if (typeof data === 'string' && data.length) {
      try { data = JSON.parse(data); } catch (e) {}
    }
    if (ev.status >= 400) {
      p.reject(new Error(extractOcError(data, ev.status)));
      return;
    }
    p.resolve(data);
  }

  function isLinuxRunning() {
    return !!(state.linux && state.linux.running);
  }

  function startLinux() {
    if (!native) { toast('Запуск Linux доступен только в приложении'); return; }
    const l = state.linux || {};
    const st = l.state || '';
    if (l.running || st === 'installing' || st === 'starting') return;
    nativeCall('startLinux');
    toast(l.installed ? 'Запускаю Linux…' : 'Устанавливаю Linux и OpenCode…');
  }

  async function stopLinux() {
    const ok = await confirmDialog('Остановить Linux?', 'OpenCode и локальные процессы будут остановлены. Чаты сохранятся.', 'Остановить');
    if (!ok) return;
    rejectPending('Linux остановлен');
    nativeCall('stopLinux');
    toast('Linux остановлен');
  }

  function ensureLinuxRunning() {
    if (isLinuxRunning()) return true;
    const st = (state.linux && state.linux.state) || '';
    if (st === 'installing' || st === 'starting') {
      toast('Linux уже запускается, подождите…');
      return false;
    }
    toast('Сначала запустите Linux');
    startLinux();
    return false;
  }

  async function checkHealth() {
    if (!isLinuxRunning()) { toast('Linux не запущен'); return; }
    try {
      const h = await ocRequest('GET', '/global/health');
      toast('OpenCode отвечает' + (h && h.version ? ' · v' + h.version : ''));
    } catch (e) {
      toast('OpenCode не отвечает: ' + e.message);
    }
  }

  /* ------------------------- статус Linux ------------------------- */

  function refreshDeviceInfo() {
    const d = parseJson(nativeCall('getDeviceInfo'));
    if (!d) return;
    state.device = d;
    if (typeof d.allFiles === 'boolean') state.allFiles = d.allFiles;
    if (typeof d.notifications === 'boolean') state.notifications = d.notifications;
  }

  function setLinuxStatus(status) {
    if (!status || typeof status !== 'object') return;
    const prevRunning = isLinuxRunning();
    state.linux = status;
    if (Array.isArray(status.logs)) state.logs = status.logs.slice(-160);
    if (status.state === 'running') state.progress = '';
    else if (status.state !== 'installing' && status.state !== 'starting') state.progress = '';

    const running = !!status.running;
    if (prevRunning && !running) {
      state.sessionsLoaded = false;
      state.sessions = [];
      state.sessionsError = '';
      state.models = [];
      state.modelsError = '';
      state.modelsLoading = false;
      rejectPending('Linux остановлен');
      stopReasoningTicker();
    }
    renderTopStatus();
    renderChatLinuxCard();
    renderPulse();
    renderLogs();
    if (state.screen === 'settings') renderSettings();

    if (running) {
      if (!prevRunning) {
        ensureModels(true);
        if (!state.sessionsLoaded) loadSessions();
        if (state.currentSession) loadMessages(state.currentSession.id);
      }
    }
  }

  function refreshStatus() {
    const s = parseJson(nativeCall('getLinuxStatus'));
    if (s) setLinuxStatus(s);
  }

  function renderTopStatus() {
    const l = state.linux || {};
    const st = l.state || 'unknown';
    let cls = '';
    let text = 'Linux не установлен';
    if (st === 'running') { cls = 'pill--ok'; text = 'OpenCode готов'; }
    else if (st === 'installing') { cls = 'pill--busy'; text = 'Установка Linux…'; }
    else if (st === 'starting') { cls = 'pill--busy'; text = 'Запуск OpenCode…'; }
    else if (st === 'error') { cls = 'pill--err'; text = 'Ошибка Linux'; }
    else if (st === 'stopped') { text = 'Linux остановлен'; }
    $('topStatus').className = 'pill ' + cls;
    $('topStatusText').textContent = text;
  }

  function renderLogs() {
    const pre = $('pulseLogs');
    if (!pre) return;
    const lines = (state.logs || []).slice(-100);
    pre.textContent = lines.length ? lines.join('\n') : 'Пока пусто';
    if (state.screen === 'pulse') pre.scrollTop = pre.scrollHeight;
  }

  /* ------------------------- провайдеры ------------------------- */

  const modelsFetchPending = new Map();
  let modelsFetchSeq = 0;

  function validProviderId(id) {
    return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(String(id || ''));
  }

  function normalizeProviders(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    const seen = {};
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (!p || typeof p !== 'object') continue;
      let id = String(p.id || '').trim().toLowerCase();
      if (!validProviderId(id) || id === 'opencode' || seen[id]) continue;
      let baseURL = String(p.baseURL || '').trim();
      if (!/^https?:\/\//i.test(baseURL)) continue;
      const models = [];
      const srcModels = Array.isArray(p.models) ? p.models : [];
      for (let j = 0; j < srcModels.length; j++) {
        const m = srcModels[j];
        let mid = '';
        let mname = '';
        let reasoning = false;
        if (typeof m === 'string') mid = m;
        else if (m && typeof m === 'object') {
          mid = String(m.id || '').trim();
          mname = String(m.name || '').trim();
          reasoning = !!m.reasoning;
        }
        mid = mid.trim();
        if (!mid || models.some(function (x) { return x.id === mid; })) continue;
        models.push({
          id: mid,
          name: mname && mname !== mid ? mname : mid,
          reasoning: reasoning
        });
      }
      if (!models.length) continue;
      seen[id] = true;
      out.push({
        id: id,
        name: String(p.name || id).trim() || id,
        baseURL: baseURL.replace(/\/+$/, ''),
        apiKey: String(p.apiKey || ''),
        models: models
      });
    }
    return out;
  }

  function loadProviders() {
    let raw = null;
    try { raw = localStorage.getItem(PROVIDERS_KEY); } catch (e) {}
    let list = parseJson(raw);
    if (!Array.isArray(list)) {
      const n = parseJson(nativeCall('getProviders'));
      list = n && Array.isArray(n.providers) ? n.providers : (Array.isArray(n) ? n : []);
    }
    state.providers = normalizeProviders(list);
  }

  function persistProviders(restart) {
    try { localStorage.setItem(PROVIDERS_KEY, JSON.stringify(state.providers)); } catch (e) {}
    const res = parseJson(nativeCall('saveProviders', JSON.stringify({ providers: state.providers }), !!restart));
    return res || { ok: false, error: 'Нет ответа от приложения' };
  }

  function syncProvidersToNative() {
    if (!native || typeof native.saveProviders !== 'function') return;
    try { native.saveProviders(JSON.stringify({ providers: state.providers }), false); } catch (e) {}
  }

  function providerFetchModels(baseURL, apiKey) {
    return new Promise(function (resolve, reject) {
      if (!native || typeof native.fetchModels !== 'function') {
        reject(new Error('Загрузка моделей доступна только в приложении'));
        return;
      }
      const id = ++modelsFetchSeq;
      let done = false;
      const finish = function (ok, data) {
        if (done) return;
        done = true;
        modelsFetchPending.delete(id);
        if (ok) resolve(data);
        else reject(new Error(data || 'Не удалось загрузить модели'));
      };
      modelsFetchPending.set(id, { finish: finish });
      setTimeout(function () { finish(false, 'API не ответил за 25 секунд'); }, 25000);
      try {
        native.fetchModels(id, baseURL, apiKey || '');
      } catch (e) {
        finish(false, 'Ошибка запуска загрузки');
      }
    });
  }

  function handleModelsFetched(ev) {
    if (!ev) return;
    const p = modelsFetchPending.get(ev.id);
    if (!p) return;
    if (ev.ok) p.finish(true, Array.isArray(ev.models) ? ev.models : []);
    else p.finish(false, ev.error || 'Не удалось получить список моделей');
  }

  let providerEditingId = null;
  let providerIdTouched = false;

  function providerById(id) {
    return state.providers.filter(function (p) { return p.id === id; })[0] || null;
  }

  function slugifyProvider(raw) {
    return String(raw || '').toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 28);
  }

  function uniqueProviderId(base, exceptId) {
    let b = validProviderId(base) ? base : 'custom';
    if (b === 'opencode') b = 'custom';
    let id = b;
    let n = 2;
    while (id === 'opencode' || (id !== exceptId && providerById(id))) {
      id = (b.slice(0, 26) + '-' + n).replace(/[^a-z0-9_-]/g, '');
      n++;
    }
    return id;
  }

  function setProviderNotice(text, kind) {
    const el = $('providerNotice');
    if (!el) return;
    if (!text) {
      el.hidden = true;
      el.textContent = '';
      el.className = 'notice';
      return;
    }
    el.hidden = false;
    el.textContent = text;
    el.className = 'notice' + (kind === 'error' ? ' notice--error' : kind === 'ok' ? ' notice--ok' : '');
  }

  function addProviderModelRow(model) {
    const box = $('providerModels');
    if (!box) return;
    const m = model || { id: '', name: '', reasoning: false };
    const row = document.createElement('div');
    row.className = 'prov-model';
    row.innerHTML =
      '<input class="input prov-model__id" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="ID модели" value="' + escapeHtml(m.id || '') + '">' +
      '<input class="input prov-model__name" type="text" autocomplete="off" placeholder="Название" value="' + escapeHtml(m.name && m.name !== m.id ? m.name : (m.name || '')) + '">' +
      '<button class="icon-btn icon-btn--sm icon-btn--danger prov-model__remove" type="button" data-remove-model="1" title="Убрать модель"><svg class="ic"><use href="#i-trash"></use></svg></button>' +
      '<label class="prov-model__check"><input type="checkbox" class="prov-model__reason"' + (m.reasoning ? ' checked' : '') + '> Поддерживает размышления</label>';
    box.appendChild(row);
  }

  function renderProviderModelRows(models) {
    const box = $('providerModels');
    if (!box) return;
    box.innerHTML = '';
    const list = Array.isArray(models) && models.length ? models : [{ id: '', name: '', reasoning: false }];
    list.forEach(function (m) { addProviderModelRow(m); });
  }

  function collectProviderModels() {
    const rows = document.querySelectorAll('#providerModels .prov-model');
    const out = [];
    for (let i = 0; i < rows.length; i++) {
      const idEl = rows[i].querySelector('.prov-model__id');
      const nameEl = rows[i].querySelector('.prov-model__name');
      const reasonEl = rows[i].querySelector('.prov-model__reason');
      const id = idEl ? idEl.value.trim() : '';
      if (!id) continue;
      if (out.some(function (m) { return m.id === id; })) continue;
      const name = nameEl ? nameEl.value.trim() : '';
      out.push({ id: id, name: name || id, reasoning: !!(reasonEl && reasonEl.checked) });
    }
    return out;
  }

  function openProviderSheet(provider) {
    providerEditingId = provider ? provider.id : null;
    providerIdTouched = !!provider;
    setProviderNotice('');
    $('providerSheetTitle').textContent = provider ? 'Изменить провайдера' : 'Новый провайдер';
    $('provName').value = provider ? provider.name : '';
    $('provId').value = provider ? provider.id : '';
    $('provId').disabled = !!provider;
    $('provBase').value = provider ? provider.baseURL : '';
    $('provKey').value = provider ? provider.apiKey : '';
    renderProviderModelRows(provider ? provider.models : []);
    $('providerFetchBtn').disabled = false;
    $('providerSaveBtn').disabled = false;
    $('providerSheet').hidden = false;
    $('providerForm').scrollTop = 0;
    updateScrollLock();
    setTimeout(function () { try { if (!provider) $('provName').focus(); } catch (e) {} }, 50);
  }

  function closeProviderSheet() {
    providerEditingId = null;
    $('providerSheet').hidden = true;
    updateScrollLock();
  }

  function fetchProviderModelsIntoForm() {
    const baseURL = $('provBase').value.trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(baseURL)) {
      setProviderNotice('Укажите Base URL, начинающийся с http:// или https://', 'error');
      return;
    }
    const apiKey = $('provKey').value.trim();
    const btn = $('providerFetchBtn');
    btn.disabled = true;
    setProviderNotice('Загружаю список моделей из API…');
    providerFetchModels(baseURL, apiKey).then(function (models) {
      if (!models.length) {
        setProviderNotice('API вернул пустой список моделей', 'error');
        return;
      }
      const existing = {};
      collectProviderModels().forEach(function (m) { existing[m.id] = m; });
      const out = models.slice(0, 200).map(function (m) {
        const mid = String(m && m.id || '').trim();
        const prev = existing[mid];
        return {
          id: mid,
          name: String(m && m.name || mid).trim() || mid,
          reasoning: prev ? !!prev.reasoning : false
        };
      }).filter(function (m) { return !!m.id; });
      renderProviderModelRows(out);
      setProviderNotice('Загружено моделей: ' + out.length + '. Отметьте «размышления» у нужных моделей.', 'ok');
    }).catch(function (e) {
      setProviderNotice((e && e.message) || 'Не удалось загрузить модели', 'error');
    }).then(function () {
      if ($('providerSheet') && !$('providerSheet').hidden) btn.disabled = false;
    });
  }

  function saveProviderFromForm() {
    if (state.sending) {
      setProviderNotice('Дождитесь ответа модели или остановите генерацию', 'error');
      return;
    }
    const name = $('provName').value.trim();
    const baseURL = $('provBase').value.trim().replace(/\/+$/, '');
    const apiKey = $('provKey').value.trim();
    if (!name) {
      setProviderNotice('Введите название провайдера', 'error');
      return;
    }
    if (!/^https?:\/\/[^\s]+$/i.test(baseURL)) {
      setProviderNotice('Укажите корректный Base URL (http:// или https://)', 'error');
      return;
    }
    const models = collectProviderModels();
    if (!models.length) {
      setProviderNotice('Добавьте хотя бы одну модель с ID', 'error');
      return;
    }
    let id = providerEditingId;
    if (!id) {
      const entered = $('provId').value.trim().toLowerCase();
      if (entered) {
        if (!validProviderId(entered)) {
          setProviderNotice('ID: 2–32 символа, только a-z, 0-9, _ и - (начинается с буквы или цифры)', 'error');
          return;
        }
        if (entered === 'opencode') {
          setProviderNotice('ID «opencode» уже занят встроенным провайдером', 'error');
          return;
        }
        if (providerById(entered)) {
          setProviderNotice('Провайдер с таким ID уже есть', 'error');
          return;
        }
        id = entered;
      } else {
        id = uniqueProviderId(slugifyProvider(name) || 'custom', null);
      }
    }
    const provider = { id: id, name: name, baseURL: baseURL, apiKey: apiKey, models: models };
    if (providerEditingId) {
      state.providers = state.providers.map(function (p) { return p.id === providerEditingId ? provider : p; });
    } else {
      state.providers = state.providers.concat([provider]);
    }
    const res = persistProviders(true);
    if (!res.ok) {
      setProviderNotice('Не удалось сохранить провайдера: ' + (res.error || 'ошибка приложения'), 'error');
      return;
    }
    closeProviderSheet();
    if (isLinuxRunning()) {
      state.models = [];
      state.modelsLoading = false;
      state.modelsError = '';
      state.sessionsLoaded = false;
      renderModelSelects();
      toast('Провайдер сохранён, перезапускаю OpenCode…');
    } else {
      toast('Провайдер сохранён. Модели появятся после запуска Linux.');
    }
    renderSettings();
  }

  async function deleteProviderById(id) {
    const p = providerById(id);
    if (!p) return;
    if (state.sending) { toast('Дождитесь ответа модели или остановите генерацию'); return; }
    const ok = await confirmDialog('Удалить провайдера?', '«' + p.name + '» и его ' + p.models.length + ' мод. будут убраны из списка. Ключ API удалится с телефона.', 'Удалить');
    if (!ok) return;
    state.providers = state.providers.filter(function (x) { return x.id !== id; });
    const sp = splitModelKey(state.model);
    if (sp.providerID === id) {
      const fallback = state.models.filter(function (m) { return m.providerID !== id; })[0] || DEFAULT_MODEL;
      saveModel(fallback.key || DEFAULT_MODEL.key);
    }
    state.models = state.models.filter(function (m) { return m.providerID !== id; });
    const res = persistProviders(true);
    if (!res.ok) {
      toast('Не удалось сохранить: ' + (res.error || 'ошибка приложения'));
      return;
    }
    renderModelSelects();
    renderSettings();
    if (isLinuxRunning()) {
      state.models = [];
      state.modelsLoading = false;
      state.modelsError = '';
      state.sessionsLoaded = false;
      toast('Провайдер удалён, перезапускаю OpenCode…');
    } else {
      toast('Провайдер удалён');
    }
  }

  function handleProviderModelsClick(e) {
    const remove = e.target.closest('[data-remove-model]');
    if (remove) {
      const row = remove.closest('.prov-model');
      if (row) row.remove();
      if (!$('providerModels').children.length) addProviderModelRow();
    }
  }

  /* ------------------------- модели ------------------------- */

  function splitModelKey(key) {
    const s = String(key || '');
    const i = s.indexOf('/');
    if (i <= 0) return { providerID: 'opencode', id: s || DEFAULT_MODEL.id };
    return { providerID: s.slice(0, i), id: s.slice(i + 1) };
  }

  function loadSavedModel() {
    try {
      const raw = localStorage.getItem('loli_model') || '';
      if (!raw) return DEFAULT_MODEL.key;
      return raw.indexOf('/') > 0 ? raw : 'opencode/' + raw;
    } catch (e) { return DEFAULT_MODEL.key; }
  }

  function modelList() {
    const list = (state.models && state.models.length) ? state.models.slice() : [DEFAULT_MODEL];
    if (!list.some(function (m) { return m.key === state.model; })) {
      const sp = splitModelKey(state.model);
      list.unshift({ key: state.model, providerID: sp.providerID, id: sp.id, name: sp.id, providerName: '' });
    }
    return list;
  }

  function modelOptionLabel(m) {
    const providerName = m.providerName || (m.providerID === 'opencode' ? 'OpenCode' : m.providerID || '');
    const name = m.name && m.name !== m.id ? m.name : m.id;
    return name + (providerName ? ' · ' + providerName : '');
  }

  function fillModelSelect(sel) {
    if (!sel) return;
    const list = modelList();
    sel.innerHTML = list.map(function (m) {
      return '<option value="' + escapeHtml(m.key) + '"' + (m.key === state.model ? ' selected' : '') + '>' +
        escapeHtml(modelOptionLabel(m)) + '</option>';
    }).join('');
    sel.value = state.model;
  }

  function saveModel(key) {
    if (!key) return;
    state.model = key;
    try { localStorage.setItem('loli_model', key); } catch (e) {}
    fillModelSelect($('chatModel'));
    fillModelSelect($('settingsModel'));
  }

  function renderModelSelects() {
    fillModelSelect($('chatModel'));
    fillModelSelect($('settingsModel'));
  }

  async function ensureModels(force) {
    if (!isLinuxRunning()) {
      renderModelSelects();
      return;
    }
    if (state.modelsLoading) return;
    if (state.models.length && !force) {
      state.modelsError = '';
      renderModelSelects();
      return;
    }
    state.modelsLoading = true;
    state.modelsError = '';
    renderModelSelects();
    try {
      const data = await ocRequest('GET', '/provider', null, 180000);
      const all = data && Array.isArray(data.all) ? data.all : [];
      const models = [];
      for (let i = 0; i < all.length; i++) {
        const prov = all[i];
        if (!prov || !prov.id || !prov.models) continue;
        const providerName = prov.name || prov.id;
        const ids = Object.keys(prov.models);
        for (let j = 0; j < ids.length; j++) {
          const id = ids[j];
          const m = prov.models[id] || {};
          const caps = m.capabilities || {};
          models.push({
            key: prov.id + '/' + id,
            providerID: prov.id,
            id: id,
            name: m.name || id,
            providerName: providerName,
            reasoning: !!caps.reasoning
          });
        }
      }
      models.sort(function (a, b) {
        if ((a.providerID === 'opencode') !== (b.providerID === 'opencode')) return a.providerID === 'opencode' ? -1 : 1;
        if (a.providerID !== b.providerID) return a.providerID < b.providerID ? -1 : 1;
        return (a.name || a.id) < (b.name || b.id) ? -1 : 1;
      });
      if (models.length) {
        state.models = models;
        if (!models.some(function (m) { return m.key === state.model; })) {
          const def = models.filter(function (m) { return m.key === DEFAULT_MODEL.key; })[0];
          saveModel(def ? def.key : models[0].key);
        }
      } else {
        state.modelsError = 'OpenCode не вернул модели';
      }
    } catch (e) {
      state.modelsError = (e && e.message) || 'Ошибка';
    } finally {
      state.modelsLoading = false;
      renderModelSelects();
      if (state.screen === 'settings') renderSettings();
    }
  }

  /* ------------------------- папки чатов ------------------------- */

  function loadChatDirs() {
    state.chatDirs = {};
    try {
      const raw = parseJson(localStorage.getItem(CHAT_DIRS_KEY));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        Object.keys(raw).forEach(function (k) {
          if (raw[k] && typeof raw[k] === 'string') state.chatDirs[k] = raw[k];
        });
      }
    } catch (e) {}
  }

  function saveChatDirs() {
    try {
      const keys = Object.keys(state.chatDirs);
      if (keys.length > 200) {
        keys.slice(0, keys.length - 200).forEach(function (k) { delete state.chatDirs[k]; });
      }
      localStorage.setItem(CHAT_DIRS_KEY, JSON.stringify(state.chatDirs));
    } catch (e) {}
  }

  function rememberChatDir(s) {
    if (!s || !s.id || !s.directory) return;
    if (state.chatDirs[s.id] !== s.directory) {
      state.chatDirs[s.id] = s.directory;
      saveChatDirs();
    }
  }

  function displayDir(path) {
    const p = String(path || '').replace(/\/+$/, '');
    if (p === '/sdcard' || p === '/storage/self/primary') return ROOT;
    if (p.indexOf('/sdcard/') === 0) return ROOT + p.slice('/sdcard'.length);
    if (p.indexOf('/storage/self/primary/') === 0) return ROOT + p.slice('/storage/self/primary'.length);
    return p;
  }

  function chatDirOf(s) {
    if (!s) return '';
    if (s.directory) return displayDir(s.directory);
    if (state.chatDirs[s.id]) return displayDir(state.chatDirs[s.id]);
    return (state.linux && state.linux.workDir) || '';
  }

  function shortDir(path) {
    const p = displayDir(path);
    if (!p) return '';
    if (p === '/root') return '/root';
    const rootP = String(ROOT).replace(/\/+$/, '');
    if (p === rootP) return 'SD-карта';
    let parts;
    if (p.indexOf(rootP + '/') === 0) parts = p.slice(rootP.length + 1).split('/').filter(Boolean);
    else parts = p.split('/').filter(Boolean);
    if (parts.length <= 1) return parts[0] || p;
    if (parts.length === 2) return parts.join('/');
    return '…/' + parts.slice(-2).join('/');
  }

  function defaultChatDir() {
    if (state.linux && state.linux.workDir) return state.linux.workDir;
    return state.allFiles ? ROOT : '/root';
  }

  function lastChatDir() {
    let saved = '';
    try { saved = localStorage.getItem(LAST_DIR_KEY) || ''; } catch (e) {}
    if (saved === '/root') return '/root';
    if (state.allFiles && saved.indexOf(ROOT) === 0) return saved;
    return defaultChatDir();
  }

  function setLastChatDir(path) {
    try { localStorage.setItem(LAST_DIR_KEY, path); } catch (e) {}
  }

  function folderParent(path) {
    const p = String(path || '').replace(/\/+$/, '');
    if (p === '/root' || p === ROOT) return null;
    if (p.indexOf(ROOT + '/') === 0) {
      let parent = p.replace(/\/[^/]+$/, '');
      if (parent !== ROOT && parent.indexOf(ROOT + '/') !== 0) parent = ROOT;
      return parent || ROOT;
    }
    return null;
  }

  function folderNavigate(path) {
    const fp = state.folderPick;
    if (!fp.active) return;
    if (!state.allFiles) {
      fp.path = '/root';
      fp.entries = [];
      renderFolderPicker();
      return;
    }
    if (path === '/root') {
      fp.path = '/root';
      fp.entries = [];
      renderFolderPicker();
      return;
    }
    const res = parseJson(nativeCall('listDir', path)) || { ok: false, error: 'Нет ответа от приложения' };
    if (!res.ok) {
      if (String(path) !== ROOT && String(path).indexOf(ROOT) === 0) {
        toast(res.error || 'Не удалось открыть папку');
        folderNavigate(ROOT);
        return;
      }
      if (String(path) !== ROOT) toast(res.error || 'Не удалось открыть папку');
      fp.path = '/root';
      fp.entries = [];
      renderFolderPicker();
      return;
    }
    fp.path = res.path || path;
    fp.entries = (Array.isArray(res.entries) ? res.entries : []).filter(function (e) { return e && e.dir; });
    renderFolderPicker();
  }

  function renderFolderPicker() {
    const fp = state.folderPick;
    $('folderPath').textContent = fp.path || '/root';
    const quick = [
      { label: 'LoliCode', path: ROOT + '/LoliCode' },
      { label: 'Загрузки', path: ROOT + '/Download' },
      { label: 'Документы', path: ROOT + '/Documents' },
      { label: '/root', path: '/root' }
    ];
    $('folderQuick').innerHTML = quick.map(function (q) {
      return '<button class="folder-chip" type="button" data-folder-jump="' + escapeHtml(q.path) + '">' +
        '<svg class="ic"><use href="#i-folder"></use></svg><span>' + escapeHtml(q.label) + '</span></button>';
    }).join('');
    const up = folderParent(fp.path);
    $('folderUpBtn').disabled = !up;
    $('folderNewBtn').disabled = !state.allFiles || (fp.path || '').indexOf(ROOT) !== 0;
    $('folderChooseBtn').textContent = fp.path === '/root' ? 'Выбрать /root' : 'Выбрать папку';
    const box = $('folderList');
    if (!state.allFiles) {
      box.innerHTML = '<div class="folder-hint"><strong>Нет доступа ко всем файлам.</strong><br>Можно создать чат в домашней папке Linux (/root) или разрешить доступ к файлам телефона и выбрать любую папку.</div>' +
        '<div class="card__actions"><button class="btn btn--ghost btn--small" type="button" data-folder-perm="1"><svg class="ic"><use href="#i-shield"></use></svg> Доступ к файлам</button></div>';
      return;
    }
    if (fp.path === '/root') {
      box.innerHTML = '<div class="folder-hint">Домашняя папка Linux (/root). Нажмите «Выбрать /root», чтобы создать чат здесь, или откройте папку на телефоне.</div>';
      return;
    }
    const entries = fp.entries || [];
    if (!entries.length) {
      box.innerHTML = '<div class="folder-hint">Подпапок нет.<br>Можно выбрать эту папку или создать новую.</div>';
      return;
    }
    box.innerHTML = entries.map(function (e) {
      return '<button class="folder-row" type="button" data-folder-open="' + escapeHtml(e.path) + '">' +
        '<span class="folder-row__icon"><svg class="ic"><use href="#i-folder"></use></svg></span>' +
        '<span class="folder-row__body"><span class="folder-row__name">' + escapeHtml(e.name) + '</span>' +
        '<span class="folder-row__sub">' + escapeHtml(e.path) + '</span></span>' +
        '<svg class="ic"><use href="#i-chev"></use></svg></button>';
    }).join('');
  }

  function closeFolderPicker(value) {
    const fp = state.folderPick;
    if (!fp.active) return;
    fp.active = false;
    const r = fp.resolve;
    fp.resolve = null;
    $('folderSheet').hidden = true;
    updateScrollLock();
    if (r) r(value || null);
  }

  function chooseChatFolder() {
    return new Promise(function (resolve) {
      const fp = state.folderPick;
      fp.active = true;
      fp.resolve = resolve;
      fp.entries = [];
      fp.path = state.allFiles ? lastChatDir() : '/root';
      $('folderSheet').hidden = false;
      updateScrollLock();
      if (state.allFiles && fp.path !== '/root') folderNavigate(fp.path);
      else renderFolderPicker();
    });
  }

  /* ------------------------- чаты ------------------------- */

  function renderChatLinuxCard() {
    const card = $('chatLinuxCard');
    if (!card) return;
    if (isLinuxRunning()) { card.hidden = true; card.innerHTML = ''; return; }
    card.hidden = false;
    const l = state.linux || {};
    const st = l.state || 'unknown';
    if (st === 'installing' || st === 'starting') {
      card.innerHTML =
        '<div class="card__row"><div class="card__title">' +
        (st === 'installing' ? 'Установка Linux…' : 'Запуск OpenCode…') +
        '</div><span class="dot" style="background:var(--warn)"></span></div>' +
        '<p class="card__text">' + escapeHtml((l.message || 'Подготовка…') + (state.progress ? ' · ' + state.progress : '')) + '</p>';
      return;
    }
    const err = st === 'error' ? (l.error || l.message || 'Ошибка запуска') : '';
    card.innerHTML =
      '<div class="card__title">' + (st === 'error' ? 'Linux не запустился' : 'Linux не запущен') + '</div>' +
      '<p class="card__text">' + escapeHtml(err || 'Для чатов нужен локальный Alpine Linux и OpenCode. Установка занимает около 300 МБ и выполняется один раз.') + '</p>' +
      '<div class="card__actions"><button class="btn btn--primary btn--small" type="button" data-action="start-linux">' +
      '<svg class="ic"><use href="#i-play"></use></svg> ' + (l.installed ? 'Запустить Linux' : 'Установить и запустить') + '</button></div>';
  }

  function sessionById(id) {
    return state.sessions.filter(function (s) { return s.id === id; })[0] || null;
  }

  function renderSessions() {
    const box = $('sessionsList');
    $('chatsSub').textContent = isLinuxRunning() ? 'OpenCode на этом телефоне' : 'Локальный OpenCode';
    if (!isLinuxRunning()) {
      box.innerHTML = '<div class="empty"><strong>Linux ещё не запущен</strong>Запустите Linux в карточке выше — после этого здесь появятся чаты с OpenCode.</div>';
      return;
    }
    if (state.sessionsLoading && !state.sessions.length) {
      box.innerHTML = '<div class="empty">Загрузка чатов…</div>';
      return;
    }
    const notice = state.sessionsError
      ? '<div class="empty empty--error"><strong>Ошибка OpenCode</strong>' + escapeHtml(state.sessionsError) + '</div>'
      : '';
    if (!state.sessions.length) {
      box.innerHTML = notice || (state.creatingChat
        ? '<div class="empty">Создаём чат…</div>'
        : '<div class="empty"><strong>Чатов пока нет</strong>Нажмите «Новый чат», чтобы начать разговор.</div>');
      return;
    }
    const list = state.sessions.slice().sort(function (a, b) {
      const ta = a && a.time ? Number(a.time.updated || a.time.created) || 0 : 0;
      const tb = b && b.time ? Number(b.time.updated || b.time.created) || 0 : 0;
      return tb - ta;
    });
    box.innerHTML = notice + list.map(function (s) {
      const dir = chatDirOf(s);
      const sub = fmtSessionTime(s) + (dir ? ' · ' + shortDir(dir) : '');
      return '<div class="row" data-action="open" data-session="' + escapeHtml(s.id) + '">' +
        '<div class="row__icon row__icon--chat"><svg class="ic"><use href="#i-chat"></use></svg></div>' +
        '<div class="row__body"><span class="row__title">' + escapeHtml(s.title || 'Без названия') + '</span>' +
        '<span class="row__sub" title="' + escapeHtml(dir || '') + '">' + escapeHtml(sub) + '</span></div>' +
        '<div class="row__actions">' +
        '<button class="icon-btn icon-btn--sm icon-btn--danger" type="button" data-action="delete-session" data-id="' + escapeHtml(s.id) + '" title="Удалить"><svg class="ic"><use href="#i-trash"></use></svg></button>' +
        '<svg class="ic" style="color:var(--faint)"><use href="#i-chev"></use></svg>' +
        '</div></div>';
    }).join('');
  }

  async function fetchSessionsAcrossDirs() {
    const dirSet = {};
    Object.keys(state.chatDirs).forEach(function (id) {
      if (state.chatDirs[id]) dirSet[state.chatDirs[id]] = true;
    });
    const def = defaultChatDir();
    if (def) dirSet[def] = true;
    const dirs = Object.keys(dirSet).slice(0, 20);
    const reqs = [ocRequest('GET', '/session', null, 30000).catch(function () { return null; })];
    dirs.forEach(function (d) {
      reqs.push(ocRequest('GET', '/session?directory=' + encodeURIComponent(d), null, 20000).catch(function () { return null; }));
    });
    const results = await Promise.all(reqs);
    if (!results.some(function (r) { return Array.isArray(r); })) {
      throw new Error('OpenCode не вернул список чатов');
    }
    const map = {};
    results.forEach(function (arr) {
      if (!Array.isArray(arr)) return;
      arr.forEach(function (s) {
        if (!s || !s.id) return;
        map[s.id] = s;
        if (s.directory) state.chatDirs[s.id] = s.directory;
      });
    });
    saveChatDirs();
    return Object.keys(map).map(function (k) { return map[k]; });
  }

  async function loadSessions() {
    if (!isLinuxRunning()) { renderSessions(); return; }
    if (state.sessionsLoading) return;
    state.sessionsLoading = true;
    state.sessionsError = '';
    renderSessions();
    try {
      state.sessions = await fetchSessionsAcrossDirs();
      state.sessionsLoaded = true;
    } catch (e) {
      state.sessionsError = (e && e.message) || 'Ошибка';
    } finally {
      state.sessionsLoading = false;
      renderSessions();
    }
  }

  async function refreshSessionsQuiet() {
    if (!isLinuxRunning()) return;
    try {
      const list = await fetchSessionsAcrossDirs();
      state.sessions = list;
      state.sessionsLoaded = true;
      renderSessions();
      if (state.currentSession) {
        const cur = sessionById(state.currentSession.id);
        if (cur) {
          if (cur.title && cur.title !== state.currentSession.title) {
            state.currentSession = cur;
            $('chatTitle').textContent = cur.title || 'Чат';
          }
          if (cur.directory && !state.currentSession.directory) {
            state.currentSession = cur;
          }
          renderChatDir(state.currentSession);
        }
      }
    } catch (e) {}
  }

  async function createSession() {
    if (state.creatingChat || state.folderPick.active) return;
    if (!ensureLinuxRunning()) return;
    if (state.sending) { toast('Дождитесь ответа или остановите генерацию'); return; }
    const dir = await chooseChatFolder();
    if (!dir) return;
    if (!ensureLinuxRunning()) return;
    state.creatingChat = true;
    state.sessionsError = '';
    const btn = $('newChatBtn');
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<svg class="ic"><use href="#i-plus"></use></svg> Создаю…';
    }
    renderSessions();
    try {
      const s = await ocRequest('POST', '/session?directory=' + encodeURIComponent(dir), { title: 'Новый чат' });
      if (!s || !s.id) throw new Error('OpenCode не вернул чат');
      if (!s.directory) s.directory = dir;
      rememberChatDir(s);
      setLastChatDir(dir);
      state.sessions = [s].concat(state.sessions.filter(function (x) { return x && x.id !== s.id; }));
      state.sessionsLoaded = true;
      state.sessionsError = '';
      renderSessions();
      openChat(s);
    } catch (e) {
      const msg = (e && e.message) || 'неизвестная ошибка';
      state.sessionsError = 'Не удалось создать чат: ' + msg;
      renderSessions();
      toast('Не удалось создать чат: ' + msg);
    } finally {
      state.creatingChat = false;
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = '<svg class="ic"><use href="#i-plus"></use></svg> Новый чат';
      }
      renderSessions();
    }
  }

  function renderChatDir(session) {
    const el = $('chatDir');
    if (!el) return;
    const dir = chatDirOf(session) || defaultChatDir();
    if (!dir) { el.hidden = true; return; }
    $('chatDirText').textContent = dir;
    el.title = 'Папка чата: ' + dir;
    el.hidden = false;
  }

  let chatHideTimer = null;

  function openChat(session) {
    if (!session) return;
    if (chatHideTimer) { clearTimeout(chatHideTimer); chatHideTimer = null; }
    const chatEl = $('chatView');
    chatEl.classList.remove('chat--closing');
    state.currentSession = session;
    state.messages = [];
    state.chatError = '';
    state.chatLoading = true;
    state.sending = false;
    state.stopReady = false;
    state.typing = false;
    state.ocRawCount = 0;
    state.reasoningStarts = {};
    state.chatPollSeq++;
    $('chatTitle').textContent = session.title || 'Чат';
    renderChatDir(session);
    chatEl.hidden = false;
    $('composerInput').value = '';
    clearAttachments();
    autoResizeComposer();
    updateComposer();
    updateScrollLock();
    renderModelSelects();
    renderChatMessages();
    loadMessages(session.id);
  }

  function closeChat() {
    state.chatPollSeq++;
    state.currentSession = null;
    state.messages = [];
    state.chatLoading = false;
    state.chatError = '';
    state.sending = false;
    state.stopReady = false;
    state.typing = false;
    state.sendingStartedAt = 0;
    stopReasoningTicker();
    clearAttachments();
    const chatEl = $('chatView');
    if (chatEl.hidden || chatHideTimer) { updateScrollLock(); return; }
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce) {
      chatEl.hidden = true;
      updateScrollLock();
      return;
    }
    chatEl.classList.add('chat--closing');
    chatHideTimer = setTimeout(function () {
      chatHideTimer = null;
      chatEl.classList.remove('chat--closing');
      chatEl.hidden = true;
      updateScrollLock();
    }, 190);
    updateScrollLock();
  }

  function summarizeToolPart(part) {
    const st = (part && part.state) || {};
    const input = st.input || {};
    const tool = (part && part.tool) || 'tool';
    let detail = '';
    if (tool === 'bash' || tool === 'shell') detail = input.command || '';
    else if (tool === 'write' || tool === 'edit' || tool === 'read' || tool === 'patch') detail = input.filePath || input.path || '';
    else if (tool === 'glob' || tool === 'grep') detail = input.pattern || '';
    else if (tool === 'list') detail = input.path || '';
    else if (tool === 'webfetch' || tool === 'websearch') detail = input.url || input.query || '';
    else if (tool === 'task') detail = input.description || '';
    else detail = input.description || input.command || input.filePath || input.path || '';
    detail = String(detail || '').replace(/\s+/g, ' ').trim();
    if (detail.length > 160) detail = detail.slice(0, 160) + '…';
    return {
      tool: String(tool),
      detail: detail,
      status: st.status || ''
    };
  }

  function sleepMs(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function convertOcMessage(m) {
    const info = (m && m.info) || {};
    const role = info.role === 'user' ? 'user' : 'assistant';
    const parts = Array.isArray(m && m.parts) ? m.parts : [];
    let text = parts.filter(function (p) {
      return p && p.type === 'text' && typeof p.text === 'string' && p.text.length;
    }).map(function (p) { return p.text; }).join('\n\n').trim();
    let error = false;
    let aborted = false;
    if (info.error) {
      const name = info.error && info.error.name ? String(info.error.name) : '';
      aborted = name === 'MessageAbortedError';
      if (!aborted) {
        error = true;
        const errText = 'Ошибка: ' + extractOcError(info.error, 500);
        text = text ? text + '\n\n' + errText : errText;
      }
    }
    const attachments = role === 'user' ? parts.filter(function (p) {
      return p && p.type === 'file' && (p.filename || p.url);
    }).map(function (p) {
      return {
        name: p.filename || 'файл',
        mime: p.mime || '',
        size: 0,
        url: typeof p.url === 'string' ? p.url : ''
      };
    }) : [];
    const tools = parts.filter(function (p) {
      return p && p.type === 'tool' && p.tool;
    }).map(summarizeToolPart);
    const reasoningParts = parts.filter(function (p) {
      return p && p.type === 'reasoning' && typeof p.text === 'string' && p.text.length;
    });
    let reasoning = null;
    if (reasoningParts.length) {
      const msgId = info.id || ('oc-' + (info.time && info.time.created ? info.time.created : '') + '-' + role);
      let rText = reasoningParts.map(function (p) { return p.text; }).join('\n\n').trim();
      let rMs = 0;
      let firstStart = 0;
      let lastEnd = 0;
      let openStart = 0;
      const completed = !!(info.time && info.time.completed);
      const live = !completed && !info.finish && !info.error;
      reasoningParts.forEach(function (p) {
        const t = p.time || {};
        const st = Number(t.start) || 0;
        const en = Number(t.end) || 0;
        if (st && (!firstStart || st < firstStart)) firstStart = st;
        if (en > lastEnd) lastEnd = en;
        if (st && en && en >= st) rMs += en - st;
        else if (st && !en) { openStart = st; }
      });
      const created = info.time && info.time.created ? Number(info.time.created) : 0;
      let start = firstStart || created || 0;
      if (live && !start) {
        if (!state.reasoningStarts[msgId]) state.reasoningStarts[msgId] = Date.now();
        start = state.reasoningStarts[msgId];
      }
      if (!rMs && !live) {
        if (lastEnd && start) rMs = Math.max(0, lastEnd - start);
        else if (created && completed) rMs = Math.max(0, Number(info.time.completed) - created);
      }
      if (live && openStart) {
        rMs += Math.max(0, Date.now() - openStart);
      }
      if (live && !openStart && start) {
        // Ещё нет времени окончания — показываем, сколько уже думает.
        rMs = Math.max(rMs, Date.now() - start);
      }
      reasoning = {
        text: rText,
        ms: rMs,
        live: live,
        start: start || Date.now()
      };
    }
    return {
      id: info.id || ('m-' + ((info.time && info.time.created) || Math.random())),
      role: role,
      text: text,
      attachments: attachments,
      reasoning: reasoning,
      tools: tools,
      error: error,
      aborted: aborted,
      time: (info.time && (info.time.completed || info.time.created)) || Date.now()
    };
  }

  function messageListFromOc(data) {
    return (Array.isArray(data) ? data : []).map(convertOcMessage).filter(function (m) {
      if (m.role === 'user') return !!(m.text || (m.attachments && m.attachments.length));
      return !!(m.text || m.reasoning || (m.tools && m.tools.length));
    });
  }

  function isFinalAssistantOc(raw) {
    if (!Array.isArray(raw) || !raw.length) return false;
    const last = raw[raw.length - 1] || {};
    const info = last.info || {};
    if (info.role !== 'assistant') return false;
    if (info.error) return true;
    if (info.finish && info.finish !== 'tool-calls') return true;
    return false;
  }

  async function fetchOcMessages(id) {
    const data = await ocRequest('GET', '/session/' + encodeURIComponent(id) + '/message', null, 20000);
    return Array.isArray(data) ? data : [];
  }

  async function abortSessionQuiet(id) {
    try {
      await ocRequest('POST', '/session/' + encodeURIComponent(id) + '/abort', {}, 15000);
    } catch (e) {}
  }

  function finishPollingError(sid, token, message) {
    if (!(token === state.chatPollSeq && state.currentSession && state.currentSession.id === sid)) return;
    state.sending = false;
    state.stopReady = false;
    state.typing = false;
    state.sendingStartedAt = 0;
    stopReasoningTicker();
    state.messages.push({ role: 'error', text: message });
    renderChatMessages();
    updateComposer();
    toast(message);
    refreshSessionsQuiet();
  }

  async function pollChat(sid, token, minCount) {
    const need = minCount || 0;
    let lastSig = '';
    let lastChange = Date.now();
    let failures = 0;
    while (token === state.chatPollSeq && state.currentSession && state.currentSession.id === sid) {
      let raw;
      try {
        raw = await fetchOcMessages(sid);
        failures = 0;
      } catch (e) {
        if (!(token === state.chatPollSeq && state.currentSession && state.currentSession.id === sid)) return;
        failures++;
        if (failures >= 3) {
          finishPollingError(sid, token, 'Не удалось получить ответ: ' + ((e && e.message) || 'ошибка'));
          return;
        }
        await sleepMs(1500);
        continue;
      }
      if (!(token === state.chatPollSeq && state.currentSession && state.currentSession.id === sid)) return;
      const sig = JSON.stringify(raw);
      if (sig !== lastSig) {
        lastSig = sig;
        lastChange = Date.now();
      }
      // prompt_async возвращает 204 раньше, чем OpenCode дописывает сообщения сессии.
      // До появления новых сообщений не трогаем уже показанную историю и не считаем её финалом.
      if (raw.length > need) {
        state.ocRawCount = raw.length;
        state.messages = messageListFromOc(raw);
        state.chatLoading = false;
        state.chatError = '';
        renderChatMessages();
        updateComposer();
        if (isFinalAssistantOc(raw)) {
          state.sending = false;
          state.stopReady = false;
          state.typing = false;
          state.sendingStartedAt = 0;
          stopReasoningTicker();
          renderChatMessages();
          updateComposer();
          refreshSessionsQuiet();
          return;
        }
      }
      if (Date.now() - lastChange > 120000) {
        finishPollingError(sid, token, 'Модель не отвечает уже 2 минуты — запрос остановлен.');
        abortSessionQuiet(sid);
        return;
      }
      await sleepMs(900);
    }
  }

  async function loadMessages(id) {
    try {
      const results = await Promise.all([
        fetchOcMessages(id),
        ocRequest('GET', '/session/status', null, 10000).catch(function () { return null; })
      ]);
      if (!state.currentSession || state.currentSession.id !== id) return;
      const raw = results[0];
      const statusMap = results[1];
      state.ocRawCount = raw.length;
      state.messages = messageListFromOc(raw);
      state.chatError = '';
      state.chatLoading = false;
      const st = statusMap && typeof statusMap === 'object' ? statusMap[id] : null;
      let busy = !!(st && (st.type === 'busy' || st.type === 'retry'));
      if (!statusMap && raw.length) {
        const last = raw[raw.length - 1] || {};
        const li = last.info || {};
        if (li.role === 'assistant' && !li.finish && !li.error && !(li.time && li.time.completed)) busy = true;
      }
      if (busy) {
        const token = ++state.chatPollSeq;
        state.sending = true;
        state.stopReady = true;
        state.typing = true;
        state.sendingStartedAt = Date.now();
        startReasoningTicker();
        renderChatMessages();
        updateComposer();
        pollChat(id, token, 0);
        return;
      }
      state.sending = false;
      state.stopReady = false;
      state.typing = false;
      state.sendingStartedAt = 0;
      stopReasoningTicker();
    } catch (e) {
      if (!state.currentSession || state.currentSession.id !== id) return;
      state.chatLoading = false;
      state.chatError = (e && e.message) || 'Ошибка';
    }
    if (state.currentSession && state.currentSession.id === id) {
      renderChatMessages();
      updateComposer();
    }
  }

  async function stopGeneration() {
    if (!state.currentSession || !state.sending || !state.stopReady) return;
    const sid = state.currentSession.id;
    const token = ++state.chatPollSeq;
    state.sending = false;
    state.stopReady = false;
    state.typing = false;
    state.sendingStartedAt = 0;
    stopReasoningTicker();
    renderChatMessages();
    updateComposer();
    try {
      await ocRequest('POST', '/session/' + encodeURIComponent(sid) + '/abort', {}, 15000);
    } catch (e) {
      toast('Не удалось остановить: ' + ((e && e.message) || 'ошибка'));
    }
    if (!(token === state.chatPollSeq && state.currentSession && state.currentSession.id === sid)) return;
    try {
      const raw = await fetchOcMessages(sid);
      if (token === state.chatPollSeq && state.currentSession && state.currentSession.id === sid) {
        state.ocRawCount = raw.length;
        state.messages = messageListFromOc(raw);
      }
    } catch (e) {}
    if (token === state.chatPollSeq && state.currentSession && state.currentSession.id === sid) {
      renderChatMessages();
      updateComposer();
    }
    toast('Генерация остановлена');
    refreshSessionsQuiet();
  }

  function formatInline(escaped) {
    let h = escaped;
    h = h.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    h = h.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    return h;
  }

  function renderMarkdown(text) {
    const raw = escapeHtml(String(text == null ? '' : text));
    const chunks = raw.split(/```/);
    let html = '';
    for (let i = 0; i < chunks.length; i++) {
      if (i % 2 === 0) {
        html += formatInline(chunks[i]).replace(/\n/g, '<br>');
      } else {
        let code = chunks[i];
        const nl = code.indexOf('\n');
        if (nl >= 0 && /^[a-zA-Z0-9_+#.-]*\s*$/.test(code.slice(0, nl))) code = code.slice(nl + 1);
        if (code.endsWith('\n')) code = code.slice(0, -1);
        html += '<pre class="msg__code">' + code + '</pre>';
      }
    }
    return html;
  }

  let reasoningTicker = null;

  function fmtDuration(ms) {
    const n = Number(ms) || 0;
    if (n < 1000) return '<1 с';
    const total = Math.round(n / 1000);
    if (total < 60) return total + ' с';
    const min = Math.floor(total / 60);
    const sec = total % 60;
    return sec ? min + ' мин ' + sec + ' с' : min + ' мин';
  }

  function stopReasoningTicker() {
    if (reasoningTicker) { clearInterval(reasoningTicker); reasoningTicker = null; }
  }

  function updateReasoningTimers() {
    const els = document.querySelectorAll('[data-reasoning-live="1"]');
    const now = Date.now();
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      const start = Number(el.getAttribute('data-reasoning-start')) || now;
      el.textContent = '· ' + fmtDuration(Math.max(0, now - start));
    }
  }

  function startReasoningTicker() {
    if (reasoningTicker) return;
    reasoningTicker = setInterval(function () {
      if (!state.sending) { stopReasoningTicker(); return; }
      updateReasoningTimers();
    }, 1000);
  }

  function renderReasoning(m) {
    const r = m && m.reasoning;
    if (!r || !r.text) return '';
    const key = m.id || '';
    const open = r.live ? (state.reasoningOpen[key] !== false) : !!state.reasoningOpen[key];
    const label = r.live ? 'Размышляет' : 'Размышления';
    const timeText = r.live ? fmtDuration(Math.max(0, Date.now() - (r.start || Date.now()))) : fmtDuration(r.ms);
    return '<details class="msg__reasoning' + (r.live ? ' msg__reasoning--live' : '') + '" data-msg="' + escapeHtml(key) + '"' + (open ? ' open' : '') + '>' +
      '<summary><svg class="ic"><use href="#i-brain"></use></svg><span>' + label + '</span>' +
      '<span class="msg__reasoning-time"' + (r.live ? ' data-reasoning-live="1" data-reasoning-start="' + Number(r.start || Date.now()) + '"' : '') + '>· ' + escapeHtml(timeText) + '</span></summary>' +
      '<div class="msg__reasoning-body">' + renderMarkdown(r.text) + '</div></details>';
  }

  function renderTools(tools) {
    if (!Array.isArray(tools) || !tools.length) return '';
    return '<div class="msg__tools">' + tools.map(function (t) {
      const err = t.status === 'error';
      const running = t.status === 'running' || t.status === 'pending';
      return '<div class="msg__tool' + (err ? ' msg__tool--err' : '') + '">' +
        '<span class="msg__tool-name">' + escapeHtml(t.tool) + '</span>' +
        (t.detail ? '<span class="msg__tool-detail">' + escapeHtml(t.detail) + '</span>' : '') +
        (err ? '<span class="msg__tool-status">ошибка</span>' :
          running ? '<span class="msg__tool-status msg__tool-status--run">выполняется…</span>' : '') +
      '</div>';
    }).join('') + '</div>';
  }

  /* ------------------------- вложения ------------------------- */

  const MAX_ATTACHMENTS = 10;
  const MAX_ATTACH_SIZE = 25 * 1024 * 1024;
  const MAX_ATTACH_TOTAL = 60 * 1024 * 1024;

  function attachKind(mime, name) {
    const m = String(mime || '').toLowerCase();
    const n = String(name || '').toLowerCase();
    if (m.indexOf('image/') === 0 || /\.(png|jpe?g|gif|webp|bmp|heic|heif)$/.test(n)) return 'image';
    if (m.indexOf('video/') === 0 || /\.(mp4|mov|mkv|webm|3gp|avi|m4v)$/.test(n)) return 'video';
    if (m.indexOf('audio/') === 0 || /\.(mp3|wav|ogg|m4a|flac|aac)$/.test(n)) return 'audio';
    if (m.indexOf('text/') === 0 || /\.(txt|md|json|js|ts|tsx|jsx|py|java|kt|c|cpp|h|cs|go|rs|rb|php|html|css|xml|csv|log|sh|ya?ml|ini|conf|sql)$/.test(n)) return 'text';
    return 'file';
  }

  function attachIcon(kind) {
    if (kind === 'image') return 'i-image';
    if (kind === 'video') return 'i-video';
    return 'i-file';
  }

  function attachmentChipHtml(a, opts) {
    opts = opts || {};
    const kind = attachKind(a.mime, a.name);
    let thumbInner = '<svg class="ic"><use href="#' + attachIcon(kind) + '"></use></svg>';
    const thumbUrl = a.thumb || (a.url && /^data:image\//.test(a.url) && a.url.length < 400000 ? a.url : '');
    if (thumbUrl) thumbInner = '<img src="' + escapeHtml(thumbUrl) + '" alt="">';
    let size = '';
    if (a.size) size = fmtSize(a.size);
    else if (kind === 'image') size = 'фото';
    else if (kind === 'video') size = 'видео';
    else if (kind === 'audio') size = 'аудио';
    else if (kind === 'text') size = 'текст';
    return '<div class="attach-chip" title="' + escapeHtml(a.name || '') + '">' +
      '<span class="attach-chip__thumb">' + thumbInner + '</span>' +
      '<span class="attach-chip__meta">' +
        '<span class="attach-chip__name">' + escapeHtml(a.name || 'файл') + '</span>' +
        (size ? '<span class="attach-chip__size">' + escapeHtml(size) + '</span>' : '') +
      '</span>' +
      (opts.removable ? '<button class="attach-chip__x" type="button" data-attach-remove="' + escapeHtml(opts.key || '') + '" title="Убрать" aria-label="Убрать вложение"><svg class="ic"><use href="#i-close"></use></svg></button>' : '') +
    '</div>';
  }

  function renderComposerAttachments() {
    const box = $('composerAttachments');
    if (!box) return;
    const list = state.attachments || [];
    box.hidden = !list.length;
    box.innerHTML = list.map(function (a) {
      return attachmentChipHtml(a, { removable: true, key: a.id });
    }).join('');
  }

  function attachmentsTotalSize() {
    return (state.attachments || []).reduce(function (s, a) { return s + (Number(a.size) || 0); }, 0);
  }

  /** Добавляет вложение с проверкой лимитов. Возвращает текст ошибки или пустую строку. */
  function addAttachment(a) {
    if (state.attachments.length >= MAX_ATTACHMENTS) {
      return 'Можно прикрепить не больше ' + MAX_ATTACHMENTS + ' файлов';
    }
    const size = Number(a.size) || 0;
    if (size > MAX_ATTACH_SIZE) {
      return 'Файл «' + a.name + '» больше ' + Math.round(MAX_ATTACH_SIZE / 1024 / 1024) + ' МБ';
    }
    if (attachmentsTotalSize() + size > MAX_ATTACH_TOTAL) {
      return 'Общий размер вложений превысит ' + Math.round(MAX_ATTACH_TOTAL / 1024 / 1024) + ' МБ';
    }
    a.id = 'a' + (++state.attachSeq) + '-' + Date.now();
    state.attachments.push(a);
    return '';
  }

  function removeAttachmentById(id) {
    const idx = (state.attachments || []).findIndex(function (a) { return a.id === id; });
    if (idx < 0) return;
    const a = state.attachments[idx];
    state.attachments.splice(idx, 1);
    if (a.path && native && typeof native.removeAttachment === 'function') {
      try { native.removeAttachment(a.path); } catch (e) {}
    }
    renderComposerAttachments();
    updateComposer();
  }

  function clearAttachments() {
    const list = state.attachments || [];
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (a && a.path && native && typeof native.removeAttachment === 'function') {
        try { native.removeAttachment(a.path); } catch (e) {}
      }
    }
    state.attachments = [];
    state.attachPending = '';
    state.attachBusy = false;
    renderComposerAttachments();
  }

  function pickAttachmentsWeb() {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.multiple = true;
    inp.style.display = 'none';
    inp.addEventListener('change', function () {
      const files = Array.prototype.slice.call(inp.files || []);
      if (inp.parentNode) inp.parentNode.removeChild(inp);
      if (!files.length) return;
      let pending = files.length;
      const problems = [];
      files.forEach(function (file) {
        if (file.size > MAX_ATTACH_SIZE) {
          problems.push('Файл «' + file.name + '» больше ' + Math.round(MAX_ATTACH_SIZE / 1024 / 1024) + ' МБ');
          pending--;
          return;
        }
        const reader = new FileReader();
        reader.onload = function () {
          const url = typeof reader.result === 'string' ? reader.result : '';
          pending--;
          if (url) {
            const err = addAttachment({
              name: file.name || 'файл',
              mime: file.type || 'application/octet-stream',
              size: file.size || 0,
              url: url
            });
            if (err) problems.push(err);
          }
          if (pending <= 0) {
            renderComposerAttachments();
            updateComposer();
            if (problems.length) toast(problems[0]);
          }
        };
        reader.onerror = function () {
          pending--;
          problems.push('Не удалось прочитать файл «' + file.name + '»');
          if (pending <= 0) {
            renderComposerAttachments();
            updateComposer();
            if (problems.length) toast(problems[0]);
          }
        };
        reader.readAsDataURL(file);
      });
    });
    document.body.appendChild(inp);
    inp.click();
  }

  function pickAttachments() {
    if (state.sending || state.chatLoading || state.creatingChat) return;
    if (!state.currentSession) { toast('Откройте или создайте чат'); return; }
    if (state.attachBusy) return;
    state.attachPending = 'att-' + (++state.attachSeq) + '-' + Date.now();
    if (native && typeof native.pickAttachments === 'function') {
      state.attachBusy = true;
      updateComposer();
      try {
        native.pickAttachments(state.attachPending);
      } catch (e) {
        state.attachBusy = false;
        state.attachPending = '';
        updateComposer();
        toast('Не удалось открыть выбор файлов');
      }
      return;
    }
    state.attachPending = '';
    pickAttachmentsWeb();
  }

  function handleAttachmentsPicked(res) {
    const rid = res && res.id ? String(res.id) : '';
    if (rid && rid !== state.attachPending) return;
    state.attachPending = '';
    state.attachBusy = false;
    if (!res || res.cancelled) { updateComposer(); return; }
    if (res.error) {
      updateComposer();
      toast(String(res.error));
      return;
    }
    const files = Array.isArray(res.files) ? res.files : [];
    const skipped = Array.isArray(res.skipped) ? res.skipped : [];
    const problems = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      if (!f || (!f.guest && !f.url)) continue;
      const err = addAttachment({
        name: f.name || 'файл',
        mime: f.mime || 'application/octet-stream',
        size: Number(f.size) || 0,
        path: f.path || '',
        guest: f.guest || '',
        url: f.url || '',
        thumb: f.thumb || ''
      });
      if (err) {
        problems.push(err);
        if (f.path && native && typeof native.removeAttachment === 'function') {
          try { native.removeAttachment(f.path); } catch (e) {}
        }
      }
    }
    for (let j = 0; j < skipped.length; j++) {
      const s = skipped[j] || {};
      if (j === 0) problems.push('«' + (s.name || 'файл') + '»: ' + (s.reason || 'не добавлен'));
    }
    renderComposerAttachments();
    updateComposer();
    if (problems.length) toast(problems[0]);
  }

  /* ------------------------- история сообщений ------------------------- */

  function renderChatMessages() {
    const box = $('chatMessages');
    if (state.chatLoading && !state.messages.length) {
      box.innerHTML = '<div class="chat__empty"><img src="img/logo.webp" alt=""><strong>Загрузка…</strong><span>Получаем историю сообщений</span></div>';
      return;
    }
    if (!state.messages.length && !state.typing && !state.chatError) {
      const dir = chatDirOf(state.currentSession) || defaultChatDir();
      box.innerHTML = '<div class="chat__empty"><img src="img/logo.webp" alt=""><strong>О чём поговорим?</strong><span>OpenCode — агент: читает и пишет файлы, правит код и выполняет команды. Например: «Создай файл hello.py и запусти его».' +
        (dir ? '<br><br>Рабочая папка: <code>' + escapeHtml(dir) + '</code>' : '') + '</span></div>';
      return;
    }
    let html = '';
    for (let i = 0; i < state.messages.length; i++) {
      const m = state.messages[i];
      if (m.role === 'user') {
        const userAttHtml = Array.isArray(m.attachments) && m.attachments.length
          ? '<div class="msg__attachments">' + m.attachments.map(function (a) { return attachmentChipHtml(a, {}); }).join('') + '</div>'
          : '';
        const userTextHtml = m.text ? '<div class="msg__plain">' + escapeHtml(m.text) + '</div>' : '';
        html += '<div class="msg msg--user">' + userAttHtml + userTextHtml + '</div>';
      } else if (m.role === 'error') {
        html += '<div class="msg msg--error">' + escapeHtml(m.text) + '</div>';
      } else {
        const reasoningHtml = renderReasoning(m);
        const toolsHtml = renderTools(m.tools);
        let body = '';
        if (m.text) body = '<div class="msg__text">' + renderMarkdown(m.text) + '</div>';
        else if (!toolsHtml && !reasoningHtml) body = '<span style="color:var(--muted)">(пустой ответ)</span>';
        html += '<div class="msg msg--assistant' + (m.error ? ' msg--error' : '') + '">' + reasoningHtml + toolsHtml + body + '</div>';
      }
    }
    if (state.chatError) {
      html += '<div class="msg msg--error">Не удалось загрузить историю: ' + escapeHtml(state.chatError) + '</div>';
    }
    if (state.typing) {
      html += '<div class="msg msg--assistant"><span class="typing"><i></i><i></i><i></i></span></div>';
    }
    box.innerHTML = html;
    box.scrollTop = box.scrollHeight;
  }

  function updateComposer() {
    const input = $('composerInput');
    const btn = $('composerSend');
    const stop = $('composerStop');
    const attach = $('composerAttach');
    const busy = !!state.sending;
    const hasContent = !!(input && input.value.trim()) || (state.attachments && state.attachments.length > 0);
    if (btn) {
      btn.hidden = busy;
      btn.disabled = busy || !!state.chatLoading || !hasContent;
    }
    if (stop) {
      stop.hidden = !busy;
      stop.disabled = !busy || !state.stopReady;
    }
    if (attach) {
      attach.disabled = busy || !!state.chatLoading || !!state.creatingChat || !!state.attachBusy;
      attach.classList.toggle('composer__attach--busy', !!state.attachBusy);
    }
  }

  function autoResizeComposer() {
    const el = $('composerInput');
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight || 44, 140) + 'px';
  }

  async function sendMessage() {
    const input = $('composerInput');
    const text = input.value.trim();
    const pending = (state.attachments || []).slice();
    if ((!text && !pending.length) || state.sending || state.chatLoading || state.creatingChat) return;
    if (state.attachBusy) { toast('Дождитесь окончания выбора файлов'); return; }
    if (!ensureLinuxRunning()) return;
    if (!state.currentSession) { toast('Откройте или создайте чат'); return; }
    const parts = [];
    if (text) parts.push({ type: 'text', text: text });
    const echoAttachments = [];
    for (let i = 0; i < pending.length; i++) {
      const a = pending[i];
      const url = a.guest ? ('file://' + a.guest) : (a.url || '');
      if (!url) continue;
      parts.push({
        type: 'file',
        mime: a.mime || 'application/octet-stream',
        filename: a.name || 'файл',
        url: url
      });
      echoAttachments.push({ name: a.name, mime: a.mime, size: a.size, thumb: a.thumb || '', url: a.url || '' });
    }
    if (!parts.length) { toast('Нет содержимого для отправки'); return; }
    const sid = state.currentSession.id;
    const token = ++state.chatPollSeq;
    const minCount = state.ocRawCount || 0;
    state.chatError = '';
    state.messages.push({ role: 'user', text: text, attachments: echoAttachments, time: Date.now() });
    // Сами файлы в кэше не удаляем: OpenCode прочитает их уже после ответа prompt_async.
    state.attachments = [];
    renderComposerAttachments();
    input.value = '';
    autoResizeComposer();
    state.sending = true;
    state.stopReady = false;
    state.typing = true;
    state.sendingStartedAt = Date.now();
    startReasoningTicker();
    renderChatMessages();
    updateComposer();
    const chosenModel = splitModelKey(state.model);
    try {
      await ocRequest('POST', '/session/' + encodeURIComponent(sid) + '/prompt_async', {
        parts: parts,
        model: { providerID: chosenModel.providerID, modelID: chosenModel.id }
      }, 30000);
    } catch (e) {
      if (token === state.chatPollSeq && state.currentSession && state.currentSession.id === sid) {
        state.sending = false;
        state.stopReady = false;
        state.typing = false;
        state.sendingStartedAt = 0;
        stopReasoningTicker();
        if (!state.attachments.length && pending.length) {
          state.attachments = pending;
          renderComposerAttachments();
        }
        state.messages.push({ role: 'error', text: 'Не удалось отправить сообщение: ' + ((e && e.message) || 'ошибка') });
        renderChatMessages();
        updateComposer();
        toast('Не удалось отправить сообщение');
      }
      return;
    }
    if (!(token === state.chatPollSeq && state.currentSession && state.currentSession.id === sid)) return;
    state.stopReady = true;
    updateComposer();
    await sleepMs(220);
    if (!(token === state.chatPollSeq && state.currentSession && state.currentSession.id === sid)) return;
    await pollChat(sid, token, minCount);
  }

  async function deleteSession(id) {
    if (!id) return;
    const isCurrent = !!(state.currentSession && state.currentSession.id === id);
    const ok = await confirmDialog('Удалить чат?', 'История сообщений будет удалена.', 'Удалить');
    if (!ok) return;
    if (isCurrent) {
      state.chatPollSeq++;
      state.sending = false;
      state.stopReady = false;
      state.typing = false;
      state.sendingStartedAt = 0;
      stopReasoningTicker();
    }
    try {
      await abortSessionQuiet(id);
      await ocRequest('DELETE', '/session/' + encodeURIComponent(id), null, 20000);
      state.sessions = state.sessions.filter(function (s) { return s && s.id !== id; });
      if (state.chatDirs[id]) {
        delete state.chatDirs[id];
        saveChatDirs();
      }
      if (state.sessionsError) state.sessionsError = '';
      renderSessions();
      if (state.currentSession && state.currentSession.id === id) closeChat();
      toast('Чат удалён');
      refreshSessionsQuiet();
    } catch (e) {
      const msg = (e && e.message) || 'ошибка';
      toast('Не удалось удалить чат: ' + msg);
      if (state.currentSession && state.currentSession.id === id) {
        state.sending = false;
        state.stopReady = false;
        state.typing = false;
        renderChatMessages();
        updateComposer();
        loadMessages(id);
      }
    }
  }

  /* ------------------------- файлы ------------------------- */

  function joinPath(dir, name) {
    return dir.endsWith('/') ? dir + name : dir + '/' + name;
  }

  function validName(name) {
    return !!name && !/[\\/]/.test(name) && name !== '.' && name !== '..' && name.length <= 200;
  }

  function applyFilesResult(res) {
    if (!res.ok) {
      if (/разрешени/i.test(res.error || '')) state.allFiles = false;
      state.filesEntries = [];
      if (state.filesPath !== ROOT && /не найдена/i.test(res.error || '')) {
        state.filesPath = ROOT;
        loadFiles(ROOT);
        return;
      }
      renderFiles();
      toast(res.error || 'Не удалось открыть папку');
      return;
    }
    state.filesPath = res.path || state.filesPath;
    state.filesEntries = Array.isArray(res.entries) ? res.entries : [];
    state.filesTruncated = !!res.truncated;
    renderFiles();
  }

  function loadFiles(path) {
    state.filesPath = path || state.filesPath || ROOT;
    if (!state.allFiles) { renderFiles(); return; }
    // Нативный список читается в фоне: даже огромная папка не подвешивает вкладки.
    if (native && typeof native.listDirAsync === 'function') {
      const id = ++state.filesReqSeq;
      state.filesPending = id;
      try {
        native.listDirAsync(id, state.filesPath);
        return;
      } catch (e) {
        state.filesPending = 0;
      }
    }
    state.filesPending = 0;
    const res = parseJson(nativeCall('listDir', state.filesPath)) || { ok: false, error: 'Нет ответа от приложения' };
    applyFilesResult(res);
  }

  function handleListDirResult(ev) {
    if (!ev || !ev.id) return;
    if (state.filesPending && Number(ev.id) !== state.filesPending) return;
    state.filesPending = 0;
    const res = parseJson(ev.data) || { ok: false, error: 'Нет ответа от приложения' };
    applyFilesResult(res);
  }

  function renderFiles() {
    $('filesPath').textContent = state.filesPath || ROOT;
    $('filesPermissionCard').hidden = !!state.allFiles;
    $('filesArea').hidden = !state.allFiles;
    const box = $('entriesList');
    if (!state.allFiles) { box.innerHTML = ''; return; }
    const entries = state.filesEntries || [];
    if (!entries.length) {
      box.innerHTML = '<div class="empty"><strong>Папка пуста</strong>Здесь пока нет файлов и папок.</div>';
      return;
    }
    let html = entries.map(function (e) {
      const isDir = !!e.dir;
      const sub = isDir ? 'Папка' : fmtSize(e.size || 0) + (e.canRead ? '' : ' · нет чтения');
      return '<div class="row" data-action="open" data-path="' + escapeHtml(e.path) + '" data-dir="' + (isDir ? '1' : '0') + '" data-name="' + escapeHtml(e.name) + '">' +
        '<div class="row__icon' + (isDir ? ' row__icon--dir' : '') + '"><svg class="ic"><use href="#' + (isDir ? 'i-folder' : 'i-file') + '"></use></svg></div>' +
        '<div class="row__body"><span class="row__title">' + escapeHtml(e.name) + '</span><span class="row__sub">' + escapeHtml(sub) + '</span></div>' +
        '<div class="row__actions">' +
        '<button class="icon-btn icon-btn--sm" type="button" data-action="rename" title="Переименовать"><svg class="ic"><use href="#i-edit"></use></svg></button>' +
        '<button class="icon-btn icon-btn--sm icon-btn--danger" type="button" data-action="delete" title="Удалить"><svg class="ic"><use href="#i-trash"></use></svg></button>' +
        '</div></div>';
    }).join('');
    if (state.filesTruncated) html += '<div class="empty" style="padding:12px">Показаны первые 3000 элементов.</div>';
    box.innerHTML = html;
  }

  function refreshFiles() {
    if (!state.allFiles) { renderFiles(); return; }
    loadFiles(state.filesPath || ROOT);
  }

  function previewFile(path) {
    const res = parseJson(nativeCall('readTextFile', path)) || { ok: false, error: 'Нет ответа от приложения' };
    if (!res.ok) { toast(res.error || 'Не удалось открыть файл'); return; }
    const name = path.split('/').pop() || 'Файл';
    $('previewTitle').textContent = name;
    $('previewPath').textContent = path;
    $('previewBody').textContent = res.content || '';
    $('previewSheet').hidden = false;
    updateScrollLock();
  }

  function closePreview() {
    $('previewSheet').hidden = true;
    updateScrollLock();
  }

  async function newFolder() {
    if (!state.allFiles) { toast('Нет доступа к файлам'); return; }
    const name = await askInput('Новая папка', '', 'Имя папки');
    if (!name) return;
    if (!validName(name)) { toast('Недопустимое имя'); return; }
    const res = parseJson(nativeCall('makeDir', joinPath(state.filesPath, name))) || { ok: false, error: 'Нет ответа от приложения' };
    if (res.ok) { toast('Папка создана'); loadFiles(state.filesPath); }
    else toast(res.error || 'Не удалось создать папку');
  }

  async function newFile() {
    if (!state.allFiles) { toast('Нет доступа к файлам'); return; }
    const name = await askInput('Новый файл', '', 'Например, notes.txt');
    if (!name) return;
    if (!validName(name)) { toast('Недопустимое имя'); return; }
    const res = parseJson(nativeCall('createFile', joinPath(state.filesPath, name))) || { ok: false, error: 'Нет ответа от приложения' };
    if (res.ok) { toast('Файл создан'); loadFiles(state.filesPath); }
    else toast(res.error || 'Не удалось создать файл');
  }

  async function renameEntry(path, name) {
    const next = await askInput('Переименовать', name || '', 'Новое имя');
    if (!next || next === name) return;
    if (!validName(next)) { toast('Недопустимое имя'); return; }
    const res = parseJson(nativeCall('renamePath', path, next)) || { ok: false, error: 'Нет ответа от приложения' };
    if (res.ok) { toast('Переименовано'); loadFiles(state.filesPath); }
    else toast(res.error || 'Не удалось переименовать');
  }

  async function deleteEntry(path, name) {
    const ok = await confirmDialog('Удалить «' + (name || '') + '»?', 'Файл или папка будут удалены безвозвратно.', 'Удалить');
    if (!ok) return;
    const res = parseJson(nativeCall('deletePath', path)) || { ok: false, error: 'Нет ответа от приложения' };
    if (res.ok) { toast('Удалено'); loadFiles(state.filesPath); }
    else toast(res.error || 'Не удалось удалить');
  }

  function filesUp() {
    const p = state.filesPath || ROOT;
    if (p === ROOT || p.indexOf(ROOT + '/') !== 0) return;
    let parent = p.replace(/\/[^/]+\/?$/, '');
    if (parent !== ROOT && parent.indexOf(ROOT + '/') !== 0) parent = ROOT;
    loadFiles(parent || ROOT);
  }

  /* ------------------------- диалоги ------------------------- */

  let inputResolve = null;
  let confirmResolve = null;

  function askInput(title, initial, placeholder) {
    return new Promise(function (resolve) {
      inputResolve = resolve;
      $('inputTitle').textContent = title;
      $('inputField').value = initial || '';
      $('inputField').placeholder = placeholder || '';
      $('inputModal').hidden = false;
      updateScrollLock();
      setTimeout(function () { try { $('inputField').focus(); } catch (e) {} }, 40);
    });
  }

  function closeInput(value) {
    const r = inputResolve;
    inputResolve = null;
    $('inputModal').hidden = true;
    updateScrollLock();
    if (r) r(value);
  }

  function confirmDialog(title, text, okLabel) {
    return new Promise(function (resolve) {
      confirmResolve = resolve;
      $('confirmTitle').textContent = title;
      $('confirmText').textContent = text || '';
      $('confirmOk').textContent = okLabel || 'Да';
      $('confirmModal').hidden = false;
      updateScrollLock();
    });
  }

  function closeConfirm(value) {
    const r = confirmResolve;
    confirmResolve = null;
    $('confirmModal').hidden = true;
    updateScrollLock();
    if (r) r(value);
  }

  /* ------------------------- Пульс и настройки ------------------------- */

  function renderPulse() {
    const l = state.linux || {};
    const st = l.state || 'unknown';
    const running = !!l.running;
    const busy = st === 'installing' || st === 'starting';
    const health = running
      ? ('OpenCode ' + (l.opencodeVersion ? 'v' + l.opencodeVersion : 'запущен') + (l.port ? ' · порт ' + l.port : ''))
      : '—';
    const rootfs = l.installed ? fmtSize(l.rootfsBytes || 0) : '—';
    const errRow = l.error
      ? '<div class="card__row"><span class="card__hint">Ошибка</span><span class="card__value" style="color:#ffc2d2">' + escapeHtml(l.error) + '</span></div>'
      : '';
    let buttons = '';
    if (running) {
      buttons = '<button class="btn btn--ghost btn--small" type="button" data-action="stop-linux"><svg class="ic"><use href="#i-stop"></use></svg> Остановить</button>' +
        '<button class="btn btn--primary btn--small" type="button" data-action="health"><svg class="ic"><use href="#i-pulse"></use></svg> Проверить сервер</button>';
    } else if (!busy) {
      buttons = '<button class="btn btn--primary btn--small" type="button" data-action="start-linux"><svg class="ic"><use href="#i-play"></use></svg> ' +
        (l.installed ? 'Запустить' : 'Установить и запустить') + '</button>';
    }
    $('pulseCards').innerHTML =
      '<div class="card">' +
        '<div class="card__head"><div class="card__title">Linux и OpenCode</div>' +
        '<span class="pill' + (running ? ' pill--ok' : st === 'error' ? ' pill--err' : busy ? ' pill--busy' : '') + '"><span class="dot"></span><span>' + escapeHtml(linuxStateLabel(st)) + '</span></span></div>' +
        '<p class="card__text">' + escapeHtml(l.message || '') + '</p>' +
        '<div class="card__row"><span class="card__hint">Сервер</span><span class="card__value">' + escapeHtml(health) + '</span></div>' +
        '<div class="card__row"><span class="card__hint">Rootfs</span><span class="card__value">' + escapeHtml(rootfs) + '</span></div>' +
        errRow +
        (buttons ? '<div class="card__actions">' + buttons + '</div>' : '') +
      '</div>' +
      '<div class="card">' +
        '<div class="card__title">Разрешения</div>' +
        '<div class="card__row"><span class="card__hint">Все файлы</span><span class="card__value">' + (state.allFiles ? 'Разрешено' : 'Нет доступа') + '</span></div>' +
        '<div class="card__row"><span class="card__hint">Уведомления</span><span class="card__value">' + (state.notifications ? 'Разрешено' : 'Не разрешены') + '</span></div>' +
        '<div class="card__actions">' +
          (state.allFiles ? '' : '<button class="btn btn--ghost btn--small" type="button" data-action="all-files"><svg class="ic"><use href="#i-shield"></use></svg> Доступ к файлам</button>') +
          (state.notifications ? '' : '<button class="btn btn--ghost btn--small" type="button" data-action="notifications"><svg class="ic"><use href="#i-bell"></use></svg> Уведомления</button>') +
        '</div>' +
      '</div>' +
      '<div class="card">' +
        '<div class="card__title">Устройство</div>' +
        '<div class="card__row"><span class="card__hint">Приложение</span><span class="card__value">' + escapeHtml(state.device ? 'v' + (state.device.versionName || '') : '—') + '</span></div>' +
        '<div class="card__row"><span class="card__hint">Модель</span><span class="card__value">' + escapeHtml(state.device ? (state.device.model || '—') : '—') + '</span></div>' +
        '<div class="card__row"><span class="card__hint">Android SDK</span><span class="card__value">' + escapeHtml(state.device ? String(state.device.sdk || '—') : '—') + '</span></div>' +
      '</div>';
    $('pulseProgress').textContent = state.progress || '';
    renderLogs();
  }

  function renderSettings() {
    const box = $('settingsArea');
    if (!box) return;
    const s = state.session || {};
    const user = s.user || {};
    const login = usernameFromUser(user) || 'Аккаунт';
    const uid = user.id || '';
    const initial = (login[0] || 'L').toUpperCase();
    const models = modelList();
    const opts = models.map(function (m) {
      return '<option value="' + escapeHtml(m.key) + '"' + (m.key === state.model ? ' selected' : '') + '>' + escapeHtml(modelOptionLabel(m)) + '</option>';
    }).join('');
    const provs = state.providers || [];
    const provRows = provs.length
      ? provs.map(function (p) {
          return '<div class="prov-row">' +
            '<div class="prov-row__icon"><svg class="ic"><use href="#i-cpu"></use></svg></div>' +
            '<div class="prov-row__body"><span class="prov-row__name">' + escapeHtml(p.name) + '</span>' +
            '<span class="prov-row__sub" title="' + escapeHtml(p.baseURL) + '">' + escapeHtml(p.baseURL) + ' · ' + p.models.length + ' мод.</span></div>' +
            '<div class="prov-row__actions">' +
            '<button class="icon-btn icon-btn--sm" type="button" data-action="edit-provider" data-id="' + escapeHtml(p.id) + '" title="Изменить"><svg class="ic"><use href="#i-edit"></use></svg></button>' +
            '<button class="icon-btn icon-btn--sm icon-btn--danger" type="button" data-action="delete-provider" data-id="' + escapeHtml(p.id) + '" title="Удалить"><svg class="ic"><use href="#i-trash"></use></svg></button>' +
            '</div></div>';
        }).join('')
      : '<div class="empty" style="padding:16px 12px;font-size:12.5px"><strong>Своих провайдеров нет</strong>Добавьте OpenAI-совместимый API, чтобы выбрать его модели в чате.</div>';
    const l = state.linux || {};
    const st = l.state || 'unknown';
    const running = !!l.running;
    box.innerHTML =
      '<div class="card">' +
        '<div class="account">' +
          '<div class="account__avatar">' + escapeHtml(initial) + '</div>' +
          '<div class="account__body"><div class="account__email">' + escapeHtml(login) + '</div><div class="account__id">' + escapeHtml(uid) + '</div></div>' +
        '</div>' +
        '<div class="card__actions"><button class="btn btn--ghost btn--small" type="button" data-action="signout"><svg class="ic"><use href="#i-logout"></use></svg> Выйти из аккаунта</button></div>' +
      '</div>' +
      '<div class="card">' +
        '<div class="card__head"><div class="card__title">Провайдеры API</div>' +
          '<button class="btn btn--ghost btn--small" type="button" data-action="add-provider"><svg class="ic"><use href="#i-plus"></use></svg> Добавить</button></div>' +
        '<p class="card__text">Свои OpenAI-совместимые API: OpenRouter, Groq, DeepSeek, Ollama и другие. Ключи хранятся локально на телефоне.</p>' +
        '<div class="prov-list">' + provRows + '</div>' +
      '</div>' +
      '<div class="card">' +
        '<div class="card__title">Модель OpenCode</div>' +
        '<p class="card__text">Модели OpenCode и добавленных вами провайдеров.' + (running ? '' : ' Список обновится после запуска Linux.') + '</p>' +
        '<div style="margin-top:10px"><select class="select" id="settingsModel">' + opts + '</select></div>' +
      '</div>' +
      '<div class="card">' +
        '<div class="card__title">Linux и OpenCode</div>' +
        '<div class="card__row"><span class="card__hint">Состояние</span><span class="card__value">' + escapeHtml(linuxStateLabel(st)) + '</span></div>' +
        '<div class="card__row"><span class="card__hint">Версия OpenCode</span><span class="card__value">' + escapeHtml(l.opencodeVersion || '—') + '</span></div>' +
        '<div class="card__row"><span class="card__hint">Размер rootfs</span><span class="card__value">' + (l.installed ? fmtSize(l.rootfsBytes || 0) : '—') + '</span></div>' +
        '<div class="card__actions">' +
          (running
            ? '<button class="btn btn--ghost btn--small" type="button" data-action="stop-linux"><svg class="ic"><use href="#i-stop"></use></svg> Остановить</button>'
            : '<button class="btn btn--primary btn--small" type="button" data-action="start-linux"><svg class="ic"><use href="#i-play"></use></svg> ' + (l.installed ? 'Запустить Linux' : 'Установить Linux') + '</button>') +
          '<button class="btn btn--ghost btn--small" type="button" data-action="health"><svg class="ic"><use href="#i-pulse"></use></svg> Проверить</button>' +
        '</div>' +
      '</div>' +
      '<div class="card">' +
        '<div class="card__title">Разрешения</div>' +
        '<div class="card__row"><span class="card__hint">Доступ ко всем файлам</span><span class="card__value">' + (state.allFiles ? 'Разрешено' : 'Нет') + '</span></div>' +
        '<div class="card__row"><span class="card__hint">Уведомления</span><span class="card__value">' + (state.notifications ? 'Разрешено' : 'Нет') + '</span></div>' +
        '<div class="card__actions">' +
          (state.allFiles ? '' : '<button class="btn btn--ghost btn--small" type="button" data-action="all-files"><svg class="ic"><use href="#i-shield"></use></svg> Дать доступ к файлам</button>') +
          (state.notifications ? '' : '<button class="btn btn--ghost btn--small" type="button" data-action="notifications"><svg class="ic"><use href="#i-bell"></use></svg> Уведомления</button>') +
        '</div>' +
      '</div>' +
      '<div class="card">' +
        '<div class="card__title">О приложении</div>' +
        '<p class="card__text">LoliCode — локальная среда разработки в телефоне: Alpine Linux (proot), сервер OpenCode и чат. Сессия аккаунта хранится в зашифрованном виде на устройстве.</p>' +
        '<div class="card__row"><span class="card__hint">Версия</span><span class="card__value">' +
          escapeHtml(state.device ? 'v' + (state.device.versionName || '') + ' (' + (state.device.versionCode || '') + ')' : '—') +
        '</span></div>' +
      '</div>';
  }

  /* ------------------------- навигация и рендер ------------------------- */

  const SCREEN_ORDER = ['chats', 'files', 'pulse', 'settings'];

  function updateNavIndicator(animate) {
    const indicator = $('navIndicator');
    const active = document.querySelector('.nav__btn.is-active');
    if (!indicator || !active) return;
    const nav = active.parentElement;
    if (!nav) return;
    if (animate === false) indicator.style.transition = 'none';
    const nr = nav.getBoundingClientRect();
    const br = active.getBoundingClientRect();
    indicator.style.width = Math.max(0, br.width) + 'px';
    indicator.style.height = Math.max(0, br.height) + 'px';
    indicator.style.transform = 'translate3d(' + (br.left - nr.left) + 'px,' + (br.top - nr.top) + 'px,0)';
    if (animate === false) {
      // Применяем позицию без анимации, затем возвращаем плавный переход.
      void indicator.offsetWidth;
      indicator.style.transition = '';
    }
  }

  function showScreen(name) {
    const prev = state.screen;
    const sameTab = prev === name && !$('appScreen').hidden;
    state.screen = name;
    const views = document.querySelectorAll('.view');
    const fromIdx = SCREEN_ORDER.indexOf(prev);
    const toIdx = SCREEN_ORDER.indexOf(name);
    const dx = (fromIdx >= 0 && toIdx >= 0 && toIdx < fromIdx ? -1 : 1) * 16;
    for (let i = 0; i < views.length; i++) {
      const active = views[i].id === 'view-' + name;
      if (active && !sameTab) views[i].style.setProperty('--view-dx', dx + 'px');
      views[i].hidden = !active;
    }
    const navs = document.querySelectorAll('.nav__btn');
    for (let i = 0; i < navs.length; i++) {
      navs[i].classList.toggle('is-active', navs[i].getAttribute('data-screen') === name);
    }
    updateNavIndicator(state.navReady && !sameTab);
    state.navReady = true;
    if (!sameTab) {
      if (name === 'files') {
        if (state.allFiles) loadFiles(state.filesPath || ROOT);
        else renderFiles();
      } else if (name === 'pulse') {
        if (!state.device) refreshDeviceInfo();
        refreshStatus();
        renderPulse();
      } else if (name === 'settings') {
        if (!state.device) refreshDeviceInfo();
        refreshStatus();
        renderSettings();
      } else if (name === 'chats') {
        renderChatLinuxCard();
        renderSessions();
        if (isLinuxRunning()) {
          ensureModels();
          if (!state.sessionsLoading && !state.creatingChat && (!state.sessionsLoaded || state.sessionsError)) {
            loadSessions();
          }
        }
      }
    }
    window.scrollTo(0, 0);
  }

  function updateResumeState(ev) {
    if (!ev) return;
    const hadFiles = state.allFiles;
    if (typeof ev.allFiles === 'boolean') state.allFiles = ev.allFiles;
    if (typeof ev.notifications === 'boolean') state.notifications = ev.notifications;
    if (state.folderPick.active && state.allFiles && !hadFiles) folderNavigate(ROOT);
    else if (state.folderPick.active) renderFolderPicker();
    if (ev.linux) setLinuxStatus(ev.linux);
    renderPulse();
    if (state.screen === 'settings') renderSettings();
    if (state.screen === 'files') {
      if (state.allFiles) loadFiles(state.filesPath || ROOT);
      else renderFiles();
    }
    if (state.screen === 'chats') renderChatLinuxCard();
  }

  /* ------------------------- вход в приложение ------------------------- */

  function enterApp(session) {
    state.session = session;
    state.screen = '';
    state.navReady = false;
    loadChatDirs();
    loadProviders();
    state.model = loadSavedModel();
    syncProvidersToNative();
    $('bootScreen').hidden = true;
    $('authScreen').hidden = true;
    $('appScreen').hidden = false;
    refreshDeviceInfo();
    refreshStatus();
    renderTopStatus();
    renderModelSelects();
    renderChatLinuxCard();
    renderSessions();
    renderFiles();
    renderPulse();
    renderSettings();
    showScreen('chats');
    refreshUser();
  }

  function showAuth() {
    $('bootScreen').hidden = true;
    $('appScreen').hidden = true;
    $('authScreen').hidden = false;
    setAuthMode('login');
    $('authPassword').value = '';
    updateScrollLock();
  }

  async function boot() {
    $('bootScreen').hidden = false;
    $('bootText').textContent = 'Проверка входа…';
    $('authScreen').hidden = true;
    $('appScreen').hidden = true;
    let s = loadStoredSession();
    if (s && s.access_token) {
      try {
        const expired = s.expires_at && (Number(s.expires_at) * 1000 < Date.now() + 60000);
        if ((expired || !s.user) && s.refresh_token) {
          s = await refreshSession(s);
          saveSession(s);
        } else if (!s.user) {
          s.user = await supaFetch('/auth/v1/user', { token: s.access_token });
          saveSession(s);
        }
      } catch (e) {
        s = null;
        clearStoredSession();
      }
      if (s && s.access_token) {
        enterApp(s);
        return;
      }
    }
    showAuth();
  }

  /* ------------------------- события ------------------------- */

  function bindEvents() {
    $('tabLogin').addEventListener('click', function () { setAuthMode('login'); });
    $('tabSignup').addEventListener('click', function () { setAuthMode('signup'); });
    $('authForm').addEventListener('submit', handleAuthSubmit);

    const navs = document.querySelectorAll('.nav__btn');
    for (let i = 0; i < navs.length; i++) {
      navs[i].addEventListener('click', function () { showScreen(this.getAttribute('data-screen')); });
    }
    window.addEventListener('resize', function () { updateNavIndicator(false); });
    window.addEventListener('orientationchange', function () {
      setTimeout(function () { updateNavIndicator(false); }, 60);
    });

    // Чаты
    $('newChatBtn').addEventListener('click', createSession);
    $('chatLinuxCard').addEventListener('click', function (e) {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      if (btn.getAttribute('data-action') === 'start-linux') startLinux();
    });
    $('sessionsList').addEventListener('click', function (e) {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.getAttribute('data-action');
      if (action === 'delete-session') {
        e.stopPropagation();
        deleteSession(btn.getAttribute('data-id'));
        return;
      }
      if (action === 'open') {
        const row = btn.closest('.row');
        const id = row && row.getAttribute('data-session');
        const s = id ? sessionById(id) : null;
        if (s) openChat(s);
      }
    });

    // Чат
    $('chatBackBtn').addEventListener('click', closeChat);
    $('chatDeleteBtn').addEventListener('click', function () {
      if (state.currentSession) deleteSession(state.currentSession.id);
    });
    $('chatModel').addEventListener('change', function () { saveModel(this.value); });
    $('chatMessages').addEventListener('click', function (e) {
      const sum = e.target.closest('summary');
      if (!sum) return;
      const d = sum.parentElement;
      if (!d || d.tagName !== 'DETAILS') return;
      const id = d.getAttribute('data-msg') || '';
      setTimeout(function () { state.reasoningOpen[id] = !!d.open; }, 0);
    });
    $('composer').addEventListener('submit', function (e) { e.preventDefault(); sendMessage(); });
    $('composerStop').addEventListener('click', function () { stopGeneration(); });
    $('composerAttach').addEventListener('click', function () { pickAttachments(); });
    $('composerAttachments').addEventListener('click', function (e) {
      const btn = e.target.closest('[data-attach-remove]');
      if (!btn) return;
      removeAttachmentById(btn.getAttribute('data-attach-remove') || '');
    });
    $('composerInput').addEventListener('input', function () { autoResizeComposer(); updateComposer(); });
    $('composerInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        sendMessage();
      }
    });

    // Файлы
    $('filesUpBtn').addEventListener('click', filesUp);
    $('filesRefreshBtn').addEventListener('click', function () {
      refreshDeviceInfo();
      if (state.allFiles) loadFiles(state.filesPath || ROOT);
      else renderFiles();
    });
    $('filesPermissionBtn').addEventListener('click', function () { nativeCall('requestAllFilesAccess'); });
    $('newFolderBtn').addEventListener('click', newFolder);
    $('newFileBtn').addEventListener('click', newFile);
    $('entriesList').addEventListener('click', function (e) {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const row = btn.closest('.row');
      if (!row) return;
      const action = btn.getAttribute('data-action');
      const path = row.getAttribute('data-path');
      const name = row.getAttribute('data-name');
      const isDir = row.getAttribute('data-dir') === '1';
      if (action === 'open') {
        if (isDir) loadFiles(path);
        else previewFile(path);
      } else if (action === 'rename') {
        e.stopPropagation();
        renameEntry(path, name);
      } else if (action === 'delete') {
        e.stopPropagation();
        deleteEntry(path, name);
      }
    });
    $('previewCloseBtn').addEventListener('click', closePreview);
    $('previewSheet').addEventListener('click', function (e) {
      if (e.target === this) closePreview();
    });

    // Пульс
    $('pulseRefreshBtn').addEventListener('click', function () {
      refreshDeviceInfo();
      refreshStatus();
      renderPulse();
    });
    $('pulseCards').addEventListener('click', function (e) {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      handleStatusAction(btn.getAttribute('data-action'));
    });

    // Настройки
    $('settingsArea').addEventListener('click', function (e) {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.getAttribute('data-action');
      if (action === 'add-provider') { openProviderSheet(null); return; }
      if (action === 'edit-provider') {
        const p = providerById(btn.getAttribute('data-id'));
        if (p) openProviderSheet(p);
        return;
      }
      if (action === 'delete-provider') { deleteProviderById(btn.getAttribute('data-id')); return; }
      handleStatusAction(action);
    });
    $('settingsArea').addEventListener('change', function (e) {
      if (e.target && e.target.id === 'settingsModel') saveModel(e.target.value);
    });

    // Выбор папки чата
    $('folderCloseBtn').addEventListener('click', function () { closeFolderPicker(null); });
    $('folderCancelBtn').addEventListener('click', function () { closeFolderPicker(null); });
    $('folderChooseBtn').addEventListener('click', function () {
      if (!state.folderPick.active) return;
      const path = state.folderPick.path || '/root';
      closeFolderPicker(path);
    });
    $('folderUpBtn').addEventListener('click', function () {
      const parent = folderParent(state.folderPick.path);
      if (parent) folderNavigate(parent);
    });
    $('folderNewBtn').addEventListener('click', async function () {
      const fp = state.folderPick;
      if (!fp.active) return;
      if (!state.allFiles || (fp.path || '').indexOf(ROOT) !== 0) {
        toast('Создать папку можно только в общей памяти');
        return;
      }
      const name = await askInput('Новая папка', '', 'Имя папки');
      if (!name) return;
      if (!validName(name)) { toast('Недопустимое имя'); return; }
      const res = parseJson(nativeCall('makeDir', joinPath(fp.path, name))) || { ok: false, error: 'Нет ответа от приложения' };
      if (res.ok) { toast('Папка создана'); folderNavigate(joinPath(fp.path, name)); }
      else toast(res.error || 'Не удалось создать папку');
    });
    $('folderQuick').addEventListener('click', function (e) {
      const btn = e.target.closest('[data-folder-jump]');
      if (!btn) return;
      const path = btn.getAttribute('data-folder-jump');
      if (path === '/root') { folderNavigate('/root'); return; }
      if (!state.allFiles) { toast('Сначала дайте доступ ко всем файлам'); return; }
      folderNavigate(path);
    });
    $('folderList').addEventListener('click', function (e) {
      const open = e.target.closest('[data-folder-open]');
      if (open) { folderNavigate(open.getAttribute('data-folder-open')); return; }
      const perm = e.target.closest('[data-folder-perm]');
      if (perm) nativeCall('requestAllFilesAccess');
    });
    $('folderSheet').addEventListener('click', function (e) {
      if (e.target === this) closeFolderPicker(null);
    });

    // Провайдеры API
    $('providerCloseBtn').addEventListener('click', closeProviderSheet);
    $('providerCancelBtn').addEventListener('click', closeProviderSheet);
    $('providerSaveBtn').addEventListener('click', saveProviderFromForm);
    $('providerFetchBtn').addEventListener('click', fetchProviderModelsIntoForm);
    $('providerAddModelBtn').addEventListener('click', function () {
      addProviderModelRow();
      const box = $('providerModels');
      if (box && box.lastElementChild) box.lastElementChild.scrollIntoView({ block: 'nearest' });
    });
    $('providerModels').addEventListener('click', handleProviderModelsClick);
    $('provId').addEventListener('input', function () { providerIdTouched = true; });
    $('provName').addEventListener('input', function () {
      if (providerEditingId || providerIdTouched) return;
      const slug = slugifyProvider(this.value);
      if (slug) $('provId').value = slug;
    });
    $('providerSheet').addEventListener('click', function (e) {
      if (e.target === this) closeProviderSheet();
    });

    // Модальные окна
    $('inputOk').addEventListener('click', function () {
      const v = $('inputField').value.trim();
      closeInput(v || null);
    });
    $('inputCancel').addEventListener('click', function () { closeInput(null); });
    $('inputField').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        closeInput(this.value.trim() || null);
      }
    });
    $('inputModal').addEventListener('click', function (e) { if (e.target === this) closeInput(null); });

    $('confirmCancel').addEventListener('click', function () { closeConfirm(false); });
    $('confirmOk').addEventListener('click', function () { closeConfirm(true); });
    $('confirmModal').addEventListener('click', function (e) { if (e.target === this) closeConfirm(false); });
  }

  function handleStatusAction(action) {
    if (action === 'start-linux') startLinux();
    else if (action === 'stop-linux') stopLinux();
    else if (action === 'health') checkHealth();
    else if (action === 'all-files') nativeCall('requestAllFilesAccess');
    else if (action === 'notifications') nativeCall('requestNotifications');
    else if (action === 'signout') doSignOut();
  }

  /* ------------------------- мост событий ------------------------- */

  window.LoliEvents = {
    _h: {},
    on: function (name, fn) {
      (this._h[name] = this._h[name] || []).push(fn);
    },
    emit: function (name, data) {
      const arr = this._h[name] || [];
      for (let i = 0; i < arr.length; i++) {
        try { arr[i](data); } catch (e) { console.error('event ' + name, e); }
      }
    }
  };

  window.LoliEvents.on('linuxStatus', function (status) { setLinuxStatus(status); });
  window.LoliEvents.on('linuxLog', function (ev) {
    if (!ev || !ev.line) return;
    state.logs.push(String(ev.line));
    if (state.logs.length > 160) state.logs = state.logs.slice(-160);
    renderLogs();
  });
  window.LoliEvents.on('linuxProgress', function (ev) {
    if (!ev) return;
    const label = ev.stage === 'rootfs' ? 'Распаковка Alpine' : 'Установка OpenCode';
    state.progress = label + ': ' + (ev.entries || 0) + ' объектов';
    $('pulseProgress').textContent = state.progress;
    renderChatLinuxCard();
  });
  window.LoliEvents.on('opencodeResponse', handleOcResponse);
  window.LoliEvents.on('modelsFetched', handleModelsFetched);
  window.LoliEvents.on('resume', updateResumeState);
  window.LoliEvents.on('attachmentsPicked', handleAttachmentsPicked);
  window.LoliEvents.on('listDirResult', handleListDirResult);

  window.LoliBack = function () {
    if (!$('confirmModal').hidden) { closeConfirm(false); return true; }
    if (!$('inputModal').hidden) { closeInput(null); return true; }
    if (!$('previewSheet').hidden) { closePreview(); return true; }
    if (!$('folderSheet').hidden) { closeFolderPicker(null); return true; }
    if (!$('providerSheet').hidden) { closeProviderSheet(); return true; }
    if (!$('chatView').hidden) { closeChat(); return true; }
    if (!$('appScreen').hidden && state.screen !== 'chats') { showScreen('chats'); return true; }
    return false;
  };

  /* ------------------------- старт ------------------------- */

  bindEvents();
  boot();
})();
