// Toast notifications
function showToast(message, type = 'success') {
    const container = document.getElementById('toast-container');
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    
    let iconName = type === 'success' ? 'check-circle' : 'alert-circle';
    
    const icon = document.createElement('i');
    icon.setAttribute('data-lucide', iconName);
    
    const span = document.createElement('span');
    span.textContent = message;
    
    toast.appendChild(icon);
    toast.appendChild(span);
    
    container.appendChild(toast);
    lucide.createIcons();
    
    setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateX(100%)';
        setTimeout(() => toast.remove(), 300);
    }, 3000);
}

// ============================================================
// API HELPER (centralized fetch + caching)
// ============================================================
// Item 51: a tiny module-level TTL cache for GET responses, keyed by URL.
// Within API_CACHE_TTL a repeated GET is served from memory with no network
// hit (kills rapid-navigation refetch storms); after the TTL we revalidate
// with If-None-Match when an ETag was captured and reuse the body on 304.
// The cache is capped at API_CACHE_MAX entries and evicts oldest-first (Map
// preserves insertion order).
const API_CACHE = new Map();
const API_CACHE_TTL = 5000; // ms
const API_CACHE_MAX = 50;

// makeApiError builds a structured Error {status, code, message} so callers can
// branch on the HTTP status / server error code while still using err.message.
function makeApiError(status, code, message) {
    const err = new Error(message || 'Request failed');
    err.status = status;
    err.code = code || '';
    return err;
}

// apiCall is the single entry point for JSON API requests. It handles:
//   (91a) 429 backoff — honor Retry-After (capped at 10s) and retry ONCE;
//   (91b) 401 — redirect to /login for API calls (except the login call itself);
//   (91c) structured errors — {status, code, message} parsed from the
//         {success:false, errors:[{code,message}]} envelope;
//   (51)  GET caching + If-None-Match revalidation (bypassed with {fresh:true}).
// Cookies ride along automatically (same-origin), so no auth header is added.
// There is currently no CSRF token scheme wired on the server, so none is sent.
async function apiCall(endpoint, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const isGet = method === 'GET';
    const fresh = options.fresh === true;

    // Serve a still-fresh GET straight from cache without a network round trip.
    if (isGet && !fresh) {
        const hit = API_CACHE.get(endpoint);
        if (hit && hit.expires > Date.now()) {
            return hit.body;
        }
    }

    const buildHeaders = () => {
        const headers = { 'Content-Type': 'application/json', ...options.headers };
        if (isGet && !fresh) {
            const hit = API_CACHE.get(endpoint);
            if (hit && hit.etag) headers['If-None-Match'] = hit.etag;
        }
        return headers;
    };

    const doFetch = () => fetch(endpoint, { ...options, method, headers: buildHeaders() });

    try {
        let response = await doFetch();

        // (91a) Rate limited: wait out Retry-After (bounded) and retry once.
        if (response.status === 429) {
            const retryAfter = parseInt(response.headers.get('Retry-After'), 10);
            const waitSec = Math.min(Number.isNaN(retryAfter) ? 1 : retryAfter, 10);
            await new Promise(r => setTimeout(r, waitSec * 1000));
            response = await doFetch();
            if (response.status === 429) {
                showToast('Rate limited — retrying later', 'error');
                throw makeApiError(429, 'RATE_LIMITED', 'Rate limited — please retry in a moment');
            }
        }

        // (51) Not Modified: reuse the cached body and refresh its TTL.
        if (response.status === 304 && isGet) {
            const hit = API_CACHE.get(endpoint);
            if (hit) {
                hit.expires = Date.now() + API_CACHE_TTL;
                return hit.body;
            }
            // Cache entry vanished under us — re-request without the validator.
            response = await fetch(endpoint, {
                ...options,
                method,
                headers: { 'Content-Type': 'application/json', ...options.headers }
            });
        }

        // (91b) Session gone on an authenticated call — go to login. The login
        // endpoint's own 401 means "bad credentials" and must surface inline.
        if (response.status === 401 && endpoint !== '/api/v1/auth/login') {
            window.location.href = '/login';
            throw makeApiError(401, 'UNAUTHORIZED', 'Session expired — please sign in again');
        }

        // Parse defensively: an error response from a proxy/middleware may be
        // HTML or empty, in which case response.json() would throw a cryptic
        // SyntaxError before the !response.ok branch runs.
        const text = await response.text();
        let data = {};
        if (text) {
            try { data = JSON.parse(text); } catch (_) { data = {}; }
        }

        if (!response.ok) {
            // (91c) Prefer the first structured error from the envelope; fall
            // back to a top-level message, then a generic status message.
            const envErr = (data && Array.isArray(data.errors) && data.errors.length) ? data.errors[0] : null;
            const message = (envErr && envErr.message) || data.message || `Request failed (${response.status})`;
            const code = (envErr && envErr.code) || '';
            showToast(message, 'error');
            throw makeApiError(response.status, code, message);
        }

        // (51) Cache successful GET bodies (with the ETag when the server sent
        // one). Re-insert to keep insertion order = recency, then evict oldest.
        if (isGet) {
            const etag = response.headers.get('ETag') || '';
            API_CACHE.delete(endpoint);
            API_CACHE.set(endpoint, { body: data, etag, expires: Date.now() + API_CACHE_TTL });
            while (API_CACHE.size > API_CACHE_MAX) {
                API_CACHE.delete(API_CACHE.keys().next().value);
            }
        }

        return data;
    } catch (error) {
        // A structured error (thrown above) already toasted — just propagate.
        // Anything without a .status is a network/transport failure: toast once
        // and rethrow it in the same structured shape callers expect.
        if (error && typeof error.status !== 'undefined') {
            throw error;
        }
        const netErr = makeApiError(0, 'NETWORK', (error && error.message) || 'Network error');
        showToast(netErr.message, 'error');
        throw netErr;
    }
}

// Login
const loginForm = document.getElementById('login-form');
if (loginForm) {
    loginForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        
        const email = document.getElementById('email').value;
        const password = document.getElementById('password').value;
        const btn = loginForm.querySelector('button');
        const originalText = btn.innerHTML;
        
        btn.innerHTML = '<i data-lucide="loader" class="spin"></i> <span>Signing In...</span>';
        btn.disabled = true;
        lucide.createIcons();
        
        try {
            await apiCall('/api/v1/auth/login', {
                method: 'POST',
                body: JSON.stringify({ username: email, password })
            });
            
            showToast('Login successful!');
            setTimeout(() => {
                window.location.href = '/dashboard';
            }, 500);
        } catch (error) {
            btn.innerHTML = originalText;
            btn.disabled = false;
            lucide.createIcons();
        }
    });
}

// Logout
const logoutBtn = document.getElementById('logout-btn');
if (logoutBtn) {
    logoutBtn.addEventListener('click', async () => {
        try {
            await apiCall('/api/v1/auth/logout', { method: 'POST' });
            window.location.href = '/login';
        } catch (error) {
            console.error(error);
        }
    });
}

