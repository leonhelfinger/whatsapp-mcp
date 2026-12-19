const AVATAR_COLORS = ['#2b547e', '#2c7a7b', '#5b4b8a', '#b85c38', '#3c6e71', '#4a5d79', '#8c4a6e'];

let coreLabels = ['Friend', 'Work', 'Family', 'Community', 'Travel', 'Acquaintance'];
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
let editingName = false;
let editCoreLabels = [];
let editSharedDetails = [];

// Persist optional API key passed via ?api_key=... for API & SSE calls
(function initApiKeyFromQuery() {
  try {
    const params = new URLSearchParams(window.location.search);
    const key = params.get('api_key');
    if (key) sessionStorage.setItem('wa_mcp_api_key', key);
  } catch {}
})();

function getStoredApiKey() {
  try {
    return sessionStorage.getItem('wa_mcp_api_key') || '';
  } catch {
    return '';
  }
}

async function apiFetch(url, options = {}) {
  const key = getStoredApiKey();
  const headers = new Headers(options.headers || {});
  if (key) headers.set('X-API-Key', key);
  return fetch(url, { ...options, headers });
}

function withApiKeyQuery(url) {
  const key = getStoredApiKey();
  if (!key) return url;
  const sep = url.includes('?') ? '&' : '?';
  return url + sep + 'api_key=' + encodeURIComponent(key);
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.style.display = 'block';
  setTimeout(() => { t.style.display = 'none'; }, 2600);
}

function hashColor(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

function formatFallbackName(p) {
  if (p.display_name) return p.display_name;
  if (p.phone_number) return '+' + p.phone_number;
  const tail = (p.jid || '').split('@')[0].slice(-4);
  return p.is_group ? 'Group (' + tail + ')' : 'Contact (' + tail + ')';
}

function copyText(txt, label = 'Copied!') {
  if (!txt) return;
  navigator.clipboard.writeText(txt).then(() => showToast(label)).catch(() => showToast('Copy failed'));
}

function getInitials(name) {
  const clean = (name || '?').replace(/[^a-zA-Z0-9\s]/g, ' ').trim();
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return (clean.slice(0, 2) || '?').toUpperCase();
}

function getAccountLabel(acctId) {
  const found = allAccounts.find(a => a.accountId === acctId);
  return found ? found.label : (acctId || 'Primary');
}

function getAccountStatus(a) {
  if (a.connected || a.state === 'open') return { dotClass: 'open', text: 'Connected' };
  if (a.state === 'qr_ready') return { dotClass: 'qr', text: 'Scan QR Code' };
  if (a.state === 'connecting') return { dotClass: 'connecting', text: 'Connecting' };
  return { dotClass: 'close', text: 'Disconnected' };
}

function avatarHtml(p, extraClass = '') {
  const name = formatFallbackName(p);
  const bg = hashColor(p.jid);
  const initials = getInitials(name);
  const acct = p.account_id || selectedProfileAccountId || 'default';
  const src = withApiKeyQuery(
    '/api/profiles/' + encodeURIComponent(p.jid) + '/avatar?account_id=' + encodeURIComponent(acct)
  );
  return `<div class="avatar-box ${extraClass}" style="background:${bg};">
    <span>${escapeHtml(initials)}</span>
    <img src="${src}" alt="" loading="lazy" onerror="this.remove()" />
  </div>`;
}

function formatRelTime(ts) {
  if (!ts) return '';
  const diff = Date.now() - Number(ts);
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return Math.max(1, mins) + 'm ago';
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return hrs + 'h ago';
  const days = Math.floor(hrs / 24);
  if (days < 30) return days + 'd ago';
  return new Date(Number(ts)).toLocaleDateString();
}

function renderCategoryPills() {
  const container = document.getElementById('cat-pills');
  if (!container) return;
  const filterLabels = coreLabels.filter(l => l.toLowerCase() !== 'group');
  const buttons = [
    `<button class="cat-pill ${activeCategory === 'all' ? 'active' : ''}" onclick="setCategory('all', this)">All</button>`,
    ...filterLabels.map(l =>
      `<button class="cat-pill ${activeCategory === l ? 'active' : ''}" onclick="setCategory('${escapeHtml(l)}', this)">${escapeHtml(l)}</button>`
    ),
  ];
  container.innerHTML = buttons.join('');
}

async function loadAccounts() {
  try {
    const res = await apiFetch('/api/accounts');
    if (!res.ok) return;
    const data = await res.json();
    allAccounts = data.accounts || [];
    renderAccountSwitcher();
    if (document.getElementById('accounts-modal')?.classList.contains('open')) {
      renderAccountsModal();
    }
  } catch {}
}

function renderAccountSwitcher() {
  const sel = document.getElementById('account-switcher');
  if (!sel) return;
  const opts = ['<option value="all">All Accounts (' + allAccounts.length + ')</option>'];
  for (const a of allAccounts) {
    const status = getAccountStatus(a);
    const dot = status.dotClass === 'open' ? '🟢' : status.dotClass === 'qr' ? '🟡' : status.dotClass === 'connecting' ? '🔵' : '⚪';
    const phone = a.phoneNumber ? ' (+' + a.phoneNumber + ')' : '';
    opts.push(
      `<option value="${escapeHtml(a.accountId)}">${dot} ${escapeHtml(a.label || a.accountId)}${escapeHtml(phone)}</option>`
    );
  }
  sel.innerHTML = opts.join('');
  sel.value = selectedAccountId;
}

async function onAccountSwitch() {
  const sel = document.getElementById('account-switcher');
  selectedAccountId = sel ? sel.value : 'all';
  selectedJid = null;
  selectedDetail = null;
  await loadProfiles(false);
}

function openAccountsModal() {
  document.getElementById('accounts-modal').classList.add('open');
  renderSharedMcpUrls();
  loadAccounts();
}

function renderSharedMcpUrls() {
  const mcpUrl = document.getElementById('shared-mcp-url');
  const sseUrl = document.getElementById('shared-sse-url');
  if (mcpUrl) mcpUrl.textContent = location.origin + '/mcp';
  if (sseUrl) sseUrl.textContent = location.origin + '/sse';
}

function copySharedMcpUrl() {
  copyText(location.origin + '/mcp', 'Copied shared MCP URL!');
}

function closeAccountsModal() {
  document.getElementById('accounts-modal').classList.remove('open');
}

function renderAccountsModal() {
  const list = document.getElementById('accounts-list');
  if (!list) return;
  if (allAccounts.length === 0) {
    list.innerHTML = '<div style="color:var(--text-muted);font-size:13px;">No accounts configured yet.</div>';
    return;
  }
  list.innerHTML = allAccounts.map(a => {
    const status = getAccountStatus(a);
    const dotClass = status.dotClass;
    const statusText = status.text;
    const statusPillClass = dotClass === 'open' ? 'status-ok' : dotClass === 'qr' ? 'status-warn' : dotClass === 'connecting' ? 'status-connecting' : 'status-off';
    const qrHtml = a.qrCode ? `
      <div class="qr-box">
        <div style="font-size:12.5px;font-weight:600;color:var(--text-primary);">Scan with WhatsApp &rarr; Linked Devices &rarr; Link a Device</div>
        <img src="https://api.qrserver.com/v1/create-qr-code/?size=240x240&margin=8&data=${encodeURIComponent(a.qrCode)}" alt="QR Code" />
        <div style="font-size:11.5px;color:var(--text-muted);">Updates automatically &mdash; switches to Connected as soon as you scan.</div>
      </div>` : '';
    return `
      <div class="acct-card">
        <div class="acct-row">
          <div style="display:flex;align-items:center;gap:9px;min-width:0;">
            <span class="acct-dot ${dotClass}"></span>
            <div style="min-width:0;">
              <div style="font-weight:700;font-size:14px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                ${escapeHtml(a.label || a.accountId)}
                ${a.isPrimary ? '<span class="mini-pill" style="background:rgba(32,59,100,0.1);color:var(--accent-navy);">Primary</span>' : ''}
                <span class="mini-pill ${statusPillClass}">${escapeHtml(statusText)}</span>
              </div>
              <div style="font-size:12px;color:var(--text-muted);margin-top:2px;">
                ${a.phoneNumber ? '+' + escapeHtml(a.phoneNumber) : 'Not paired yet'}${a.userName ? ' &middot; ' + escapeHtml(a.userName) : ''} &middot; ID: <code>${escapeHtml(a.accountId)}</code>
              </div>
            </div>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="btn btn-glass" style="padding:5px 9px;font-size:11.5px;" onclick="renameAccount('${escapeHtml(a.accountId)}', '${escapeHtml(a.label || '')}')">Rename</button>
            ${!a.isPrimary ? `<button class="btn btn-glass" style="padding:5px 9px;font-size:11.5px;" onclick="setPrimaryAccount('${escapeHtml(a.accountId)}')">Set Primary</button>` : ''}
            <button class="btn btn-glass" style="padding:5px 9px;font-size:11.5px;" onclick="reconnectAccount('${escapeHtml(a.accountId)}')">Reconnect</button>
            ${a.accountId !== 'default' ? `<button class="btn btn-danger-soft" style="padding:5px 9px;font-size:11.5px;" onclick="deleteAccount('${escapeHtml(a.accountId)}')">Remove</button>` : ''}
          </div>
        </div>
        ${qrHtml}
      </div>
    `;
  }).join('');
}

async function addNewAccount() {
  const inp = document.getElementById('new-account-label');
  const label = (inp?.value || '').trim();
  if (!label) { showToast('Enter a label first (e.g. Work)'); return; }
  const res = await apiFetch('/api/accounts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label }),
  });
  if (res.ok) {
    inp.value = '';
    showToast('Account created — generating QR code...');
    await loadAccounts();
  } else {
    const err = await res.json().catch(() => ({}));
    showToast(err.error || 'Failed to add account');
  }
}

