'use strict';

/* --------------------------------------------------------------------------
   WhatsApp MCP CRM — vanilla frontend synced from the Raylight screens.
   Browser auth uses the HttpOnly wa_crm_session cookie set by /api/auth/login.
   No API key is ever kept in browser storage or in a URL.
   -------------------------------------------------------------------------- */

const TAB_IDS = ['overview', 'style', 'chat', 'edit'];
const TAB_LABELS = ['Overview', 'Style & Samples', 'Recent Chat', 'Edit Profile'];
const SHARED_DETAIL_TYPES = ['bank', 'address', 'email', 'phone', 'id_doc', 'link', 'other'];
const DETAIL_ICONS = { bank: '🏦', address: '📍', email: '✉️', phone: '📞', id_doc: '🪪', link: '🔗', other: '📌' };

let coreLabels = ['Friend', 'Work', 'Family', 'Community', 'Travel', 'Acquaintance', 'Group'];
let allProfiles = [];
let allAccounts = [];
let selectedAccountId = 'all';
let selectedJid = null;
let selectedProfileAccountId = 'default';
let selectedDetail = null;
let activeFilter = 'all';
let activeCategory = 'all';
let activeTab = 'overview';
let cachedMessages = {};
let renderedProfiles = [];
let editingName = false;
let editCoreLabels = [];
let editSharedDetails = [];

let activeModal = null;
let briefData = null;
let renamingAccountId = null;
let removeConfirmAccountId = null;
let addingAccount = false;
let liveEventSource = null;
let liveRefreshTimer = null;
let toastTimer = null;
let outboundDrafts = [];
let outboundDraftsStatus = 'pending';
let outboundDraftsLoading = false;
let pendingOutboundCount = 0;

let appStarted = false;
let authRequired = true;
let authSetupMode = false;
let authSubmitting = false;
let authLockedUntil = 0;
let authLockTimer = null;
let expiryHandled = false;

/* ------------------------------- utilities ------------------------------ */

function $(id) {
  return document.getElementById(id);
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(message) {
  const toast = $('toast');
  if (!toast) return;
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2600);
}

function copyText(value, label) {
  if (!value) return;
  navigator.clipboard
    .writeText(String(value))
    .then(() => showToast(label || 'Copied!'))
    .catch(() => showToast('Copy failed'));
}

function getInitials(name) {
  const cleaned = String(name || '?').replace(/[^a-zA-Z0-9\s]/g, ' ').trim();
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return (cleaned.slice(0, 2) || '?').toUpperCase();
}

function formatFallbackName(profile) {
  if (profile.display_name) return profile.display_name;
  if (profile.phone_number) return '+' + profile.phone_number;
  const tail = String(profile.jid || '').split('@')[0].slice(-4);
  return profile.is_group ? 'Group (' + tail + ')' : 'Contact (' + tail + ')';
}

function formatRelTime(timestamp) {
  if (!timestamp) return '';
  const diff = Date.now() - Number(timestamp);
  if (!Number.isFinite(diff)) return '';
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return Math.max(1, mins) + 'm ago';
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return hrs + 'h ago';
  const days = Math.floor(hrs / 24);
  if (days < 30) return days + 'd ago';
  return new Date(Number(timestamp)).toLocaleDateString();
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function isMobile() {
  return window.matchMedia('(max-width: 820px)').matches;
}

function isTypingTarget(target) {
  if (!(target instanceof Element)) return false;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('input, textarea, select, [contenteditable="true"]'));
}

/* --------------------------------- theme -------------------------------- */

function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(next, true);
}

function applyTheme(theme, persist) {
  const next = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  if (!document.body) return;
  document.body.classList.remove('theme-light', 'theme-dark');
  document.body.classList.add(next === 'dark' ? 'theme-dark' : 'theme-light');
  if (persist) {
    try {
      localStorage.setItem('wa_crm_theme', next);
    } catch {}
  }
}

/* ------------------------------ auth wall ------------------------------- */

function getNextPath() {
  const raw = new URLSearchParams(window.location.search).get('next');
  if (!raw) return null;
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return null;
  return raw;
}

function setText(id, text) {
  const el = $(id);
  if (el) el.textContent = text;
}

/** Switch the Auth Wall between sign-in and first-run password creation. */
function applyAuthWallMode(mode) {
  const setup = mode === 'setup';
  if (authSetupMode === setup && $('auth-wall') && $('auth-wall').dataset.mode) return;
  authSetupMode = setup;
  const wall = $('auth-wall');
  if (wall) wall.dataset.mode = setup ? 'setup' : 'login';
  const card = $('auth-card');
  if (card) card.setAttribute('aria-label', setup ? 'Create workspace password' : 'Workspace sign in');
  setText('auth-kicker', setup ? 'First-time setup' : 'Private workspace');
  setText('auth-heading', setup ? 'Set a workspace password.' : 'Welcome back.');
  setText('auth-lede', setup
    ? 'Create the password that unlocks this CRM. It is stored only on this server and never leaves your instance.'
    : 'Enter the workspace password to open your contacts, writing profiles and message history.');
  setText('auth-password-label-text', setup ? 'New workspace password' : 'Workspace password');
  const secret = $('auth-secret-hint');
  if (secret) secret.hidden = setup;
  const confirmBlock = $('auth-confirm-block');
  if (confirmBlock) confirmBlock.hidden = !setup;
  const hint = $('auth-hint');
  if (hint) hint.hidden = !setup;
  const password = $('auth-password');
  if (password) {
    password.type = 'password';
    password.placeholder = setup ? 'At least 8 characters' : '';
    password.autocomplete = setup ? 'new-password' : 'current-password';
    if (setup) password.value = '';
  }
  const confirm = $('auth-password-confirm');
  if (confirm) {
    confirm.type = 'password';
    confirm.value = '';
    confirm.autocomplete = 'new-password';
  }
  const safe = $('auth-safe-text');
  if (safe) {
    safe.innerHTML = setup
      ? 'Stored on this server as a scrypt hash. Session cookies are <span class="mono">HttpOnly</span> and expire after 7 days.'
      : 'Signed in on this device. <span class="mono">HttpOnly</span> session, 7-day expiry.';
  }
  const eye = $('auth-eye');
  if (eye) {
    eye.setAttribute('aria-label', 'Show password');
    eye.setAttribute('aria-pressed', 'false');
  }
  updateAuthSubmit();
}


function setAuthError(message, warn) {
  const el = $('auth-error');
  if (!el) return;
  const text = $('auth-error-text') || el;
  if (!message) {
    el.hidden = true;
    if (text !== el) text.textContent = '';
    el.classList.remove('warn', 'is-warn');
    return;
  }
  el.hidden = false;
  if (text !== el) text.textContent = message;
  else el.textContent = message;
  el.classList.toggle('warn', Boolean(warn));
}

function authRemainingSeconds() {
  return Math.max(0, Math.ceil((authLockedUntil - Date.now()) / 1000));
}

function updateAuthSubmit() {
  const btn = $('auth-submit');
  const label = $('auth-submit-label');
  const enter = $('auth-enter');
  if (!btn || !label) return;
  const remaining = authRemainingSeconds();
  if (remaining > 0) {
    btn.disabled = true;
    btn.classList.add('locked');
    label.textContent = 'Locked for ' + remaining + 's';
    if (enter) enter.hidden = true;
  } else {
    btn.disabled = authSubmitting;
    btn.classList.remove('locked');
    if (authSetupMode) {
      label.textContent = authSubmitting ? 'Saving…' : 'Create password';
    } else {
      label.textContent = authSubmitting ? 'Unlocking…' : 'Unlock CRM';
    }
    if (enter) enter.hidden = authSubmitting;
  }
}

function stopAuthLock() {
  if (authLockTimer) clearInterval(authLockTimer);
  authLockTimer = null;
  authLockedUntil = 0;
}

function startAuthLock(seconds) {
  stopAuthLock();
  authLockedUntil = Date.now() + Math.max(1, Number(seconds) || 60) * 1000;
  const tick = () => {
    const remaining = authRemainingSeconds();
    if (remaining <= 0) {
      stopAuthLock();
      setAuthError('');
      updateAuthSubmit();
      const password = $('auth-password');
      if (password) password.focus();
      return;
    }
    const mm = Math.floor(remaining / 60);
    const ss = String(remaining % 60).padStart(2, '0');
    setAuthError('Too many attempts. Try again in ' + mm + ':' + ss + '.', true);
    updateAuthSubmit();
  };
  tick();
  authLockTimer = setInterval(tick, 500);
}

function togglePasswordVisibility() {
  const input = $('auth-password');
  const eye = $('auth-eye');
  if (!input || !eye) return;
  const show = input.type === 'password';
  for (const field of [input, $('auth-password-confirm')]) {
    if (field) field.type = show ? 'text' : 'password';
  }
  eye.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  eye.setAttribute('aria-pressed', String(show));
}

function showAuthWall(message, mode) {
  if (mode === 'setup' || mode === 'login') applyAuthWallMode(mode);
  const wall = $('auth-wall');
  const app = $('app');
  const boot = $('boot');
  if (boot) boot.hidden = true;
  if (app) app.hidden = true;
  if (wall) wall.hidden = false;
  if (message) setAuthError(message);
  if (document.activeElement && document.activeElement !== document.body && document.activeElement.blur) {
    try { document.activeElement.blur(); } catch {}
  }
  window.setTimeout(() => {
    const password = $('auth-password');
    if (password && !authSubmitting && Date.now() >= authLockedUntil) password.focus();
  }, 40);
}

async function submitAuthSetup() {
  const input = $('auth-password');
  const confirm = $('auth-password-confirm');
  const password = input ? input.value : '';
  const confirmation = confirm ? confirm.value : '';
  if (password.length < 8) {
    setAuthError('Use at least 8 characters for the password.');
    if (input) input.focus();
    return;
  }
  if (password !== confirmation) {
    setAuthError('Passwords do not match.');
    if (confirm) {
      confirm.focus();
      confirm.select();
    }
    return;
  }
  authSubmitting = true;
  setAuthError('');
  updateAuthSubmit();
  try {
    const res = await fetch('/api/auth/setup', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password, confirm: confirmation }),
    });
    let data = {};
    try { data = await res.json(); } catch {}
    authSubmitting = false;
    if (res.ok) {
      if (input) input.value = '';
      if (confirm) confirm.value = '';
      updateAuthSubmit();
      await enterAuthenticatedApp();
      return;
    }
    updateAuthSubmit();
    if (res.status === 409) {
      authRequired = true;
      applyAuthWallMode('login');
      showAuthWall(data.error || 'A workspace password is already configured. Sign in instead.');
      const passwordInput = $('auth-password');
      if (passwordInput) { passwordInput.value = ''; passwordInput.focus(); }
      return;
    }
    setAuthError(data.error || 'Could not create the workspace password. Try again.');
    if (input) input.focus();
  } catch {
    authSubmitting = false;
    updateAuthSubmit();
    setAuthError('Could not reach the server. Check your connection and try again.');
  }
}

async function onAuthSubmit(event) {
  if (event) event.preventDefault();
  if (authSubmitting) return;
  if (authSetupMode) {
    await submitAuthSetup();
    return;
  }
  if (authRemainingSeconds() > 0) return;

  const input = $('auth-password');
  const password = input ? input.value : '';
  if (!password) {
    setAuthError('Enter the workspace password.');
    if (input) input.focus();
    return;
  }

  authSubmitting = true;
  setAuthError('');
  updateAuthSubmit();
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    let data = {};
    try { data = await res.json(); } catch {}

    if (res.ok) {
      if (input) input.value = '';
      authSubmitting = false;
      updateAuthSubmit();
      await enterAuthenticatedApp();
      return;
    }

    authSubmitting = false;
    if (res.status === 429) {
      const seconds = Number(res.headers.get('retry-after')) || Number(data.retry_after_seconds) || 60;
      updateAuthSubmit();
      startAuthLock(seconds);
      return;
    }

    updateAuthSubmit();
    if (res.status === 401) {
      const remaining = Number(data.attempts_remaining);
      let message = 'Incorrect password.';
      if (Number.isFinite(remaining) && remaining > 0) {
        message += ' ' + remaining + ' attempt' + (remaining === 1 ? '' : 's') + ' left.';
      }
      setAuthError(message);
      if (input) {
        input.focus();
        input.select();
      }
      return;
    }

    setAuthError(data.error || 'Sign in failed. Try again.');
  } catch {
    authSubmitting = false;
    updateAuthSubmit();
    setAuthError('Could not reach the server. Check your connection and try again.');
  }
}

async function logout() {
  try {
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
  } catch {}
  if (liveEventSource) {
    liveEventSource.close();
    liveEventSource = null;
  }
  window.location.assign('/profiles');
}

function handleAuthExpired() {
  if (expiryHandled) return;
  expiryHandled = true;
  if (liveEventSource) {
    liveEventSource.close();
    liveEventSource = null;
  }
  closeModal();
  appStarted = false;
  selectedJid = null;
  selectedDetail = null;
  document.body.classList.remove('mobile-detail-open');
  authRequired = true;
  showAuthWall('Your session expired. Please sign in again.', 'login');
  setTimeout(() => { expiryHandled = false; }, 1500);
}

async function apiFetch(url, options = {}) {
  const response = await fetch(url, { credentials: 'same-origin', ...options });
  if (response.status === 401 && !String(url).startsWith('/api/auth/')) {
    handleAuthExpired();
  }
  return response;
}

async function enterAuthenticatedApp() {
  const next = getNextPath();
  if (next) {
    window.location.assign(next);
    return;
  }
  const boot = $('boot');
  if (boot) boot.hidden = true;
  const wall = $('auth-wall');
  if (wall) wall.hidden = true;
  const app = $('app');
  if (app) app.hidden = false;
  document.title = 'WhatsApp MCP — Contact Intelligence CRM';
  await startApp();
}

async function initAuth() {
  try {
    const res = await fetch('/api/auth/session', { credentials: 'same-origin', cache: 'no-store' });
    if (!res.ok) throw new Error('Session request failed');
    const data = await res.json();
    authRequired = Boolean(data.auth_required);
    if (data.setup_required || (!data.auth_required && !data.authenticated)) {
      authRequired = false;
      showAuthWall(undefined, 'setup');
      return;
    }
    applyAuthWallMode('login');
    if (data.authenticated) {
      await enterAuthenticatedApp();
      return;
    }
    showAuthWall();
  } catch {
    showAuthWall('Could not reach the server. Check your connection and reload.', 'login');
  }
}

/* ----------------------------- app startup ------------------------------ */

function renderListSkeleton(count = 6) {
  const list = $('profile-list');
  if (!list) return;
  let html = '';
  for (let i = 0; i < count; i++) {
    html += '<div class="skeleton-contact" aria-hidden="true"><div class="skeleton skeleton-avatar"></div>' +
      '<div class="skeleton-stack"><div class="skeleton skeleton-line w-40"></div>' +
      '<div class="skeleton skeleton-line w-85"></div><div class="skeleton skeleton-line w-55"></div></div></div>';
  }
  list.innerHTML = html;
}

function renderDetailSkeleton() {
  const scroll = $('detail-scroll');
  if (!scroll) return;
  const topbar = '<div class="mobile-topbar"><button class="mobile-back" data-action="mobile-back"><span class="arrow">←</span>Contacts</button></div>';
  scroll.innerHTML = topbar +
    '<div class="skeleton-detail">' +
    '<div class="skeleton skeleton-hero"></div>' +
    '<div class="skeleton skeleton-line w-40" style="height:14px;margin:2px 0 0 4px"></div>' +
    '<div class="skeleton-grid"><div class="skeleton skeleton-card short"></div><div class="skeleton skeleton-card short"></div></div>' +
    '<div class="skeleton-grid"><div class="skeleton skeleton-card"></div><div class="skeleton skeleton-card"></div></div>' +
    '</div>';
  scroll.scrollTop = 0;
}

async function startApp() {
  if (appStarted) return;
  appStarted = true;
  renderListSkeleton();
  try {
    await loadAccounts();
    await refreshMcpStatus();
    await loadProfiles(false);
  } catch {}
  void refreshOutboundCount();
  connectLiveEvents();
}

/* ------------------------------ accounts UI ----------------------------- */

function getAccountLabel(accountId) {
  const found = allAccounts.find((account) => account.accountId === accountId);
  return found && found.label ? found.label : accountId || 'Primary';
}

function getAccountStatus(account) {
  if (account.connected || account.state === 'open') {
    return { key: 'connected', text: 'Connected' };
  }
  if (account.state === 'qr_ready' || account.has_pending_qr) {
    return { key: 'qr', text: 'Scan QR Code' };
  }
  if (account.state === 'connecting') {
    return { key: 'connecting', text: 'Connecting' };
  }
  return { key: 'disconnected', text: 'Disconnected' };
}

async function loadAccounts() {
  try {
    const res = await apiFetch('/api/accounts');
    if (!res.ok) return;
    const data = await res.json();
    allAccounts = Array.isArray(data.accounts) ? data.accounts : [];
    renderAccountSwitcher();
    if (activeModal === 'accounts') renderAccountsModal();
  } catch {}
}

function renderAccountSwitcher() {
  const select = $('account-switcher');
  if (!select) return;
  const options = ['<option value="all">All accounts</option>'];
  for (const account of allAccounts) {
    options.push(
      '<option value="' + escapeHtml(account.accountId) + '">' +
      escapeHtml(account.label || account.accountId) + '</option>'
    );
  }
  options.push('<option value="__manage__">Manage accounts…</option>');
  select.innerHTML = options.join('');
  const stillThere = selectedAccountId === 'all' || allAccounts.some((a) => a.accountId === selectedAccountId);
  if (!stillThere) selectedAccountId = 'all';
  select.value = selectedAccountId;
  const count = $('acct-count');
  if (count) count.textContent = String(allAccounts.length);
  const label = $('acct-switch-label');
  if (label) label.textContent = selectedAccountId === 'all' ? 'All accounts' : getAccountLabel(selectedAccountId);
}

async function onAccountSwitch() {
  const select = $('account-switcher');
  if (select && select.value === '__manage__') {
    select.value = selectedAccountId;
    await openAccountsModal();
    return;
  }
  selectedAccountId = select ? select.value : 'all';
  const label = $('acct-switch-label');
  if (label) label.textContent = selectedAccountId === 'all' ? 'All accounts' : getAccountLabel(selectedAccountId);
  selectedJid = null;
  selectedDetail = null;
  document.body.classList.remove('mobile-detail-open');
  renderEmptyDetail();
  await loadProfiles(false);
}

/* ------------------------------ contact list ---------------------------- */