// Dashboard
if (document.getElementById('stats-container')) {
    // Render the four stat cards from the overview payload's stats section.
    function renderStats(stats) {
        stats = stats || {};
        // Remove skeleton classes
        document.querySelectorAll('.skeleton-text').forEach(el => {
            el.classList.remove('skeleton-text');
        });

        document.getElementById('stat-total-repos').textContent = stats.total_repositories || 0;
        document.getElementById('stat-success-clones').textContent = stats.successful_clones || 0;
        document.getElementById('stat-failed-clones').textContent = stats.failed_clones || 0;

        // Format storage (bytes to GB)
        const storageBytes = stats.total_storage_bytes || 0;
        const storageGB = (storageBytes / (1024 * 1024 * 1024)).toFixed(2);
        document.getElementById('stat-storage-used').textContent = `${storageGB} GB`;
    }

    // Show/hide the paperbin over-quota banner from the overview payload.
    function renderQuota(quota) {
        const banner = document.getElementById('quota-warning-banner');
        if (banner) {
            banner.style.display = quota && quota.exceeded ? 'flex' : 'none';
        }
    }

    // Single combined dashboard load: one /dashboard/overview call feeds all four
    // sections (stats, recent jobs, timeline, paperbin quota) instead of the
    // previous four-request fan-out. Kept on window so a manual refresh reloads
    // everything at once.
    window.fetchStats = async () => {
        const timelineContainer = document.getElementById('timeline-chart-container');
        const jobsBody = document.getElementById('jobs-body');
        if (timelineContainer) renderLoading(timelineContainer, 'Loading timeline data...');

        try {
            const res = await apiCall('/api/v1/dashboard/overview');
            const d = res.data || {};
            renderStats(d.stats);
            renderJobs(d.recent_jobs || []);
            renderTimeline(d.timeline || []);
            renderQuota(d.paperbin_quota);
            renderQueue(d.queue);
            renderNextSync(d.next_syncs || []);
            renderRateLimit(d.github_rate_limit);
            renderFailures(d.recent_failures || []);
            renderDedupeSavings(d.dedupe_savings);
        } catch (error) {
            console.error('Failed to fetch dashboard overview:', error);
            // The overview feeds every section, so failing it must not leave the
            // stat cards stuck on their loading skeletons: strip the skeleton class
            // and mark the (single-value) cards unavailable, and hide the quota
            // banner. Timeline and jobs are containers, so they get full error UI.
            document.querySelectorAll('.skeleton-text').forEach(el => el.classList.remove('skeleton-text'));
            ['stat-total-repos', 'stat-success-clones', 'stat-failed-clones', 'stat-storage-used',
             'stat-queue', 'stat-next-sync', 'stat-rate-limit'].forEach(id => {
                const el = document.getElementById(id);
                if (el) el.textContent = '—';
            });
            renderQuota(null);
            renderDedupeSavings(null);
            if (timelineContainer) renderError(timelineContainer, error.message, window.fetchStats);
            if (jobsBody) renderError(jobsBody, error.message, window.fetchStats, { colspan: 4 });
            const failuresList = document.getElementById('failures-list');
            if (failuresList) renderError(failuresList, error.message, window.fetchStats);
        }
    };

    // Renders the timeline (Gantt-style) bars from the overview timeline array.
    function renderTimeline(jobs) {
        const container = document.getElementById('timeline-chart-container');
        if (!container) return;

        if (!jobs || jobs.length === 0) {
            renderEmpty(container, 'No recent jobs to display on timeline.');
            return;
        }

        container.innerHTML = jobs.map(job => {
                const repoName = escHtml(job.repository ? job.repository.name : 'Unknown');
                const rawStatus = job.status || '';
                const status = escHtml(rawStatus);

                // Duration: completed jobs use started_at..completed_at; a still-running
                // job uses started_at..now so the bar keeps growing on each refresh
                // instead of being stuck at 0s for its whole run.
                let durationSecs = null;
                if (job.started_at) {
                    const end = job.completed_at ? new Date(job.completed_at) : new Date();
                    const secs = (end - new Date(job.started_at)) / 1000;
                    if (secs >= 0) durationSecs = secs;
                }
                const duration = escHtml(durationSecs !== null ? durationSecs.toFixed(1) + 's' : '0s');

                // Construct progress width (Gantt duration bar)
                const startTime = escHtml(job.started_at ? new Date(job.started_at).toLocaleTimeString() : 'Pending');
                const completedTime = escHtml(job.completed_at ? new Date(job.completed_at).toLocaleTimeString() : '');

                // Color mapping
                const barClass = rawStatus === 'success' ? 'success' : (rawStatus === 'failed' ? 'failed' : 'running');
                const widthPercent = rawStatus === 'running' ? '100%' : (durationSecs !== null ? Math.min(100, Math.max(10, durationSecs * 2)) + '%' : '10%');

                return `
                <div class="timeline-row" style="margin-bottom: 12px;">
                    <div class="timeline-row-label" title="${repoName}">${repoName}</div>
                    <div class="timeline-bar-container" title="Status: ${status}\nDuration: ${duration}\nStarted: ${startTime}\nCompleted: ${completedTime}">
                        <div class="timeline-bar ${barClass}" style="width: ${widthPercent};"></div>
                        <span style="position:absolute; left:8px; top:2px; font-size:0.75rem; color:#fff; font-weight:600; text-shadow:0 1px 2px rgba(0,0,0,0.8);">${duration} (${status})</span>
                    </div>
                </div>`;
        }).join('');
    }

    // Renders the recent-jobs table body from the overview recent_jobs array.
    function renderJobs(jobs) {
        const tbody = document.getElementById('jobs-body');
        if (!tbody) return;
        tbody.innerHTML = '';

        if (!jobs || jobs.length === 0) {
            renderEmpty(tbody, 'No recent jobs', { colspan: 4 });
            return;
        }

        jobs.forEach(job => {
                const statusColor = job.status === 'success' ? 'var(--success)' : 
                                   (job.status === 'failed' ? 'var(--danger)' : 'var(--warning)');
                
                const repoName = escHtml(job.repository ? job.repository.name : job.repository_id);
                let duration = '-';
                if (job.started_at && job.completed_at) {
                    const secs = (new Date(job.completed_at) - new Date(job.started_at)) / 1000;
                    if (secs >= 0) duration = secs.toFixed(1) + 's';
                }
                const tr = document.createElement('tr');
                tr.innerHTML = `
                    <td>${repoName}</td>
                    <td>
                        <span style="color: ${statusColor}; font-weight: 500;">
                            ${job.status.charAt(0).toUpperCase() + job.status.slice(1)}
                        </span>
                    </td>
                    <td>${job.started_at ? new Date(job.started_at).toLocaleString() : '-'}</td>
                    <td>${duration}</td>
                `;
                tbody.appendChild(tr);
        });
    }

    // Renders the "Clone Queue" stat card: workers busy vs. pool capacity as the
    // headline (the number operators actually watch), queue depth as a tooltip
    // since it's normally zero and only interesting when non-zero.
    function renderQueue(queue) {
        const el = document.getElementById('stat-queue');
        if (!el) return;
        queue = queue || {};
        const running = queue.running || 0;
        const max = queue.max_concurrent || 0;
        const depth = queue.depth || 0;
        el.textContent = `${running}/${max}`;
        el.title = `${depth} job${depth === 1 ? '' : 's'} queued`;
    }

    // formatDueIn renders a future timestamp as "due now" / "in Xm" / "in Xh" /
    // "in Xd". Unlike timeAgo (past-only), this is for the next-scheduled-sync
    // widget where the timestamp is normally in the future.
    function formatDueIn(date) {
        const diff = Math.floor((date.getTime() - Date.now()) / 1000);
        if (diff <= 0) return 'due now';
        if (diff < 60) return `in ${diff}s`;
        if (diff < 3600) return `in ${Math.floor(diff / 60)}m`;
        if (diff < 86400) return `in ${Math.floor(diff / 3600)}h`;
        return `in ${Math.floor(diff / 86400)}d`;
    }

    function parseValidDate(val) {
        if (!val || val === 0 || val === '0') return null;
        const d = new Date(val);
        if (isNaN(d.getTime()) || d.getTime() <= 0) return null;
        return d;
    }

    // Renders the "Next Sync" stat card from the soonest upcoming repository;
    // the full list (up to 5) is available as a tooltip.
    function renderNextSync(syncs) {
        const el = document.getElementById('stat-next-sync');
        if (!el) return;
        if (!syncs || syncs.length === 0) {
            el.textContent = 'None';
            el.title = 'No active repositories with a scheduled interval';
            return;
        }
        const validSyncs = syncs.map(s => {
            const d = parseValidDate(s.next_run_at);
            return { name: s.name, date: d };
        });
        const firstValid = validSyncs.find(s => s.date !== null);
        if (!firstValid) {
            el.textContent = 'N/A';
            el.title = 'No valid upcoming sync time available';
            return;
        }
        el.textContent = formatDueIn(firstValid.date);
        el.title = validSyncs.map(s => {
            const dueStr = s.date ? formatDueIn(s.date) : 'N/A';
            return `${s.name}: ${dueStr}`;
        }).join('\n');
    }

    // Renders the "GitHub Rate Limit" stat card. null means no GitHub API call
    // has been observed yet this run, not a genuine 0/0.
    function renderRateLimit(rateLimit) {
        const el = document.getElementById('stat-rate-limit');
        if (!el) return;
        if (!rateLimit) {
            el.textContent = 'N/A';
            el.title = 'No GitHub API activity observed yet';
            return;
        }
        el.textContent = `${rateLimit.remaining}/${rateLimit.limit}`;
        const resetDate = parseValidDate(rateLimit.reset_at);
        if (resetDate) {
            el.title = `Resets ${resetDate.toLocaleTimeString()}`;
        } else {
            el.title = 'Reset time unavailable';
        }
    }

    // Renders the Recent Failures list, each row with a Retry action that
    // re-triggers a clone via the same endpoint the repo page's "Sync Now" uses.
    function renderFailures(failures) {
        const container = document.getElementById('failures-list');
        if (!container) return;

        if (!failures || failures.length === 0) {
            renderEmpty(container, 'No recent failures');
            return;
        }

        container.innerHTML = failures.map(job => {
            const repo = job.repository;
            const repoId = escHtml(repo ? repo.id : job.repository_id);
            const repoName = escHtml(repo ? repo.name : job.repository_id);
            const when = job.completed_at ? escHtml(timeAgo(new Date(job.completed_at))) : '';
            const errMsg = escHtml((job.output_log || 'Unknown error').slice(0, 140));
            return `
            <div class="failure-row" title="${errMsg}">
                <div class="failure-row-main">
                    <span class="failure-row-repo">${repoName}</span>
                    <span class="failure-row-time text-muted text-sm">${when}</span>
                </div>
                <div class="failure-row-error text-muted text-sm">${errMsg}</div>
                <button class="btn btn-icon btn-ghost" title="Retry" onclick="retryFailedJob('${repoId}', this)">
                    <i data-lucide="refresh-cw"></i>
                </button>
            </div>`;
        }).join('');
        lucide.createIcons();
    }

    // Retries a failed job by re-triggering a clone for its repository (the
    // same endpoint the repo detail page's "Sync Now" button uses). Global
    // since it's invoked from innerHTML-built onclick handlers.
    window.retryFailedJob = async (repoId, btn) => {
        if (btn) btn.disabled = true;
        try {
            await apiCall(`/api/v1/repositories/${repoId}/clone`, { method: 'POST' });
            showToast('Retry queued');
            window.fetchStats();
        } catch (error) {
            showToast(error.message || 'Failed to queue retry', 'error');
            if (btn) btn.disabled = false;
        }
    };

    // Renders the low-key Dedupe Savings card; hidden entirely until the first
    // background computation lands (null) or there is simply nothing to report.
    function renderDedupeSavings(savings) {
        const card = document.getElementById('dedupe-savings-card');
        const summary = document.getElementById('dedupe-savings-summary');
        if (!card || !summary) return;
        if (!savings || savings.pool_count === 0) {
            card.style.display = 'none';
            return;
        }
        card.style.display = '';
        const savedGB = (savings.estimated_saved_bytes / (1024 * 1024 * 1024)).toFixed(2);
        const sharedGB = (savings.shared_bytes / (1024 * 1024 * 1024)).toFixed(2);
        summary.textContent = `${savings.pool_count} shared pool${savings.pool_count === 1 ? '' : 's'} `
            + `(${sharedGB} GB) saving an estimated ${savedGB} GB of duplicate storage.`;
    }

    // ------------------------------------------------------------
    // Live Activity Firehose: a single websocket combining progress log lines
    // from every currently-running clone job, tagged by repository. Distinct
    // from the per-repo stream on the repo detail page (see startLiveLogStream)
    // which only ever shows one repository's log.
    // ------------------------------------------------------------
    const FIREHOSE_MAX_LINES = 500;
    // Small deterministic hash so the same repository always gets the same tag
    // color within a session, without the server needing to assign one.
    function repoColor(name) {
        let hash = 0;
        for (let i = 0; i < name.length; i++) {
            hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
        }
        return `hsl(${hash % 360}, 70%, 65%)`;
    }

    function startDashboardFirehose() {
        const consoleEl = document.getElementById('firehose-console');
        const statusEl = document.getElementById('firehose-status');
        if (!consoleEl || !statusEl) return;

        // Bounded, rAF-batched rendering. Auto-scrolls unless the operator has
        // scrolled up to read history — same idea as a terminal: new output
        // doesn't yank you back down mid-read.
        const renderer = createLogRenderer(consoleEl, { maxLines: FIREHOSE_MAX_LINES });

        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = `${protocol}//${window.location.host}/api/v1/dashboard/logs/stream`;

        let ws = null;
        let isTeardown = false;
        let reconnectAttempts = 0;
        let reconnectTimer = null;
        let keepAliveTimer = null;

        window.addEventListener('beforeunload', () => {
            isTeardown = true;
            if (reconnectTimer) clearTimeout(reconnectTimer);
            if (keepAliveTimer) clearInterval(keepAliveTimer);
            if (ws) ws.close();
        });

        function connect() {
            if (isTeardown) return;

            statusEl.className = 'status-badge pending';
            statusEl.textContent = reconnectAttempts > 0 ? 'reconnecting...' : 'connecting...';

            ws = new WebSocket(wsUrl);

            ws.onopen = () => {
                reconnectAttempts = 0;
                statusEl.className = 'status-badge running';
                statusEl.textContent = 'live';

                if (keepAliveTimer) clearInterval(keepAliveTimer);
                keepAliveTimer = setInterval(() => {
                    if (ws && ws.readyState === WebSocket.OPEN) {
                        try {
                            ws.send(JSON.stringify({ type: 'ping' }));
                        } catch (_) {}
                    }
                }, 25000);
            };

            ws.onmessage = (event) => {
                let frame;
                try {
                    frame = JSON.parse(event.data);
                } catch (_) {
                    return;
                }
                if (!frame || frame.type !== 'log' || typeof frame.line !== 'string') return;

                const t = parseValidDate(frame.ts);
                const stamp = t ? t.toTimeString().slice(0, 8) : '';
                const repoName = frame.repository_name || frame.repository_id || 'unknown';
                const color = repoColor(repoName);

                // Built with textContent (no HTML parsing of untrusted text).
                const line = document.createElement('div');
                if (stamp) line.appendChild(document.createTextNode(`[${stamp}] `));
                const tag = document.createElement('span');
                tag.style.color = color;
                tag.style.fontWeight = '600';
                tag.textContent = `[${renderer.truncate(repoName)}]`;
                line.appendChild(tag);
                line.appendChild(document.createTextNode(' ' + renderer.truncate(frame.line)));
                renderer.push(line);
            };

            ws.onerror = () => {
                statusEl.className = 'status-badge error';
                statusEl.textContent = 'error';
            };

            ws.onclose = () => {
                if (keepAliveTimer) {
                    clearInterval(keepAliveTimer);
                    keepAliveTimer = null;
                }
                if (isTeardown) {
                    statusEl.className = 'status-badge synced';
                    statusEl.textContent = 'disconnected';
                    return;
                }
                const delay = Math.min(1000 * Math.pow(2, reconnectAttempts), 30000);
                reconnectAttempts++;
                statusEl.className = 'status-badge pending';
                statusEl.textContent = 'reconnecting...';
                reconnectTimer = setTimeout(connect, delay);
            };
        }

        connect();
    }

    // Initial fetch
    fetchStats();
    startDashboardFirehose();
}