async function renameAccount(id, currentLabel) {
  const next = prompt('Rename account:', currentLabel || id);
  if (!next || !next.trim()) return;
  const res = await apiFetch('/api/accounts/' + encodeURIComponent(id), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: next.trim() }),
  });
  if (res.ok) { showToast('Renamed!'); await loadAccounts(); }
}

async function setPrimaryAccount(id) {
  const res = await apiFetch('/api/accounts/' + encodeURIComponent(id), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ is_primary: true }),
  });
  if (res.ok) { showToast('Primary account updated'); await loadAccounts(); }
}

async function reconnectAccount(id) {
  const res = await apiFetch('/api/accounts/' + encodeURIComponent(id) + '/reconnect', { method: 'POST' });
  if (res.ok) { showToast('Reconnecting account...'); await loadAccounts(); }
}

async function deleteAccount(id) {
  if (!confirm('Disconnect and remove account "' + id + '"?')) return;
  const res = await apiFetch('/api/accounts/' + encodeURIComponent(id), { method: 'DELETE' });
  if (res.ok) {
    showToast('Account removed');
    if (selectedAccountId === id) selectedAccountId = 'all';
    await loadAccounts();
    await loadProfiles(false);
  } else {
    const err = await res.json().catch(() => ({}));
    showToast(err.error || 'Could not remove account');
  }
}