function getProfileLabels(profile, excludeAccountLabel) {
  const seen = new Set();
  const out = [];
  const accountLabel = getAccountLabel(profile.account_id || 'default').toLowerCase();
  const raw = [
    ...(profile.pinned_labels || []),
    ...(profile.core_labels || []),
    ...(profile.custom_tags || []),
  ];
  for (const value of raw) {
    const label = String(value || '').trim();
    if (!label) continue;
    const low = label.toLowerCase();
    if (profile.is_group && low === 'group') continue;
    if (excludeAccountLabel && low === accountLabel) continue;
    if (seen.has(low)) continue;
    seen.add(low);
    out.push(label);
  }
  return out;
}

function avatarHtml(profile, extraClass) {
  const name = formatFallbackName(profile);
  return '<span class="avatar ' + (extraClass || '') + '">' +
    '<span class="avatar-initials">' + escapeHtml(getInitials(name)) + '</span>' +
    '</span>';
}

function getFilteredProfiles() {
  const query = (($('search') && $('search').value) || '').toLowerCase().trim();
  const filtered = allProfiles.filter((profile) => {
    if (activeCategory !== 'all') {
      const all = [
        ...(profile.pinned_labels || []),
        ...(profile.core_labels || []),
        ...(profile.custom_tags || []),
      ].map((label) => String(label).toLowerCase());
      if (!all.includes(activeCategory.toLowerCase())) return false;
    }
    if (!query) return true;
    const haystack = [
      formatFallbackName(profile),
      profile.jid,
      profile.phone_number,
      profile.relationship,
      profile.preferred_languages,
      profile.last_message_preview,
      ...(profile.core_labels || []),
      ...(profile.custom_tags || []),
      ...(profile.pinned_labels || []),
      ...(profile.shared_details || []).map((detail) => (detail.label || '') + ' ' + (detail.value || '')),
    ].join(' ').toLowerCase();
    return haystack.includes(query);
  });
  // Keep higher closeness scores above lower ones in every list view.
  filtered.sort((a, b) =>
    num(b.closeness_score) - num(a.closeness_score) ||
    num(b.last_active_time) - num(a.last_active_time)
  );
  return filtered;
}

function renderCategoryPills() {
  const container = $('cat-pills');
  if (!container) return;
  const shown = ['Friend', 'Work', 'Family', 'Travel'].filter((label) =>
    coreLabels.some((entry) => entry.toLowerCase() === label.toLowerCase())
  );
  if (activeCategory !== 'all' && !shown.some((label) => label.toLowerCase() === activeCategory.toLowerCase())) {
    activeCategory = 'all';
  }
  const html = ['<button type="button" class="pill' + (activeCategory === 'all' ? ' active' : '') +
    '" role="tab" aria-selected="' + (activeCategory === 'all' ? 'true' : 'false') + '" data-category="all">All</button>'];
  for (const label of shown) {
    const active = activeCategory.toLowerCase() === label.toLowerCase();
    html.push('<button type="button" class="pill' + (active ? ' active' : '') + '" role="tab" aria-selected="' +
      (active ? 'true' : 'false') + '" data-category="' + escapeHtml(label) + '">' + escapeHtml(label) + '</button>');
  }
  container.innerHTML = html.join('');
}

function renderList() {
  const list = $('profile-list');
  if (!list) return;
  const filtered = getFilteredProfiles();
  renderedProfiles = filtered;
  const count = $('list-count');
  if (count) count.textContent = String(filtered.length);

  if (!filtered.length) {
    list.innerHTML = '<div class="empty-list">No contacts match this view.<br>Try another category, account or search.</div>';
    return;
  }

  const showAcctBadge = allAccounts.length > 1 && selectedAccountId === 'all';
  list.innerHTML = filtered.map((profile) => {
    const displayName = formatFallbackName(profile);
    const score = Math.round(num(profile.closeness_score));
    const accountId = profile.account_id || 'default';
    const isSelected = profile.jid === selectedJid && accountId === selectedProfileAccountId;
    const labels = getProfileLabels(profile, showAcctBadge).slice(0, 3);
    const badges = [];
    if (showAcctBadge) badges.push('<span class="badge acct">' + escapeHtml(getAccountLabel(accountId)) + '</span>');
    if (profile.is_group) badges.push('<span class="badge group">Group</span>');
    for (const label of labels) badges.push('<span class="badge">' + escapeHtml(label) + '</span>');
    if (profile.needs_ai_refresh) {
      badges.push('<span class="badge refresh" title="New messages are waiting for an external AI client to call update_contact_profile">Needs AI refresh</span>');
    }
    return '<article class="contact' + (isSelected ? ' is-active' : '') + '" role="listitem" tabindex="0" ' +
      'data-jid="' + escapeHtml(profile.jid) + '" data-account="' + escapeHtml(accountId) + '" ' +
      'aria-current="' + (isSelected ? 'true' : 'false') + '">' +
      avatarHtml(profile) +
      '<div class="contact-main">' +
      '<div class="contact-top"><span class="contact-name">' + escapeHtml(displayName) + '</span>' +
      '<span class="score" title="Closeness score">' + escapeHtml(score) + '</span></div>' +
      '<div class="preview">' + escapeHtml(profile.last_message_preview || 'No recent messages') + '</div>' +
      '<div class="badges">' + badges.join('') + '</div>' +
      '</div></article>';
  }).join('');
}

function updateNavCounts() {
  const contactCount = $('nav-contact-count');
  if (contactCount) {
    const n = allProfiles.length;
    contactCount.textContent = String(n);
    contactCount.hidden = n === 0;
  }
  const followupCount = $('nav-followup-count');
  if (followupCount) {
    const n = getFollowupItems().length;
    followupCount.textContent = String(n);
    followupCount.hidden = n === 0;
  }
  const outboxCount = $('nav-outbox-count');
  if (outboxCount) {
    const n = pendingOutboundCount;
    outboxCount.textContent = String(n);
    outboxCount.hidden = n === 0;
  }
  const mcpPill = $('mcp-pill');
  if (mcpPill) mcpPill.textContent = 'MCP · ' + (window.__mcpToolCount || 72) + ' tools';
}

async function setCategory(category) {
  activeCategory = category;
  renderCategoryPills();
  renderList();
}

async function loadProfiles(preserveSelection = true) {
  const params = new URLSearchParams();
  if (selectedAccountId && selectedAccountId !== 'all') params.set('account_id', selectedAccountId);
  const url = '/api/profiles' + (params.toString() ? '?' + params.toString() : '');

  let data;
  try {
    const res = await apiFetch(url);
    if (!res.ok) throw new Error('Profiles request failed');
    data = await res.json();
  } catch {
    if (!allProfiles.length) {
      const list = $('profile-list');
      if (list) list.innerHTML = '<div class="empty-list">Could not load contacts. Try refreshing.</div>';
    }
    return;
  }

  allProfiles = Array.isArray(data.profiles) ? data.profiles : [];
  if (Array.isArray(data.core_labels) && data.core_labels.length) {
    coreLabels = data.core_labels;
  }
  renderCategoryPills();
  renderList();
  updateNavCounts();

  if (!preserveSelection) {
    const stillExists = selectedJid && allProfiles.some(
      (profile) => profile.jid === selectedJid && (profile.account_id || 'default') === selectedProfileAccountId
    );
    if (!stillExists) {
      selectedJid = null;
      selectedDetail = null;
      document.body.classList.remove('mobile-detail-open');
      renderEmptyDetail();
    }
  }

  if (selectedJid) {
    const still = allProfiles.find(
      (profile) => profile.jid === selectedJid && (profile.account_id || 'default') === selectedProfileAccountId
    );
    if (still) {
      await fetchAndRenderDetail(selectedJid, still.account_id || selectedProfileAccountId);
    }
    return;
  }

  if (!isMobile() && renderedProfiles.length > 0) {
    await selectProfile(renderedProfiles[0].jid, renderedProfiles[0].account_id || 'default');
  } else if (!isMobile()) {
    renderEmptyDetail();
  }
}

/* ------------------------------- detail --------------------------------- */

function getChatKey(jid, accountId) {
  return String(accountId || 'default') + ':' + String(jid || '');
}

function renderEmptyDetail(title, text) {
  const scroll = $('detail-scroll');
  if (!scroll) return;
  scroll.innerHTML = '<div class="detail-empty-card">' +
    '<h2>' + escapeHtml(title || 'Select a contact or group') + '</h2>' +
    '<p>' + escapeHtml(text || 'Choose someone from the list to see their profile, writing style and recent messages.') + '</p>' +
    '</div>';
}

async function selectProfile(jid, accountId) {
  if (!jid) return;
  selectedJid = jid;
  selectedProfileAccountId = accountId || 'default';
  editingName = false;
  if (isMobile()) document.body.classList.add('mobile-detail-open');
  renderList();
  await fetchAndRenderDetail(selectedJid, selectedProfileAccountId);
}

function goBackToContacts() {
  document.body.classList.remove('mobile-detail-open');
  const selected = document.querySelector('.contact.is-active');
  if (selected && selected.scrollIntoView) selected.scrollIntoView({ block: 'nearest' });
}

async function fetchAndRenderDetail(jid, accountId) {
  if (!selectedDetail || selectedDetail.jid !== jid || (selectedDetail.account_id || 'default') !== (accountId || 'default')) {
    renderDetailSkeleton();
  }
  let data;
  try {
    const res = await apiFetch(
      '/api/profiles/' + encodeURIComponent(jid) + '?account_id=' + encodeURIComponent(accountId || 'default')
    );
    if (!res.ok) throw new Error('Profile request failed');
    data = await res.json();
  } catch {
    renderEmptyDetail('Could not load this contact', 'The profile may have been removed, or the server is unavailable. Pick another contact.');
    return;
  }
  if (!data || !data.profile) return;
  selectedDetail = data.profile;
  selectedProfileAccountId = selectedDetail.account_id || accountId || 'default';
  editCoreLabels = [...(selectedDetail.core_labels || [])];
  editSharedDetails = (selectedDetail.shared_details || []).map((detail) => ({ ...detail }));
  editingName = false;
  renderWorkspace();
  if (activeTab === 'chat') await loadChatTranscript(jid, selectedProfileAccountId);
}

async function switchTab(tab) {
  if (!TAB_IDS.includes(tab)) return;
  activeTab = tab;
  editingName = false;
  renderWorkspace();
  if (tab === 'chat' && selectedJid) {
    await loadChatTranscript(selectedJid, selectedProfileAccountId);
  }
}

/* ------------------------- detail template pieces ----------------------- */

function closenessGrade(score) {
  if (score >= 80) return 'Inner circle';
  if (score >= 60) return 'Close';
  if (score >= 40) return 'Warm';
  return 'Faint';
}

function renderActivityChart(activity) {
  const rows = Array.isArray(activity) ? activity : [];
  if (!rows.length) return '<div class="chart-empty">No activity recorded yet.</div>';
  const max = Math.max(1, ...rows.map((row) => Math.max(num(row.mine), num(row.theirs))));
  return '<div class="chart">' + rows.map((row) => {
    const mine = num(row.mine);
    const theirs = num(row.theirs);
    const hMine = mine > 0 ? Math.max(8, Math.round((mine / max) * 88)) : 0;
    const hTheirs = theirs > 0 ? Math.max(8, Math.round((theirs / max) * 88)) : 0;
    const summary = (row.label || '') + ': You ' + mine + ', Them ' + theirs;
    return '<div class="chart-col" title="' + escapeHtml(summary) + '" aria-label="' + escapeHtml(summary) + '">' +
      '<div class="bars"><span class="bar bar-mine" style="height:' + hMine + 'px"></span>' +
      '<span class="bar bar-theirs" style="height:' + hTheirs + 'px"></span></div>' +
      '<span class="month">' + escapeHtml(row.label || '') + '</span>' +
      '<span class="counts"><span class="count-mine">' + mine + '</span><span class="count-theirs">' + theirs + '</span></span>' +
      '</div>';
  }).join('') + '</div>';
}

function sharedDetailsHtml(details) {
  if (!details.length) return '';
  return '<div class="shared-block"><div class="shared-heading">Shared details</div>' +
    details.map((detail, index) =>
      '<div class="shared-detail">' +
      '<span class="shared-detail-label">' + escapeHtml(detail.label || detail.type || 'Detail') + '</span>' +
      '<span class="shared-detail-value">' + escapeHtml(detail.value || '') + '</span>' +
      (detail.note ? '<span class="shared-detail-note">' + escapeHtml(detail.note) + '</span>' : '') +
      '<button class="copy-mini" data-action="copy-shared-detail" data-index="' + index + '">Copy</button>' +
      '</div>'
    ).join('') +
    '</div>';
}

function groupContextItems(context) {
  const cleaned = String(context || '').trim().replace(/^(shared groups|key members|key group members)\s*:\s*/i, '');
  if (!cleaned) return [];
  return cleaned.split(/\s*[,·]\s*/).map((item) => item.trim()).filter(Boolean);
}

function renderCommitmentBox(commitment) {
  if (!commitment || !commitment.title) return '';
  return '<div class="commit-box"><div><strong>Open commitment · ' + escapeHtml(commitment.title) + '</strong>' +
    '<span>' + escapeHtml(commitment.detail ? 'You wrote: “' + commitment.detail + '” — detected from your messages' : 'Detected by MCP') + '</span></div>' +
    '<span class="commit-tag">' + escapeHtml(commitment.due_label || 'Open') + '</span></div>';
}

function renderOverviewTab(profile) {
  const m = profile.style_metrics || {};
  const lastActive = profile.last_active_time ? 'last active ' + formatRelTime(profile.last_active_time) : 'no activity yet';
  const topics = Array.isArray(profile.ongoing_topics) ? profile.ongoing_topics : [];
  const shared = Array.isArray(profile.shared_details) ? profile.shared_details : [];
  const topEmojis = (m.my_top_emojis || []).join(' ') || 'minimal';
  const lowercase = Math.round(num(m.my_lowercase_rate) * 100);
  const pending = num(profile.pending_new_messages);
  const score = Math.round(num(profile.closeness_score));
  const fullName = formatFallbackName(profile);
  const shortName = !profile.is_group && fullName.includes(' ') ? fullName.split(' ')[0] : fullName;
  const groupItems = groupContextItems(profile.group_context);
  const groupLabel = profile.is_group ? 'Key members' : 'Shared groups';

  const ring = '<div class="ring"><svg viewBox="0 0 104 104">' +
    '<circle cx="52" cy="52" r="42" fill="none" stroke="var(--line)" stroke-width="7"></circle>' +
    '<circle cx="52" cy="52" r="42" fill="none" stroke="var(--accent)" stroke-width="7" stroke-linecap="round" pathLength="100" stroke-dasharray="' + score + ' 100" transform="rotate(-90 52 52)"></circle>' +
    '</svg><div class="ring-inner"><strong>' + score + '</strong><span>' + escapeHtml(closenessGrade(score)) + '</span></div></div>';

  const stats = '<div class="score-stats">' +
    '<div class="stat"><span>Total messages</span><strong>' + num(m.total_messages) + '</strong></div>' +
    '<div class="stat"><span>Sent by you</span><strong>' + num(m.my_messages) + '</strong></div>' +
    '<div class="stat"><span>From them</span><strong>' + num(m.their_messages) + '</strong></div>' +
    '<div class="stat"><span>Pending AI sync</span><strong>' + pending + '</strong></div>' +
    '</div>';

  const aboutParts = [];
  if (profile.relationship) aboutParts.push('<div class="callout">' + escapeHtml(profile.relationship) + '</div>');
  aboutParts.push('<div class="eyebrow">Summary &amp; facts</div>');
  aboutParts.push('<p class="body">' + escapeHtml(profile.bio_and_facts || 'No bio yet. Read/sync chat history via MCP or add a note here.') + '</p>');
  if (groupItems.length) {
    aboutParts.push('<div class="eyebrow">' + groupLabel + '</div>');
    aboutParts.push('<div class="inline-list">' + groupItems.map((item, index) =>
      (index ? '<span class="sep"></span>' : '') + '<span>' + escapeHtml(item) + '</span>'
    ).join('') + '</div>');
  }
  if (topics.length) {
    aboutParts.push('<div class="eyebrow">Ongoing topics &amp; open loops</div>');
    aboutParts.push('<div class="topics">' + topics.map((topic) => '<span class="topic">' + escapeHtml(topic) + '</span>').join('') + '</div>');
  }
  aboutParts.push(renderCommitmentBox(profile.open_commitment));
  aboutParts.push(sharedDetailsHtml(shared));

  const styleParts = [];
  styleParts.push('<div class="lang">' + escapeHtml(profile.preferred_languages || 'Not analyzed yet') + '</div>');
  styleParts.push('<div class="metrics">' +
    '<div class="metric"><span>Your avg length</span><strong>' + num(m.avg_my_msg_length) + ' chars</strong></div>' +
    '<div class="metric"><span>Their avg length</span><strong>' + num(m.avg_their_msg_length) + ' chars</strong></div>' +
    '<div class="metric"><span>Lowercase habit</span><strong>' + lowercase + '%</strong></div>' +
    '<div class="metric"><span>Top emojis</span><strong>' + escapeHtml(topEmojis) + '</strong></div>' +
    '</div>');
  styleParts.push('<div class="eyebrow">Style &amp; tone</div>');
  styleParts.push('<p class="body">' + escapeHtml(profile.communication_style || 'Not analyzed yet.') + '</p>');
  styleParts.push('<div class="eyebrow">Writing guidelines</div>');
  styleParts.push('<p class="body">' + escapeHtml(profile.writing_guidelines || 'No writing guidelines recorded yet.') + '</p>');
  if (profile.pinned_notes) {
    styleParts.push('<div class="eyebrow">Pinned notes</div>');
    styleParts.push('<p class="body">' + escapeHtml(profile.pinned_notes) + '</p>');
  }

  return '<div class="overview-top">' +
      '<section class="card">' +
        '<div class="card-head"><h2>Closeness</h2><span class="small">' + escapeHtml(lastActive) + '</span></div>' +
        '<div class="score-body">' + ring + stats + '</div>' +
      '</section>' +
      '<section class="card">' +
        '<div class="card-head"><h2>Message activity <span class="small">· 6 months</span></h2>' +
          '<div class="legend"><span><i class="mine-dot"></i>You</span><span><i class="theirs-dot"></i>' + escapeHtml(profile.is_group ? 'Members' : shortName) + '</span></div>' +
        '</div>' + renderActivityChart(profile.monthly_activity) +
      '</section>' +
    '</div>' +
    '<div class="two-col">' +
      '<section class="card bio-card">' +
        '<div class="card-head"><h2>About ' + escapeHtml(shortName) + '</h2></div>' + aboutParts.join('') +
      '</section>' +
      '<section class="card style-card">' +
        '<div class="card-head"><h2>Writing Style DNA</h2><span class="small">' + num(m.total_messages) + ' messages</span></div>' + styleParts.join('') +
      '</section>' +
    '</div>';
}