// Config page
const oauthForm = document.getElementById('oauth-form');
if (oauthForm) {
    oauthForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        
        const provider = document.getElementById('provider').value;
        const client_id = document.getElementById('client_id').value;
        const client_secret = document.getElementById('client_secret').value;
        const btn = oauthForm.querySelector('button');
        
        btn.disabled = true;
        
        try {
            const result = await apiCall('/api/v1/config/oauth', {
                method: 'PUT',
                body: JSON.stringify({ provider, client_id, client_secret })
            });
            
            showToast(result.message || 'Settings saved successfully');
            if (client_secret) {
                document.getElementById('client_secret').value = '';
            }
        } catch (error) {
            console.error(error);
        } finally {
            btn.disabled = false;
        }
    });

    async function loadConfig() {
        try {
            const data = await apiCall('/api/v1/config');
            const cfg = data.data;
            if (cfg && cfg.oauth && cfg.oauth.github) {
                document.getElementById('client_id').value = cfg.oauth.github.client_id || '';
            }
            
            // Load Paperbin Quota Settings
            const quotaRes = await apiCall('/api/v1/config/quota');
            if (quotaRes && quotaRes.data) {
                document.getElementById('paperbin_quota_gb').value = quotaRes.data.quota_gb || '50';
            }

            // Load OAuth Integration Status
            try {
                const statusRes = await apiCall('/api/v1/oauth/status');
                if (statusRes && statusRes.data) {
                    const st = statusRes.data;
                    const setupBadge = document.getElementById('github-setup-badge');
                    const connBadge = document.getElementById('github-connection-badge');
                    const desc = document.getElementById('github-status-desc');
                    const icon = document.getElementById('github-status-icon');
                    const connectBtn = document.getElementById('github-connect-btn');
                    const reconnectBtn = document.getElementById('github-reconnect-btn');
                    const scopeInfo = document.getElementById('github-scope-info');
                    const scopeList = document.getElementById('github-scope-list');

                    const syncBtn = document.getElementById('github-sync-repos-btn');

                    if (st.is_configured) {
                        if (setupBadge) {
                            setupBadge.className = 'status-badge synced';
                            setupBadge.textContent = 'App Configured';
                        }
                    } else {
                        if (setupBadge) {
                            setupBadge.className = 'status-badge pending';
                            setupBadge.textContent = 'App Not Configured';
                        }
                    }

                    if (st.is_user_connected) {
                        if (connBadge) {
                            connBadge.className = 'status-badge success';
                            connBadge.textContent = 'Connected as @' + (st.connected_username || 'user');
                        }
                        if (desc) {
                            desc.textContent = 'Account linked to GitHub (' + (st.connected_email || '') + '). Private & public repositories auto-sync on login.';
                        }
                        if (icon) {
                            icon.innerHTML = '<i data-lucide="check-circle" class="text-success"></i>';
                        }
                        if (connectBtn) connectBtn.style.display = 'none';
                        if (reconnectBtn) reconnectBtn.style.display = 'inline-flex';
                        if (syncBtn) syncBtn.style.display = 'inline-flex';
                    } else {
                        if (connBadge) {
                            connBadge.className = 'status-badge cancelled';
                            connBadge.textContent = 'Not Logged In with GitHub';
                        }
                        if (desc) {
                            desc.textContent = st.is_configured 
                                ? 'GitHub App is setup. Log in or connect your GitHub account to sync private and public repositories.' 
                                : 'GitHub Integration is not yet configured. Use automatic setup or enter Client ID & Secret below.';
                        }
                        if (icon) {
                            icon.innerHTML = '<i data-lucide="alert-circle" class="text-warning"></i>';
                        }
                        if (connectBtn) connectBtn.style.display = st.is_configured ? 'inline-flex' : 'none';
                        if (reconnectBtn) reconnectBtn.style.display = 'none';
                        if (syncBtn) syncBtn.style.display = 'none';
                    }

                    if (st.scopes && st.scopes.length > 0) {
                        if (scopeInfo) scopeInfo.style.display = 'block';
                        if (scopeList) scopeList.textContent = st.scopes.join(', ');
                    }
                    if (window.lucide) lucide.createIcons();
                }
            } catch (e) {
                console.error('Failed to load OAuth status:', e);
            }
        } catch (error) {
            console.error('Failed to load configuration:', error);
        }
    }

    window.syncGitHubReposNow = function() {
        showToast('Syncing repositories from GitHub...', 'info');
        window.location.href = '/api/v1/oauth/github/login?setup=1';
    };

    window.changePassword = async function(e) {
        e.preventDefault();
        
        const old_password = document.getElementById('old_password').value;
        const new_password = document.getElementById('new_password').value;
        const confirm_password = document.getElementById('confirm_password').value;
        
        if (new_password !== confirm_password) {
            showToast('New passwords do not match.', 'error');
            return;
        }
        
        const btn = e.target.querySelector('button[type="submit"]');
        const originalContent = btn.innerHTML;
        
        try {
            btn.innerHTML = '<i class="lucide lucide-loader animate-spin"></i><span>Saving...</span>';
            btn.disabled = true;

            // Route through the shared apiCall wrapper so auth/credentials and
            // error parsing match every other request.
            await apiCall('/api/v1/auth/change-password', {
                method: 'POST',
                body: JSON.stringify({ old_password, new_password })
            });

            // Changing the password invalidates every existing session (including
            // this one), so the current cookie is no longer valid — send the user
            // to the login page to re-authenticate instead of just resetting the form.
            showToast('Password changed. Please sign in again.', 'success');
            setTimeout(() => { window.location.href = '/login'; }, 1000);
        } catch (err) {
            // apiCall already surfaced the error via a toast.
            console.error('Password change error:', err);
            btn.innerHTML = originalContent;
            btn.disabled = false;
        }
    };

    window.saveQuotaConfig = async function(e) {
        e.preventDefault();
        const quotaGB = document.getElementById('paperbin_quota_gb').value;
        const btn = document.querySelector('#quota-form button');
        
        btn.disabled = true;
        try {
            const result = await apiCall('/api/v1/config/quota', {
                method: 'PUT',
                body: JSON.stringify({ quota_gb: quotaGB })
            });
            showToast(result.message || 'Quota settings saved successfully');
        } catch (error) {
            console.error(error);
        } finally {
            btn.disabled = false;
        }
    };

    window.registerGitHubAppAutomatically = async function() {
        const origin = window.location.origin;
        
        // Clean hostname (alphanumeric and hyphens only) and generate a random 5-character suffix for uniqueness
        const hostClean = window.location.hostname.replace(/[^a-zA-Z0-9-]/g, '-');
        const rand = Math.random().toString(36).substring(2, 7);
        
        let name;
        const hostLower = hostClean.toLowerCase();
        if (hostLower === 'localhost' || hostLower === '127-0-0-1' || hostLower === '::1' || !hostLower) {
            name = "GitDuppy-" + rand;
        } else {
            // Truncate host part to keep the final name strictly under GitHub's 34-character limit:
            // "GitDuppy-" (9 chars) + "-" (1 char) + hostPart + "-" (1 char) + rand (5 chars) = 16 chars overhead
            const maxHostLen = 34 - 16;
            const hostPart = hostClean.substring(0, maxHostLen);
            name = "GitDuppy-" + hostPart + "-" + rand;
        }

        const manifest = {
            name: name,
            url: origin,
            description: "GitDuppy mirrors your GitHub repositories (code, wikis, issues, PRs and releases) to this self-hosted instance. It requests read-only access and never writes to your repositories.",
            redirect_url: origin + "/api/v1/oauth/github/manifest-callback",
            callback_url: origin + "/api/v1/oauth/github/callback",
            request_oauth_on_install: true,
            setup_url: origin + "/config",
            public: false,
            default_permissions: {
                metadata: "read",
                contents: "read",
                issues: "read",
                pull_requests: "read",
                statuses: "read"
            },
            default_events: []
        };

        const manifestInput = document.getElementById('github-manifest-input');
        const manifestForm = document.getElementById('github-manifest-form');
        if (!manifestInput || !manifestForm) {
            showToast('Failed to find automatic registration form.', 'error');
            return;
        }
        manifestInput.value = JSON.stringify(manifest);

        // GitHub's App-manifest endpoint (github.com/settings/apps/new) requires an
        // authenticated github.com session. When the manifest is POSTed while signed
        // out, GitHub discards the form body during its login redirect and renders a
        // 500 error. We cannot sign the user in to GitHub from here — creating this
        // App is precisely what would grant us OAuth (chicken-and-egg) — so make sure
        // they are signed in to GitHub before submitting.
        const signedIn = await modernConfirm({
            title: 'Create GitHub App',
            message: 'A GitHub App will be created on your GitHub account.\n\n' +
                'You must be signed in to GitHub.com in this browser first, otherwise GitHub returns a 500 error.\n\n' +
                'Continue only if you are already signed in to GitHub.',
            okText: "I'm signed in — continue",
            cancelText: 'Open GitHub sign-in'
        });
        if (!signedIn) {
            window.open('https://github.com/login', '_blank', 'noopener');
            showToast('Sign in to GitHub, then click "Register GitHub App Automatically" again.', 'success');
            return;
        }

        // Obtain a one-time setup nonce bound to our session. GitHub echoes the
        // ?state value back to manifest-callback, where it is validated to
        // prevent CSRF-driven credential injection.
        try {
            const setupRes = await apiCall('/api/v1/oauth/github/manifest-setup', { method: 'POST' });
            const state = setupRes && setupRes.data ? setupRes.data.state : '';
            if (!state) {
                showToast('Failed to initialize GitHub App setup.', 'error');
                return;
            }
            manifestForm.action = 'https://github.com/settings/apps/new?state=' + encodeURIComponent(state);
        } catch (e) {
            return; // apiCall already surfaced the error
        }
        manifestForm.submit();
    };

    // Load active settings on configuration page load
    loadConfig();
}