async function loadProfiles(preserveSelection = true) {
  const params = new URLSearchParams();
  if (activeFilter === 'hidden') params.set('only_hidden', 'true');
  if (selectedAccountId && selectedAccountId !== 'all') params.set('account_id', selectedAccountId);
  const url = '/api/profiles' + (params.toString() ? '?' + params.toString() : '');
  const res = await apiFetch(url);
  if (!res.ok) return;
  const data = await res.json();
  allProfiles = data.profiles || [];
  if (Array.isArray(data.core_labels) && data.core_labels.length) {
    coreLabels = data.core_labels;
    renderCategoryPills();
  }

  const refreshCount = allProfiles.filter(p => p.needs_ai_refresh).length;
  const badge = document.getElementById('refresh-badge');
  badge.textContent = refreshCount;
  badge.classList.toggle('visible', refreshCount > 0 && activeFilter !== 'hidden');

  renderList();
  if (preserveSelection && selectedJid) {
    const stillExists = allProfiles.find(
      p => p.jid === selectedJid && (p.account_id || 'default') === selectedProfileAccountId
    );
    if (stillExists) {
      await fetchAndRenderDetail(selectedJid, stillExists.account_id || selectedProfileAccountId);
    }
  } else if (!selectedJid && allProfiles.length > 0) {
    await selectProfile(
      encodeURIComponent(allProfiles[0].jid),
      encodeURIComponent(allProfiles[0].account_id || 'default')
    );
  }
}

async function setFilter(f, btnEl) {
  activeFilter = f;
  document.querySelectorAll('.rail-btn').forEach(b => b.classList.remove('active'));
  if (btnEl) btnEl.classList.add('active');
  const titles = {
    all: 'All Contacts',
    dm: '1-on-1 Contacts',
    group: 'Group Chats',
    refresh: 'Needs AI Refresh',
    hidden: 'Hidden Chats',
  };
  document.getElementById('list-heading').textContent = titles[f] || 'Contacts';
  await loadProfiles(false);
  renderList();
}

function setCategory(cat, btnEl) {
  activeCategory = cat;
  document.querySelectorAll('.cat-pill').forEach(b => b.classList.remove('active'));
  if (btnEl) btnEl.classList.add('active');
  renderList();
}

function renderList() {
  const q = (document.getElementById('search').value || '').toLowerCase().trim();
  const filtered = allProfiles.filter(p => {
    if (activeFilter === 'dm' && p.is_group) return false;
    if (activeFilter === 'group' && !p.is_group) return false;
    if (activeFilter === 'refresh' && !p.needs_ai_refresh) return false;
    if (activeCategory !== 'all') {
      const allL = [...(p.pinned_labels || []), ...(p.core_labels || []), ...(p.custom_tags || [])]
        .map(x => x.toLowerCase());
      if (!allL.includes(activeCategory.toLowerCase())) return false;
    }
    if (!q) return true;
    const hay = [
      formatFallbackName(p), p.jid, p.phone_number, p.relationship,
      p.preferred_languages, p.last_message_preview,
      ...(p.core_labels || []), ...(p.custom_tags || []), ...(p.pinned_labels || []),
      ...(p.shared_details || []).map(d => d.label + ' ' + d.value),
    ].join(' ').toLowerCase();
    return hay.includes(q);
  });

  document.getElementById('list-count').textContent = filtered.length;
  const el = document.getElementById('profile-list');
  if (!filtered.length) {
    el.innerHTML = '<div style="padding:24px 12px;text-align:center;color:var(--text-muted);font-size:13px;">No contacts match this view.</div>';
    return;
  }

  const showAcctBadge = selectedAccountId === 'all' && allAccounts.length > 1;

  el.innerHTML = filtered.map(p => {
    const displayName = formatFallbackName(p);
    const score = p.closeness_score || 0;
    const scoreCls = score >= 65 ? 'score-high' : score >= 35 ? 'score-mid' : 'score-low';
    const acctId = p.account_id || 'default';
    const isSelected = p.jid === selectedJid && acctId === selectedProfileAccountId;
    const acctLabel = getAccountLabel(acctId);
    const labels = [...new Set([...(p.pinned_labels || []), ...(p.core_labels || []), ...(p.custom_tags || [])])]
      .filter(l => !(p.is_group && l.toLowerCase() === 'group'))
      .filter(l => !(showAcctBadge && l.toLowerCase() === String(acctLabel || '').toLowerCase()))
      .slice(0, 2);
    return `
      <div class="contact-card ${isSelected ? 'active' : ''}" onclick="selectProfile('${encodeURIComponent(p.jid)}', '${encodeURIComponent(acctId)}')">
        ${avatarHtml(p)}
        <div class="contact-card-body">
          <div class="contact-card-top">
            <span class="contact-name">${escapeHtml(displayName)}</span>
            <span class="score-dot ${scoreCls}" title="Closeness Score">${score}</span>
          </div>
          <div class="contact-preview">${escapeHtml(p.last_message_preview || 'No recent messages')}</div>
          <div class="contact-tags-row">
            ${showAcctBadge ? `<span class="mini-pill acct">${escapeHtml(acctLabel)}</span>` : ''}
            ${p.is_group ? '<span class="mini-pill group">Group</span>' : ''}
            ${labels.map(l => `<span class="mini-pill">${escapeHtml(l)}</span>`).join('')}
            ${p.needs_ai_refresh ? '<span class="mini-pill refresh">AI Refresh</span>' : ''}
          </div>
        </div>
      </div>`;
  }).join('');
}

async function selectProfile(encodedJid, encodedAccountId) {
  selectedJid = decodeURIComponent(encodedJid);
  selectedProfileAccountId = encodedAccountId ? decodeURIComponent(encodedAccountId) : 'default';
  editingName = false;
  renderList();
  await fetchAndRenderDetail(selectedJid, selectedProfileAccountId);
}

async function fetchAndRenderDetail(jid, accountId = selectedProfileAccountId) {
  const res = await apiFetch(
    '/api/profiles/' + encodeURIComponent(jid) + '?account_id=' + encodeURIComponent(accountId)
  );
  if (!res.ok) return;
  const data = await res.json();
  selectedDetail = data.profile;
  selectedProfileAccountId = selectedDetail.account_id || accountId;
  editCoreLabels = [...(selectedDetail.core_labels || [])];
  editSharedDetails = (selectedDetail.shared_details || []).map(d => ({ ...d }));
  renderWorkspace();
  if (activeTab === 'chat') {
    await loadChatTranscript(jid, selectedProfileAccountId);
  }
}