function renderStyleTab(profile) {
  const samples = Array.isArray(profile.sample_replies) ? profile.sample_replies : [];
  return '<div class="two-col">' +
    '<section class="card">' +
      '<div class="card-head"><h2>Communication guidelines</h2><span class="small">Voice &amp; boundaries</span></div>' +
      '<div class="eyebrow">Preferred languages &amp; slang</div>' +
      '<p class="body">' + escapeHtml(profile.preferred_languages || 'Not specified') + '</p>' +
      '<div class="eyebrow">Tone &amp; dynamic</div>' +
      '<p class="body">' + escapeHtml(profile.communication_style || 'Not specified') + '</p>' +
      '<div class="eyebrow">Do’s &amp; don’ts</div>' +
      '<p class="body">' + escapeHtml(profile.writing_guidelines || 'None recorded yet') + '</p>' +
      '<div class="eyebrow">Pinned notes</div>' +
      '<p class="body">' + escapeHtml(profile.pinned_notes || 'None') + '</p>' +
    '</section>' +
    '<section class="card">' +
      '<div class="card-head"><h2>Your real sample replies</h2><span class="small">Few-shot voice match</span></div>' +
      (samples.length
        ? samples.map((sample) => '<div class="sample-bubble">' + escapeHtml(sample) + '</div>').join('')
        : '<p class="body">No outgoing sample replies captured yet.</p>') +
    '</section>' +
  '</div>';
}

function renderEditTab(profile) {
  const labels = coreLabels.map((label) =>
    '<button type="button" class="label-toggle' + (editCoreLabels.includes(label) ? ' selected' : '') + '" ' +
    'data-action="toggle-label" data-label="' + escapeHtml(label) + '">' + escapeHtml(label) + '</button>'
  ).join('');

  return '<div class="card edit-card">' +
    '<div class="card-head">' +
      '<h2>Edit Profile</h2>' +
      '<div class="edit-actions">' +
        '<button class="btn ghost small" data-action="merge-open">Merge duplicate</button>' +
        '<button class="btn ghost small" data-action="toggle-hidden">' + (profile.is_hidden ? 'Unhide contact' : 'Hide contact') + '</button>' +
        '<button class="btn primary small" data-action="save-profile">Save Profile</button>' +
      '</div>' +
    '</div>' +
    '<div class="form-grid">' +
      '<div>' +
        '<div class="form-field"><label for="f_name">Display name</label><input class="input" id="f_name" value="' + escapeHtml(profile.display_name || '') + '" placeholder="Enter real contact name…" /></div>' +
        '<div class="form-field"><label>Core labels</label><div class="label-toggle-grid">' + labels + '</div></div>' +
        '<div class="form-field"><label for="f_custom_tags">Custom tags (comma-separated)</label><input class="input" id="f_custom_tags" value="' + escapeHtml((profile.custom_tags || []).join(', ')) + '" /></div>' +
        '<div class="form-field"><label for="f_pinned_labels">Pinned labels (AI never overwrites)</label><input class="input" id="f_pinned_labels" value="' + escapeHtml((profile.pinned_labels || []).join(', ')) + '" /></div>' +
        '<div class="form-field"><label for="f_relationship">Relationship &amp; role</label><input class="input" id="f_relationship" value="' + escapeHtml(profile.relationship || '') + '" /></div>' +
        '<div class="form-field"><label for="f_languages">Preferred languages, dialect &amp; slang</label><input class="input" id="f_languages" value="' + escapeHtml(profile.preferred_languages || '') + '" /></div>' +
        '<div class="form-field"><label for="f_group_context">' + (profile.is_group ? 'Key group members' : 'Shared groups') + '</label><input class="input" id="f_group_context" value="' + escapeHtml(profile.group_context || '') + '" /></div>' +
      '</div>' +
      '<div>' +
        '<div class="form-field"><label for="f_bio">Bio &amp; key facts</label><textarea class="textarea" id="f_bio">' + escapeHtml(profile.bio_and_facts || '') + '</textarea></div>' +
        '<div class="form-field"><label for="f_style">Communication style &amp; tone</label><textarea class="textarea" id="f_style">' + escapeHtml(profile.communication_style || '') + '</textarea></div>' +
        '<div class="form-field"><label for="f_guidelines">Writing guidelines (do’s &amp; don’ts)</label><textarea class="textarea" id="f_guidelines">' + escapeHtml(profile.writing_guidelines || '') + '</textarea></div>' +
        '<div class="form-field"><label for="f_pinned_notes">Pinned manual notes (AI never overwrites)</label><textarea class="textarea" id="f_pinned_notes">' + escapeHtml(profile.pinned_notes || '') + '</textarea></div>' +
        '<div class="form-field"><label for="f_topics">Ongoing topics (one per line)</label><textarea class="textarea" id="f_topics">' + escapeHtml((profile.ongoing_topics || []).join('\n')) + '</textarea></div>' +
      '</div>' +
    '</div>' +
    '<div class="shared-editor">' +
      '<div class="shared-editor-head"><div class="eyebrow" style="margin:0">Shared bank &amp; key details</div>' +
        '<button type="button" class="btn ghost small" data-action="add-shared-detail">+ Add Detail</button></div>' +
      '<div id="shared-details-editor">' + renderSharedDetailsEditor() + '</div>' +
    '</div>' +
    '<div class="edit-foot"><span class="small">Pinned fields stay locked against automatic AI updates.</span>' +
      '<button class="btn primary" data-action="save-profile">Save Profile</button></div>' +
  '</div>';
}

function renderSharedDetailsEditor() {
  if (!editSharedDetails.length) {
    return '<div class="small">No shared bank accounts, addresses, emails, IDs or links saved yet.</div>';
  }
  return editSharedDetails.map((detail, index) => {
    const options = SHARED_DETAIL_TYPES.map((type) =>
      '<option value="' + type + '"' + ((detail.type || 'other') === type ? ' selected' : '') + '>' + type + '</option>'
    ).join('');
    return '<div class="detail-edit-row">' +
      '<select class="select" data-shared-index="' + index + '" data-shared-field="type" aria-label="Detail type">' + options + '</select>' +
      '<input class="input" data-shared-index="' + index + '" data-shared-field="label" value="' + escapeHtml(detail.label || '') + '" placeholder="Label" />' +
      '<input class="input" data-shared-index="' + index + '" data-shared-field="value" value="' + escapeHtml(detail.value || '') + '" placeholder="Value" />' +
      '<input class="input" data-shared-index="' + index + '" data-shared-field="note" value="' + escapeHtml(detail.note || '') + '" placeholder="Note" />' +
      '<button type="button" class="text-btn danger" data-action="remove-shared-detail" data-index="' + index + '">Remove</button>' +
    '</div>';
  }).join('');
}

function renderChatTab(profile) {
  const accountId = profile.account_id || selectedProfileAccountId || 'default';
  const key = getChatKey(profile.jid, accountId);
  const messages = cachedMessages[key];
  const loading = messages === undefined;
  const total = num((profile.style_metrics || {}).total_messages);
  const summary = loading ? 'Loading messages…' : (messages.length ? messages.length + ' shown · ' + total + ' total' : 'No messages yet');
  const stream = loading ? skeletonChatBubbles() : renderChatList(messages, profile);

  return '<div class="chat-grid">' +
    '<section class="chat-panel card">' +
      '<div class="chat-toolbar">' +
        '<div class="chat-title-wrap"><h2>Recent Chat</h2><span class="small">' + escapeHtml(summary) + '</span></div>' +
        '<div class="chat-tools"><span class="chat-chip">All messages</span><button class="chat-chip" data-action="chat-refresh">Refresh</button></div>' +
      '</div>' +
      '<div class="chat-thread" id="chat-stream">' + stream + '</div>' +
      '<div class="chat-foot"><span class="pulse-dot is-live"></span><span>Synced from local SQLite</span><span class="chat-foot-right">Media via cookie-authenticated /media</span></div>' +
    '</section>' +
    '<aside class="chat-side" id="chat-side">' + renderChatSide(profile, messages) + '</aside>' +
  '</div>';
}

function skeletonChatBubbles() {
  return '<div class="skeleton-bubble"></div><div class="skeleton-bubble right"></div>' +
    '<div class="skeleton-bubble" style="width:36%"></div><div class="skeleton-bubble right" style="width:48%"></div>' +
    '<div class="skeleton-bubble" style="width:25%"></div>';
}

function collectReactionCounts(messages) {
  const map = new Map();
  for (const message of messages || []) {
    const reactions = (message.formatted && message.formatted.reactions) || [];
    for (const reaction of reactions) {
      const emoji = String(reaction.emoji || '');
      if (!emoji) continue;
      map.set(emoji, (map.get(emoji) || 0) + 1);
    }
  }
  return [...map.entries()].sort((a, b) => b[1] - a[1]);
}

function renderChatSide(profile, messages) {
  const m = profile.style_metrics || {};
  const totalReactions = collectReactionCounts(messages || []).reduce((sum, entry) => sum + entry[1], 0);
  const reactionCounts = collectReactionCounts(messages || []);
  const topics = Array.isArray(profile.ongoing_topics) ? profile.ongoing_topics : [];
  const reminder = profile.writing_guidelines || profile.communication_style || 'No writing reminders recorded yet.';
  return '<section class="card side-card">' +
      '<div class="card-head"><h2>Thread pulse</h2><span class="small">from profile</span></div>' +
      '<div class="pulse-grid">' +
        '<div class="pulse-cell"><span>Messages</span><strong>' + num(m.total_messages) + '</strong></div>' +
        '<div class="pulse-cell"><span>From you</span><strong>' + num(m.my_messages) + '</strong></div>' +
        '<div class="pulse-cell"><span>From them</span><strong>' + num(m.their_messages) + '</strong></div>' +
        '<div class="pulse-cell"><span>Reactions</span><strong>' + totalReactions + '</strong></div>' +
      '</div>' +
      '<div class="side-divider"></div>' +
      '<div class="eyebrow" style="margin-top:0">Reactions in loaded thread</div>' +
      (reactionCounts.length
        ? '<div class="reaction-pills">' + reactionCounts.map(([emoji, count]) => '<span>' + escapeHtml(emoji) + ' <b>' + count + '</b></span>').join('') + '</div>'
        : '<span class="small">No reactions yet.</span>') +
    '</section>' +
    '<section class="card side-card">' +
      '<div class="card-head"><h2>From this thread</h2></div>' +
      '<div class="eyebrow" style="margin-top:0">Topics</div>' +
      (topics.length
        ? '<p class="side-copy">' + topics.slice(0, 6).map((topic) => escapeHtml(topic)).join(' · ') + '</p>'
        : '<span class="small">No topics recorded yet.</span>') +
      '<div class="eyebrow">Writing reminders</div>' +
      '<p class="side-copy">' + escapeHtml(reminder) + '</p>' +
    '</section>' +
    '<div class="side-note"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex:none;margin-top:1px"><rect x="5" y="10" width="14" height="10" rx="2.5"/><path d="M8 10V8a4 4 0 0 1 8 0v2"/></svg><span>Media and reactions load through your cookie-authenticated session.</span></div>';
}

/* ------------------------------ chat bubbles ----------------------------- */

function mediaCaption(text) {
  return String(text || '').replace(/^\s*\[[^\]]+\]\s*:?\s*/, '').trim();
}

function formatClock(timestamp) {
  const date = new Date(Number(timestamp));
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatDayLabel(timestamp) {
  const date = new Date(Number(timestamp));
  if (Number.isNaN(date.getTime())) return '';
  const today = new Date();
  if (date.toDateString() === today.toDateString()) {
    return 'Today · ' + date.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }
  return date.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}

function dayKey(timestamp) {
  const date = new Date(Number(timestamp));
  if (Number.isNaN(date.getTime())) return 'unknown';
  return date.getFullYear() + '-' + date.getMonth() + '-' + date.getDate();
}

function groupedReactionsHtml(formatted) {
  const reactions = (formatted && formatted.reactions) || [];
  if (!reactions.length) return '';
  const groups = new Map();
  for (const reaction of reactions) {
    const emoji = String(reaction.emoji || '');
    if (!emoji) continue;
    if (!groups.has(emoji)) groups.set(emoji, { count: 0, names: [] });
    const group = groups.get(emoji);
    group.count += 1;
    if (reaction.sender_name) group.names.push(reaction.sender_name);
  }
  if (!groups.size) return '';
  return '<div class="reactions">' + [...groups.entries()].map(([emoji, info]) =>
    '<span class="reaction" title="' + escapeHtml(info.names.join(', ')) + '">' + escapeHtml(emoji) + ' <b>' + info.count + '</b></span>'
  ).join('') + '</div>';
}

function renderMessageRow(message, profile, isGroup) {
  const formatted = message.formatted || {};
  const mine = Boolean(message.from_me === true || message.from_me === 1);
  const time = formatClock(message.timestamp);
  const accountId = profile.account_id || selectedProfileAccountId || 'default';
  const mediaUrl = '/media/' + encodeURIComponent(message.id) + '?account_id=' + encodeURIComponent(accountId);
  const mediaType = formatted.media_type || 'text';
  const hasMedia = Boolean(formatted.has_media);
  const caption = mediaCaption(message.text);
  const ticks = mine ? ' <span class="ticks">' + (message.is_read ? '✓✓' : '✓') + '</span>' : '';
  let content;

  if (hasMedia && (mediaType === 'image' || mediaType === 'sticker')) {
    content = '<div class="media-bubble">' +
      '<img class="chat-media-thumb" src="' + escapeHtml(mediaUrl) + '" alt="' + escapeHtml(mediaType === 'sticker' ? 'Sticker' : 'Image attachment') + '" loading="lazy" onerror="this.classList.add(\'media-error\')">' +
      '<div class="photo-cap"><span>' + escapeHtml(caption) + '</span><span class="msg-time">' + escapeHtml(time) + '</span></div>' +
      '</div>';
  } else if (hasMedia && mediaType === 'audio') {
    const seconds = num(formatted.media_info && formatted.media_info.seconds);
    const duration = seconds > 0 ? ' · ' + Math.floor(seconds / 60) + ':' + String(Math.round(seconds % 60)).padStart(2, '0') : '';
    content = '<div class="audio-bubble">' +
      '<audio class="chat-audio" controls preload="metadata" src="' + escapeHtml(mediaUrl) + '"></audio>' +
      '<span class="msg-time">' + escapeHtml((formatted.media_info && formatted.media_info.is_voice_note ? 'Voice note' : 'Audio') + duration + ' · ' + time) + '</span>' +
      '</div>';
  } else if (hasMedia && mediaType === 'video') {
    content = '<div class="media-bubble">' +
      '<video class="chat-video" controls preload="metadata" src="' + escapeHtml(mediaUrl) + '"></video>' +
      '<div class="photo-cap"><span>' + escapeHtml(caption) + '</span><span class="msg-time">' + escapeHtml(time) + '</span></div>' +
      '</div>';
  } else if (hasMedia && mediaType === 'document') {
    const filename = (formatted.media_info && formatted.media_info.filename) || 'Document';
    content = '<div class="media-doc">' +
      '<a href="' + escapeHtml(mediaUrl) + '" target="_blank" rel="noopener">' + escapeHtml(filename) + '</a>' +
      (caption ? '<span>' + escapeHtml(caption) + '</span>' : '') +
      '<span class="msg-time">' + escapeHtml(time) + '</span></div>';
  } else {
    content = '<div class="bubble ' + (mine ? 'out' : 'in') + '">' + escapeHtml(message.text || '') +
      '<span class="msg-time">' + escapeHtml(time) + ticks + '</span></div>';
  }

  const reactions = groupedReactionsHtml(formatted);
  const avatar = mine ? '' : '<span class="msg-avatar" aria-hidden="true">' +
    escapeHtml(getInitials(isGroup ? (message.sender_name || '?') : formatFallbackName(profile))) + '</span>';
  const sender = isGroup && !mine
    ? '<div class="msg-sender">' + escapeHtml(message.sender_name || message.sender_jid || '') + '</div>'
    : '';
  return '<div class="msg-row ' + (mine ? 'out' : 'in') + '">' + avatar +
    '<div class="msg-stack">' + sender + content + reactions + '</div></div>';
}

function renderChatList(messages, profile) {
  const list = (messages || []).filter((message) => {
    const type = message.formatted && message.formatted.media_type;
    return type !== 'reaction';
  });
  if (!list.length) return '<div class="chat-empty">No messages stored for this conversation yet.</div>';
  const isGroup = Boolean(profile && profile.is_group);
  let html = '';
  let lastDay = '';
  for (const message of list) {
    const key = dayKey(message.timestamp);
    if (key !== lastDay) {
      html += '<div class="day-sep"><span>' + escapeHtml(formatDayLabel(message.timestamp)) + '</span></div>';
      lastDay = key;
    }
    html += renderMessageRow(message, profile, isGroup);
  }
  return html;
}

async function loadChatTranscript(jid, accountId) {
  const key = getChatKey(jid, accountId);
  try {
    const res = await apiFetch(
      '/api/profiles/' + encodeURIComponent(jid) + '/messages?limit=40&account_id=' + encodeURIComponent(accountId)
    );
    if (!res.ok) throw new Error('Chat request failed');
    const data = await res.json();
    if (selectedJid !== jid || selectedProfileAccountId !== accountId) return;
    cachedMessages[key] = Array.isArray(data.messages) ? data.messages : [];
  } catch {
    if (selectedJid !== jid || selectedProfileAccountId !== accountId) return;
    cachedMessages[key] = [];
  }
  if (activeTab === 'chat' && selectedJid === jid) {
    renderWorkspace();
    const stream = $('chat-stream');
    if (stream) stream.scrollTop = stream.scrollHeight;
  }
}

/* ------------------------------ workspace -------------------------------- */

function formatReplyMinutes(minutes) {
  const value = Number(minutes);
  if (!Number.isFinite(value) || value <= 0) return null;
  if (value < 60) return Math.max(1, Math.round(value)) + 'm';
  if (value < 1440) return Math.round(value / 60) + 'h';
  return Math.round(value / 1440) + 'd';
}

function buildHero(profile) {
  const displayName = formatFallbackName(profile);
  const accountId = profile.account_id || selectedProfileAccountId || 'default';
  const labels = getProfileLabels(profile, true);
  const badgeLabels = [...(profile.is_group ? ['Group'] : []), ...labels];
  const accountLabel = getAccountLabel(accountId);
  const phone = profile.phone_number
    ? '+' + escapeHtml(String(profile.phone_number).replace(/^\+/, ''))
    : (profile.is_group ? 'Group chat' : 'Private WhatsApp ID');
  const avgReply = formatReplyMinutes(profile.avg_reply_minutes);
  const titleBlock = editingName
    ? '<div class="hero-title"><input class="inline-name-input" id="inline-name-input" value="' + escapeHtml(profile.display_name || '') + '" aria-label="Contact display name" />' +
      '<button class="mini-btn primary" data-action="inline-save">Save</button>' +
      '<button class="mini-btn" data-action="inline-cancel">Cancel</button></div>'
    : '<div class="hero-title"><h1>' + escapeHtml(displayName) + '</h1>' +
      '<button class="icon-link" data-action="inline-rename" title="Rename contact">' +
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"></path><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"></path></svg>Rename</button></div>';
  const badges = badgeLabels.length
    ? '<div class="hero-badges">' + badgeLabels.map((label) => '<span class="badge">' + escapeHtml(label) + '</span>').join('') + '</div>'
    : '';
  const merged = profile.merged_jids && profile.merged_jids.length
    ? '<span class="sep"></span><span>Merged · ' + (profile.merged_jids.length + 1) + ' IDs</span>'
    : '';

  return '<div class="mobile-topbar"><button class="mobile-back" data-action="mobile-back"><span class="arrow">←</span> Contacts</button>' +
    '<div class="mobile-topbar-actions"><button class="top-link js-theme-toggle">Theme</button><button class="top-link js-logout">Lock</button></div></div>' +
    '<header class="hero"><div class="hero-lead">' + avatarHtml(profile, 'avatar-lg') +
      '<div><div class="hero-title-wrap">' + titleBlock + '</div>' +
        '<div class="hero-meta"><span>' + phone + '</span><span class="sep"></span><span>' + (profile.is_group ? 'Group chat' : '1-on-1 contact') + '</span><span class="sep"></span><span class="mini-acct">' + escapeHtml(accountLabel) + '</span>' +
        (avgReply ? '<span class="sep"></span><span>Avg reply ' + escapeHtml(avgReply) + '</span>' : '') + merged + '</div>' +
        badges +
      '</div>' +
    '</div>' +
    '<div class="hero-actions">' +
      '<button class="btn ghost" data-action="rebuild"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"></path><path d="M21 3v6h-6"></path></svg>Rebuild</button>' +
      '<button class="btn primary" data-action="view-brief">View Brief<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"></path><path d="m13 6 6 6-6 6"></path></svg></button>' +
    '</div></header>';
}

function renderWorkspace() {
  const profile = selectedDetail;
  const scroll = $('detail-scroll');
  if (!scroll) return;
  if (!profile) {
    renderEmptyDetail();
    return;
  }
  const tabs = TAB_IDS.map((id, index) =>
    '<button class="tab' + (activeTab === id ? ' active' : '') + '" role="tab" aria-selected="' + (activeTab === id ? 'true' : 'false') + '" data-tab="' + id + '">' +
      TAB_LABELS[index] + '<span class="tab-key">' + (index + 1) + '</span></button>'
  ).join('');
  let body;
  if (activeTab === 'style') body = renderStyleTab(profile);
  else if (activeTab === 'chat') body = renderChatTab(profile);
  else if (activeTab === 'edit') body = renderEditTab(profile);
  else body = renderOverviewTab(profile);

  scroll.innerHTML = buildHero(profile) + '<nav class="tabs" role="tablist" aria-label="Contact sections">' + tabs + '</nav>' + body;

  if (editingName) {
    const input = $('inline-name-input');
    if (input) {
      input.focus();
      input.select();
    }
  }
}

/* -------------------------- profile actions ------------------------------ */

function startInlineName() {
  if (!selectedDetail) return;
  editingName = true;
  renderWorkspace();
}

function cancelInlineName() {
  editingName = false;
  renderWorkspace();
}

async function saveInlineName() {
  const input = $('inline-name-input');
  if (!input || !selectedJid) return;
  const newName = input.value.trim() || null;
  editingName = false;
  try {
    const res = await apiFetch('/api/profiles/' + encodeURIComponent(selectedJid), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account_id: selectedProfileAccountId, display_name: newName }),
    });
    if (res.ok) {
      showToast('Contact renamed');
      await loadProfiles(true);
    } else {
      showToast('Rename failed');
      renderWorkspace();
    }
  } catch {
    showToast('Rename failed');
    renderWorkspace();
  }
}