// Handle URL parameters for success/error messages from automated setup redirection.
// Runs on every page since the post-setup login flow now lands on the dashboard.
(function handleSetupRedirectParams() {
    const urlParams = new URLSearchParams(window.location.search);
    if (urlParams.has('success')) {
        if (urlParams.get('success') === 'github_setup') {
            showToast('GitHub App registered and login completed!', 'success');
        }
        window.history.replaceState({}, document.title, window.location.pathname);
    } else if (urlParams.has('error')) {
        const errorVal = urlParams.get('error');
        const errMsg = errorVal ? errorVal.replace(/_/g, ' ') : 'unknown error';
        showToast('Configuration failed: ' + errMsg, 'error');
        window.history.replaceState({}, document.title, window.location.pathname);
    }
})();

// ============================================================
// MAINTENANCE MODE (global banner + dashboard toggle)
// ============================================================
function applyMaintenanceState(enabled) {
    const banner = document.getElementById('maintenance-banner');
    if (banner) {
        banner.style.display = enabled ? 'flex' : 'none';
        if (enabled && window.lucide) lucide.createIcons();
    }
    const sw = document.getElementById('maintenance-switch');
    if (sw) sw.checked = enabled;
}

async function refreshMaintenanceState() {
    if (!document.getElementById('maintenance-banner') && !document.getElementById('maintenance-switch')) return;
    try {
        const res = await fetch('/api/v1/config/maintenance', { headers: { 'Content-Type': 'application/json' } });
        if (!res.ok) return;
        const data = await res.json();
        applyMaintenanceState(!!(data.data && data.data.enabled));
    } catch (e) { /* silent — banner just stays hidden */ }
}

window.toggleMaintenanceMode = async function(enabled) {
    try {
        const result = await apiCall('/api/v1/config/maintenance', {
            method: 'PUT',
            body: JSON.stringify({ enabled })
        });
        applyMaintenanceState(enabled);
        showToast(result.message || (enabled ? 'Maintenance mode enabled' : 'Maintenance mode disabled'), 'success');
    } catch (error) {
        // Revert the switch on failure (e.g. non-admin user).
        const sw = document.getElementById('maintenance-switch');
        if (sw) sw.checked = !enabled;
    }
};

refreshMaintenanceState();

// Add simple CSS for spinner animation + the modern confirm modal
const style = document.createElement('style');
style.innerHTML = `
    .spin { animation: spin 1s linear infinite; }
    @keyframes spin { 100% { transform: rotate(360deg); } }
    .text-center { text-align: center; }
    .py-4 { padding-top: 16px; padding-bottom: 16px; }

    .mc-overlay {
        position: fixed; inset: 0; z-index: 10000;
        display: flex; align-items: center; justify-content: center; padding: 20px;
        background: rgba(6, 8, 16, 0.55);
        backdrop-filter: blur(7px) saturate(120%);
        -webkit-backdrop-filter: blur(7px) saturate(120%);
        opacity: 0; transition: opacity .18s ease;
    }
    .mc-overlay.mc-visible { opacity: 1; }
    .mc-dialog {
        width: 100%; max-width: 440px; box-sizing: border-box;
        background: linear-gradient(160deg, rgba(34, 38, 60, 0.97), rgba(20, 22, 38, 0.97));
        border: 1px solid rgba(255, 255, 255, 0.09);
        border-radius: 16px;
        box-shadow: 0 24px 60px -12px rgba(0, 0, 0, 0.6), inset 0 1px 0 rgba(255, 255, 255, 0.05);
        padding: 24px;
        color: #eceefb;
        font-family: inherit;
        transform: translateY(14px) scale(.97);
        transition: transform .2s cubic-bezier(.2, .8, .2, 1);
    }
    .mc-overlay.mc-visible .mc-dialog { transform: translateY(0) scale(1); }
    .mc-head { display: flex; align-items: center; gap: 14px; margin-bottom: 14px; }
    .mc-icon {
        width: 44px; height: 44px; flex: 0 0 auto; border-radius: 12px;
        display: flex; align-items: center; justify-content: center;
        background: rgba(56, 132, 255, 0.16); color: #6aa8ff;
    }
    .mc-icon.mc-danger-icon { background: rgba(255, 86, 86, 0.16); color: #ff7a7a; }
    .mc-icon svg { width: 22px; height: 22px; }
    .mc-title { margin: 0; font-size: 1.08rem; font-weight: 650; letter-spacing: .2px; }
    .mc-body { font-size: .9rem; line-height: 1.6; color: #b7bcd0; margin: 0 0 22px; white-space: pre-line; }
    .mc-actions { display: flex; justify-content: flex-end; gap: 10px; }
    .mc-btn {
        appearance: none; border: 0; cursor: pointer; font-family: inherit;
        padding: 9px 20px; border-radius: 10px; font-size: .875rem; font-weight: 600;
        transition: transform .1s ease, filter .12s ease, background .12s ease;
    }
    .mc-btn:active { transform: translateY(1px); }
    .mc-btn:focus-visible { outline: 2px solid #6aa8ff; outline-offset: 2px; }
    .mc-btn-cancel { background: rgba(255, 255, 255, 0.08); color: #d3d7e6; }
    .mc-btn-cancel:hover { background: rgba(255, 255, 255, 0.14); }
    .mc-btn-ok { background: linear-gradient(135deg, #38bdf8, #2f7bf6); color: #04121f; }
    .mc-btn-ok:hover { filter: brightness(1.08); }
    .mc-btn-danger { background: linear-gradient(135deg, #ff6b6b, #e23a3a); color: #fff; }
    .mc-btn-danger:hover { filter: brightness(1.08); }
`;
document.head.appendChild(style);

// modernConfirm shows a styled, promise-based confirmation modal in place of the
// unstyleable native confirm(). Resolves true on confirm, false on cancel/Escape.
function modernConfirm({ title = 'Please confirm', message = '', okText = 'OK', cancelText = 'Cancel', danger = false } = {}) {
    return new Promise((resolve) => {
        const infoIcon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>';
        const dangerIcon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>';

        const overlay = document.createElement('div');
        overlay.className = 'mc-overlay';
        overlay.innerHTML = `
            <div class="mc-dialog" role="alertdialog" aria-modal="true">
                <div class="mc-head">
                    <div class="mc-icon ${danger ? 'mc-danger-icon' : ''}">${danger ? dangerIcon : infoIcon}</div>
                    <h3 class="mc-title"></h3>
                </div>
                <div class="mc-body"></div>
                <div class="mc-actions">
                    <button type="button" class="mc-btn mc-btn-cancel"></button>
                    <button type="button" class="mc-btn ${danger ? 'mc-btn-danger' : 'mc-btn-ok'}"></button>
                </div>
            </div>`;

        // Set all user-provided text via textContent to avoid HTML injection.
        overlay.querySelector('.mc-title').textContent = title;
        overlay.querySelector('.mc-body').textContent = message;
        const okBtn = overlay.querySelector('.mc-btn-ok, .mc-btn-danger');
        const cancelBtn = overlay.querySelector('.mc-btn-cancel');
        okBtn.textContent = okText;
        cancelBtn.textContent = cancelText;

        function close(result) {
            overlay.classList.remove('mc-visible');
            document.removeEventListener('keydown', onKey);
            setTimeout(() => overlay.remove(), 200);
            resolve(result);
        }
        function onKey(e) {
            if (e.key === 'Escape') close(false);
            else if (e.key === 'Enter') close(true);
        }
        okBtn.addEventListener('click', () => close(true));
        cancelBtn.addEventListener('click', () => close(false));
        overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(false); });
        document.addEventListener('keydown', onKey);

        document.body.appendChild(overlay);
        requestAnimationFrame(() => { overlay.classList.add('mc-visible'); okBtn.focus(); });
    });
}