function switchTab(tab) {
  activeTab = tab;
  renderWorkspace();
  if (tab === 'chat' && selectedJid) {
    loadChatTranscript(selectedJid, selectedProfileAccountId);
  }
}

async function loadChatTranscript(jid, accountId = selectedProfileAccountId) {
  const cleanJid = jid.includes('%') ? decodeURIComponent(jid) : jid;
  const cacheKey = `${accountId}:${cleanJid}`;
  const res = await apiFetch(
    '/api/profiles/' + encodeURIComponent(cleanJid) + '/messages?limit=40&account_id=' + encodeURIComponent(accountId)
  );
  if (!res.ok) return;
  const data = await res.json();
  cachedMessages[cacheKey] = data.messages || [];
  const stream = document.getElementById('chat-stream');
  if (stream) {
    stream.innerHTML = renderChatBubbles(cachedMessages[cacheKey], selectedDetail?.is_group);
    stream.scrollTop = stream.scrollHeight;
  }
}

function renderChatBubbles(msgs, isGroup) {
  if (!msgs || !msgs.length) {
    return '<div style="text-align:center;padding:30px;color:var(--text-muted);">No messages stored for this conversation yet.</div>';
  }
  return msgs.map(m => {
    const mine = Boolean(m.from_me);
    const time = new Date(Number(m.timestamp)).toLocaleString([], {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    });
    const sender = !mine && isGroup ? (m.sender_name || m.sender_jid) : '';
    return `<div class="msg-row ${mine ? 'mine' : 'theirs'}">
      ${sender ? `<div class="msg-sender">${escapeHtml(sender)}</div>` : ''}
      <div class="msg-bubble">${escapeHtml(m.text)}</div>
      <div class="msg-time">${escapeHtml(time)}</div>
    </div>`;
  }).join('');
}

function renderScoreRing(score) {
  const r = 44;
  const circ = 2 * Math.PI * r;
  const offset = circ - (Math.min(100, Math.max(0, score)) / 100) * circ;
  const grade = score >= 80 ? 'Inner Circle' : score >= 60 ? 'Close' : score >= 35 ? 'Active' : 'Casual';
  const stroke = score >= 65 ? '#2b9c8f' : score >= 35 ? '#203b64' : '#8898ad';
  return `<svg class="ring-svg" viewBox="0 0 112 112">
    <circle cx="56" cy="56" r="${r}" fill="none" stroke="#e5ecf4" stroke-width="10" stroke-dasharray="4 3" />
    <circle cx="56" cy="56" r="${r}" fill="none" stroke="${stroke}" stroke-width="10"
      stroke-linecap="round" stroke-dasharray="${circ}" stroke-dashoffset="${offset}"
      transform="rotate(-90 56 56)" />
    <text x="56" y="54" text-anchor="middle" font-family="Plus Jakarta Sans" font-size="24" font-weight="800" fill="#132238">${score}</text>
    <text x="56" y="71" text-anchor="middle" font-family="Inter" font-size="10.5" font-weight="600" fill="#52637a">${grade}</text>
  </svg>`;
}

function renderActivityChart(activity) {
  const rows = activity && activity.length ? activity : [];
  if (!rows.length) {
    return '<div class="chart-empty">No message activity recorded yet.</div>';
  }
  const maxVal = Math.max(1, ...rows.map(r => Math.max(r.mine, r.theirs)));
  return `<div class="chart-wrap">
    ${rows.map(r => {
      const hMine = Math.max(4, Math.round((r.mine / maxVal) * 100));
      const hTheirs = Math.max(4, Math.round((r.theirs / maxVal) * 100));
      const summary = `${r.label}: You ${r.mine} / Them ${r.theirs}`;
      return `<div class="chart-col" title="${escapeHtml(summary)}" aria-label="${escapeHtml(summary)}">
        <div class="chart-bars">
          <div class="bar bar-mine" style="height:${hMine}%;"></div>
          <div class="bar bar-theirs" style="height:${hTheirs}%;"></div>
        </div>
        <span class="chart-label">${escapeHtml(r.label)}</span>
        <span class="chart-counts"><span class="chart-count-mine">${r.mine}</span><span class="chart-count-theirs">${r.theirs}</span></span>
      </div>`;
    }).join('')}
  </div>`;
}