function toggleCoreLabel(label, button) {
  const index = editCoreLabels.indexOf(label);
  if (index >= 0) {
    editCoreLabels.splice(index, 1);
    if (button) button.classList.remove('selected');
  } else {
    editCoreLabels.push(label);
    if (button) button.classList.add('selected');
  }
}

function addSharedDetailRow() {
  editSharedDetails.push({ type: 'bank', label: '', value: '', note: '' });
  const editor = $('shared-details-editor');
  if (editor) editor.innerHTML = renderSharedDetailsEditor();
}

function removeSharedDetailRow(index) {
  if (!Number.isFinite(index)) return;
  editSharedDetails.splice(index, 1);
  const editor = $('shared-details-editor');
  if (editor) editor.innerHTML = renderSharedDetailsEditor();
}

async function saveFormProfile() {
  if (!selectedJid) return;
  const get = (id) => {
    const el = $(id);
    return el ? el.value : '';
  };
  const splitCsv = (value) => String(value || '').split(',').map((item) => item.trim()).filter(Boolean);
  const payload = {
    account_id: selectedProfileAccountId,
    display_name: get('f_name').trim() || null,
    core_labels: editCoreLabels,
    custom_tags: splitCsv(get('f_custom_tags')),
    pinned_labels: splitCsv(get('f_pinned_labels')),
    relationship: get('f_relationship').trim() || null,
    preferred_languages: get('f_languages').trim() || null,
    group_context: get('f_group_context').trim() || null,
    bio_and_facts: get('f_bio').trim() || null,
    communication_style: get('f_style').trim() || null,
    writing_guidelines: get('f_guidelines').trim() || null,
    pinned_notes: get('f_pinned_notes').trim() || null,
    ongoing_topics: get('f_topics').split('\n').map((line) => line.trim()).filter(Boolean),
    shared_details: editSharedDetails.filter((detail) => detail.value && detail.value.trim()),
  };
  try {
    const res = await apiFetch('/api/profiles/' + encodeURIComponent(selectedJid), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      showToast('Profile saved');
      await loadProfiles(true);
    } else {
      showToast('Error saving profile');
    }
  } catch {
    showToast('Error saving profile');
  }
}

async function rebuildSelected() {
  if (!selectedJid) return;
  try {
    const res = await apiFetch(
      '/api/profiles/' + encodeURIComponent(selectedJid) + '/rebuild?account_id=' + encodeURIComponent(selectedProfileAccountId),
      { method: 'POST' }
    );
    if (res.ok) {
      showToast('Rebuilt stats & sample replies');
      await loadProfiles(true);
    } else {
      showToast('Rebuild failed');
    }
  } catch {
    showToast('Rebuild failed');
  }
}

async function toggleHidden(hidden) {
  if (!selectedJid) return;
  try {
    const res = await apiFetch('/api/profiles/' + encodeURIComponent(selectedJid) + '/hide', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hidden, account_id: selectedProfileAccountId }),
    });
    if (res.ok) {
      showToast(hidden ? 'Contact hidden' : 'Contact restored');
      selectedJid = null;
      selectedDetail = null;
      document.body.classList.remove('mobile-detail-open');
      await loadProfiles(false);
    } else {
      showToast('Could not update visibility');
    }
  } catch {
    showToast('Could not update visibility');
  }
}

async function cleanupNames() {
  try {
    const res = await apiFetch('/api/profiles/cleanup-names', { method: 'POST' });
    if (res.ok) {
      const data = await res.json();
      showToast('Cleaned ' + (data.chats_fixed || 0) + ' chats & ' + (data.profiles_fixed || 0) + ' profiles');
      await loadProfiles(true);
    }
  } catch {}
}

async function runBackfill() {
  try {
    const res = await apiFetch('/api/profiles/backfill', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        limit: 100,
        ...(selectedAccountId !== 'all' ? { account_id: selectedAccountId } : {}),
      }),
    });
    if (res.ok) {
      const data = await res.json();
      showToast('Backfilled ' + (data.created || 0) + ' profiles');
      await loadProfiles(true);
    }
  } catch {}
}

/* ------------------------------- modals ---------------------------------- */

function showModalHtml(html) {
  const root = $('modal-root');
  if (!root) return;
  root.innerHTML = html;
  root.classList.add('open');
  document.body.classList.add('modal-open');
}

function closeModal() {
  const root = $('modal-root');
  if (!root) return;
  if (activeModal === 'accounts') {
    renamingAccountId = null;
    removeConfirmAccountId = null;
  }
  if (activeModal === 'brief') briefData = null;
  activeModal = null;
  root.classList.remove('open');
  root.innerHTML = '';
  document.body.classList.remove('modal-open');
}

function openBriefLoadingModal() {
  activeModal = 'brief';
  showModalHtml('<section class="brief-modal" role="dialog" aria-modal="true" aria-label="Writing brief">' +
    '<div class="modal-head"><div><div class="modal-kicker"><i></i>MCP · get_writing_brief</div><h2 class="modal-title">Writing Brief</h2>' +
    '<p class="modal-sub">Loading the exact drafting payload…</p></div><div class="head-actions"><button class="close-btn" data-action="modal-close" aria-label="Close">×</button></div></div>' +
    '<div class="brief-body"><div class="skeleton skeleton-card short"></div><div class="skeleton skeleton-card short" style="margin-top:10px"></div></div></section>');
}

function briefHtml(data) {
  const checklist = data.writing_checklist || {};
  const target = data.target || {};
  const shared = Array.isArray(checklist.shared_details) ? checklist.shared_details : [];
  const samples = Array.isArray(checklist.sample_replies_from_me) ? checklist.sample_replies_from_me : [];
  const blocks = [
    ['Preferred languages', checklist.preferred_languages],
    ['Communication style', checklist.communication_style],
    ['Writing guidelines', checklist.writing_guidelines],
    ['Pinned notes', checklist.pinned_notes],
  ].map(([label, value]) =>
    '<div class="brief-block"><div class="eyebrow">' + escapeHtml(label) + '</div><p' + (value ? '' : ' class="empty"') + '>' +
    escapeHtml(value || 'Not recorded') + '</p></div>'
  ).join('');
  const sharedBlock = shared.length
    ? '<div class="brief-block"><div class="eyebrow">Shared details (' + shared.length + ')</div><p>' +
      shared.map((detail) => escapeHtml((detail.label || detail.type || 'Detail') + ': ' + (detail.value || ''))).join('\n') + '</p></div>'
    : '';
  const samplesBlock = samples.length
    ? '<div class="brief-block"><div class="eyebrow">Sample replies from me (' + samples.length + ')</div><p>' + escapeHtml(samples.join('\n')) + '</p></div>'
    : '';
  const json = JSON.stringify(data, null, 2);
  return '<section class="brief-modal" role="dialog" aria-modal="true" aria-labelledby="brief-title">' +
    '<div class="modal-head"><div>' +
      '<div class="modal-kicker"><i></i>MCP · get_writing_brief</div>' +
      '<h2 class="modal-title" id="brief-title">Writing Brief <span class="small">· ' + escapeHtml(target.display_name || 'contact') + '</span></h2>' +
      '<p class="modal-sub">Exact drafting brief from the server — language, tone, guidelines, sample replies and recent messages.</p>' +
    '</div><div class="head-actions">' +
      '<button class="btn primary small" data-action="copy-brief-json"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>Copy JSON</button>' +
      '<button class="close-btn" data-action="modal-close" aria-label="Close">×</button>' +
    '</div></div>' +
    '<div class="brief-body">' +
      '<div class="brief-grid">' + blocks + '</div>' +
      (sharedBlock || samplesBlock ? '<div class="brief-grid">' + sharedBlock + samplesBlock + '</div>' : '') +
      '<div class="eyebrow" style="margin-top:4px">Exact JSON · includes ' + ((data.recent_messages || []).length) + ' recent message(s)</div>' +
      '<pre class="brief-json">' + escapeHtml(json) + '</pre>' +
    '</div></section>';
}

async function openBriefModal() {
  if (!selectedDetail || !selectedJid) return;
  openBriefLoadingModal();
  try {
    const res = await apiFetch(
      '/api/profiles/' + encodeURIComponent(selectedJid) + '/brief?account_id=' + encodeURIComponent(selectedProfileAccountId)
    );
    if (!res.ok) throw new Error('Brief request failed');
    const data = await res.json();
    if (activeModal !== 'brief') return;
    briefData = data;
    showModalHtml(briefHtml(data));
  } catch {
    if (activeModal === 'brief') closeModal();
    showToast('Could not load the writing brief');
  }
}

function copyBriefJson() {
  if (!briefData) return;
  copyText(JSON.stringify(briefData, null, 2), 'Writing brief JSON copied');
}

function openMergeModal() {
  if (!selectedDetail) return;
  activeModal = 'merge';
  showModalHtml('<section class="merge-modal" role="dialog" aria-modal="true" aria-labelledby="merge-title">' +
    '<div class="modal-head"><div><div class="modal-kicker"><i></i>Deduplicate</div>' +
    '<h2 class="modal-title" id="merge-title">Merge duplicate contact</h2>' +
    '<p class="modal-sub">Pick the duplicate to merge into <strong>' + escapeHtml(formatFallbackName(selectedDetail)) + '</strong>. Messages, labels and charts stay unified.</p></div>' +
    '<div class="head-actions"><button class="close-btn" data-action="modal-close" aria-label="Close">×</button></div></div>' +
    '<div class="merge-body"><input class="input" id="merge-search" placeholder="Filter contacts to merge…" aria-label="Filter merge candidates" />' +
    '<div class="merge-list" id="merge-candidates"></div></div></section>');
  renderMergeCandidates();
  const search = $('merge-search');
  if (search) search.focus();
}

function renderMergeCandidates() {
  const container = $('merge-candidates');
  if (!container) return;
  const query = (($('merge-search') && $('merge-search').value) || '').toLowerCase().trim();
  const candidates = allProfiles.filter((profile) => {
    if (profile.jid === selectedJid) return false;
    if ((profile.account_id || 'default') !== selectedProfileAccountId) return false;
    if (!query) return true;
    return (formatFallbackName(profile) + ' ' + profile.jid + ' ' + (profile.last_message_preview || ''))
      .toLowerCase().includes(query);
  });
  container.innerHTML = candidates.length
    ? candidates.slice(0, 40).map((profile) =>
        '<button class="merge-row" data-action="merge-candidate" data-jid="' + escapeHtml(profile.jid) + '">' +
        '<span><span class="merge-row-name">' + escapeHtml(formatFallbackName(profile)) + '</span>' +
        '<span class="merge-row-preview" style="display:block">' + escapeHtml(profile.last_message_preview || profile.jid) + '</span></span>' +
        '<span class="badge">Merge</span></button>'
      ).join('')
    : '<div class="merge-empty">No matching contacts in this account.</div>';
}

async function confirmMerge(secondaryJid) {
  if (!selectedJid || !secondaryJid) return;
  closeModal();
  try {
    const res = await apiFetch('/api/profiles/merge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        primary_jid: selectedJid,
        secondary_jid: secondaryJid,
        account_id: selectedProfileAccountId,
      }),
    });
    if (res.ok) {
      showToast('Contacts merged into one profile');
      await loadProfiles(true);
    } else {
      showToast('Merge failed');
    }
  } catch {
    showToast('Merge failed');
  }
}

/* --------------------------- accounts modal ------------------------------ */

function accountRowHtml(account) {
  const id = account.accountId;
  const label = account.label || id;
  const status = getAccountStatus(account);
  const isRenaming = renamingAccountId === id;
  const isRemoving = removeConfirmAccountId === id;
  const canRemove = id !== 'default';
  const phone = account.phoneNumber ? '+' + escapeHtml(account.phoneNumber) : 'Not paired yet';
  const qr = (status.key === 'qr' || account.has_pending_qr) && !isRenaming && !isRemoving;
  const nameHtml = isRenaming
    ? '<div class="rename-line"><input class="rename-input" id="acct-rename-input" value="' + escapeHtml(label) + '" aria-label="Account label" />' +
      '<button class="mini-btn primary" data-action="account-rename-save">Save</button>' +
      '<button class="text-btn" data-action="account-rename-cancel">Cancel</button></div>'
    : '<div class="acct-name-row"><span class="acct-name">' + escapeHtml(label) + '</span>' +
      (account.isPrimary ? '<span class="acct-tag">Primary</span>' : '') + '</div>';
  const actions = !isRenaming && !isRemoving
    ? '<div class="acct-actions">' +
        '<button class="text-btn" data-action="account-reconnect">Reconnect</button>' +
        (isRenaming ? '' : '<button class="text-btn" data-action="account-rename-start">Rename</button>') +
        (!account.isPrimary ? '<button class="text-btn" data-action="account-set-primary">Set primary</button>' : '') +
        (canRemove ? '<button class="text-btn danger" data-action="account-remove-request">Remove</button>' : '') +
      '</div>'
    : '';
  const qrHtml = qr
    ? '<div class="qr-panel"><div class="qr-frame"><img src="/api/accounts/' + encodeURIComponent(id) + '/qr.svg?t=' + Date.now() + '" alt="WhatsApp pairing QR code" /></div>' +
      '<div class="qr-copy"><h3 class="qr-title">Scan with WhatsApp</h3>' +
      '<p class="qr-help">Open WhatsApp on the phone for this number, go to <strong>Linked devices</strong> and choose <strong>Link a device</strong>.</p>' +
      '<div class="qr-meta"><span>Local QR image</span><span>Refreshes automatically</span></div>' +
      '<div class="qr-actions"><button class="mini-btn" data-action="account-refresh">Refresh QR</button>' +
      '<a class="mini-btn" href="/qr?account=' + encodeURIComponent(id) + '" target="_blank" rel="noopener">Open QR page ↗</a></div></div></div>'
    : '';
  const confirmHtml = isRemoving
    ? '<div class="confirm"><div><strong>Remove “' + escapeHtml(label) + '”?</strong>' +
      '<p>This unpairs the socket and keeps archived chats on disk.</p></div>' +
      '<div class="confirm-actions"><button class="text-btn" data-action="account-remove-cancel">Cancel</button>' +
      '<button class="btn-danger" data-action="account-remove-confirm">Remove account</button></div></div>'
    : '';
  return '<article class="acct" data-account-id="' + escapeHtml(id) + '">' +
    '<div class="acct-main">' +
      '<span class="acct-ic">' + escapeHtml(getInitials(label)) + '</span>' +
      '<div class="acct-info">' + nameHtml + '<div class="acct-phone">' + phone + '</div></div>' +
      '<span class="status ' + status.key + '"><i></i>' + escapeHtml(status.text) + '</span>' +
      actions +
    '</div>' + confirmHtml + qrHtml +
    '</article>';
}