// ============================================================
// REPOSITORY LIST PAGE (/repos)
// ============================================================
const reposGrid = document.getElementById('repos-grid');
if (reposGrid) {
    let allRepos = [];

    async function loadRepos(opts = {}) {
        renderLoading(reposGrid, 'Loading repositories...');
        try {
            // Post-action reloads pass { fresh: true } to bypass the short GET
            // cache so a just-added repo shows up immediately.
            const data = await apiCall('/api/v1/repositories?per_page=100', { fresh: opts.fresh === true });
            allRepos = data.data || [];
            renderRepos(allRepos);
        } catch (e) {
            renderError(reposGrid, e.message || 'Failed to load repositories.', () => loadRepos({ fresh: true }));
        }
    }

    function renderRepos(repos) {
        const empty = document.getElementById('repos-empty');
        if (!repos.length) {
            reposGrid.innerHTML = '';
            if (empty) empty.style.display = '';
            return;
        }
        if (empty) empty.style.display = 'none';

        reposGrid.innerHTML = repos.map(repo => {
            const status = repo.last_clone_status || repo.status || 'pending';
            const statusLabel = status === 'success' ? 'synced' : status;
            const lastSync = repo.last_clone_at ? timeAgo(new Date(repo.last_clone_at)) : 'Never';
            const desc = repo.description ? escHtml(repo.description) : '<span class="text-muted">No description</span>';
            return `
            <div class="repo-card glass-panel" onclick="window.location.href='/repos/${encodeURIComponent(repo.id)}'">
                <div class="repo-card-header">
                    <div class="repo-card-name" title="${escHtml(repo.name)}">
                        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4"/><path d="M9 18c-4.51 2-5-2-7-2"/></svg>
                        <span>${escHtml(repo.name)}</span>
                    </div>
                    <div class="repo-card-badges">
                        ${visibilityBadge(repo.visibility)}
                        <span class="status-badge ${statusLabel}">${statusLabel}</span>
                        <button class="btn btn-secondary btn-sm sync-card-btn" onclick="event.stopPropagation(); triggerSyncNow(${jsArg(repo.id)}, this)" title="Sync Now" style="padding:4px 8px; border-radius:4px; height:24px; display:inline-flex; align-items:center; justify-content:center;">
                            <i data-lucide="refresh-cw" style="width:12px; height:12px;"></i>
                        </button>
                    </div>
                </div>
                <p class="repo-card-desc">${desc}</p>
                <div class="repo-card-footer">
                    <span title="Branch">
                        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>
                        ${escHtml(repo.branch)}
                    </span>
                    <span title="Last synced">
                        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
                        ${lastSync}
                    </span>
                </div>
            </div>`;
        }).join('');
    }

    window.filterRepos = function(q) {
        const filtered = allRepos.filter(r =>
            r.name.toLowerCase().includes(q.toLowerCase()) ||
            (r.description || '').toLowerCase().includes(q.toLowerCase())
        );
        renderRepos(filtered);
    };

    let isPaperbinView = false;

    window.togglePaperbinView = async function() {
        isPaperbinView = !isPaperbinView;
        const title = document.getElementById('repos-page-title');
        const desc = document.getElementById('repos-page-desc');
        const activeContainer = document.getElementById('repos-container');
        const paperbinContainer = document.getElementById('paperbin-container');
        const toggleBtn = document.getElementById('paperbin-toggle-btn');
        const searchWrap = document.getElementById('repo-search-wrap');
        
        if (isPaperbinView) {
            title.textContent = 'Paperbin';
            desc.textContent = 'Restore deleted repositories and branches (retained for 30 days).';
            activeContainer.style.display = 'none';
            paperbinContainer.style.display = 'block';
            searchWrap.style.display = 'none';
            
            toggleBtn.className = 'btn btn-secondary';
            toggleBtn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg><span id="paperbin-btn-text">Back to Active</span>';
            
            await loadPaperbin();
        } else {
            title.textContent = 'Repositories';
            desc.textContent = 'All mirrored git repositories.';
            activeContainer.style.display = 'block';
            paperbinContainer.style.display = 'none';
            searchWrap.style.display = 'block';
            
            toggleBtn.className = 'btn btn-secondary';
            toggleBtn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg><span id="paperbin-btn-text">Paperbin</span>';
            
            await loadRepos();
        }
    };

    async function loadPaperbin() {
        const deletedReposGrid = document.getElementById('deleted-repos-grid');
        const deletedReposEmpty = document.getElementById('deleted-repos-empty');
        const deletedBranchesBody = document.getElementById('deleted-branches-body');
        const deletedBranchesEmpty = document.getElementById('deleted-branches-empty');
        const deletedBranchesTable = document.getElementById('deleted-branches-table');
        
        deletedReposGrid.innerHTML = '<div class="repo-skeleton glass-panel"></div>';
        deletedBranchesBody.innerHTML = '<tr><td colspan="5" class="text-center py-4 text-muted">Loading pruned branches...</td></tr>';
        
        try {
            // Always fresh: this view is reloaded right after restore/purge
            // actions, so a stale cached copy would show already-removed items.
            const data = await apiCall('/api/v1/repositories/paperbin', { fresh: true });
            const payload = data.data || { repositories: [], branches: [] };
            
            // Render Deleted Repositories
            const repos = payload.repositories || [];
            if (repos.length === 0) {
                deletedReposGrid.innerHTML = '';
                deletedReposEmpty.style.display = 'block';
            } else {
                deletedReposEmpty.style.display = 'none';
                deletedReposGrid.innerHTML = repos.map(repo => {
                    const deletedDate = repo.deleted_at ? new Date(repo.deleted_at).toLocaleDateString() : 'Unknown';
                    const desc = repo.description ? escHtml(repo.description) : '<span class="text-muted">No description</span>';
                    return `
                    <div class="repo-card glass-panel paperbin-card" style="cursor: default;">
                        <div class="repo-card-header">
                            <div class="repo-card-name">
                                <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4"/><path d="M9 18c-4.51 2-5-2-7-2"/></svg>
                                ${escHtml(repo.name)}
                            </div>
                            <span class="status-badge error">deleted</span>
                        </div>
                        <p class="repo-card-desc">${desc}</p>
                        <div class="repo-card-footer mt-4" style="display:flex; justify-content:space-between; align-items:center; width:100%;">
                            <span class="text-muted text-sm" style="display:flex; align-items:center; gap:6px;">
                                <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
                                Deleted: ${deletedDate}
                            </span>
                            <div class="card-actions" style="display:flex; gap:8px;">
                                <button class="btn btn-secondary btn-sm" onclick="restoreRepo(${jsArg(repo.id)})">
                                    <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/></svg>
                                    <span>Restore</span>
                                </button>
                                <button class="btn btn-danger btn-sm" onclick="deleteRepoPermanent(${jsArg(repo.id)}, ${jsArg(repo.name)})">
                                    <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>
                                    <span>Purge</span>
                                </button>
                            </div>
                        </div>
                    </div>`;
                }).join('');
            }
            
            // Render Deleted Branches
            const branches = payload.branches || [];
            if (branches.length === 0) {
                deletedBranchesBody.innerHTML = '';
                deletedBranchesTable.style.display = 'none';
                deletedBranchesEmpty.style.display = 'block';
            } else {
                deletedBranchesEmpty.style.display = 'none';
                deletedBranchesTable.style.display = 'table';
                deletedBranchesBody.innerHTML = branches.map(br => {
                    const prunedDate = br.deleted_at ? new Date(br.deleted_at).toLocaleDateString() + ' ' + new Date(br.deleted_at).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'}) : 'Unknown';
                    const parentName = escHtml(br.repository ? br.repository.name : 'Unknown Repository');
                    const shortSHA = escHtml(br.commit_sha ? br.commit_sha.substring(0, 7) : 'Unknown');
                    return `
                    <tr>
                        <td style="font-weight:600; color:var(--primary); padding-left: 24px;">
                            <div style="display:flex; align-items:center; gap:8px;">
                                <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>
                                ${escHtml(br.branch_name)}
                            </div>
                        </td>
                        <td>${parentName}</td>
                        <td><code class="commit-sha" style="cursor:default;">${shortSHA}</code></td>
                        <td>${prunedDate}</td>
                        <td class="text-right" style="text-align: right; padding-right: 24px;">
                            <div style="display:inline-flex; gap:8px;">
                                <button class="btn btn-secondary btn-sm" onclick="restoreBranch(${jsArg(br.repository_id)}, ${jsArg(br.id)}, ${jsArg(br.branch_name)})">
                                    <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/></svg>
                                    <span>Restore</span>
                                </button>
                                <button class="btn btn-danger btn-sm" onclick="deleteBranchPermanent(${jsArg(br.repository_id)}, ${jsArg(br.id)}, ${jsArg(br.branch_name)})">
                                    <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>
                                    <span>Purge</span>
                                </button>
                            </div>
                        </td>
                    </tr>`;
                }).join('');
            }
            
            lucide.createIcons();
        } catch (e) {
            deletedReposGrid.innerHTML = '<p class="text-muted">Failed to load paperbin contents.</p>';
            deletedBranchesBody.innerHTML = '<tr><td colspan="5" class="text-center py-4 text-muted">Failed to load pruned branches.</td></tr>';
        }
    }

    window.restoreRepo = async function(id) {
        if (await modernConfirm({ title: 'Restore repository', message: 'Are you sure you want to restore this repository?', okText: 'Restore' })) {
            try {
                await apiCall(`/api/v1/repositories/${id}/restore`, { method: 'POST' });
                showToast('Repository restored successfully', 'success');
                await loadPaperbin();
            } catch (e) {
                showToast('Failed to restore repository: ' + e.message, 'error');
            }
        }
    };

    window.deleteRepoPermanent = async function(id, name) {
        if (await modernConfirm({ title: 'Permanently delete repository', message: `This will permanently delete repository "${name}" and all its cloned files on disk.\n\nThis action CANNOT be undone.`, okText: 'Delete permanently', danger: true })) {
            try {
                await apiCall(`/api/v1/repositories/${id}/force`, { method: 'DELETE' });
                showToast('Repository permanently deleted', 'success');
                await loadPaperbin();
            } catch (e) {
                showToast('Failed to delete repository permanently: ' + e.message, 'error');
            }
        }
    };

    window.restoreBranch = async function(repoId, branchId, name) {
        if (await modernConfirm({ title: 'Restore branch', message: `Are you sure you want to restore the branch "${name}"?`, okText: 'Restore' })) {
            try {
                await apiCall(`/api/v1/repositories/${repoId}/paperbin/branches/${branchId}/restore`, { method: 'POST' });
                showToast(`Branch "${name}" restored successfully`, 'success');
                await loadPaperbin();
            } catch (e) {
                showToast('Failed to restore branch: ' + e.message, 'error');
            }
        }
    };

    window.deleteBranchPermanent = async function(repoId, branchId, name) {
        if (await modernConfirm({ title: 'Permanently delete branch', message: `Permanently delete branch "${name}" from the paperbin?\n\nThis action CANNOT be undone.`, okText: 'Delete permanently', danger: true })) {
            try {
                await apiCall(`/api/v1/repositories/${repoId}/paperbin/branches/${branchId}`, { method: 'DELETE' });
                showToast(`Branch "${name}" permanently deleted from paperbin`, 'success');
                await loadPaperbin();
            } catch (e) {
                showToast('Failed to delete branch: ' + e.message, 'error');
            }
        }
    };

    window.openAddRepoModal = function() {
        document.getElementById('add-repo-modal').style.display = 'flex';
    };

    window.closeAddRepoModal = function() {
        document.getElementById('add-repo-modal').style.display = 'none';
        document.getElementById('add-repo-form').reset();
        toggleAddAuthFields('none');
    };

    window.toggleAddAuthFields = function(val) {
        document.getElementById('add-auth-token-fields').style.display = val === 'https' ? 'block' : 'none';
        document.getElementById('add-auth-ssh-fields').style.display = val === 'ssh' ? 'block' : 'none';
    };

    window.submitAddRepo = async function(e) {
        e.preventDefault();
        const payload = {
            name: document.getElementById('add-repo-name').value,
            url: document.getElementById('add-repo-url').value,
            branch: document.getElementById('add-repo-branch').value,
            auth_type: document.getElementById('add-repo-auth').value,
            clone_interval_minutes: parseInt(document.getElementById('add-repo-interval').value),
            retention_days: parseInt(document.getElementById('add-repo-retention').value),
            lfs_enabled: document.getElementById('add-repo-lfs').checked,
            mirror_wiki: document.getElementById('add-repo-wiki').checked,
            mirror_issues: document.getElementById('add-repo-issues').checked,
            mirror_pull_requests: document.getElementById('add-repo-prs').checked,
            mirror_releases: document.getElementById('add-repo-releases').checked
        };
        
        if (payload.auth_type === 'https') {
            payload.credentials = {
                token: document.getElementById('add-repo-token').value
            };
        } else if (payload.auth_type === 'ssh') {
            payload.credentials = {
                ssh_key: document.getElementById('add-repo-sshkey').value
            };
        }

        try {
            await apiCall('/api/v1/repositories', {
                method: 'POST',
                body: JSON.stringify(payload)
            });
            showToast('Repository added successfully');
            closeAddRepoModal();
            loadRepos({ fresh: true });
        } catch (error) {
            console.error(error);
        }
    };

    window.triggerSyncNow = async function(id, btn) {
        const originalHTML = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = '<svg class="spin" xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/></svg>';
        try {
            await apiCall(`/api/v1/repositories/${id}/clone`, { method: 'POST' });
            showToast('Sync job queued successfully');
        } catch (error) {
            console.error(error);
        } finally {
            btn.innerHTML = originalHTML;
            btn.disabled = false;
        }
    };

    loadRepos();
}