function renderWorkspace() {
  const p = selectedDetail;
  if (!p) return;
  const acctId = p.account_id || selectedProfileAccountId || 'default';
  const displayName = formatFallbackName(p);
  const m = p.style_metrics || {};
  const showAccountBadge = allAccounts.length > 1;
  const accountLabel = getAccountLabel(acctId);
  const allLabels = [...new Set([...(p.pinned_labels || []), ...(p.core_labels || []), ...(p.custom_tags || [])])]
    .filter(l => !(p.is_group && l.toLowerCase() === 'group'))
    .filter(l => !(showAccountBadge && l.toLowerCase() === String(accountLabel || '').toLowerCase()));

  let tabBody = '';
  const detailIcon = t => ({ bank: '🏦', address: '📍', email: '✉️', phone: '📞', id_doc: '🪪', link: '🔗', other: '📌' }[t] || '📌');

  if (activeTab === 'overview') {
    const sharedCard = (p.shared_details && p.shared_details.length) ? `
      <div class="bento-card col-12">
        <div class="card-header">
          <h3 class="card-title">Shared Bank &amp; Key Details</h3>
          <span class="card-kicker">${p.shared_details.length} saved item${p.shared_details.length > 1 ? 's' : ''}</span>
        </div>
        <div class="details-grid">
          ${p.shared_details.map((d, idx) => `
            <div class="detail-item">
              <div class="detail-item-main">
                <div class="detail-item-type">${detailIcon(d.type)} ${escapeHtml(d.label || d.type)}</div>
                <div class="detail-item-val">${escapeHtml(d.value)}</div>
                ${d.note ? `<div class="detail-item-note">${escapeHtml(d.note)}</div>` : ''}
              </div>
              <button class="copy-btn" onclick="copyText(selectedDetail.shared_details[${idx}].value, 'Copied ' + (selectedDetail.shared_details[${idx}].label || 'detail') + '!')">Copy</button>
            </div>
          `).join('')}
        </div>
      </div>
    ` : '';

    tabBody = `
      <div class="bento-grid">
        <div class="bento-card col-4">
          <div class="card-header">
            <h3 class="card-title">Closeness Score</h3>
            <span class="card-kicker">${formatRelTime(p.last_active_time)}</span>
          </div>
          <div class="score-ring-wrap">
            ${renderScoreRing(p.closeness_score || 0)}
            <div class="score-stats">
              <div class="stat-row"><span>Total Messages</span><strong>${m.total_messages || 0}</strong></div>
              <div class="stat-row"><span>Sent by You</span><strong>${m.my_messages || 0}</strong></div>
              <div class="stat-row"><span>From Them</span><strong>${m.their_messages || 0}</strong></div>
              <div class="stat-row"><span>Pending AI Sync</span><strong>${p.pending_new_messages || 0}</strong></div>
            </div>
          </div>
        </div>

        <div class="bento-card col-8">
          <div class="card-header">
            <h3 class="card-title">Message Activity (6 Months)</h3>
            <div class="chart-legend">
              <span><i class="legend-dot" style="background:#274878;"></i>You</span>
              <span><i class="legend-dot" style="background:#5fb8ab;"></i>${p.is_group ? 'Members' : 'Them'}</span>
            </div>
          </div>
          ${renderActivityChart(p.monthly_activity)}
        </div>

        ${sharedCard}

        <div class="bento-card col-6">
          <div class="card-header">
            <h3 class="card-title">Bio, Relationship &amp; Topics</h3>
          </div>
          ${p.relationship ? `<div class="callout-banner">${escapeHtml(p.relationship)}</div>` : ''}
          <div class="info-block">
            <div class="info-label">Summary &amp; Facts</div>
            <div class="info-text">${escapeHtml(p.bio_and_facts || 'No AI bio yet — read/sync chat history via MCP or edit manually to add context.')}</div>
          </div>
          ${p.group_context ? `<div class="info-block"><div class="info-label">${p.is_group ? 'Key Group Members' : 'Shared Groups'}</div><div class="info-text">${escapeHtml(p.group_context)}</div></div>` : ''}
          <div class="info-block">
            <div class="info-label">Ongoing Topics &amp; Open Loops</div>
            <div class="pill-cloud">
              ${(p.ongoing_topics && p.ongoing_topics.length) ? p.ongoing_topics.map(t => `<span class="topic-pill">${escapeHtml(t)}</span>`).join('') : '<span style="font-size:13px;color:var(--text-muted);">None recorded yet</span>'}
            </div>
          </div>
        </div>

        <div class="bento-card col-6">
          <div class="card-header">
            <h3 class="card-title">Writing Style DNA</h3>
          </div>
          ${p.preferred_languages ? `<div class="callout-banner">${escapeHtml(p.preferred_languages)}</div>` : ''}
          <div class="metric-chips">
            <div class="metric-chip">Your Avg Length<strong>${m.avg_my_msg_length || 0} chars</strong></div>
            <div class="metric-chip">Their Avg Length<strong>${m.avg_their_msg_length || 0} chars</strong></div>
            <div class="metric-chip">Lowercase Habit<strong>${Math.round((m.my_lowercase_rate || 0) * 100)}%</strong></div>
            <div class="metric-chip">Top Emojis<strong>${(m.my_top_emojis || []).join(' ') || 'minimal'}</strong></div>
          </div>
          <div class="info-block">
            <div class="info-label">Style &amp; Tone</div>
            <div class="info-text">${escapeHtml(p.communication_style || 'Not analyzed yet')}</div>
          </div>
          ${p.writing_guidelines ? `<div class="info-block"><div class="info-label">Writing Guidelines (Do's &amp; Don'ts)</div><div class="info-text">${escapeHtml(p.writing_guidelines)}</div></div>` : ''}
          ${p.pinned_notes ? `<div class="info-block"><div class="info-label">🔒 Pinned Notes</div><div class="info-text">${escapeHtml(p.pinned_notes)}</div></div>` : ''}
        </div>
      </div>
    `;
  } else if (activeTab === 'style') {
    const samples = (p.sample_replies || []).map(s => `<div class="sample-bubble">${escapeHtml(s)}</div>`).join('') ||
      '<div style="color:var(--text-muted);font-size:13.5px;">No outgoing sample replies captured yet.</div>';
    tabBody = `
      <div class="bento-grid">
        <div class="bento-card col-6">
          <div class="card-header"><h3 class="card-title">Communication Guidelines</h3></div>
          <div class="info-block">
            <div class="info-label">Preferred Languages &amp; Slang</div>
            <div class="info-text">${escapeHtml(p.preferred_languages || 'Not specified')}</div>
          </div>
          <div class="info-block">
            <div class="info-label">Tone &amp; Dynamic</div>
            <div class="info-text">${escapeHtml(p.communication_style || 'Not specified')}</div>
          </div>
          <div class="info-block">
            <div class="info-label">Do's &amp; Don'ts</div>
            <div class="info-text">${escapeHtml(p.writing_guidelines || 'None recorded yet')}</div>
          </div>
          <div class="info-block">
            <div class="info-label">🔒 Pinned Notes</div>
            <div class="info-text">${escapeHtml(p.pinned_notes || 'None')}</div>
          </div>
        </div>
        <div class="bento-card col-6">
          <div class="card-header">
            <h3 class="card-title">Your Real Sample Replies</h3>
            <span class="card-kicker">Few-shot voice match</span>
          </div>
          ${samples}
        </div>
      </div>
    `;
  } else if (activeTab === 'chat') {
    const msgs = cachedMessages[`${acctId}:${p.jid}`];
    tabBody = `
      <div class="bento-card">
        <div class="card-header">
          <h3 class="card-title">Recent Conversation History</h3>
          <button class="btn btn-glass" style="padding:5px 11px;font-size:12px;" onclick="loadChatTranscript('${encodeURIComponent(p.jid)}', '${encodeURIComponent(acctId)}')">Refresh</button>
        </div>
        <div class="chat-stream" id="chat-stream">
          ${msgs ? renderChatBubbles(msgs, p.is_group) : '<div style="text-align:center;padding:30px;color:var(--text-muted);">Loading messages...</div>'}
        </div>
      </div>
    `;
  } else if (activeTab === 'edit') {
    tabBody = `
      <div class="bento-card">
        <div class="card-header">
          <h3 class="card-title">Edit Profile &amp; Pinned Overrides</h3>
          <button class="btn btn-primary" onclick="saveFormProfile()">Save Profile</button>
        </div>
        <div class="form-grid">
          <div>
            <label class="field-label">Display Name</label>
            <input class="input" id="f_name" value="${escapeHtml(p.display_name || '')}" placeholder="Enter real contact name..." />
            <label class="field-label">Core Labels</label>
            <div class="label-toggle-grid" id="core-label-toggles">
              ${coreLabels.map(l => `<button type="button" class="label-toggle ${editCoreLabels.includes(l) ? 'selected' : ''}" onclick="toggleCoreLabel('${escapeHtml(l)}', this)">${escapeHtml(l)}</button>`).join('')}
            </div>
            <label class="field-label">Custom Tags (comma-separated)</label>
            <input class="input" id="f_custom_tags" value="${escapeHtml((p.custom_tags || []).join(', '))}" />
            <label class="field-label">🔒 Pinned Labels (locked &mdash; AI never overwrites)</label>
            <input class="input" id="f_pinned_labels" value="${escapeHtml((p.pinned_labels || []).join(', '))}" />
            <label class="field-label">Relationship &amp; Role</label>
            <input class="input" id="f_relationship" value="${escapeHtml(p.relationship || '')}" />
            <label class="field-label">Preferred Languages, Dialect &amp; Slang</label>
            <input class="input" id="f_languages" value="${escapeHtml(p.preferred_languages || '')}" />
            <label class="field-label">Group Context / Shared Groups</label>
            <input class="input" id="f_group_context" value="${escapeHtml(p.group_context || '')}" />
          </div>
          <div>
            <label class="field-label">Bio &amp; Key Facts</label>
            <textarea class="textarea" id="f_bio">${escapeHtml(p.bio_and_facts || '')}</textarea>
            <label class="field-label">Communication Style &amp; Tone</label>
            <textarea class="textarea" id="f_style">${escapeHtml(p.communication_style || '')}</textarea>
            <label class="field-label">Writing Guidelines (Do's &amp; Don'ts)</label>
            <textarea class="textarea" id="f_guidelines">${escapeHtml(p.writing_guidelines || '')}</textarea>
            <label class="field-label">🔒 Pinned Manual Notes (locked &mdash; AI never overwrites)</label>
            <textarea class="textarea" id="f_pinned_notes">${escapeHtml(p.pinned_notes || '')}</textarea>
            <label class="field-label">Ongoing Topics (one per line)</label>
            <textarea class="textarea" id="f_topics">${escapeHtml((p.ongoing_topics || []).join('\n'))}</textarea>
          </div>
        </div>
        <div style="margin-top:16px;padding-top:14px;border-top:1px solid var(--border-soft);">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
            <label class="field-label" style="margin:0;">Shared Bank &amp; Key Details</label>
            <button type="button" class="btn btn-glass" style="padding:5px 10px;font-size:12px;" onclick="addSharedDetailRow()">+ Add Detail</button>
          </div>
          <div id="shared-details-editor">
            ${renderSharedDetailsEditor()}
          </div>
        </div>
      </div>
    `;
  }

  const phoneDisplay = p.phone_number
    ? `<span>+${escapeHtml(p.phone_number)}</span> <button class="copy-btn" onclick="copyText('+' + selectedDetail.phone_number, 'Phone copied!')">Copy</button>`
    : `<span>${p.is_group ? 'Group Chat' : 'Private WhatsApp ID'}</span>`;

  document.getElementById('workspace').innerHTML = `
    <header class="hero-banner">
      <div class="hero-left">
        ${avatarHtml(p, 'hero-avatar')}
        <div class="hero-title-wrap">
          <div class="inline-name-row">
            ${editingName
              ? `<input class="inline-name-input" id="inline-name-input" value="${escapeHtml(p.display_name || '')}" placeholder="Type real name..." onkeydown="if(event.key==='Enter')saveInlineName();if(event.key==='Escape')cancelInlineName();" />
                 <button class="btn btn-primary" style="padding:6px 12px;font-size:12px;" onclick="saveInlineName()">Save</button>
                 <button class="btn btn-glass" style="padding:6px 10px;font-size:12px;" onclick="cancelInlineName()">Cancel</button>`
              : `<span class="inline-name" title="Click to rename" onclick="startInlineName()">${escapeHtml(displayName)}</span>
                 <button class="btn btn-glass" style="padding:5px 9px;font-size:12px;" title="Rename contact" onclick="startInlineName()">&#9998; Rename</button>`
            }
          </div>
          <div class="hero-sub">
            ${phoneDisplay}
            <span>&bull;</span>
            <span>${p.is_group ? 'Group' : '1-on-1 Contact'}</span>
            ${showAccountBadge ? `<span>&bull;</span><span class="mini-pill acct">${escapeHtml(accountLabel)}</span>` : ''}
            ${(p.merged_jids && p.merged_jids.length) ? `<span class="mini-pill">Merged (${p.merged_jids.length + 1} IDs)</span>` : ''}
          </div>
          ${allLabels.length ? `<div class="hero-labels-row">${allLabels.map(l => `<span class="mini-pill">${escapeHtml(l)}</span>`).join('')}</div>` : ''}
        </div>
      </div>
      <div class="hero-actions">
        <button class="btn btn-glass" onclick="rebuildSelected()">&#8635; Rebuild Stats</button>
        <button class="btn btn-glass" onclick="openMergeModal()">&#8853; Merge Duplicate</button>
        <button class="btn ${p.is_hidden ? 'btn-primary' : 'btn-danger-soft'}" onclick="toggleHidden(${!p.is_hidden})">${p.is_hidden ? 'Unhide' : 'Hide'}</button>
      </div>
    </header>

    <div class="tabs-bar">
      <button class="tab-btn ${activeTab === 'overview' ? 'active' : ''}" onclick="switchTab('overview')">Overview</button>
      <button class="tab-btn ${activeTab === 'style' ? 'active' : ''}" onclick="switchTab('style')">Style &amp; Samples</button>
      <button class="tab-btn ${activeTab === 'chat' ? 'active' : ''}" onclick="switchTab('chat')">Recent Chat</button>
      <button class="tab-btn ${activeTab === 'edit' ? 'active' : ''}" onclick="switchTab('edit')">Edit Profile</button>
    </div>

    ${tabBody}
  `;

  if (editingName) {
    const inp = document.getElementById('inline-name-input');
    if (inp) { inp.focus(); inp.select(); }
  }
}

function startInlineName() {
  editingName = true;
  renderWorkspace();
}

function cancelInlineName() {
  editingName = false;
  renderWorkspace();
}

async function saveInlineName() {
  const inp = document.getElementById('inline-name-input');
  if (!inp || !selectedJid) return;
  const newName = inp.value.trim() || null;
  editingName = false;
  const res = await apiFetch('/api/profiles/' + encodeURIComponent(selectedJid), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account_id: selectedProfileAccountId, display_name: newName }),
  });
  if (res.ok) {
    showToast('Contact renamed!');
    await loadProfiles(true);
  }
}

function toggleCoreLabel(label, btn) {
  if (editCoreLabels.includes(label)) {
    editCoreLabels = editCoreLabels.filter(l => l !== label);
    btn.classList.remove('selected');
  } else {
    editCoreLabels.push(label);
    btn.classList.add('selected');
  }
}

function renderSharedDetailsEditor() {
  if (!editSharedDetails.length) {
    return '<div style="font-size:12.5px;color:var(--text-muted);">No shared bank accounts, addresses, emails, or IDs saved yet.</div>';
  }
  return editSharedDetails.map((d, idx) => `
    <div class="detail-edit-row">
      <select onchange="editSharedDetails[${idx}].type=this.value">
        ${['bank', 'address', 'email', 'phone', 'id_doc', 'link', 'other'].map(t => `<option value="${t}" ${d.type === t ? 'selected' : ''}>${t}</option>`).join('')}
      </select>
      <input value="${escapeHtml(d.label || '')}" placeholder="Label (e.g. IBAN)" oninput="editSharedDetails[${idx}].label=this.value" />
      <input value="${escapeHtml(d.value || '')}" placeholder="Value (number / IBAN / address)" oninput="editSharedDetails[${idx}].value=this.value" />
      <input value="${escapeHtml(d.note || '')}" placeholder="Note (optional)" oninput="editSharedDetails[${idx}].note=this.value" />
      <button type="button" class="btn btn-danger-soft" style="padding:5px 8px;" onclick="removeSharedDetailRow(${idx})">&#10005;</button>
    </div>
  `).join('');
}

function addSharedDetailRow() {
  editSharedDetails.push({ type: 'bank', label: '', value: '', note: '' });
  const el = document.getElementById('shared-details-editor');
  if (el) el.innerHTML = renderSharedDetailsEditor();
}

function removeSharedDetailRow(idx) {
  editSharedDetails.splice(idx, 1);
  const el = document.getElementById('shared-details-editor');
  if (el) el.innerHTML = renderSharedDetailsEditor();
}

async function saveFormProfile() {
  if (!selectedJid) return;
  const splitCsv = v => v.split(',').map(s => s.trim()).filter(Boolean);
  const payload = {
    account_id: selectedProfileAccountId,
    display_name: document.getElementById('f_name').value.trim() || null,
    core_labels: editCoreLabels,
    custom_tags: splitCsv(document.getElementById('f_custom_tags').value),
    pinned_labels: splitCsv(document.getElementById('f_pinned_labels').value),
    relationship: document.getElementById('f_relationship').value.trim() || null,
    preferred_languages: document.getElementById('f_languages').value.trim() || null,
    group_context: document.getElementById('f_group_context').value.trim() || null,
    bio_and_facts: document.getElementById('f_bio').value.trim() || null,
    communication_style: document.getElementById('f_style').value.trim() || null,
    writing_guidelines: document.getElementById('f_guidelines').value.trim() || null,
    pinned_notes: document.getElementById('f_pinned_notes').value.trim() || null,
    ongoing_topics: document.getElementById('f_topics').value.split('\n').map(s => s.trim()).filter(Boolean),
    shared_details: editSharedDetails.filter(d => d.value && d.value.trim()),
  };
  const res = await apiFetch('/api/profiles/' + encodeURIComponent(selectedJid), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (res.ok) {
    showToast('Profile saved!');
    await loadProfiles(true);
  } else {
    showToast('Error saving profile');
  }
}

async function rebuildSelected() {
  if (!selectedJid) return;
  const res = await apiFetch(
    '/api/profiles/' + encodeURIComponent(selectedJid) + '/rebuild?account_id=' + encodeURIComponent(selectedProfileAccountId),
    { method: 'POST' }
  );
  if (res.ok) {
    showToast('Rebuilt stats & sample replies!');
    await loadProfiles(true);
  }
}

async function toggleHidden(hidden) {
  if (!selectedJid) return;
  const res = await apiFetch('/api/profiles/' + encodeURIComponent(selectedJid) + '/hide', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hidden, account_id: selectedProfileAccountId }),
  });
  if (res.ok) {
    showToast(hidden ? 'Contact hidden' : 'Contact restored');
    selectedJid = null;
    selectedDetail = null;
    await loadProfiles(false);
  }
}

function openMergeModal() {
  if (!selectedDetail) return;
  document.getElementById('merge-target-name').textContent = formatFallbackName(selectedDetail);
  document.getElementById('merge-search').value = '';
  document.getElementById('merge-modal').classList.add('open');
  renderMergeCandidates();
}

function closeMergeModal() {
  document.getElementById('merge-modal').classList.remove('open');
}

function renderMergeCandidates() {
  const q = (document.getElementById('merge-search').value || '').toLowerCase().trim();
  const candidates = allProfiles.filter(p => {
    if (p.jid === selectedJid) return false;
    if ((p.account_id || 'default') !== selectedProfileAccountId) return false;
    if (!q) return true;
    return (formatFallbackName(p) + ' ' + p.jid + ' ' + (p.last_message_preview || '')).toLowerCase().includes(q);
  });
  document.getElementById('merge-candidates').innerHTML = candidates.slice(0, 30).map(p => `
    <div class="modal-row" onclick="confirmMerge('${encodeURIComponent(p.jid)}')">
      <div style="min-width:0;">
        <div style="font-weight:600;font-size:13.5px;">${escapeHtml(formatFallbackName(p))}</div>
        <div style="font-size:12px;color:var(--text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(p.last_message_preview || p.jid)}</div>
      </div>
      <span class="mini-pill">Merge</span>
    </div>
  `).join('') || '<div style="color:var(--text-muted);font-size:13px;padding:12px;">No matching contacts in this account.</div>';
}

async function confirmMerge(encodedSecondary) {
  const secondaryJid = decodeURIComponent(encodedSecondary);
  closeMergeModal();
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
    showToast('Contacts merged into one profile!');
    await loadProfiles(true);
  } else {
    showToast('Merge failed');
  }
}

async function cleanupNames() {
  const res = await apiFetch('/api/profiles/cleanup-names', { method: 'POST' });
  if (res.ok) {
    const d = await res.json();
    showToast(`Cleaned ${d.chats_fixed} chats & ${d.profiles_fixed} profiles`);
    await loadProfiles(true);
  }
}

async function runBackfill() {
  const res = await apiFetch('/api/profiles/backfill', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      limit: 100,
      ...(selectedAccountId !== 'all' ? { account_id: selectedAccountId } : {}),
    }),
  });
  if (res.ok) {
    const d = await res.json();
    showToast(`Backfilled ${d.created} profiles`);
    await loadProfiles(true);
  }
}

let liveRefreshTimer = null;
function connectLiveEvents() {
  const pill = document.getElementById('live-pill');
  const es = new EventSource(withApiKeyQuery('/api/profiles/events'));

  es.addEventListener('connected', () => {
    if (pill) {
      pill.textContent = '● Live';
      pill.classList.remove('offline');
    }
  });

  es.onerror = () => {
    if (pill) {
      pill.textContent = '○ Reconnecting';
      pill.classList.add('offline');
    }
  };

  es.addEventListener('message', (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      const msgAcct = msg.account_id || 'default';
      const idx = allProfiles.findIndex(
        p => (p.account_id || 'default') === msgAcct &&
          (p.jid === msg.chat_jid || (p.merged_jids || []).includes(msg.chat_jid))
      );
      if (idx >= 0) {
        const p = allProfiles[idx];
        p.last_active_time = Number(msg.timestamp) || Date.now();
        p.last_message_preview = msg.from_me
          ? 'You: ' + msg.text
          : (p.is_group && msg.sender_name ? msg.sender_name + ': ' + msg.text : msg.text);
        allProfiles.sort((a, b) => (b.last_active_time || 0) - (a.last_active_time || 0));
        renderList();
      }

      if (
        selectedDetail &&
        (selectedDetail.account_id || 'default') === msgAcct &&
        (selectedDetail.jid === msg.chat_jid || (selectedDetail.merged_jids || []).includes(msg.chat_jid))
      ) {
        const cacheKey = `${msgAcct}:${selectedDetail.jid}`;
        if (!cachedMessages[cacheKey]) cachedMessages[cacheKey] = [];
        const exists = cachedMessages[cacheKey].some(m => m.id === msg.id);
        if (!exists) {
          cachedMessages[cacheKey].push(msg);
          if (activeTab === 'chat') {
            const stream = document.getElementById('chat-stream');
            if (stream) {
              stream.innerHTML = renderChatBubbles(cachedMessages[cacheKey], selectedDetail.is_group);
              stream.scrollTop = stream.scrollHeight;
            }
          }
        }
      }
    } catch {}
  });

  es.addEventListener('profile_updated', () => {
    if (liveRefreshTimer) clearTimeout(liveRefreshTimer);
    liveRefreshTimer = setTimeout(async () => {
      const skipDetail = editingName || activeTab === 'edit';
      await loadProfiles(!skipDetail);
    }, 600);
  });

  es.addEventListener('account_updated', (ev) => {
    try {
      const updated = JSON.parse(ev.data);
      const idx = allAccounts.findIndex(a => a.accountId === updated.accountId);
      if (idx >= 0) {
        allAccounts[idx] = { ...allAccounts[idx], ...updated };
      } else {
        loadAccounts();
        return;
      }
      renderAccountSwitcher();
      if (document.getElementById('accounts-modal')?.classList.contains('open')) {
        renderAccountsModal();
      }
    } catch {
      loadAccounts();
    }
  });
}

loadAccounts();
loadProfiles(false);
connectLiveEvents();