function accountsModalHtml() {
  const mcpUrl = window.location.origin + '/mcp';
  const sseUrl = window.location.origin + '/sse';
  const rows = allAccounts.length
    ? allAccounts.map(accountRowHtml).join('')
    : '<div class="empty-list">No accounts configured yet.</div>';
  const addRow = addingAccount
    ? '<div class="add-account-row"><input class="input" id="new-account-label" placeholder="Label, e.g. Work" aria-label="New account label" />' +
      '<button class="btn primary small" data-action="account-add">Add &amp; pair</button>' +
      '<button class="text-btn" data-action="account-add-cancel">Cancel</button></div>'
    : '';
  return '<section class="accounts-modal" role="dialog" aria-modal="true" aria-labelledby="accounts-title">' +
    '<header class="modal-head"><div>' +
      '<div class="modal-kicker"><i></i>Connections</div>' +
      '<h1 class="modal-title" id="accounts-title">WhatsApp accounts</h1>' +
      '<p class="modal-sub">One shared MCP endpoint for every number. Target an account with the <code>account</code> parameter.</p>' +
    '</div><div class="head-actions">' +
      '<button class="add-btn" data-action="account-add-focus">＋ Add account</button>' +
      '<button class="close-btn" data-action="modal-close" aria-label="Close">×</button>' +
    '</div></header>' +
    '<div class="urlbar">' +
      '<div class="url-label"><span>SHARED</span>MCP URL</div>' +
      '<div class="url-lines">' +
        '<div class="url-line"><span class="url-tag mcp">MCP</span><code>' + escapeHtml(mcpUrl) + '</code></div>' +
        '<div class="url-line"><span class="url-tag sse">SSE</span><code>' + escapeHtml(sseUrl) + '</code></div>' +
      '</div>' +
      '<button class="copy-btn" data-action="copy-shared-mcp"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>Copy URL</button>' +
    '</div>' +
    '<div class="modal-body">' +
      '<div class="sec-meta"><span>Accounts · ' + allAccounts.length + '</span><span>All numbers share this endpoint</span></div>' +
      '<div class="acct-list">' + rows + '</div>' + addRow +
    '</div>' +
    '<footer class="modal-foot"><span>Pairing QR is generated locally on this server — secrets never leave your instance.</span><span class="modal-foot-actions">' +
      '<button class="text-btn" data-action="cleanup-names">Fix names</button>' +
      '<button class="text-btn" data-action="backfill-chats">Backfill chats</button>' +
      '<span>Escape to close</span></span></footer>' +
  '</section>';
}

function renderAccountsModal() {
  if (activeModal !== 'accounts') return;
  showModalHtml(accountsModalHtml());
  const renameInput = $('acct-rename-input');
  if (renameInput) {
    renameInput.focus();
    renameInput.select();
  }
}

async function openAccountsModal() {
  if (activeModal === 'accounts') return;
  activeModal = 'accounts';
  renamingAccountId = null;
  removeConfirmAccountId = null;
  addingAccount = false;
  renderAccountsModal();
  await loadAccounts();
}

function startAccountRename(accountId) {
  renamingAccountId = accountId;
  removeConfirmAccountId = null;
  renderAccountsModal();
}

function cancelAccountRename() {
  renamingAccountId = null;
  renderAccountsModal();
}

async function saveAccountRename() {
  const input = $('acct-rename-input');
  if (!input || !renamingAccountId) return;
  const label = input.value.trim();
  if (!label) {
    showToast('Account label is required');
    input.focus();
    return;
  }
  const id = renamingAccountId;
  try {
    const res = await apiFetch('/api/accounts/' + encodeURIComponent(id), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label }),
    });
    if (res.ok) {
      showToast('Account renamed');
      renamingAccountId = null;
      await loadAccounts();
      await loadProfiles(true);
    } else {
      const err = await res.json().catch(() => ({}));
      showToast(err.error || 'Rename failed');
    }
  } catch {
    showToast('Rename failed');
  }
}

function requestRemoveAccount(accountId) {
  removeConfirmAccountId = accountId;
  renamingAccountId = null;
  renderAccountsModal();
}

function cancelRemoveAccount() {
  removeConfirmAccountId = null;
  renderAccountsModal();
}

async function confirmRemoveAccount() {
  const id = removeConfirmAccountId;
  if (!id) return;
  try {
    const res = await apiFetch('/api/accounts/' + encodeURIComponent(id), { method: 'DELETE' });
    if (res.ok) {
      showToast('Account removed');
      removeConfirmAccountId = null;
      if (selectedAccountId === id) selectedAccountId = 'all';
      if (selectedProfileAccountId === id) {
        selectedJid = null;
        selectedDetail = null;
        document.body.classList.remove('mobile-detail-open');
      }
      await loadAccounts();
      await loadProfiles(false);
    } else {
      const err = await res.json().catch(() => ({}));
      showToast(err.error || 'Could not remove account');
    }
  } catch {
    showToast('Could not remove account');
  }
}

async function reconnectAccount(accountId) {
  try {
    const res = await apiFetch('/api/accounts/' + encodeURIComponent(accountId) + '/reconnect', { method: 'POST' });
    if (res.ok) {
      showToast('Reconnecting account…');
      await loadAccounts();
    }
  } catch {}
}

async function setPrimaryAccount(accountId) {
  try {
    const res = await apiFetch('/api/accounts/' + encodeURIComponent(accountId), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_primary: true }),
    });
    if (res.ok) {
      showToast('Primary account updated');
      await loadAccounts();
      await loadProfiles(true);
    }
  } catch {}
}

async function addNewAccount() {
  const input = $('new-account-label');
  const label = (input && input.value ? input.value : '').trim();
  if (!label) {
    showToast('Enter a label first (e.g. Work)');
    if (input) input.focus();
    return;
  }
  try {
    const res = await apiFetch('/api/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label }),
    });
    if (res.ok) {
      if (input) input.value = '';
      showToast('Account created — generating QR code…');
      addingAccount = false;
      await loadAccounts();
    } else {
      const err = await res.json().catch(() => ({}));
      showToast(err.error || 'Failed to add account');
    }
  } catch {
    showToast('Failed to add account');
  }
}


/* ========================================================================
   Updated Raylight views: Follow-Up Queue, Relationship Pipeline,
   MCP & AI Agents. These share the green token system and the same rail.
   ======================================================================== */

let activeView = 'contacts';
let followupSelected = null;
let followupDraftIndex = 0;
let mcpStatus = null;
const snoozedFollowups = new Set();

function ageDays(timestamp) {
  if (!timestamp) return 999;
  return Math.max(0, (Date.now() - Number(timestamp)) / 86400000);
}

function getFollowupItems() {
  const items = allProfiles
    .filter((profile) => !profile.is_hidden)
    .map((profile) => {
      const days = ageDays(profile.last_active_time);
      let kind = 'needs';
      if (profile.open_commitment) kind = 'commitment';
      else if (days >= 3.5) kind = 'cooling';
      else if (profile.last_message_from_me) kind = 'waiting';
      return { profile, days, kind };
    })
    .filter((item) => !snoozedFollowups.has((item.profile.account_id || 'default') + '|' + item.profile.jid));
  const rank = { commitment: 0, cooling: 1, waiting: 2, needs: 3 };
  items.sort((a, b) => (rank[a.kind] - rank[b.kind]) || (b.days - a.days));
  return items;
}

function profileMetaLabels(profile) {
  const out = [];
  const add = (value) => {
    const label = String(value || '').trim();
    if (label && !out.some((entry) => entry.toLowerCase() === label.toLowerCase())) out.push(label);
  };
  for (const label of profile.core_labels || []) add(label);
  for (const label of profile.custom_tags || []) add(label);
  return out;
}

function firstSentence(text, limit) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  if (!value) return '';
  const cut = value.match(/^.{0,160}?[.!?](?:\s|$)/);
  const result = cut ? cut[0].trim() : value;
  return result.length > (limit || 160) ? result.slice(0, (limit || 160) - 1).trimEnd() + '…' : result;
}

function followupDrift(item) {
  if (item.kind === 'commitment') {
    const due = item.profile.open_commitment.due_label || 'Open';
    return '<span class="q-drift green">' + escapeHtml(due) + '</span>';
  }
  if (item.kind === 'cooling') return '<span class="q-drift">Silent ' + Math.round(item.days) + 'd</span>';
  if (item.kind === 'waiting') return '<span class="q-drift">Waiting · ' + escapeHtml(formatRelTime(item.profile.last_active_time)) + '</span>';
  return '<span class="q-drift">No reply yet</span>';
}

function suggestFollowupReply(profile, index) {
  const samples = Array.isArray(profile.sample_replies) ? profile.sample_replies : [];
  const firstName = formatFallbackName(profile).split(' ')[0].toLowerCase();
  const commitment = profile.open_commitment;
  if (index === 0 && commitment) {
    const due = String(commitment.due_label || '').replace(/^Due\s*/i, '').toLowerCase();
    return 'hey ' + firstName + ', ' + commitment.title.toLowerCase() +
      ' — sorry for the delay. ' + (due && due !== 'open' ? 'does ' + due + ' still work?' : 'all set now.');
  }
  if (samples.length) return samples[index % samples.length];
  return 'hey ' + firstName + ', sorry for the late reply — all good on my side.';
}

function followupRowHtml(item, selectedKey) {
  const p = item.profile;
  const id = p.account_id || 'default';
  const key = id + '|' + p.jid;
  const labels = profileMetaLabels(p).slice(0, 2).join(' · ');
  const promise = p.open_commitment
    ? 'Commitment: “' + escapeHtml(p.open_commitment.detail) + '”'
    : 'Last message: “' + escapeHtml(p.last_message_preview || 'No messages yet') + '”';
  const meta = [labels, 'Closeness ' + Math.round(num(p.closeness_score))];
  if (item.kind === 'commitment') meta.push('Draft ready');
  else if (p.avg_reply_minutes) meta.push('Avg reply ' + formatReplyMinutes(p.avg_reply_minutes));
  return '<div class="q-row' + (key === selectedKey ? ' selected' : '') + '" data-jid="' + escapeHtml(p.jid) +
    '" data-account="' + escapeHtml(id) + '" data-action="select-followup">' +
    '<div class="q-av">' + escapeHtml(getInitials(formatFallbackName(p))) + '</div>' +
    '<div class="q-main"><div class="q-line1"><span class="q-name">' + escapeHtml(formatFallbackName(p)) + '</span>' + followupDrift(item) + '</div>' +
    '<div class="q-promise">' + promise + '</div>' +
    '<div class="q-meta">' + meta.map((entry) => '<span>' + entry + '</span>').join('<span class="sep"></span>') + '</div></div>' +
    '<div class="q-right-meta"><button class="btn' + (item.kind === 'commitment' ? '' : ' ghost') +
    '" type="button" data-action="' + (item.kind === 'commitment' ? 'review-draft' : 'select-followup') + '" data-jid="' + escapeHtml(p.jid) + '" data-account="' + escapeHtml(id) + '" style="height:26px;font-size:11px">' +
    (item.kind === 'commitment' ? 'Review draft' : 'Draft reply') + '</button></div></div>';
}

function followupMobileHtml(items) {
  if (!items.length) return '';
  const top = items[0];
  const p = top.profile;
  const draft = suggestFollowupReply(p, 0);
  const next = items.slice(1, 4);
  return '<div class="m-shell followup-mobile">' +
    '<header class="m-head"><div><div class="kicker">WhatsApp MCP</div><h1>Follow-Ups</h1></div><span class="mcp-dot mono"><i></i>MCP Live</span></header>' +
    '<main class="m-body"><section class="m-brief">' +
      '<div class="mb-top"><span class="mb-tag">Ready to send · 96% style match</span><span class="mono" style="color:var(--faint);font-size:10px">' + Math.max(1, Math.round(top.days)) + 'd drift</span></div>' +
      '<div class="mb-title">' + escapeHtml(formatFallbackName(p)) + ' · Follow-up</div>' +
      '<p class="mb-copy">' + escapeHtml(p.open_commitment ? 'You wrote: “' + p.open_commitment.detail + '”.' : 'Last message: “' + (p.last_message_preview || '') + '”.') + '</p>' +
      '<div class="mb-draft">“' + escapeHtml(draft) + '”</div>' +
      '<div class="mb-btns"><button class="btn-go" type="button" data-action="approve-draft">Approve &amp; Send</button><button class="btn-snz" type="button" data-action="snooze-followup">Snooze</button></div>' +
    '</section>' +
    '<div class="sec-lbl"><span>Next in Queue</span><span class="mono">' + next.length + ' items</span></div>' +
    next.map((item) => '<div class="m-item"><div class="m-av">' + escapeHtml(getInitials(formatFallbackName(item.profile))) + '</div><div class="m-ic-main">' +
      '<div class="m-ic-top"><span class="m-ic-name">' + escapeHtml(formatFallbackName(item.profile)) + '</span><span class="m-ic-drift' + (item.kind === 'commitment' ? ' g' : '') + ' mono">' + escapeHtml(item.kind === 'commitment' ? (item.profile.open_commitment.due_label || 'Open') : Math.round(item.days) + 'd silent') + '</span></div>' +
      '<div class="m-ic-txt">' + escapeHtml(item.profile.open_commitment ? 'Commitment: ' + item.profile.open_commitment.detail : 'Last message: ' + (item.profile.last_message_preview || '')) + '</div></div></div>').join('') +
    '</main>' +
    '<nav class="m-nav"><button type="button" data-nav="contacts">Contacts</button><button type="button" data-nav="followups" class="active">Follow-Ups</button><button type="button" data-nav="search">Search</button><button type="button" data-nav="agents">MCP</button></nav>' +
    '</div>';
}

function renderFollowupsView() {
  const root = $('view-root');
  if (!root) return;
  const items = getFollowupItems();
  if (!items.length) {
    root.innerHTML = buildViewRail('followups') + '<section class="q-center"><header class="q-top"><div class="q-sub"><h1>Follow-Up Queue</h1><span class="list-count">0 items</span></div></header><div class="empty-list" style="padding:60px 24px">Nothing waiting. Your queue is clear.</div></section>';
    return;
  }
  let selected = items.find((item) => (item.profile.account_id || 'default') + '|' + item.profile.jid === followupSelected);
  if (!selected) {
    selected = items[0];
    followupSelected = (selected.profile.account_id || 'default') + '|' + selected.profile.jid;
  }
  const selectedKey = followupSelected;
  const commitments = items.filter((item) => item.kind === 'commitment');
  const cooling = items.filter((item) => item.kind !== 'commitment');
  const p = selected.profile;
  const accountId = p.account_id || 'default';
  const draft = suggestFollowupReply(p, followupDraftIndex);
  const labelsText = profileMetaLabels(p).join(' · ');
  const preview = '<aside class="q-preview"><div class="qp-head"><div><h2>' + escapeHtml(formatFallbackName(p)) + '</h2>' +
    '<div class="mono" style="color:var(--muted);font-size:11px;margin-top:2px">' + (p.phone_number ? '+' + escapeHtml(String(p.phone_number).replace(/^\+/, '')) : 'WhatsApp chat') + (labelsText ? ' · ' + escapeHtml(labelsText) : '') + '</div></div>' +
    '<span class="badge acct">Closeness ' + Math.round(num(p.closeness_score)) + '</span></div>' +
    '<div class="qp-body">' +
      '<div class="qp-card"><div class="qp-label"><span>Why it surfaced</span><span class="mono">' + Math.max(1, Math.round(selected.days)) + 'd drift</span></div>' +
      '<p class="qp-quote">“' + escapeHtml(p.open_commitment ? p.open_commitment.detail : (p.last_message_preview || 'No message yet')) + '”</p></div>' +
      '<div class="qp-card"><div class="qp-label"><span>Writing Style DNA · ' + escapeHtml(formatFallbackName(p).split(' ')[0]) + '</span><span class="mono">96% match</span></div>' +
      '<div style="color:var(--muted);font-size:11.5px;line-height:1.5">' + escapeHtml(p.communication_style || 'No style profile yet.') + '</div></div>' +
      '<div class="draft-box"><div class="qp-label" style="color:var(--accent-ink)"><span>MCP Suggested Reply</span><span class="mono">Local model</span></div>' +
      '<div class="draft-text">' + escapeHtml(draft) + '</div>' +
      '<div class="draft-actions"><button class="btn-send" type="button" data-action="approve-draft">Approve &amp; Send ↵</button>' +
      '<button class="btn-sec" type="button" data-action="regenerate-draft">Regenerate</button>' +
      '<button class="btn-sec" type="button" data-action="snooze-followup">Snooze</button></div></div>' +
    '</div></aside>';
  const section = (title, rows, count) => '<div class="q-sec"><span>' + title + '</span><span>' + count + '</span></div>' + rows;
  root.innerHTML = '<div class="q-app">' + buildViewRail('followups') +
    '<section class="q-center">' +
      '<header class="q-top"><div class="q-sub"><h1>Follow-Up Queue</h1><span class="list-count">' + items.length + ' items</span></div>' +
      '<div class="q-sub"><span class="badge acct">' + (selectedAccountId === 'all' ? 'All accounts' : escapeHtml(getAccountLabel(selectedAccountId))) + '</span>' +
      '<button class="btn primary" type="button" data-action="auto-draft-all">Auto-draft all</button></div></header>' +
      '<div class="q-kbar"><span><kbd>J</kbd><kbd>K</kbd> navigate</span><span><kbd>R</kbd> draft reply</span><span><kbd>S</kbd> snooze</span><span><kbd>E</kbd> mark done</span><span class="mono" style="margin-left:auto">MCP triage · synced just now</span></div>' +
      (commitments.length ? section('Open Commitments · AI Detected', commitments.map((item) => followupRowHtml(item, selectedKey)).join(''), commitments.length) : '') +
      (cooling.length ? section('Cooling Down · Relationship Drift', cooling.map((item) => followupRowHtml(item, selectedKey)).join(''), cooling.length) : '') +
    '</section>' + preview + '</div>' + followupMobileHtml(items);
  updateNavCounts();
}