// ============================================================
// JOBS LIST PAGE (/jobs)
// ============================================================
const jobsPageTable = document.getElementById('jobs-page-table');
if (jobsPageTable) {
    const jobsPageBody = document.getElementById('jobs-page-body');
    let jobsPage = 1;
    const jobsPerPage = 20;
    let jobsTotalPages = 1;

    function buildJobsQuery() {
        const params = new URLSearchParams();
        params.set('page', jobsPage);
        params.set('per_page', jobsPerPage);
        const repoId = document.getElementById('jobs-filter-repo').value;
        const status = document.getElementById('jobs-filter-status').value;
        const trigger = document.getElementById('jobs-filter-trigger').value;
        if (repoId) params.set('repository_id', repoId);
        if (status) params.set('status', status);
        if (trigger) params.set('trigger_type', trigger);
        return params.toString();
    }

    function updateJobsPagination(meta) {
        meta = meta || {};
        const total = meta.total || 0;
        const page = meta.page || jobsPage;
        const totalPages = meta.total_pages || 1;
        jobsTotalPages = totalPages;
        document.getElementById('jobs-total-label').textContent = `${total} job${total === 1 ? '' : 's'} total`;
        document.getElementById('jobs-page-label').textContent = `Page ${page} of ${totalPages}`;
        document.getElementById('jobs-prev-btn').disabled = page <= 1;
        document.getElementById('jobs-next-btn').disabled = page >= totalPages;
    }

    function renderJobsPageRows(jobs) {
        if (!jobs || jobs.length === 0) {
            renderEmpty(jobsPageBody, 'No jobs found.', { colspan: 6 });
            return;
        }

        jobsPageBody.innerHTML = jobs.map(job => {
            const repoId = job.repository ? job.repository.id : job.repository_id;
            const repoName = escHtml(job.repository ? job.repository.name : job.repository_id);
            const status = job.status || 'pending';
            const statusLabel = status.charAt(0).toUpperCase() + status.slice(1);
            const trigger = escHtml(job.trigger_type || '-');
            const started = job.started_at ? new Date(job.started_at).toLocaleString() : '-';

            // Duration: completed jobs use started_at..completed_at; a still-running
            // job uses started_at..now (same approach as the dashboard timeline).
            let duration = '-';
            if (job.started_at) {
                const end = job.completed_at ? new Date(job.completed_at) : (status === 'running' ? new Date() : null);
                if (end) {
                    const secs = (end - new Date(job.started_at)) / 1000;
                    if (secs >= 0) duration = secs.toFixed(1) + 's';
                }
            }

            const canCancel = status === 'pending' || status === 'running';
            const cancelBtn = canCancel
                ? `<button class="btn btn-secondary btn-sm" onclick="cancelJobFromList(${jsArg(job.id)}, this)" title="Cancel job"><i data-lucide="x-circle"></i></button>`
                : '';

            return `
            <tr>
                <td>${repoId ? `<a href="/repos/${encodeURIComponent(repoId)}">${repoName}</a>` : repoName}</td>
                <td>${trigger}</td>
                <td><span class="status-badge ${escHtml(status)}">${escHtml(statusLabel)}</span></td>
                <td>${started}</td>
                <td>${duration}</td>
                <td class="text-right" style="text-align:right; padding-right:24px;">
                    <div style="display:inline-flex; gap:6px;">
                        <button class="btn btn-secondary btn-sm" onclick="viewJobLogs(${jsArg(job.id)})" title="View logs"><i data-lucide="file-text"></i></button>
                        ${cancelBtn}
                    </div>
                </td>
            </tr>`;
        }).join('');

        if (window.lucide) lucide.createIcons();
    }

    window.loadJobsPage = async function(opts = {}) {
        renderLoading(jobsPageBody, 'Loading jobs...', { colspan: 6 });
        document.getElementById('jobs-prev-btn').disabled = true;
        document.getElementById('jobs-next-btn').disabled = true;
        try {
            const query = buildJobsQuery();
            const res = await apiCall(`/api/v1/clone-jobs?${query}`, { fresh: opts.fresh === true });
            renderJobsPageRows(res.data || []);
            updateJobsPagination(res.meta);
        } catch (e) {
            renderError(jobsPageBody, e.message || 'Failed to load jobs.', () => loadJobsPage({ fresh: true }), { colspan: 6 });
        }
    };

    window.onJobsFilterChange = function() {
        jobsPage = 1;
        loadJobsPage({ fresh: true });
    };

    window.changeJobsPage = function(delta) {
        const next = jobsPage + delta;
        if (next < 1 || next > jobsTotalPages) return;
        jobsPage = next;
        loadJobsPage();
    };

    window.viewJobLogs = async function(jobId) {
        const modal = document.getElementById('job-logs-modal');
        const title = document.getElementById('job-logs-title');
        const content = document.getElementById('job-logs-content');
        title.textContent = 'Job Logs';
        content.textContent = 'Loading...';
        modal.style.display = 'flex';
        try {
            const res = await apiCall(`/api/v1/clone-jobs/${encodeURIComponent(jobId)}`, { fresh: true });
            const job = res.data || {};
            const repoName = job.repository ? job.repository.name : jobId;
            title.textContent = `Job Logs — ${repoName}`;
            content.textContent = (job.output_log && job.output_log.trim())
                ? job.output_log
                : 'No logs recorded for this job yet.';
        } catch (e) {
            content.textContent = e.message || 'Failed to load job logs.';
        }
    };

    window.closeJobLogsModal = function() {
        document.getElementById('job-logs-modal').style.display = 'none';
    };

    window.cancelJobFromList = async function(jobId, btn) {
        const ok = await modernConfirm({
            title: 'Cancel Job',
            message: 'Cancel this clone job? This cannot be undone.',
            okText: 'Cancel Job',
            cancelText: 'Keep Running',
            danger: true
        });
        if (!ok) return;

        btn.disabled = true;
        try {
            await apiCall(`/api/v1/clone-jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
            showToast('Job cancelled');
            loadJobsPage({ fresh: true });
        } catch (e) {
            btn.disabled = false;
        }
    };

    async function loadJobsFilterRepos() {
        const select = document.getElementById('jobs-filter-repo');
        try {
            const res = await apiCall('/api/v1/repositories?per_page=100');
            const repos = (res.data || []).slice().sort((a, b) => a.name.localeCompare(b.name));
            select.innerHTML = '<option value="">All repositories</option>' +
                repos.map(r => `<option value="${escHtml(r.id)}">${escHtml(r.name)}</option>`).join('');
        } catch (e) {
            console.error('Failed to load repositories for job filter:', e);
        }
    }

    loadJobsFilterRepos();
    loadJobsPage();
}

// ============================================================
// REPOSITORY BROWSER PAGE (/repos/:id)
// ============================================================
const repoBrowser = document.getElementById('repo-browser');
if (repoBrowser) {
    const REPO_ID = repoBrowser.dataset.repoId;
    let currentRef = '';
    let currentPath = '';
    let currentCommitSha = '';
    let allRefs = [];

    let logWS = null;
    let logRenderer = null;
    function startLiveLogStream(id) {
        if (logWS) {
            logWS.close();
        }

        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = `${protocol}//${window.location.host}/api/v1/repositories/${id}/logs/stream`;
        
        const logsPanel = document.getElementById('live-logs-panel');
        const logsConsole = document.getElementById('live-logs-console');
        const logsStatus = document.getElementById('live-logs-status');

        if (!logsPanel || !logsConsole || !logsStatus) return;

        logsPanel.style.display = 'block';
        // One renderer per console (it owns the scroll listener); reset it for
        // each new stream so the previous run's lines are cleared.
        if (!logRenderer) logRenderer = createLogRenderer(logsConsole, { maxLines: 2000 });
        logRenderer.clear();
        logsStatus.className = 'status-badge warning';
        logsStatus.textContent = 'streaming...';

        logWS = new WebSocket(wsUrl);
        
        logWS.onmessage = (event) => {
            // Ignore late frames from a stream that has since been replaced.
            if (event.target !== logWS) return;
            // Item 76: log lines arrive as JSON frames {type:"log", ts, line}.
            // Render "[HH:MM:SS] line" from the timestamp; fall back to the raw
            // payload for anything unparseable or of an unknown frame type so a
            // future/unexpected frame is still visible rather than dropped.
            let text;
            try {
                const frame = JSON.parse(event.data);
                if (frame && frame.type === 'log' && typeof frame.line === 'string') {
                    const t = frame.ts ? new Date(frame.ts) : null;
                    const stamp = (t && !isNaN(t.getTime())) ? t.toTimeString().slice(0, 8) : '';
                    text = stamp ? `[${stamp}] ${frame.line}` : frame.line;
                } else {
                    text = event.data;
                }
            } catch (_) {
                text = event.data;
            }
            logRenderer.pushText(text);
        };

        logWS.onerror = (event) => {
            if (event.target !== logWS) return; // replaced stream
            logsStatus.className = 'status-badge error';
            logsStatus.textContent = 'error';
        };

        logWS.onclose = (event) => {
            if (event.target !== logWS) return; // replaced stream
            logsStatus.className = 'status-badge success';
            logsStatus.textContent = 'idle';
        };
    }

    window.syncRepoNow = async function() {
        const btn = document.getElementById('sync-now-btn');
        const originalHTML = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = '<svg class="spin" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/></svg> <span>Syncing...</span>';
        
        try {
            await apiCall(`/api/v1/repositories/${REPO_ID}/clone`, { method: 'POST' });
            showToast('Sync job queued successfully');
            startLiveLogStream(REPO_ID);
        } catch (error) {
            console.error(error);
        } finally {
            btn.innerHTML = originalHTML;
            btn.disabled = false;
        }
    };

    window.downloadRepoZip = function() {
        window.location.href = `/api/v1/repositories/${REPO_ID}/download?ref=${encodeURIComponent(currentRef)}`;
    };

    async function initRepoBrowser() {
        // Load repo metadata
        try {
            const data = await apiCall(`/api/v1/repositories/${REPO_ID}`);
            const repo = data.data;
            document.getElementById('repo-name-title').textContent = repo.name;
            document.getElementById('repo-description').textContent = repo.description || '';
            const badge = document.getElementById('repo-status-badge');
            const status = repo.last_clone_status || repo.status || 'pending';
            badge.className = `status-badge ${status === 'success' ? 'synced' : status}`;
            badge.textContent = status === 'success' ? 'synced' : status;
            badge.insertAdjacentHTML('afterend', visibilityBadge(repo.visibility));
            currentRef = repo.branch || 'main';
            document.getElementById('current-branch-label').textContent = currentRef;

            if (status === 'cloning' || status === 'pending') {
                startLiveLogStream(REPO_ID);
            }
        } catch (e) {
            document.getElementById('repo-name-title').textContent = 'Repository';
        }

        // Load refs
        try {
            const data = await apiCall(`/api/v1/repositories/${REPO_ID}/refs`);
            allRefs = data.data || [];

            // The configured branch (repo.branch, defaulted to "main" above) is
            // not guaranteed to exist in the actual mirror — e.g. the repo is
            // configured as "main" but its upstream default is "master". Asking
            // the tree endpoint for a ref that doesn't resolve returns 400, so
            // reconcile currentRef against the refs that really exist before the
            // initial load.
            const refNames = allRefs.map(r => r.name);
            if (allRefs.length && !refNames.includes(currentRef)) {
                const branches = allRefs.filter(r => r.type === 'branch').map(r => r.name);
                currentRef = branches.includes('main') ? 'main'
                    : branches.includes('master') ? 'master'
                    : (branches[0] || allRefs[0].name);
                document.getElementById('current-branch-label').textContent = currentRef;
            }

            renderBranchList(allRefs);
        } catch (e) { /* ignore if not cloned yet */ }

        // Load initial tree
        await loadTree('', currentRef);
    }

    function renderBranchList(refs) {
        const container = document.getElementById('branch-list');
        const branches = refs.filter(r => r.type === 'branch');
        const tags = refs.filter(r => r.type === 'tag');
        let html = '';
        if (branches.length) {
            html += '<div class="branch-type-label">Branches</div>';
            html += branches.map(b => `
                <div class="branch-item ${b.name === currentRef ? 'active' : ''}" onclick="switchRef(${jsArg(b.name)})">
                    <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>
                    ${escHtml(b.name)}
                </div>`).join('');
        }
        if (tags.length) {
            html += '<div class="branch-type-label">Tags</div>';
            html += tags.map(t => `
                <div class="branch-item ${t.name === currentRef ? 'active' : ''}" onclick="switchRef(${jsArg(t.name)})">
                    <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2H2v10l9.29 9.29c.94.94 2.48.94 3.42 0l6.58-6.58c.94-.94.94-2.48 0-3.42L12 2z"/><path d="M7 7h.01"/></svg>
                    ${escHtml(t.name)}
                </div>`).join('');
        }
        container.innerHTML = html || '<div class="branch-type-label">No refs found</div>';
    }

    window.filterRefs = function(q) {
        const filtered = allRefs.filter(r => r.name.toLowerCase().includes(q.toLowerCase()));
        renderBranchList(filtered);
    };

    window.toggleBranchMenu = function() {
        const dd = document.getElementById('branch-dropdown');
        dd.style.display = dd.style.display === 'none' ? 'block' : 'none';
    };

    window.switchRef = function(ref) {
        currentRef = ref;
        document.getElementById('current-branch-label').textContent = ref;
        document.getElementById('branch-dropdown').style.display = 'none';
        currentPath = '';
        renderBranchList(allRefs);
        loadTree('', ref);
        closeFilePanel();
    };

    // Close branch dropdown on outside click
    document.addEventListener('click', function(e) {
        const switcher = document.getElementById('branch-switcher');
        if (switcher && !switcher.contains(e.target)) {
            const dd = document.getElementById('branch-dropdown');
            if (dd) dd.style.display = 'none';
        }
    });

    async function loadTree(path, ref) {
        currentPath = path;
        const loadingEl = document.getElementById('file-tree-loading');
        loadingEl.style.display = 'flex';
        document.getElementById('file-table').style.display = 'none';
        const commitBar = document.getElementById('latest-commit-bar');
        commitBar.style.display = 'none';

        updateBreadcrumb(path);
        renderLoading(loadingEl, 'Loading files...');

        try {
            const params = new URLSearchParams({ ref: ref || currentRef });
            if (path) params.set('path', path);
            const data = await apiCall(`/api/v1/repositories/${REPO_ID}/tree?${params}`);
            const { entries, commit } = data.data;

            // Update commit bar
            if (commit) {
                currentCommitSha = commit.sha;
                document.getElementById('lc-message').textContent = commit.message;
                document.getElementById('lc-author').textContent = commit.author;
                document.getElementById('lc-sha').textContent = commit.sha;
                document.getElementById('lc-date').textContent = timeAgo(new Date(commit.date));
                commitBar.style.display = 'flex';
            }

            renderFileTable(entries, path);
        } catch (e) {
            loadingEl.style.display = 'flex';
            renderError(loadingEl, e.message || 'Could not load repository — has it been cloned yet?', () => loadTree(path, ref));
        }
    }

    function renderFileTable(entries, basePath) {
        const tbody = document.getElementById('file-table-body');
        const loading = document.getElementById('file-tree-loading');
        const table = document.getElementById('file-table');

        if (!entries || entries.length === 0) {
            loading.style.display = 'flex';
            renderEmpty(loading, 'This directory is empty.');
            return;
        }

        loading.style.display = 'none';
        table.style.display = '';

        // Parent dir row
        let rows = '';
        if (basePath) {
            const parent = basePath.includes('/') ? basePath.substring(0, basePath.lastIndexOf('/')) : '';
            rows += `<tr onclick="navigateTo(${jsArg(parent)})" style="cursor:pointer">
                <td class="file-icon"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg></td>
                <td class="file-name-cell"><span class="file-name-link">..</span></td>
                <td class="file-commit-msg"></td>
                <td class="file-date"></td>
            </tr>`;
        }

        rows += entries.map(e => {
            const isDir = e.type === 'tree';
            const icon = isDir
                ? `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="color:#e3b341"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>`
                : `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><polyline points="14 2 14 8 20 8"/></svg>`;
            const click = isDir
                ? `navigateTo(${jsArg(e.path)})`
                : `loadFile(${jsArg(e.path)}, ${jsArg(e.name)})`;
            const date = e.last_date ? timeAgo(new Date(e.last_date)) : '';
            return `<tr onclick="${click}" style="cursor:pointer">
                <td class="file-icon">${icon}</td>
                <td class="file-name-cell"><span class="file-name-link">${escHtml(e.name)}</span></td>
                <td class="file-commit-msg">${escHtml(e.last_message || '')}</td>
                <td class="file-date">${date}</td>
            </tr>`;
        }).join('');

        tbody.innerHTML = rows;
    }

    window.navigateTo = function(path) {
        closeFilePanel();
        loadTree(path, currentRef);
    };

    window.openCommit = function() {
        if (currentCommitSha) {
            window.location.href = `/repos/${REPO_ID}/commit/${currentCommitSha}`;
        }
    };

    function updateBreadcrumb(path) {
        const bc = document.getElementById('file-breadcrumb');
        let html = `<span class="bc-item bc-root" onclick="navigateTo('')"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg></span>`;
        if (path) {
            const parts = path.split('/');
            let accumulated = '';
            parts.forEach((part, i) => {
                accumulated = accumulated ? accumulated + '/' + part : part;
                const acc = accumulated;
                html += `<span class="bc-sep">/</span>`;
                if (i === parts.length - 1) {
                    html += `<span class="bc-item" style="cursor:default;color:var(--text-main)">${escHtml(part)}</span>`;
                } else {
                    html += `<span class="bc-item" onclick="navigateTo(${jsArg(acc)})">${escHtml(part)}</span>`;
                }
            });
        }
        bc.innerHTML = html;
        lucide.createIcons();
    }

    async function loadFile(path, name) {
        document.getElementById('file-content-panel').style.display = 'block';
        document.getElementById('fc-name').textContent = name;
        document.getElementById('fc-size').textContent = '';
        const codeEl = document.getElementById('fc-code');
        codeEl.textContent = 'Loading...';

        try {
            const params = new URLSearchParams({ ref: currentRef, path });
            const data = await apiCall(`/api/v1/repositories/${REPO_ID}/blob?${params}`);
            const file = data.data;
            document.getElementById('fc-size').textContent = formatSize(file.size);
            if (file.is_binary) {
                codeEl.textContent = '[Binary file — cannot display]';
                codeEl.removeAttribute('class');
            } else {
                codeEl.textContent = file.content;
                codeEl.className = `language-${file.extension || 'plaintext'}`;
                if (window.hljs) hljs.highlightElement(codeEl);
            }
        } catch (e) {
            codeEl.textContent = 'Failed to load file: ' + e.message;
        }
    }

    window.loadFile = loadFile;

    window.closeFilePanel = function() {
        document.getElementById('file-content-panel').style.display = 'none';
    };

    // Commit history
    let commitsLoaded = false;
    let commitsVisible = false;

    window.toggleCommitsPanel = function() {
        const panel = document.getElementById('commits-panel');
        commitsVisible = !commitsVisible;
        panel.style.display = commitsVisible ? 'block' : 'none';
        document.getElementById('commits-toggle-btn').innerHTML = commitsVisible
            ? '<i data-lucide="chevron-up"></i>'
            : '<i data-lucide="chevron-down"></i>';
        lucide.createIcons();
        if (commitsVisible && !commitsLoaded) loadCommits();
    };

    async function loadCommits() {
        const list = document.getElementById('commits-list');
        list.innerHTML = '<div class="text-muted text-center py-4"><i data-lucide="loader" class="spin"></i> Loading commits...</div>';
        lucide.createIcons();
        try {
            const data = await apiCall(`/api/v1/repositories/${REPO_ID}/commits?ref=${encodeURIComponent(currentRef)}&limit=30`);
            const commits = data.data || [];
            commitsLoaded = true;
            if (!commits.length) {
                list.innerHTML = '<div class="text-muted text-center py-4">No commits found.</div>';
                return;
            }
            list.innerHTML = commits.map(c => `
                <div class="commit-list-item">
                    <div class="cli-left">
                        <div class="cli-msg" onclick="window.location.href='/repos/${encodeURIComponent(REPO_ID)}/commit/${encodeURIComponent(c.sha)}'">${escHtml(c.message)}</div>
                        <div class="cli-meta">
                            <span>${escHtml(c.author)}</span>
                            <span>${timeAgo(new Date(c.date))}</span>
                        </div>
                    </div>
                    <div class="cli-right">
                        <span class="commit-sha" onclick="window.location.href='/repos/${encodeURIComponent(REPO_ID)}/commit/${encodeURIComponent(c.sha)}'">${c.short_sha}</span>
                    </div>
                </div>`).join('');
        } catch (e) {
            list.innerHTML = '<div class="text-muted text-center py-4">Failed to load commits.</div>';
        }
    }

    initRepoBrowser();
}

// ============================================================
// COMMIT DETAIL PAGE (/repos/:id/commit/:sha)
// ============================================================
const commitPage = document.getElementById('commit-page');
if (commitPage) {
    const REPO_ID = commitPage.dataset.repoId;
    const SHA = commitPage.dataset.sha;

    async function loadCommitDetail() {
        try {
            const data = await apiCall(`/api/v1/repositories/${REPO_ID}/commit/${SHA}`);
            const c = data.data;

            document.getElementById('commit-sha-label').textContent = c.short_sha;
            document.getElementById('commit-full-message').textContent = c.message;
            document.getElementById('commit-author').textContent = `${c.author} <${c.author_email}>`;
            document.getElementById('commit-date').textContent = new Date(c.date).toLocaleString();
            document.getElementById('commit-sha-full').textContent = c.sha;

            // File stats summary
            if (c.file_stats && c.file_stats.length) {
                const totalAdd = c.file_stats.reduce((s, f) => s + f.additions, 0);
                const totalDel = c.file_stats.reduce((s, f) => s + f.deletions, 0);
                const statsBar = document.getElementById('file-stats-bar');
                statsBar.style.display = 'block';
                statsBar.innerHTML = `<span>${c.file_stats.length} file${c.file_stats.length !== 1 ? 's' : ''} changed&nbsp;&nbsp;</span>
                    <span class="diff-stats-add">+${totalAdd}</span>&nbsp;&nbsp;
                    <span class="diff-stats-del">-${totalDel}</span>`;
            }

            // Render diff
            renderDiff(c.diff || [], c.file_stats || []);

            // The server caps message/stat and diff output; say so rather than
            // presenting a partial commit as complete.
            const notes = [];
            if (c.message_truncated) notes.push('The commit message and file statistics were too large and have been truncated.');
            if (c.diff_truncated) notes.push('The diff is too large and has been truncated; later files are not shown.');
            if (notes.length) {
                const container = document.getElementById('diff-container');
                const notice = document.createElement('div');
                notice.className = 'text-muted text-center py-2';
                notice.textContent = notes.join(' ');
                container.prepend(notice);
            }
        } catch (e) {
            document.getElementById('diff-container').innerHTML = '<div class="text-muted text-center py-4">Failed to load commit: ' + escHtml(e.message) + '</div>';
        }
    }

    function renderDiff(lines, fileStats) {
        const container = document.getElementById('diff-container');
        if (!lines || !lines.length) {
            container.innerHTML = '<div class="text-muted text-center py-4">No diff available (initial commit or merge commit).</div>';
            return;
        }

        // Split by file sections (diff --git lines)
        const fileSections = [];
        let current = null;
        for (const line of lines) {
            if (line.startsWith('diff --git')) {
                if (current) fileSections.push(current);
                current = { header: line, lines: [] };
            } else if (current) {
                current.lines.push(line);
            }
        }
        if (current) fileSections.push(current);

        // Build stat lookup
        const statMap = {};
        fileStats.forEach(f => { statMap[f.name] = f; });

        container.innerHTML = fileSections.map(section => {
            // Extract filename
            const match = section.header.match(/diff --git a\/(.+) b\//);
            const fname = match ? match[1] : section.header;
            const stat = statMap[fname] || {};

            let lineNum = 0;
            const rows = section.lines.map(line => {
                if (line.startsWith('@@')) {
                    // Parse hunk header to get line number
                    const m = line.match(/@@ -\d+(?:,\d+)? \+(\d+)/);
                    if (m) lineNum = parseInt(m[1]) - 1;
                    return `<tr class="diff-hunk"><td></td><td>${escHtml(line)}</td></tr>`;
                } else if (line.startsWith('+')) {
                    lineNum++;
                    return `<tr class="diff-add"><td>${lineNum}</td><td>${escHtml(line)}</td></tr>`;
                } else if (line.startsWith('-')) {
                    return `<tr class="diff-del"><td></td><td>${escHtml(line)}</td></tr>`;
                } else if (line.startsWith('\\')) {
                    return '';
                } else {
                    lineNum++;
                    return `<tr class="diff-ctx"><td>${lineNum}</td><td>${escHtml(line)}</td></tr>`;
                }
            }).join('');

            return `<div class="diff-file-block glass-panel">
                <div class="diff-file-header">
                    <span class="diff-file-name">${escHtml(fname)}</span>
                    <span>
                        ${stat.additions ? `<span class="diff-stats-add">+${stat.additions}</span>` : ''}
                        ${stat.deletions ? `<span class="diff-stats-del">-${stat.deletions}</span>` : ''}
                    </span>
                </div>
                <div class="diff-body"><table>${rows}</table></div>
            </div>`;
        }).join('');
    }

    loadCommitDetail();
}

// ============================================================
// LOADING / EMPTY / ERROR STATE HELPERS (item 95)
// ============================================================
// Consistent state blocks reused across the dashboard, repo list, file browser,
// and search views. They deliberately reuse existing utility classes
// (.text-muted, .text-center, .py-4, .spin) rather than inventing new styles.
// Each helper renders either a <div> block or, when the target is a <tbody> (or
// an explicit { colspan } is given), a full-width table row so the markup stays
// valid inside a table.
function stateIsRow(container, colspan) {
    return (container && container.tagName === 'TBODY') || !!colspan;
}

function renderLoading(container, label = 'Loading...', opts = {}) {
    if (!container) return;
    const inner = `<i data-lucide="loader" class="spin"></i> <span>${escHtml(label)}</span>`;
    if (stateIsRow(container, opts.colspan)) {
        container.innerHTML = `<tr><td colspan="${opts.colspan || 4}" class="text-center text-muted py-4">${inner}</td></tr>`;
    } else {
        container.innerHTML = `<div class="text-muted text-center py-4">${inner}</div>`;
    }
    if (window.lucide) lucide.createIcons();
}

function renderEmpty(container, message = 'Nothing to show.', opts = {}) {
    if (!container) return;
    if (stateIsRow(container, opts.colspan)) {
        container.innerHTML = `<tr><td colspan="${opts.colspan || 4}" class="text-center text-muted py-4">${escHtml(message)}</td></tr>`;
    } else {
        container.innerHTML = `<div class="text-muted text-center py-4">${escHtml(message)}</div>`;
    }
}

// renderError shows the (structured) failure message and, when a retryFn is
// given, a Retry button wired via addEventListener — never an inline onclick —
// so it stays CSP-friendly.
function renderError(container, message, retryFn, opts = {}) {
    if (!container) return;

    const content = document.createElement('div');
    const msg = document.createElement('div');
    msg.textContent = message || 'Something went wrong.';
    content.appendChild(msg);

    if (typeof retryFn === 'function') {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-secondary btn-sm';
        btn.style.marginTop = '10px';
        btn.textContent = 'Retry';
        btn.addEventListener('click', retryFn);
        content.appendChild(btn);
    }

    container.innerHTML = '';
    if (stateIsRow(container, opts.colspan)) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = opts.colspan || 4;
        td.className = 'text-center text-muted py-4';
        td.appendChild(content);
        tr.appendChild(td);
        container.appendChild(tr);
    } else {
        content.className = 'text-muted text-center py-4';
        container.appendChild(content);
    }
}

// ============================================================
// HELPERS
// ============================================================
function timeAgo(date) {
    const diff = Math.floor((Date.now() - date.getTime()) / 1000);
    if (diff < 60) return 'just now';
    if (diff < 3600) return Math.floor(diff / 60) + 'm ago';
    if (diff < 86400) return Math.floor(diff / 3600) + 'h ago';
    if (diff < 86400 * 30) return Math.floor(diff / 86400) + 'd ago';
    if (diff < 86400 * 365) return Math.floor(diff / (86400 * 30)) + 'mo ago';
    return Math.floor(diff / (86400 * 365)) + 'y ago';
}

function formatSize(bytes) {
    if (!bytes) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function visibilityBadge(visibility) {
    if (visibility !== 'public' && visibility !== 'private') return '';
    const isPrivate = visibility === 'private';
    const label = isPrivate ? 'Private' : 'Public';
    const icon = isPrivate
        ? '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>'
        : '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>';
    return `<span class="visibility-badge ${visibility}" title="${label} repository">${icon}${label}</span>`;
}

function escHtml(str) {
    if (!str) return '';
    return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// createLogRenderer drives a bounded, incrementally rendered log console. Log
// lines come from untrusted sources (a git remote's progress output), so the
// console must stay cheap however fast or large the stream is:
//   - push() only queues a DOM node; no layout is read or written per frame.
//   - Queued nodes are appended once per animation frame, and the console keeps
//     at most maxLines lines (oldest dropped), so work per frame is bounded
//     instead of re-rendering the whole accumulated text every message.
//   - Each line is truncated to maxLineChars, and the pending queue is capped so
//     a burst while the tab is hidden (rAF paused) cannot grow memory unbounded.
//   - Auto-scroll happens once per flush and only if the user had not scrolled
//     up to read history.
function createLogRenderer(consoleEl, { maxLines = 2000, maxLineChars = 2000 } = {}) {
    let pending = [];
    let scheduled = false;
    let userScrolledUp = false;
    consoleEl.addEventListener('scroll', () => {
        userScrolledUp = consoleEl.scrollTop + consoleEl.clientHeight < consoleEl.scrollHeight - 20;
    });

    function flush() {
        scheduled = false;
        if (pending.length === 0) return;
        const frag = document.createDocumentFragment();
        for (const node of pending) frag.appendChild(node);
        pending = [];
        consoleEl.appendChild(frag);
        let excess = consoleEl.childElementCount - maxLines;
        while (excess-- > 0 && consoleEl.firstElementChild) {
            consoleEl.removeChild(consoleEl.firstElementChild);
        }
        if (!userScrolledUp) {
            consoleEl.scrollTop = consoleEl.scrollHeight;
        }
    }

    return {
        // truncate clips an untrusted line to the per-line display budget.
        truncate(text) {
            const s = String(text);
            return s.length > maxLineChars ? s.slice(0, maxLineChars) + ' …' : s;
        },
        // push queues one line element (built with textContent, never innerHTML).
        push(node) {
            pending.push(node);
            if (pending.length > maxLines) {
                pending.splice(0, pending.length - maxLines);
            }
            if (!scheduled) {
                scheduled = true;
                requestAnimationFrame(flush);
            }
        },
        pushText(text) {
            const line = document.createElement('div');
            line.style.whiteSpace = 'pre-wrap';
            line.textContent = this.truncate(text);
            this.push(line);
        },
        clear() {
            pending = [];
            userScrolledUp = false;
            consoleEl.textContent = '';
        },
    };
}

// jsArg produces an HTML-attribute-safe, JS-safe quoted literal for use as an
// inline event-handler argument (e.g. onclick="fn(${jsArg(value)})").
function jsArg(val) {
    return escHtml(JSON.stringify(val == null ? '' : String(val)));
}