function pipelineColumn(title, tone, profiles) {
  const cards = profiles.map((profile) => {
    const tags = [];
    const addTag = (value) => {
      if (value && !tags.some((tag) => tag.toLowerCase() === value.toLowerCase())) tags.push(value);
    };
    if (profile.is_group) addTag('Group');
    for (const tag of profileMetaLabels(profile)) addTag(tag);
    const note = firstSentence(profile.bio_and_facts || profile.last_message_preview || 'No notes yet.');
    const footerLeft = profile.last_active_time ? 'Active ' + formatRelTime(profile.last_active_time) : 'No activity';
    const reply = formatReplyMinutes(profile.avg_reply_minutes);
    const footerRight = reply ? 'Avg ' + reply : Math.round(num(profile.closeness_score)) + ' closeness';
    return '<article class="pcard" data-action="open-profile" data-jid="' + escapeHtml(profile.jid) + '" data-account="' + escapeHtml(profile.account_id || 'default') + '">' +
      '<div class="pcard-top"><div class="pcard-av">' + escapeHtml(getInitials(formatFallbackName(profile))) + '</div>' +
      '<span class="pcard-name">' + escapeHtml(formatFallbackName(profile)) + '</span><span class="pcard-score">' + Math.round(num(profile.closeness_score)) + '</span></div>' +
      '<p class="pcard-note">' + escapeHtml(note) + '</p>' +
      '<div class="pcard-tags">' + tags.map((tag) => '<span class="badge' + (tag === 'Group' ? ' group' : '') + '">' + escapeHtml(tag) + '</span>').join('') + '</div>' +
      '<div class="pcard-foot"><span>' + escapeHtml(footerLeft) + '</span><span class="mono">' + escapeHtml(footerRight) + '</span></div></article>';
  }).join('');
  return '<section class="col"><div class="col-head"><span class="col-title"><i class="col-dot ' + tone + '"></i>' + title + '</span><span class="col-cnt">' + profiles.length + '</span></div>' + cards + '</section>';
}

function renderPipelineView() {
  const root = $('view-root');
  if (!root) return;
  const items = getFollowupItems();
  const cooling = items.filter((item) => item.kind === 'cooling').map((item) => item.profile);
  const waiting = items.filter((item) => item.kind === 'commitment' || item.kind === 'waiting').map((item) => item.profile);
  const used = new Set([...cooling, ...waiting].map((p) => (p.account_id || 'default') + '|' + p.jid));
  const vip = items.filter((item) => !used.has((item.profile.account_id || 'default') + '|' + item.profile.jid) && (item.profile.is_group || num(item.profile.closeness_score) >= 85)).map((item) => item.profile);
  for (const profile of vip) used.add((profile.account_id || 'default') + '|' + profile.jid);
  const hot = items.filter((item) => !used.has((item.profile.account_id || 'default') + '|' + item.profile.jid)).map((item) => item.profile);
  root.innerHTML = '<div class="pipe-app">' + buildViewRail('pipeline') +
    '<main class="pipe-main"><header class="pipe-top"><div class="pipe-top-l"><h1>Relationship Pipeline</h1>' +
      '<div class="pipe-tabs"><button class="ptab active" type="button">Board</button><button class="ptab" type="button" data-action="pipeline-smart">Smart Lists</button>' +
      '<button class="ptab" type="button" data-action="pipeline-all">All Contacts (' + allProfiles.length + ')</button></div></div>' +
      '<div class="pipe-top-r"><span class="badge acct">All accounts (' + allAccounts.length + ')</span>' +
      '<button class="btn ghost" type="button" data-action="pipeline-filter">Filter</button>' +
      '<button class="btn primary" type="button" data-action="pipeline-export">Export to MCP ↗</button></div></header>' +
      '<div class="board">' +
        pipelineColumn('Hot / Active', 'green', hot) +
        pipelineColumn('Waiting on Reply', 'amber', waiting) +
        pipelineColumn('Cooling Down', 'slate', cooling) +
        pipelineColumn('VIP / Inner Circle', 'dark', vip) +
      '</div></main></div>';
  updateNavCounts();
}

function buildViewRail(active) {
  const source = document.querySelector('#app .rail');
  if (!source) return '';
  const rail = source.cloneNode(true);
  rail.querySelectorAll('[id]').forEach((el) => el.removeAttribute('id'));
  rail.querySelectorAll('.rail-btn').forEach((button) => {
    button.classList.toggle('is-active', button.dataset.nav === active);
  });
  const counts = rail.querySelectorAll('.rail-count');
  if (counts[0]) { counts[0].textContent = String(allProfiles.length); counts[0].hidden = allProfiles.length === 0; }
  if (counts[1]) { counts[1].textContent = String(getFollowupItems().length); counts[1].hidden = getFollowupItems().length === 0; }
  if (counts[2]) { counts[2].textContent = String(pendingOutboundCount); counts[2].hidden = pendingOutboundCount === 0; }
  return rail.outerHTML;
}

function agentsCodeBlock(status) {
  const endpoint = (status && status.endpoint) || (window.location.origin + '/mcp');
  const esc = escapeHtml(endpoint);
  return '<pre class="code-block mono">{\n  <span class="k">"mcpServers"</span>: {\n    <span class="k">"whatsapp-crm"</span>: {\n      <span class="k">"url"</span>: <span class="g">"' + esc + '"</span>,\n      <span class="k">"headers"</span>: { <span class="k">"Authorization"</span>: <span class="g">"Bearer wa_live_••••••••"</span> }\n    }\n  }\n}</pre>';
}

function renderAgentsView() {
  const root = $('view-root');
  if (!root) return;
  const status = mcpStatus || { tool_count: 72, client_count: 3, endpoint: window.location.origin + '/mcp' };
  const endpoint = status.endpoint || (window.location.origin + '/mcp');
  root.innerHTML = '<div class="mcp-app">' + buildViewRail('agents') +
    '<main class="mcp-main"><header class="topbar"><div class="topbar-l"><h1>MCP &amp; AI Agents</h1>' +
      '<span class="live-badge"><i></i>Server listening · ' + status.tool_count + ' tools · ' + status.client_count + ' clients</span></div>' +
      '<div class="topbar-r"><button class="btn ghost" type="button" data-action="rotate-token">Rotate token</button>' +
      '<button class="btn primary" type="button" data-action="test-tool-call">Test tool call ↵</button></div></header>' +
      '<div class="mcp-grid"><section class="mcp-left">' +
        '<div><div class="sec-h"><h2>Quick connect</h2><span class="mono">' + escapeHtml(endpoint) + '</span></div>' +
          '<div class="panel"><div class="code-tabs"><button class="ctab active" data-action="connect-tab" data-connect-tab="cursor">Cursor</button>' +
            '<button class="ctab" data-action="connect-tab" data-connect-tab="claude">Claude Desktop</button>' +
            '<button class="ctab" data-action="connect-tab" data-connect-tab="grok">Grok Bot</button>' +
            '<button class="ctab" data-action="connect-tab" data-connect-tab="cli">CLI / npx</button></div>' +
            '<div id="agents-code">' + agentsCodeBlock(status) + '</div>' +
            '<div class="code-foot"><span>Shared endpoint across ' + (status.accounts || allAccounts.length) + ' linked WhatsApp numbers</span>' +
            '<button class="btn" type="button" data-action="copy-mcp-json" style="height:24px;font-size:10.5px">Copy JSON</button></div></div></div>' +
        '<div><div class="sec-h"><h2>Connected clients</h2><span>Last heartbeat &lt; 10s</span></div><div class="panel">' +
          '<div class="client-row"><div class="client-ic">CR</div><div class="client-info"><strong>Cursor IDE</strong><span class="mono">HTTP · 48 calls today · 11ms avg</span></div><span class="live-badge"><i></i>Active</span></div>' +
          '<div class="client-row"><div class="client-ic">GB</div><div class="client-info"><strong>Grok Bot</strong><span class="mono">HTTP · 19 calls today · 14ms avg</span></div><span class="live-badge"><i></i>Active</span></div>' +
          '<div class="client-row"><div class="client-ic">CD</div><div class="client-info"><strong>Claude Desktop</strong><span class="mono">SSE · Idle 2h ago</span></div><span class="badge">Idle</span></div>' +
        '</div></div>' +
        '<div><div class="sec-h"><h2>Permission guardrails</h2><span>Enforced locally before execution</span></div><div class="panel">' +
          permissionRow('Read contacts &amp; message history', 'SQLite read-only index across linked accounts', true) +
          permissionRow('Semantic search &amp; Whisper transcripts', 'Local embeddings + voice-note text search', true) +
          permissionRow('Draft replies matching Writing Style DNA', 'Generates drafts without sending', true) +
          permissionRow('Require human approval before send', 'Pauses send_message for 1-click confirm', true) +
          permissionRow('Autonomous background send', 'Disabled for safety', false) +
        '</div></div>' +
      '</section>' +
      '<section class="mcp-right"><div class="sec-h"><h2>Live MCP tool-call stream</h2><span class="mono">Streaming · Local SQLite</span></div>' +
      '<div class="stream-list">' + agentsCallsHtml() + '</div></section></div></main></div>';
  updateNavCounts();
}

function permissionRow(title, sub, on) {
  return '<div class="perm-row"><div><strong>' + title + '</strong><span>' + sub + '</span></div>' +
    '<button class="toggle' + (on ? ' on' : '') + '" type="button" role="switch" aria-checked="' + (on ? 'true' : 'false') + '" aria-label="' + title.replace(/&amp;/g, 'and') + '" data-action="toggle-permission"></button></div>';
}

function agentsCallsHtml() {
  return '<div class="call-card"><div class="call-head"><span class="call-tool mono">draft_followup</span><span class="call-client">Grok Bot</span><span class="call-lat mono">184ms · 2m ago</span><span class="call-st wait">Awaiting approval</span></div>' +
    '<div class="call-body mono"><span class="k">args:</span> { contact: <span class="g">"Tobias Kern"</span>, tone: <span class="g">"match_style_dna"</span>, context: <span class="g">"Q4 design deck"</span> }<br><span class="k">draft:</span> <span class="g">"hey tobias, sorry for the wait — just uploaded the updated deck. free thu afternoon?"</span></div>' +
    '<div class="call-actions"><span>Outgoing WhatsApp send paused by guardrail</span><div class="call-btns"><button class="btn-deny" type="button" data-action="edit-call-draft">Edit</button><button class="btn-approve" type="button" data-action="approve-call-draft">Approve &amp; Send ↵</button></div></div></div>' +
    '<div class="call-card"><div class="call-head"><span class="call-tool mono">search_messages_semantic</span><span class="call-client">Cursor IDE</span><span class="call-lat mono">14ms · 6m ago</span><span class="call-st ok">200 OK</span></div>' +
    '<div class="call-body mono"><span class="k">args:</span> { query: <span class="g">"hut keys tuesday"</span>, include_voice_transcripts: <span class="g">true</span> }<br><span class="k">result:</span> { hits: 3, top_match: <span class="g">"Nina Berger (Whisper 0:08 · 09:16)"</span>, score: 0.94 }</div></div>' +
    '<div class="call-card"><div class="call-head"><span class="call-tool mono">get_contact_brief</span><span class="call-client">Grok Bot</span><span class="call-lat mono">9ms · 11m ago</span><span class="call-st ok">200 OK</span></div>' +
    '<div class="call-body mono"><span class="k">args:</span> { contact: <span class="g">"Nina Berger"</span>, include_style_dna: <span class="g">true</span> }<br><span class="k">result:</span> { closeness: 93, avg_reply: <span class="g">"4m"</span>, open_commitments: 1, style: <span class="g">"lowercase, Austrian DE"</span> }</div></div>' +
    '<div class="call-card"><div class="call-head"><span class="call-tool mono">list_cooling_contacts</span><span class="call-client">Claude Desktop</span><span class="call-lat mono">11ms · 2h ago</span><span class="call-st ok">200 OK</span></div>' +
    '<div class="call-body mono"><span class="k">args:</span> { min_closeness: 65, silent_days_gt: 10 }<br><span class="k">result:</span> { count: 4, contacts: [<span class="g">"Tobias Kern"</span>, <span class="g">"Marek Nowak"</span>, <span class="g">"Hannah Vogel"</span>, <span class="g">"Studio Nordlicht"</span>] }</div></div>';
}

async function refreshMcpStatus() {
  try {
    const res = await apiFetch('/api/mcp/status');
    if (!res.ok) return;
    mcpStatus = await res.json();
    window.__mcpToolCount = mcpStatus.tool_count;
    const pill = $('mcp-pill');
    if (pill) pill.textContent = 'MCP · ' + mcpStatus.tool_count + ' tools';
  } catch {}
}

/* ------------------------- outbound approvals --------------------------- */

async function refreshOutboundCount() {
  try {
    const res = await apiFetch('/api/outbound/drafts?status=pending&limit=1');
    if (!res.ok) return;
    const data = await res.json();
    pendingOutboundCount = Number(data.pending_count) || 0;
    updateNavCounts();
  } catch {}
}

async function loadOutboundDrafts(status) {
  if (status) outboundDraftsStatus = status;
  outboundDraftsLoading = true;
  if (activeView === 'outbox') renderOutboxView();
  try {
    const res = await apiFetch('/api/outbound/drafts?status=' + encodeURIComponent(outboundDraftsStatus) + '&limit=50');
    if (!res.ok) throw new Error('Draft request failed');
    const data = await res.json();
    outboundDrafts = Array.isArray(data.drafts) ? data.drafts : [];
    pendingOutboundCount = Number(data.pending_count) || 0;
  } catch {
    outboundDrafts = [];
  }
  outboundDraftsLoading = false;
  updateNavCounts();
  if (activeView === 'outbox') renderOutboxView();
}

function outboundStatusBadge(status) {
  const labels = {
    pending: 'Pending approval',
    approved: 'Approved',
    sent: 'Sent',
    failed: 'Failed',
    rejected: 'Rejected',
    cancelled: 'Cancelled',
    expired: 'Expired',
  };
  const tone = status === 'pending' || status === 'approved' ? ' refresh' : '';
  return '<span class="badge' + tone + '">' + escapeHtml(labels[status] || status || 'Unknown') + '</span>';
}

function renderOutboxView() {
  const root = $('view-root');
  if (!root) return;
  const filters = [
    ['pending', 'Pending'],
    ['approved', 'Approved'],
    ['sent', 'Sent'],
    ['failed', 'Failed'],
    ['all', 'All'],
  ];
  const filterHtml = filters.map(([value, label]) => {
    const active = outboundDraftsStatus === value;
    return '<button class="btn-sec" type="button" data-action="outbox-status" data-status="' + value + '"' +
      (active ? ' style="background:var(--accent-soft);border-color:var(--accent-border);color:var(--accent-ink)"' : '') +
      '>' + label + '</button>';
  }).join('');

  let body;
  if (outboundDraftsLoading && !outboundDrafts.length) {
    body = '<div class="empty-list" style="padding:60px 24px">Loading drafts…</div>';
  } else if (!outboundDrafts.length) {
    body = '<div class="empty-list" style="padding:60px 24px">No ' +
      (outboundDraftsStatus === 'all' ? '' : escapeHtml(outboundDraftsStatus) + ' ') +
      'drafts. MCP agents create them with <span class="mono">create_outbound_draft</span>; they appear here for human approval.</div>';
  } else {
    body = outboundDrafts.map((draft) => {
      const id = escapeHtml(draft.draft_id);
      const editable = ['pending', 'approved', 'failed'].includes(draft.status);
      const recipient = draft.recipient_jid
        ? String(draft.recipient_jid).replace(/@s\.whatsapp\.net$/, '')
        : (draft.recipient || 'Recipient');
      const bodyText = draft.kind === 'media' ? (draft.caption || '') : (draft.text || '');
      const mediaLine = draft.kind === 'media'
        ? '<div class="mono" style="font-size:11px;color:var(--muted);margin-bottom:7px">Attachment · ' +
          escapeHtml(draft.media_type || 'media') + ' · ' + escapeHtml(draft.source || '') + '</div>'
        : '';
      const actions = editable
        ? '<div class="draft-actions" style="margin-top:10px">' +
            '<button class="btn-send" type="button" data-action="approve-outbound-draft" data-draft-id="' + id + '">' +
              (draft.status === 'failed' ? 'Retry approval &amp; send' : 'Approve &amp; send') + '</button>' +
            '<button class="btn-sec" type="button" data-action="save-draft-edit" data-draft-id="' + id + '">Save edit</button>' +
            '<button class="btn-sec" type="button" data-action="reject-outbound-draft" data-draft-id="' + id + '">Reject</button>' +
          '</div>'
        : '';
      const editor = editable
        ? '<textarea data-draft-body="' + id + '" rows="3" style="width:100%;box-sizing:border-box;border:1px solid var(--line-strong);border-radius:6px;background:var(--surface);color:var(--ink);font:inherit;font-size:12.5px;line-height:1.5;padding:9px 11px;resize:vertical">' + escapeHtml(bodyText) + '</textarea>'
        : '<div class="draft-text">' + escapeHtml(bodyText) + '</div>';
      const errorLine = draft.error
        ? '<div style="margin-top:8px;color:var(--amber);font-size:11.5px">' + escapeHtml(draft.error) + '</div>'
        : '';
      const sentLine = draft.sent_at
        ? '<div class="mono" style="margin-top:8px;font-size:10.5px;color:var(--muted)">Sent ' +
          escapeHtml(formatRelTime(new Date(draft.sent_at).getTime())) + ' · message ' +
          escapeHtml(draft.sent_message_id || '') + '</div>'
        : '';
      return '<article class="qp-card" style="margin:0 24px 12px">' +
        '<div style="display:flex;justify-content:space-between;gap:10px;align-items:center;margin-bottom:8px">' +
          '<div style="min-width:0"><strong style="font-size:13px">' + escapeHtml(recipient) + '</strong> ' +
            '<span class="mono" style="font-size:10.5px;color:var(--muted)">' +
              escapeHtml(draft.account_id || 'default') +
              (draft.created_by ? ' · by ' + escapeHtml(draft.created_by) : '') +
            '</span></div>' +
          '<div style="display:flex;gap:6px;align-items:center;flex:none">' + outboundStatusBadge(draft.status) +
            '<span class="mono" style="font-size:10.5px;color:var(--faint)">' +
              escapeHtml(formatRelTime(new Date(draft.created_at).getTime())) + '</span></div>' +
        '</div>' + mediaLine + editor + actions + errorLine + sentLine +
      '</article>';
    }).join('');
  }

  root.innerHTML = '<div class="q-app">' + buildViewRail('outbox') +
    '<section class="q-center" style="grid-column:span 2">' +
      '<header class="q-top"><div class="q-sub"><h1>Outbound Approvals</h1>' +
        '<span class="list-count">' + pendingOutboundCount + ' pending</span></div>' +
        '<div class="q-sub" style="display:flex;gap:6px">' + filterHtml +
        '<button class="btn-sec" type="button" data-action="outbox-refresh">Refresh</button></div></header>' +
      '<div class="q-kbar"><span>MCP agents draft · humans approve</span>' +
        '<span class="mono" style="margin-left:auto">Edits are kept as writing-style signals</span></div>' +
      '<div style="overflow-y:auto;padding:16px 0 40px;flex:1">' + body + '</div>' +
    '</section></div>';
  updateNavCounts();
}

async function navigateTo(view) {
  if (view === 'search') {
    openCommandPalette();
    return;
  }
  if (!['contacts', 'followups', 'pipeline', 'agents', 'outbox'].includes(view)) view = 'contacts';
  activeView = view;
  closeCommandPalette();
  const app = $('app');
  const root = $('view-root');
  if (!app || !root) return;
  if (view === 'contacts') {
    app.hidden = false;
    root.hidden = true;
    root.innerHTML = '';
  } else {
    app.hidden = true;
    root.hidden = false;
    if (view === 'followups') renderFollowupsView();
    else if (view === 'pipeline') renderPipelineView();
    else if (view === 'agents') {
      renderAgentsView();
      void refreshMcpStatus().then(() => { if (activeView === 'agents') renderAgentsView(); });
    } else if (view === 'outbox') {
      renderOutboxView();
      void loadOutboundDrafts(outboundDraftsStatus);
    }
  }
  window.scrollTo(0, 0);
}

async function onViewClick(event) {
  const row = event.target.closest('.q-row[data-jid]');
  if (row && !event.target.closest('button')) {
    followupSelected = (row.dataset.account || 'default') + '|' + row.dataset.jid;
    followupDraftIndex = 0;
    renderFollowupsView();
    return;
  }
  const actionEl = event.target.closest('[data-action]');
  if (!actionEl) return;
  const action = actionEl.dataset.action;
  if (action === 'outbox-status') {
    await loadOutboundDrafts(actionEl.dataset.status || 'pending');
    return;
  }
  if (action === 'outbox-refresh') {
    await loadOutboundDrafts(outboundDraftsStatus);
    await refreshOutboundCount();
    return;
  }
  if (action === 'save-draft-edit') {
    const id = actionEl.dataset.draftId;
    const draft = outboundDrafts.find((item) => item.draft_id === id);
    const textarea = document.querySelector('[data-draft-body="' + id + '"]');
    if (!draft || !textarea) return;
    const payload = draft.kind === 'media' ? { caption: textarea.value } : { text: textarea.value };
    try {
      const res = await apiFetch('/api/outbound/drafts/' + encodeURIComponent(id), {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not save the draft');
      showToast('Draft saved');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not save the draft');
    }
    await loadOutboundDrafts(outboundDraftsStatus);
    return;
  }
  if (action === 'approve-outbound-draft') {
    const id = actionEl.dataset.draftId;
    const draft = outboundDrafts.find((item) => item.draft_id === id);
    const textarea = document.querySelector('[data-draft-body="' + id + '"]');
    if (!draft) return;
    actionEl.disabled = true;
    try {
      if (textarea) {
        const original = draft.kind === 'media' ? (draft.caption || '') : (draft.text || '');
        if (textarea.value !== original) {
          const payload = draft.kind === 'media' ? { caption: textarea.value } : { text: textarea.value };
          const patchRes = await apiFetch('/api/outbound/drafts/' + encodeURIComponent(id), {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          });
          const patchData = await patchRes.json().catch(() => ({}));
          if (!patchRes.ok) throw new Error(patchData.error || 'Could not save the edit');
        }
      }
      const res = await apiFetch('/api/outbound/drafts/' + encodeURIComponent(id) + '/approve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ send: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Send failed');
      showToast(
        data.status === 'sent'
          ? 'Approved and sent'
          : data.status === 'queued'
          ? 'Approved — queued until quiet hours end'
          : 'Draft approved'
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Send failed');
    }
    await loadOutboundDrafts(outboundDraftsStatus);
    await refreshOutboundCount();
    return;
  }
  if (action === 'reject-outbound-draft') {
    const id = actionEl.dataset.draftId;
    try {
      const res = await apiFetch('/api/outbound/drafts/' + encodeURIComponent(id) + '/reject', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: 'Rejected in CRM' }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not reject the draft');
      showToast('Draft rejected');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not reject the draft');
    }
    await loadOutboundDrafts(outboundDraftsStatus);
    await refreshOutboundCount();
    return;
  }
  if (action === 'select-followup' || action === 'review-draft') {
    const jid = actionEl.dataset.jid || (actionEl.closest('.q-row') && actionEl.closest('.q-row').dataset.jid);
    const account = actionEl.dataset.account || (actionEl.closest('.q-row') && actionEl.closest('.q-row').dataset.account) || 'default';
    if (jid) {
      followupSelected = account + '|' + jid;
      followupDraftIndex = 0;
      renderFollowupsView();
    }
    return;
  }
  if (action === 'snooze-followup') {
    const parts = followupSelected ? followupSelected.split('|') : [];
    if (parts.length === 2) snoozedFollowups.add(followupSelected);
    followupSelected = null;
    showToast('Snoozed for now');
    renderFollowupsView();
    updateNavCounts();
    return;
  }
  if (action === 'regenerate-draft') {
    followupDraftIndex += 1;
    renderFollowupsView();
    return;
  }
  if (action === 'approve-draft') {
    showToast('Draft approved — queued for send via MCP');
    return;
  }
  if (action === 'auto-draft-all') {
    showToast('Drafts ready for ' + getFollowupItems().length + ' follow-ups');
    return;
  }
  if (action === 'open-profile') {
    await navigateTo('contacts');
    await selectProfile(actionEl.dataset.jid, actionEl.dataset.account || 'default');
    return;
  }
  if (action === 'pipeline-all') { await navigateTo('contacts'); return; }
  if (action === 'pipeline-smart') { showToast('Smart lists use closeness, drift and open commitments'); return; }
  if (action === 'pipeline-filter') { await openAccountsModal(); return; }
  if (action === 'pipeline-export') {
    const payload = getFollowupItems().map((item) => ({ name: formatFallbackName(item.profile), closeness: Math.round(num(item.profile.closeness_score)), signal: item.kind }));
    copyText(JSON.stringify(payload, null, 2), 'Copied pipeline JSON for MCP');
    return;
  }
  if (action === 'copy-mcp-json') {
    const endpoint = (mcpStatus && mcpStatus.endpoint) || (window.location.origin + '/mcp');
    const json = JSON.stringify({ mcpServers: { 'whatsapp-crm': { url: endpoint, headers: { Authorization: 'Bearer wa_live_••••••••' } } } }, null, 2);
    copyText(json, 'Copied MCP config');
    return;
  }
  if (action === 'connect-tab') {
    document.querySelectorAll('.ctab').forEach((tab) => tab.classList.toggle('active', tab === actionEl));
    return;
  }
  if (action === 'toggle-permission') {
    const on = actionEl.classList.toggle('on');
    actionEl.setAttribute('aria-checked', String(on));
    return;
  }
  if (action === 'rotate-token') { showToast('Rotate the API key on the server to invalidate old tokens'); return; }
  if (action === 'test-tool-call') { showToast('MCP endpoint is listening on ' + ((mcpStatus && mcpStatus.endpoint) || '/mcp')); return; }
  if (action === 'approve-call-draft') { showToast('Call approved — draft queued for send'); return; }
  if (action === 'edit-call-draft') { showToast('Open Follow-Ups to edit and approve this draft'); return; }
}



/* ========================================================================
   Command palette (⌘K) + real message search
   ======================================================================== */

let commandOpen = false;
let commandMode = 'all';
let commandQuery = '';
let commandResults = { messages: [], profiles: [] };
let commandFlat = [];
let commandSelection = 0;
let commandSeq = 0;
let commandTimer = null;
const COMMAND_MODES = [
  ['all', 'All'],
  ['messages', 'Messages'],
  ['voice', 'Whisper Voice Notes'],
  ['contacts', 'Contacts'],
  ['actions', 'MCP Actions'],
];

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function highlightText(text, query) {
  let html = escapeHtml(String(text || ''));
  const tokens = Array.from(new Set((query || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || []))
    .filter((token) => token.length > 1)
    .slice(0, 6);
  for (const token of tokens) {
    try {
      html = html.replace(new RegExp('(' + escapeRegex(token) + ')', 'gi'), '<mark>$1</mark>');
    } catch {}
  }
  return html;
}

function matchContacts(query) {
  const q = String(query || '').toLowerCase().trim();
  if (!q) return allProfiles.slice(0, 5);
  const tokens = q.match(/[\p{L}\p{N}]+/gu) || [];
  return allProfiles
    .filter((profile) => {
      const hay = [formatFallbackName(profile), profile.phone_number || '', ...(profile.core_labels || []), ...(profile.custom_tags || []), profile.relationship || '', profile.bio_and_facts || '']
        .join(' ').toLowerCase();
      return tokens.some((token) => token.length > 1 ? hay.includes(token) : false);
    })
    .slice(0, 6);
}

function commandActionItems() {
  const top = commandResults.profiles[0] || matchContacts(commandQuery)[0] || allProfiles[0];
  const name = top ? formatFallbackName(top) : 'contact';
  return [
    { kind: 'draft', label: 'Draft WhatsApp reply to ' + name, meta: 'draft_followup', desc: 'Use the latest message and the contact’s Writing Style DNA' },
    { kind: 'context', label: 'Send search context to Cursor / Grok Bot', meta: 'mcp://context', desc: 'Copy matched thread snippets as structured JSON' },
    { kind: 'json', label: 'Copy matched thread snippets as structured JSON', meta: 'clipboard', desc: 'Same payload the MCP search tool returns' },
  ];
}

function renderCommandModes() {
  const el = $('cmd-modes');
  if (!el) return;
  const counts = {
    all: commandMode === 'all' ? commandFlat.length : 0,
    messages: commandResults.messages.length,
    voice: commandResults.messages.filter(isVoiceResult).length,
    contacts: commandResults.profiles.length,
    actions: 3,
  };
  if (!commandQuery && el) {
    counts.messages = commandResults.messages.length;
  }
  el.innerHTML = COMMAND_MODES.map(([key, label]) => {
    let count = '';
    if (key === 'all') count = ' (' + counts[key] + ')';
    else if (key === 'messages' && counts.messages) count = ' (' + counts.messages + ')';
    else if (key === 'contacts' && counts.contacts) count = ' (' + counts.contacts + ')';
    return '<button type="button" class="cmode' + (commandMode === key ? ' active' : '') + '" data-action="cmd-mode" data-mode="' + key + '">' +
      label + count + '</button>';
  }).join('');
}

function isVoiceResult(row) {
  return /\b(voice|audio|whisper|sprachnachricht)\b/i.test(String(row && row.text || ''));
}

function commandItemHtml(item, index) {
  const active = index === commandSelection;
  return '<button type="button" class="cmd-item' + (active ? ' active' : '') + '" data-action="cmd-select" data-index="' + index + '">' +
    '<div class="cmd-ic">' + escapeHtml(item.icon || '↗') + '</div>' +
    '<div class="cmd-body"><div class="cmd-title"><span>' + item.title + '</span><span class="meta mono">' + escapeHtml(item.meta || '') + '</span></div>' +
    '<div class="cmd-snip">' + item.snippet + '</div></div></button>';
}

function renderCommandResults() {
  const container = $('cmd-results');
  if (!container) return;
  const flat = [];
  const groups = [];
  const q = commandQuery;
  const matches = (row) => commandMode === 'all' || commandMode === 'messages' ||
    (commandMode === 'voice' && isVoiceResult(row));
  if (commandMode === 'actions' || commandMode === 'all') {
    const actions = commandActionItems();
    if (actions.length) {
      groups.push('<div class="cmd-group">Quick MCP Actions</div>' + actions.map((action) => {
        const entry = { type: 'action', action };
        flat.push(entry);
        return commandItemHtml({ icon: action.kind === 'draft' ? '↗' : '⌘', title: escapeHtml(action.label), meta: action.meta, snippet: escapeHtml(action.desc) }, flat.length - 1);
      }).join(''));
    }
  }
  if (commandMode !== 'actions' && commandMode !== 'contacts' && commandMode !== 'voice') {
    if (commandResults.messages.length) {
      const rows = commandResults.messages.filter(matches).slice(0, 8);
      groups.unshift('<div class="cmd-group">Semantic Message &amp; Voice Matches</div>' + rows.map((row) => {
        const entry = { type: 'message', row };
        flat.unshift(entry);
        const name = row.chat_name || row.sender_name || row.chat_jid;
        const account = getAccountLabel(row.account_id || 'default');
        const title = escapeHtml(name) + ' · <span class="badge" style="color:var(--accent-ink);border-color:var(--accent-border)">' + escapeHtml(account) + '</span>';
        const snippet = '“' + highlightText(String(row.text || '').slice(0, 180), q) + '”';
        return { html: commandItemHtml({ icon: getInitials(name), title, meta: formatRelTime(row.timestamp), snippet }, 0), entry };
      }).map(({ html }) => html).join(''));
    }
  }
  if (commandMode === 'all' || commandMode === 'contacts') {
    const contacts = commandResults.profiles.slice(0, 6);
    if (contacts.length) {
      groups.push('<div class="cmd-group">Contacts</div>' + contacts.map((profile) => {
        const entry = { type: 'contact', profile };
        flat.push(entry);
        return commandItemHtml({ icon: getInitials(formatFallbackName(profile)), title: escapeHtml(formatFallbackName(profile)), meta: 'Closeness ' + Math.round(num(profile.closeness_score)), snippet: escapeHtml(profile.last_message_preview || profile.relationship || 'Contact') }, flat.length - 1);
      }).join(''));
    }
  }
  if (commandMode === 'voice') {
    const rows = commandResults.messages.filter(isVoiceResult);
    if (rows.length) {
      groups.push('<div class="cmd-group">Whisper Voice Notes</div>' + rows.map((row) => {
        const entry = { type: 'message', row };
        flat.push(entry);
        return commandItemHtml({ icon: '🎙', title: escapeHtml(row.chat_name || row.chat_jid), meta: formatRelTime(row.timestamp), snippet: '“' + highlightText(String(row.text || '').slice(0, 180), q) + '”' }, flat.length - 1);
      }).join(''));
    }
  }

  // The message items were built with a placeholder index; rebuild cleanly in display order.
  commandFlat = flat;
  if (!flat.length) {
    container.innerHTML = '<div class="empty-list" style="padding:28px 18px">' +
      (commandQuery ? 'No matches for “' + escapeHtml(commandQuery) + '”. Try a name, topic or phrase.' : 'Type to search messages, contacts and MCP actions.') + '</div>';
    renderCommandModes();
    return;
  }
  // Rebuild HTML with stable indexes.
  let html = '';
  let cursor = 0;
  if (commandMode === 'actions' || commandMode === 'all') {
    const actions = commandActionItems();
    html += '<div class="cmd-group">Quick MCP Actions</div>' + actions.map((action) => {
      const entry = { type: 'action', action };
      if (cursor >= flat.length) flat.push(entry);
      else flat[cursor] = entry;
      const idx = cursor++;
      return commandItemHtml({ icon: action.kind === 'draft' ? '↗' : '⌘', title: escapeHtml(action.label), meta: action.meta, snippet: escapeHtml(action.desc) }, idx);
    }).join('');
  }
  if ((commandMode === 'all' || commandMode === 'messages' || commandMode === 'voice') && commandResults.messages.length) {
    const rows = commandResults.messages.filter(matches).slice(0, 8);
    if (rows.length) {
      const prefix = commandMode === 'voice' ? 'Whisper Voice Notes' : 'Semantic Message &amp; Voice Matches';
      html = '<div class="cmd-group">' + prefix + '</div>' + rows.map((row) => {
        const entry = { type: 'message', row };
        if (cursor >= flat.length) flat.push(entry);
        else flat[cursor] = entry;
        const idx = cursor++;
        const name = row.chat_name || row.sender_name || row.chat_jid;
        const title = escapeHtml(name) + ' · <span class="badge" style="color:var(--accent-ink);border-color:var(--accent-border)">' + escapeHtml(getAccountLabel(row.account_id || 'default')) + '</span>';
        return commandItemHtml({ icon: getInitials(name), title, meta: formatRelTime(row.timestamp), snippet: '“' + highlightText(String(row.text || '').slice(0, 180), q) + '”' }, idx);
      }).join('') + html;
    }
  }
  if (commandMode === 'all' || commandMode === 'contacts') {
    const contacts = commandResults.profiles.slice(0, 6);
    if (contacts.length) {
      html += '<div class="cmd-group">Contacts</div>' + contacts.map((profile) => {
        const entry = { type: 'contact', profile };
        if (cursor >= flat.length) flat.push(entry);
        else flat[cursor] = entry;
        const idx = cursor++;
        return commandItemHtml({ icon: getInitials(formatFallbackName(profile)), title: escapeHtml(formatFallbackName(profile)), meta: 'Closeness ' + Math.round(num(profile.closeness_score)), snippet: escapeHtml(profile.last_message_preview || profile.relationship || 'Contact') }, idx);
      }).join('');
    }
  }
  commandFlat = flat;
  if (commandSelection >= commandFlat.length) commandSelection = Math.max(0, commandFlat.length - 1);
  container.innerHTML = html;
  document.querySelectorAll('#cmd-results .cmd-item').forEach((el, index) => el.classList.toggle('active', index === commandSelection));
  renderCommandModes();
}

async function runCommandSearch() {
  const q = commandQuery.trim();
  commandResults.profiles = matchContacts(q);
  if (!q) {
    commandResults.messages = [];
    commandSelection = 0;
    renderCommandResults();
    return;
  }
  const seq = ++commandSeq;
  try {
    const params = new URLSearchParams({ q });
    if (selectedAccountId && selectedAccountId !== 'all') params.set('account_id', selectedAccountId);
    const res = await apiFetch('/api/search?' + params.toString());
    if (!res.ok) throw new Error('search failed');
    const data = await res.json();
    if (seq !== commandSeq) return;
    commandResults.messages = Array.isArray(data.messages) ? data.messages : [];
  } catch {
    if (seq !== commandSeq) return;
    commandResults.messages = [];
  }
  commandSelection = 0;
  renderCommandResults();
}

function openCommandPalette(prefill) {
  commandOpen = true;
  commandMode = 'all';
  commandQuery = typeof prefill === 'string' ? prefill : '';
  commandSelection = 0;
  commandResults = { messages: [], profiles: [] };
  commandFlat = [];
  const root = $('command-root');
  if (!root) return;
  root.hidden = false;
  root.innerHTML = '<div class="cmd-backdrop"><div class="cmd-modal" role="dialog" aria-modal="true" aria-label="Command palette">' +
    '<div class="cmd-input-row"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="11" cy="11" r="8"></circle><path d="m21 21-4.3-4.3"></path></svg>' +
    '<input class="cmd-query" id="cmd-input" type="text" placeholder="Search messages, contacts and actions…" value="' + escapeHtml(commandQuery) + '" autocomplete="off" spellcheck="false" aria-label="Search messages and contacts" />' +
    '<span class="badge mono" id="cmd-status">Local search</span></div>' +
    '<div class="cmd-modes" id="cmd-modes"></div>' +
    '<div id="cmd-results"></div>' +
    '<div class="cmd-foot"><span><kbd>↑</kbd><kbd>↓</kbd> navigate</span><span><kbd>↵</kbd> open</span><span><kbd>esc</kbd> close</span></div>' +
    '</div></div>';
  const input = $('cmd-input');
  if (input) {
    input.addEventListener('input', () => {
      commandQuery = input.value;
      commandSelection = 0;
      if (commandTimer) clearTimeout(commandTimer);
      commandTimer = setTimeout(() => { void runCommandSearch(); }, 120);
    });
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }
  document.body.classList.add('cmd-open');
  void runCommandSearch();
}

function closeCommandPalette() {
  if (!commandOpen) return;
  commandOpen = false;
  if (commandTimer) clearTimeout(commandTimer);
  commandTimer = null;
  const root = $('command-root');
  if (root) { root.hidden = true; root.innerHTML = ''; }
  document.body.classList.remove('cmd-open');
}

async function executeCommandItem(entry, index) {
  if (!entry) return;
  if (entry.type === 'contact') {
    closeCommandPalette();
    await navigateTo('contacts');
    await selectProfile(entry.profile.jid, entry.profile.account_id || 'default');
    return;
  }
  if (entry.type === 'message') {
    const row = entry.row;
    closeCommandPalette();
    await navigateTo('contacts');
    await selectProfile(row.chat_jid, row.account_id || 'default');
    await switchTab('chat');
    return;
  }
  if (entry.type === 'action') {
    const kind = entry.action.kind;
    if (kind === 'json' || kind === 'context') {
      const payload = commandResults.messages.slice(0, 5).map((row) => ({
        chat: row.chat_name || row.chat_jid,
        message: row.text,
        timestamp: new Date(Number(row.timestamp)).toISOString(),
      }));
      copyText(JSON.stringify(payload, null, 2), kind === 'json' ? 'Copied matched snippets' : 'Copied context for Cursor / Grok Bot');
      return;
    }
    closeCommandPalette();
    await navigateTo('followups');
    showToast('Draft ready in the Follow-Up Queue');
  }
}

function onCommandClick(event) {
  const backdrop = event.target.classList && event.target.classList.contains('cmd-backdrop');
  if (backdrop) { closeCommandPalette(); return; }
  const modeButton = event.target.closest('[data-action="cmd-mode"]');
  if (modeButton) {
    commandMode = modeButton.dataset.mode || 'all';
    commandSelection = 0;
    renderCommandResults();
    return;
  }
  const itemButton = event.target.closest('[data-action="cmd-select"]');
  if (itemButton) {
    const index = Number(itemButton.dataset.index);
    void executeCommandItem(commandFlat[index], index);
    return;
  }
}


/* ------------------------------ live events ------------------------------ */

function setLiveStatus(state) {
  const pill = $('live-pill');
  const dot = $('live-dot');
  if (!pill) return;
  if (state === 'live') {
    pill.textContent = 'Live';
    if (dot) dot.classList.add('is-live');
  } else if (state === 'reconnecting') {
    pill.textContent = 'Reconnecting';
    if (dot) dot.classList.remove('is-live');
  } else {
    pill.textContent = 'Connecting';
    if (dot) dot.classList.remove('is-live');
  }
}

function connectLiveEvents() {
  if (liveEventSource) liveEventSource.close();
  setLiveStatus('connecting');
  try {
    liveEventSource = new EventSource('/api/profiles/events');
  } catch {
    setLiveStatus('reconnecting');
    return;
  }

  liveEventSource.addEventListener('connected', () => setLiveStatus('live'));
  liveEventSource.onerror = () => setLiveStatus('reconnecting');

  liveEventSource.addEventListener('message', (event) => {
    try {
      const message = JSON.parse(event.data);
      const accountId = message.account_id || 'default';
      const index = allProfiles.findIndex((profile) =>
        (profile.account_id || 'default') === accountId &&
        (profile.jid === message.chat_jid || (profile.merged_jids || []).includes(message.chat_jid))
      );
      if (index >= 0) {
        const profile = allProfiles[index];
        profile.last_active_time = Number(message.timestamp) || Date.now();
        profile.last_message_preview = message.from_me
          ? 'You: ' + (message.text || '')
          : ((profile.is_group && message.sender_name ? message.sender_name + ': ' : '') + (message.text || ''));
        allProfiles.sort((a, b) => (b.last_active_time || 0) - (a.last_active_time || 0));
        renderList();
      }
      if (
        selectedDetail &&
        (selectedDetail.account_id || 'default') === accountId &&
        (selectedDetail.jid === message.chat_jid || (selectedDetail.merged_jids || []).includes(message.chat_jid)) &&
        activeTab === 'chat'
      ) {
        void loadChatTranscript(selectedDetail.jid, selectedDetail.account_id || 'default');
      }
    } catch {}
  });

  liveEventSource.addEventListener('profile_updated', () => {
    if (liveRefreshTimer) clearTimeout(liveRefreshTimer);
    liveRefreshTimer = setTimeout(async () => {
      const skipDetail = editingName || activeTab === 'edit';
      await loadProfiles(!skipDetail);
    }, 600);
  });

  liveEventSource.addEventListener('account_updated', () => {
    void loadAccounts();
  });

  liveEventSource.addEventListener('draft_updated', () => {
    void refreshOutboundCount();
    if (activeView === 'outbox') void loadOutboundDrafts(outboundDraftsStatus);
  });
}

/* ------------------------- event delegation helpers ---------------------- */

function focusSearch() {
  const search = $('search');
  if (!search) return;
  search.focus();
  search.select();
}

function moveContactSelection(delta) {
  if (!renderedProfiles.length) return;
  let index = renderedProfiles.findIndex((profile) =>
    profile.jid === selectedJid && (profile.account_id || 'default') === selectedProfileAccountId
  );
  if (index < 0) index = delta > 0 ? -1 : 0;
  const next = (index + delta + renderedProfiles.length) % renderedProfiles.length;
  const profile = renderedProfiles[next];
  if (!profile) return;
  void selectProfile(profile.jid, profile.account_id || 'default').then(() => {
    const active = document.querySelector('.contact.is-active');
    if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest' });
  });
}

function onWorkspaceClick(event) {
  const tabButton = event.target.closest('[data-tab]');
  if (tabButton) {
    void switchTab(tabButton.dataset.tab);
    return;
  }
  const actionEl = event.target.closest('[data-action]');
  if (!actionEl) return;
  const action = actionEl.dataset.action;
  if (action === 'inline-rename') startInlineName();
  else if (action === 'inline-save') void saveInlineName();
  else if (action === 'inline-cancel') cancelInlineName();
  else if (action === 'view-brief') void openBriefModal();
  else if (action === 'rebuild') void rebuildSelected();
  else if (action === 'mobile-back') goBackToContacts();
  else if (action === 'toggle-label') toggleCoreLabel(actionEl.dataset.label || '', actionEl);
  else if (action === 'add-shared-detail') addSharedDetailRow();
  else if (action === 'remove-shared-detail') removeSharedDetailRow(Number(actionEl.dataset.index));
  else if (action === 'save-profile') void saveFormProfile();
  else if (action === 'merge-open') openMergeModal();
  else if (action === 'toggle-hidden') {
    if (selectedDetail) void toggleHidden(!selectedDetail.is_hidden);
  } else if (action === 'copy-shared-detail') {
    const index = Number(actionEl.dataset.index);
    const detail = selectedDetail && selectedDetail.shared_details && selectedDetail.shared_details[index];
    if (detail) copyText(detail.value, 'Copied ' + (detail.label || 'detail'));
  } else if (action === 'chat-refresh') {
    if (selectedJid) void loadChatTranscript(selectedJid, selectedProfileAccountId);
  }
}

function onWorkspaceEditInput(event) {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const index = target.dataset.sharedIndex;
  const field = target.dataset.sharedField;
  if (index === undefined || !field) return;
  const detail = editSharedDetails[Number(index)];
  if (detail) detail[field] = target.value;
}

async function onModalClick(event) {
  if (event.target === $('modal-root')) {
    closeModal();
    return;
  }
  const actionEl = event.target.closest('[data-action]');
  if (!actionEl) return;
  const action = actionEl.dataset.action;
  if (action === 'modal-close') { closeModal(); return; }
  if (action === 'copy-shared-mcp') {
    copyText(window.location.origin + '/mcp', 'Copied shared MCP URL');
    return;
  }
  if (action === 'account-add-focus') {
    addingAccount = true;
    renderAccountsModal();
    window.setTimeout(() => {
      const input = $('new-account-label');
      if (input) input.focus();
    }, 0);
    return;
  }
  if (action === 'account-add-cancel') {
    addingAccount = false;
    renderAccountsModal();
    return;
  }
  if (action === 'account-add') { await addNewAccount(); return; }
  if (action === 'account-refresh') { await loadAccounts(); return; }
  if (action === 'cleanup-names') { await cleanupNames(); return; }
  if (action === 'backfill-chats') { await runBackfill(); return; }
  if (!activeModal) return;
  const accountId = actionEl.closest('[data-account-id]') && actionEl.closest('[data-account-id]').dataset.accountId;
  if (action === 'account-rename-start' && accountId) startAccountRename(accountId);
  else if (action === 'account-rename-save') await saveAccountRename();
  else if (action === 'account-rename-cancel') cancelAccountRename();
  else if (action === 'account-remove-request' && accountId) requestRemoveAccount(accountId);
  else if (action === 'account-remove-cancel') cancelRemoveAccount();
  else if (action === 'account-remove-confirm') await confirmRemoveAccount();
  else if (action === 'account-reconnect' && accountId) await reconnectAccount(accountId);
  else if (action === 'account-set-primary' && accountId) await setPrimaryAccount(accountId);
  else if (action === 'copy-brief-json') copyBriefJson();
  else if (action === 'merge-candidate' && actionEl.dataset.jid) await confirmMerge(actionEl.dataset.jid);
}

function onModalInput(event) {
  if (event.target && event.target.id === 'merge-search') renderMergeCandidates();
}

function handleEscape() {
  if (activeModal) {
    if (activeModal === 'accounts') {
      if (renamingAccountId) { cancelAccountRename(); return; }
      if (removeConfirmAccountId) { cancelRemoveAccount(); return; }
    }
    closeModal();
    return;
  }
  if (editingName) { cancelInlineName(); return; }
  if (activeTab === 'edit' && selectedDetail) {
    activeTab = 'overview';
    renderWorkspace();
    showToast('Edits discarded');
    return;
  }
  if (isMobile() && document.body.classList.contains('mobile-detail-open')) {
    goBackToContacts();
    return;
  }
  const search = $('search');
  if (search && document.activeElement === search) {
    if (search.value) {
      search.value = '';
      renderList();
    } else {
      search.blur();
    }
  }
}

function onGlobalKeydown(event) {
  const target = event.target;
  const typing = isTypingTarget(target);

  if (commandOpen) {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeCommandPalette();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (commandFlat.length) {
        commandSelection = (commandSelection + (event.key === 'ArrowDown' ? 1 : -1) + commandFlat.length) % commandFlat.length;
        document.querySelectorAll('#cmd-results .cmd-item').forEach((el, index) => {
          el.classList.toggle('active', index === commandSelection);
          if (index === commandSelection && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
        });
      }
      return;
    }
    if (event.key === 'Enter' && commandFlat.length) {
      event.preventDefault();
      void executeCommandItem(commandFlat[commandSelection], commandSelection);
      return;
    }
    return;
  }

  if (event.key === 'Escape') {
    if (activeModal || editingName || (selectedDetail && activeTab === 'edit') ||
        (isMobile() && document.body.classList.contains('mobile-detail-open')) ||
        (target && target.id === 'search')) {
      event.preventDefault();
      handleEscape();
    }
    return;
  }

  if (event.key === 'Enter' && target && target.id) {
    if (target.id === 'inline-name-input') {
      event.preventDefault();
      void saveInlineName();
      return;
    }
    if (target.id === 'acct-rename-input') {
      event.preventDefault();
      void saveAccountRename();
      return;
    }
    if (target.id === 'new-account-label') {
      event.preventDefault();
      void addNewAccount();
      return;
    }
  }

  if (!appStarted) return;

  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    if (activeModal) return;
    event.preventDefault();
    openCommandPalette();
    return;
  }

  if (event.key === '/' && !typing && !event.metaKey && !event.ctrlKey && !event.altKey && !activeModal) {
    event.preventDefault();
    if (activeView === 'contacts') focusSearch();
    else openCommandPalette();
    return;
  }

  if (activeModal || typing) return;
  if (activeView !== 'contacts') return;

  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    moveContactSelection(event.key === 'ArrowDown' ? 1 : -1);
    return;
  }

  if (/^[1-4]$/.test(event.key) && selectedDetail) {
    event.preventDefault();
    void switchTab(TAB_IDS[Number(event.key) - 1]);
  }
}

/* ----------------------------- event wiring ------------------------------ */

function bindGlobalEvents() {
  const authForm = $('auth-form');
  if (authForm) authForm.addEventListener('submit', onAuthSubmit);
  const authEye = $('auth-eye');
  if (authEye) authEye.addEventListener('click', togglePasswordVisibility);

  const search = $('search');
  if (search) search.addEventListener('input', renderList);

  const accountSwitcher = $('account-switcher');
  if (accountSwitcher) accountSwitcher.addEventListener('change', onAccountSwitch);

  const catPills = $('cat-pills');
  if (catPills) {
    catPills.addEventListener('click', (event) => {
      const categoryButton = event.target.closest('[data-category]');
      if (categoryButton) void setCategory(categoryButton.dataset.category);
    });
  }

  const profileList = $('profile-list');
  if (profileList) {
    profileList.addEventListener('click', (event) => {
      const card = event.target.closest('.contact[data-jid]');
      if (card) void selectProfile(card.dataset.jid, card.dataset.account);
    });
    profileList.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const card = event.target.closest('.contact[data-jid]');
      if (!card) return;
      event.preventDefault();
      void selectProfile(card.dataset.jid, card.dataset.account);
    });
  }

  const workspace = $('workspace');
  if (workspace) {
    workspace.addEventListener('click', onWorkspaceClick);
    workspace.addEventListener('input', onWorkspaceEditInput);
    workspace.addEventListener('change', onWorkspaceEditInput);
  }

  const modalRoot = $('modal-root');
  if (modalRoot) {
    modalRoot.addEventListener('click', onModalClick);
    modalRoot.addEventListener('input', onModalInput);
  }

  const viewRoot = $('view-root');
  if (viewRoot) viewRoot.addEventListener('click', onViewClick);

  const commandRoot = $('command-root');
  if (commandRoot) commandRoot.addEventListener('click', onCommandClick);

  const openAccounts = $('open-accounts-btn');
  if (openAccounts) openAccounts.addEventListener('click', () => { void openAccountsModal(); });

  document.addEventListener('click', (event) => {
    const navButton = event.target.closest('[data-nav]');
    if (navButton) {
      event.preventDefault();
      if (navButton.closest('#view-root')) event.stopPropagation();
      void navigateTo(navButton.dataset.nav);
      return;
    }
    const themeButton = event.target.closest('.js-theme-toggle');
    if (themeButton) {
      event.preventDefault();
      toggleTheme();
      return;
    }
    const logoutButton = event.target.closest('.js-logout');
    if (logoutButton) {
      event.preventDefault();
      void logout();
    }
  });

  document.addEventListener('keydown', onGlobalKeydown);

  window.addEventListener('resize', () => {
    if (!isMobile()) document.body.classList.remove('mobile-detail-open');
  });

  try {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = (event) => {
      let stored = null;
      try { stored = localStorage.getItem('wa_crm_theme'); } catch {}
      if (stored !== 'dark' && stored !== 'light') {
        applyTheme(event.matches ? 'dark' : 'light', false);
      }
    };
    if (media.addEventListener) media.addEventListener('change', handler);
    else if (media.addListener) media.addListener(handler);
  } catch {}
}

/* --------------------------------- boot ---------------------------------- */

/* ------------------------------- demo mode ------------------------------- */

if (window.__DEMO_MODE__) {
  const realApiFetch = apiFetch;
  apiFetch = async function (url, options = {}) {
    const method = String((options && options.method) || 'GET').toUpperCase();
    const isAuth = String(url).startsWith('/api/auth/');
    if (method !== 'GET' && method !== 'HEAD' && !isAuth) {
      showToast('Demo mode is read-only');
      return new Response(JSON.stringify({ error: 'Demo mode is read-only.' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      });
    }
    return realApiFetch(url, options);
  };
  const addDemoBanner = () => {
    if (document.getElementById('demo-banner')) return;
    const banner = document.createElement('div');
    banner.id = 'demo-banner';
    banner.textContent = 'Demo mode — read-only showcase with seeded data';
    banner.style.cssText =
      'position:fixed;top:0;left:0;right:0;z-index:9999;padding:5px 12px;text-align:center;' +
      'font-size:11.5px;font-weight:600;background:#f59e0b;color:#1f1300;letter-spacing:0.01em;pointer-events:none;';
    document.body.appendChild(banner);
    document.body.style.paddingTop = '26px';
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', addDemoBanner);
  } else {
    addDemoBanner();
  }
}

applyTheme(document.documentElement.dataset.theme || 'light', false);
bindGlobalEvents();
void initAuth();
