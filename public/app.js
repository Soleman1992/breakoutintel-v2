// ─── CONFIG ──────────────────────────────────────────────────────────────────
// Detect backend URL: same origin in production, or explicit override
const BACKEND = (()=>{
  // If running on render.com or any server, use same origin
  if(location.hostname !== 'localhost' && location.hostname !== '127.0.0.1' &&
     !location.hostname.includes('github.io')) {
    return location.origin; // same server serves both frontend and API
  }
  // GitHub Pages or local: try to reach the Render backend
  return 'https://breakoutintel-v2.onrender.com';
})();

// ─── HOLDINGS AUTH (PR-0.5) ──────────────────────────────────────────────────
// Sign-in for the Personal Portfolio (Holdings) module only. Entirely additive:
// no existing view, request, or endpoint is touched. Every other panel on this
// dashboard keeps working signed out, exactly as before.
//
// The JWT is kept in localStorage and sent as `Authorization: Bearer`. Not a
// cookie — the API sets `cors({origin:'*'})`, under which browsers refuse
// credentialed requests anyway, and a cookie would be CSRF-exposed. A bearer
// token carries no ambient authority, so it is the correct choice here.
const HI_TOKEN_KEY = 'bi_holdings_token';
const HI_EMAIL_KEY = 'bi_holdings_email';

const hiToken = () => localStorage.getItem(HI_TOKEN_KEY);
const hiEmail = () => localStorage.getItem(HI_EMAIL_KEY);

// Every /portfolio/* request authenticates with the Holdings JWT — the same
// bearer token as the Holdings Intel tab. There is no shared user id and no
// placeholder header: unauthenticated calls get 401 from the backend.
function pfHeaders(json){
  var h = {};
  var t = hiToken();
  if (t) h.Authorization = 'Bearer ' + t;
  if (json) h['Content-Type'] = 'application/json';
  return h;
}

// Shared fetch wrapper for /holdings-intel/* — PR-1 will route every holdings
// call through this. Attaches the bearer token and signs out on a 401, so an
// expired token (12h TTL) can never leave the UI in a half-authenticated state.
async function hiFetch(path, opts = {}) {
  const t = hiToken();
  const headers = Object.assign({}, opts.headers || {});
  if (t) headers['Authorization'] = 'Bearer ' + t;

  const res = await fetch(BACKEND + path, Object.assign({}, opts, { headers }));
  if (res.status === 401) {
    hiSignOut(true);
    throw new Error('Session expired — please sign in again.');
  }
  return res;
}

function hiPaint() {
  const chip = document.getElementById('auth-chip');
  const lb   = document.getElementById('auth-lb');
  const ic   = document.getElementById('auth-ic');
  if (!chip) return;

  // Keep the Holdings view in step with auth: signing out must clear the portfolio
  // from the screen immediately, not leave it visible until the next navigation.
  if (typeof hdPaintGate === 'function' && document.getElementById('hd-gate')) {
    setTimeout(() => { hdPaintGate(); if (hiToken() && activeView === 'holdings') hdRefresh(false); }, 0);
  }

  if (hiToken()) {
    chip.classList.add('on');
    ic.className = 'ti ti-lock-open';
    ic.style.fontSize = '12px';
    lb.textContent = (hiEmail() || 'Signed in').split('@')[0];
    chip.title = 'Signed in as ' + (hiEmail() || '') + ' — click to sign out';
  } else {
    chip.classList.remove('on');
    ic.className = 'ti ti-lock';
    ic.style.fontSize = '12px';
    lb.textContent = 'Sign in';
    chip.title = 'Holdings module sign-in';
  }
}

function hiAuthChipClick() { hiToken() ? hiSignOut(false) : hiOpen(); }

function hiOpen() {
  document.getElementById('hi-err').classList.remove('show');
  document.getElementById('hi-ov').classList.add('show');
  setTimeout(() => document.getElementById('hi-em').focus(), 40);
}
function hiClose() { document.getElementById('hi-ov').classList.remove('show'); }

function hiErr(msg) {
  const e = document.getElementById('hi-err');
  e.textContent = msg;
  e.classList.add('show');
}

async function hiLogin(ev) {
  ev.preventDefault();
  const btn = document.getElementById('hi-go');
  const em  = document.getElementById('hi-em').value.trim();
  const pw  = document.getElementById('hi-pw').value;

  btn.disabled = true;
  btn.textContent = 'Signing in...';
  document.getElementById('hi-err').classList.remove('show');

  try {
    const res = await fetch(BACKEND + '/holdings-intel/auth/login', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ email: em, password: pw }),
    });
    const j = await res.json().catch(() => ({}));

    if (!res.ok || !j.ok) {
      // 429 = rate limited (5 attempts / 15 min). Surface that plainly rather
      // than letting it read as a wrong password.
      hiErr(res.status === 429
        ? 'Too many attempts. Try again in a few minutes.'
        : (j.error || 'Sign-in failed.'));
      return;
    }

    localStorage.setItem(HI_TOKEN_KEY, j.token);
    localStorage.setItem(HI_EMAIL_KEY, (j.user && j.user.email) || em);
    document.getElementById('hi-pw').value = '';   // never leave it in the DOM
    hiClose();
    hiPaint();
  } catch (e) {
    hiErr('Could not reach the server. It may be waking up — try again.');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Sign in';
  }
}

// expired=true means the token was already rejected — skip the server call.
async function hiSignOut(expired) {
  const t = hiToken();
  localStorage.removeItem(HI_TOKEN_KEY);
  localStorage.removeItem(HI_EMAIL_KEY);
  hiPaint();

  // Bump token_version server-side so every outstanding JWT dies, not just this
  // browser's copy. Best-effort: local state is already cleared regardless.
  if (t && !expired) {
    try {
      await fetch(BACKEND + '/holdings-intel/auth/logout', {
        method: 'POST', headers: { 'Authorization': 'Bearer ' + t },
      });
    } catch (e) { /* already signed out locally */ }
  }
}

document.addEventListener('DOMContentLoaded', hiPaint);
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && document.getElementById('hi-ov').classList.contains('show')) hiClose();
});

// ── COLOUR THEME ─────────────────────────────────────────────────────────────
// Client-side palette switch: sets data-theme on <html>, which activates the CSS
// variable overrides above. Persisted in localStorage. No network/backend cost.
function setTheme(name){
  var t = (name === 'slate' || name === 'violet') ? name : 'navy';
  if (t === 'navy') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', t);
  try { localStorage.setItem('bi-theme', t); } catch(e){}
  document.querySelectorAll('.theme-dot').forEach(function(d){
    d.classList.toggle('active', d.dataset.theme === t);
  });
}
(function(){
  var saved = 'navy';
  try { saved = localStorage.getItem('bi-theme') || 'navy'; } catch(e){}
  if (saved !== 'navy') document.documentElement.setAttribute('data-theme', saved);
  document.addEventListener('DOMContentLoaded', function(){ setTheme(saved); });
})();

// ─── HOLDINGS — Personal Portfolio Intelligence (PR-1a) ──────────────────────
// Reads /holdings-intel/*, all of which require the bearer token. Every call goes
// through hiFetch(), which signs out on a 401 so an expired session can never
// leave stale portfolio figures on screen.

const inr = (n) => n === null || n === undefined
  ? '—'
  : '₹' + Number(n).toLocaleString('en-IN', { maximumFractionDigits: 0 });

const pct = (n) => n === null || n === undefined ? '—' : Number(n).toFixed(2) + '%';
const sign = (n) => n === null || n === undefined ? '' : (Number(n) >= 0 ? 'up' : 'dn');

function hdMsg(kind, html) {
  document.getElementById('hd-import-msg').innerHTML =
    '<div class="hd-msg ' + kind + '">' + html + '</div>';
}

// Signed out => show the gate, never a half-rendered portfolio.
function hdPaintGate() {
  const authed = !!hiToken();
  document.getElementById('hd-gate').style.display = authed ? 'none'  : 'flex';
  document.getElementById('hd-body').style.display = authed ? 'block' : 'none';
  return authed;
}

async function hdRefresh(live) {
  if (!hdPaintGate()) return;

  try {
    const res  = await hiFetch('/holdings-intel/holdings?live=' + (live ? 'true' : 'false'));
    const json = await res.json();
    if (!json.ok) throw new Error(json.error || 'Failed to load holdings');

    const d = json.data;
    const t = d.totals;

    document.getElementById('hd-current').textContent  = inr(t.totalCurrent);
    document.getElementById('hd-invested').textContent = inr(t.totalInvested);
    document.getElementById('hd-count').textContent    = t.holdingsCount + ' holdings';

    const pnlEl = document.getElementById('hd-pnl');
    pnlEl.textContent = inr(t.totalPnl);
    pnlEl.style.color = t.totalPnl >= 0 ? 'var(--up)' : 'var(--dn)';
    pnlEl.closest('.hd-kpi').className = 'hd-kpi ' + (t.totalPnl >= 0 ? 'pos' : 'neg');
    document.getElementById('hd-pnlpct').textContent = pct(t.totalPnlPct);

    const dayEl = document.getElementById('hd-day');
    const hasDay = d.priceStatus !== 'statement';
    dayEl.textContent = hasDay ? inr(t.dayPnl) : '—';
    dayEl.style.color = hasDay ? ((t.dayPnl || 0) >= 0 ? 'var(--up)' : 'var(--dn)') : 'var(--t1)';
    dayEl.closest('.hd-kpi').className = 'hd-kpi' + (hasDay ? ((t.dayPnl || 0) >= 0 ? ' pos' : ' neg') : '');

    // Be explicit about WHERE the prices came from. A portfolio silently priced
    // at last week's close, presented as if live, is worse than no number.
    document.getElementById('hd-pricestatus').textContent =
      d.priceStatus === 'live'      ? 'Live prices'
      : d.priceStatus === 'partial' ? (d.stalePrices.length + ' without live price')
      : d.priceStatus === 'none'    ? '—'
      : 'Statement close';

    document.getElementById('sb-hold').textContent = t.holdingsCount || '—';

    // Only flag a row as stale when LIVE prices were asked for and this row didn't
    // get one. In statement mode every row is a statement price by definition, so
    // badging them all is pure noise.
    const liveRequested = d.priceStatus === 'live' || d.priceStatus === 'partial';

    // The largest weight sets the bar scale, so the bars compare against the
    // biggest position rather than against 100% (which would make them all stubs).
    const maxW = Math.max(...d.holdings.map(h => h.weightPct || 0), 1);

    const rows = d.holdings.map((h, i) => {
      const sub = h.company_name && h.company_name !== h.symbol
        ? h.company_name
        : h.exchange;
      const wPct = h.weightPct || 0;

      return '<tr onclick="hdReport(' + JSON.stringify(h.symbol).replace(/"/g, '&quot;') + ')" title="Click for research">' +
        '<td class="hd-idx">' + (i + 1) + '</td>' +

        '<td><span class="hd-sym">' + h.symbol + '</span>' +
          (h.asset_class === 'ETF' ? '<span class="hd-tag">ETF</span>' : '') +
          (liveRequested && !h.priceOk
            ? '<span class="hd-tag" style="color:var(--warn);border-color:var(--warn)" title="No live quote — showing the statement close">stale</span>' : '') +
          '<div class="muted">' + sub + '</div></td>' +

        '<td class="muted" style="font-size:9.5px">' + (h.broker_sector || '—') + '</td>' +

        // Position
        '<td class="r grp num">' + Number(h.quantity).toLocaleString('en-IN') + '</td>' +
        '<td class="r">' + (h.costBasis === null ? '—' : '₹' + Number(h.costBasis).toFixed(2)) + '</td>' +
        '<td class="r num">' + (h.price === null ? '—' : '₹' + Number(h.price).toFixed(2)) + '</td>' +

        // Valuation
        '<td class="r grp">' + inr(h.investedValue) + '</td>' +
        '<td class="r num">' + inr(h.currentValue) + '</td>' +

        // Return
        '<td class="r grp ' + sign(h.pnl) + '" style="font-weight:600">' + inr(h.pnl) + '</td>' +
        '<td class="r ' + sign(h.pnlPct) + '">' + pct(h.pnlPct) + '</td>' +

        '<td class="r"><span class="hd-wbar"><i style="width:' +
          Math.round((wPct / maxW) * 100) + '%"></i></span><span class="num">' + pct(h.weightPct) + '</span></td>' +
      '</tr>';
    }).join('');

    document.getElementById('hd-tbody').innerHTML = rows ||
      '<tr><td colspan="11" style="text-align:center;padding:24px;color:var(--t3)">No holdings imported yet. Upload a Zerodha statement above.</td></tr>';

    // stmtAsOf, not stmt_as_of: the raw column is a Date that JSON-serialises to
    // UTC and loses a day east of Greenwich. The service pre-formats it.
    const asOf = d.holdings[0] && d.holdings[0].stmtAsOf;
    document.getElementById('hd-asof').textContent =
      asOf ? 'Statement as on ' + asOf : '—';

    // Allocation is cheap (no price history) so it loads with the table. Risk and
    // health are behind the Analyze button because they fetch a year of bars per
    // holding and would otherwise stall every page load.
    hdLoadAllocation();
    hdChips();

  } catch (e) {
    hdMsg('err', e.message);
  }
}

// ─── HOLDINGS ANALYTICS (PR-1b) ──────────────────────────────────────────────
let hdSectorChart = null;

// 14 distinct hues. A real portfolio spans more sectors than a 10-colour palette
// allows, and a repeated colour makes two different slices read as one.
const HD_PALETTE = ['#2563EB','#22C55E','#F59E0B','#EF4444','#8B5CF6','#06B6D4',
                    '#EC4899','#84CC16','#F97316','#64748B','#14B8A6','#A855F7',
                    '#EAB308','#F43F5E'];

const hdScoreColor = (s) =>
  s === null ? 'var(--t3)'
  : s >= 80 ? 'var(--up)'
  : s >= 65 ? '#84CC16'
  : s >= 50 ? 'var(--warn)'
  : s >= 35 ? '#F97316'
  : 'var(--dn)';

async function hdLoadAllocation() {
  if (!hiToken()) return;
  try {
    const json = await hiFetch('/holdings-intel/allocation?live=true').then(r => r.json());
    if (!json.ok || json.data.empty) return;
    const d = json.data;

    // Concentration — the headline is effectiveN, because a 22-name book that
    // behaves like 5 names is the single most useful thing to know here.
    const c = d.concentration;
    document.getElementById('hd-conc').textContent =
      'Top position ' + c.topWeight.toFixed(1) + '% · behaves like ' +
      c.effectiveN.toFixed(1) + ' of ' + c.holdingsCount + ' holdings';

    // Sector doughnut
    const labels = d.bySector.map(s => s.label);
    const values = d.bySector.map(s => +s.weightPct.toFixed(2));
    if (hdSectorChart) hdSectorChart.destroy();
    hdSectorChart = new Chart(document.getElementById('hd-sector-chart'), {
      type: 'doughnut',
      data: { labels, datasets: [{ data: values, backgroundColor: HD_PALETTE, borderColor: '#0C1526', borderWidth: 2 }] },
      options: {
        responsive: true, maintainAspectRatio: false, cutout: '58%',
        plugins: {
          legend: { position: 'right', labels: { color: '#94A3C0', font: { size: 9 }, boxWidth: 9, padding: 6 } },
          tooltip: { callbacks: { label: (x) => x.label + ': ' + x.parsed.toFixed(1) + '%' } },
        },
      },
    });

    const row = (p, positive) =>
      '<tr onclick="hdReport(' + JSON.stringify(p.symbol).replace(/"/g, '&quot;') + ')" style="cursor:pointer">' +
      '<td><span class="hd-sym">' + p.symbol + '</span>' +
        '<div class="muted">' + (p.sector || '—') + '</div></td>' +
      '<td class="r grp ' + (positive ? 'up' : 'dn') + '" style="font-weight:600">' + inr(p.pnl) + '</td>' +
      '<td class="r ' + (positive ? 'up' : 'dn') + '">' + pct(p.pnlPct) + '</td>' +
      '<td class="r num">' + pct(p.contributionPct) + '</td></tr>';

    document.getElementById('hd-best').innerHTML  = d.performers.topContributors.map(p => row(p, true)).join('');
    document.getElementById('hd-worst').innerHTML = d.performers.topDetractors.map(p => row(p, false)).join('');
  } catch (e) {
    /* allocation is secondary — never let it break the holdings table */
  }
}

async function hdLoadHealth() {
  if (!hiToken()) return;
  const btn  = document.getElementById('hd-health-btn');
  const body = document.getElementById('hd-health-body');

  btn.disabled = true;
  btn.innerHTML = '<i class="ti ti-loader"></i> Analyzing...';
  body.innerHTML = '<div class="hd-hint">Fetching a year of price history for each holding...</div>';

  try {
    const json = await hiFetch('/holdings-intel/health').then(r => r.json());
    if (!json.ok) throw new Error(json.error || 'Failed');
    const d = json.data;
    if (d.empty) { body.innerHTML = '<div class="hd-hint">No holdings to analyse.</div>'; return; }

    let html =
      '<div class="hd-score">' +
        '<div class="hd-score-n" style="color:' + hdScoreColor(d.score) + '">' + (d.score ?? '—') + '</div>' +
        '<div><div class="hd-score-r" style="color:' + hdScoreColor(d.score) + '">' + d.rating + '</div>' +
        '<div class="hd-score-s">' + d.scope + '</div></div>' +
      '</div>';

    for (const c of d.components) {
      const w = c.score === null ? 0 : c.score;
      html +=
        '<div class="hd-cmp">' +
          '<div class="hd-cmp-h"><span style="color:var(--t2)">' + c.label + '</span>' +
            '<span style="color:' + hdScoreColor(c.score) + '">' +
              (c.score === null ? 'n/a' : Math.round(c.score) + '/100') + '</span></div>' +
          '<div class="hd-cmp-bar"><div class="hd-cmp-fill" style="width:' + w + '%;background:' + hdScoreColor(c.score) + '"></div></div>' +
          '<div class="hd-cmp-x">' + c.explanation + '</div>' +
        '</div>';
    }

    // State what this score does NOT cover, rather than letting silence imply it does.
    if (d.unavailable && d.unavailable.length) {
      html += '<div class="hd-na"><b>Not included:</b><br>' +
        d.unavailable.map(u => '• ' + u.metric + ' — ' + u.reason).join('<br>') + '</div>';
    }
    body.innerHTML = html;

    // Risk table ships with the health response — one fetch, not two.
    if (d.risk && !d.risk.empty && d.risk.portfolio) {
      const p = d.risk.portfolio;
      document.getElementById('hd-risk-pnl').hidden = false;
      document.getElementById('hd-risk-sub').textContent =
        'Portfolio: volatility ' + p.volatility.toFixed(1) + '% · beta ' + p.beta.toFixed(2) +
        ' vs Nifty · max drawdown ' + p.maxDrawdown.toFixed(1) + '% · ' +
        d.risk.coverage.withHistory + '/' + d.risk.coverage.total + ' with history';

      document.getElementById('hd-risk-tbody').innerHTML = d.risk.holdings.map(h =>
        '<tr><td><span class="hd-sym">' + h.symbol + '</span>' +
          // A stock that trades on half the year's sessions produces a beta near
          // zero for a mechanical reason, not an economic one. Say so, or the
          // number reads as "uncorrelated with the market" — which it is not.
          (h.thinlyTraded
            ? '<span class="hd-tag" style="color:var(--warn);border-color:var(--warn)" ' +
              'title="Trades thinly — its beta and volatility are unreliable">thin</span>' : '') +
        '</td>' +
        '<td class="r">' + pct(h.weightPct) + '</td>' +
        '<td class="r grp num">' + (h.volatility === null
          ? '<span class="muted" style="font-size:9px">' + (h.note || 'n/a') + '</span>'
          : h.volatility.toFixed(1) + '%') + '</td>' +
        '<td class="r num">' + (h.beta === null ? '<span class="muted">—</span>' : h.beta.toFixed(2)) + '</td>' +
        '<td class="r dn">' + (h.maxDrawdown === null ? '<span class="muted">—</span>' : h.maxDrawdown.toFixed(1) + '%') + '</td></tr>'
      ).join('');
    }
  } catch (e) {
    body.innerHTML = '<div class="hd-msg err">' + e.message + '</div>';
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<i class="ti ti-activity-heartbeat"></i> Analyze';
  }
}

// ─── ASSISTANT + RESEARCH (PR-1c) ────────────────────────────────────────────
// Both are deterministic — the server computes every figure from your own data.
// No language model is involved, which is why nothing here can be fabricated.

const HD_SUGGESTIONS = [
  'Which holding is hurting me most?',
  'How diversified am I?',
  'What are my largest risks?',
  'Which sectors am I overweight in?',
  'Biggest winners',
  'Strongest momentum',
  'How did I do today?',
  'What changed this week?',
];

// Minimal, deliberately non-executing markdown: **bold** only. The answers come
// from our own server, but rendering arbitrary HTML from any response is a habit
// worth not having — escape first, then allow exactly one tag.
function hdMd(s) {
  const esc = String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return esc.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
}

function hdChips() {
  const el = document.getElementById('hd-chips');
  if (!el) return;
  el.innerHTML = HD_SUGGESTIONS.map(s =>
    '<span class="hd-chip" onclick="hdAskText(' + JSON.stringify(s).replace(/"/g, '&quot;') + ')">' + s + '</span>'
  ).join('');
}

function hdAskText(q) {
  document.getElementById('hd-q').value = q;
  hdAsk(new Event('submit'));
}

async function hdAsk(ev) {
  if (ev && ev.preventDefault) ev.preventDefault();
  const input = document.getElementById('hd-q');
  const q = input.value.trim();
  if (!q) return;

  const btn = document.getElementById('hd-ask-btn');
  const out = document.getElementById('hd-answer');
  btn.disabled = true;
  out.innerHTML = '<div class="hd-ans" style="color:var(--t3)">Computing...</div>';

  try {
    const res  = await hiFetch('/holdings-intel/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: q }),
    });
    const json = await res.json();
    if (!json.ok) throw new Error(json.error || 'Failed');

    const d = json.data;
    let html = '<div class="hd-ans">' + hdMd(d.answer) + '</div>';

    // When it cannot answer, show what it CAN — the refusal is the feature, so
    // make it useful rather than a dead end.
    if (d.intent === 'unknown' && d.capabilities) {
      html += '<div class="hd-chips">' + d.capabilities.map(c =>
        '<span class="hd-chip" onclick="hdAskText(' + JSON.stringify(c).replace(/"/g, '&quot;') + ')">' + c + '</span>'
      ).join('') + '</div>';
    }
    out.innerHTML = html;
  } catch (e) {
    out.innerHTML = '<div class="hd-msg err">' + e.message + '</div>';
  } finally {
    btn.disabled = false;
  }
}

async function hdReport(symbol) {
  const pnl  = document.getElementById('hd-report-pnl');
  const body = document.getElementById('hd-report-body');
  document.getElementById('hd-report-title').textContent = 'Research — ' + symbol;
  pnl.hidden = false;
  body.innerHTML = '<div class="hd-hint">Computing...</div>';
  pnl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  try {
    const res  = await hiFetch('/holdings-intel/report/' + encodeURIComponent(symbol));
    const json = await res.json();
    if (!json.ok) throw new Error(json.error || 'Failed');
    const d = json.data;

    let html = '';

    if (d.observations && d.observations.length) {
      html += '<div class="hd-sec"><div class="hd-sec-h">What the data says</div>' +
        d.observations.map(o => '<div class="hd-obs">' + hdMd(o.text) + '</div>').join('') +
        '</div>';
    }

    if (d.levels && (d.levels.support.length || d.levels.resistance.length)) {
      const lv = (arr, label) => arr.length
        ? arr.map(x => label + ' <b>' + x.level + '</b> (' + (x.distancePct >= 0 ? '+' : '') + x.distancePct + '%, turned ' + x.touches + 'x)').join('<br>')
        : label + ': none in the last year';
      html += '<div class="hd-sec"><div class="hd-sec-h">Price levels</div>' +
        '<div class="hd-obs">' + lv(d.levels.resistance, 'Resistance') + '</div>' +
        '<div class="hd-obs">' + lv(d.levels.support, 'Support') + '</div>' +
        (d.levels.atrNote ? '<div class="hd-obs">' + d.levels.atrNote + '</div>' : '') +
        '<div class="hd-cav" style="margin-top:6px">' + d.levels.note + '</div>' +
        '</div>';
    }

    if (d.scenarios && d.scenarios.length) {
      html += '<div class="hd-sec"><div class="hd-sec-h">Hypothetical scenarios — not predictions</div>' +
        d.scenarios.map(s =>
          '<div class="hd-scn"><b style="color:' + (s.type === 'bullish' ? 'var(--up)' : 'var(--dn)') + '">' +
          s.type.toUpperCase() + '</b> &nbsp;' + hdMd(s.condition) + '<br>&rarr; ' + hdMd(s.thenWhat) +
          '<div class="hd-cav" style="margin-top:4px">' + s.note + '</div></div>'
        ).join('') + '</div>';
    }

    if (d.news && d.news.length) {
      html += '<div class="hd-sec"><div class="hd-sec-h">News in our feed</div>' +
        d.news.map(n => '<div class="hd-obs">' +
          (n.link ? '<a href="' + n.link + '" target="_blank" rel="noopener" style="color:var(--t1)">' + hdMd(n.title) + '</a>' : hdMd(n.title)) +
          ' <span style="color:var(--t3)">— ' + (n.source || '') + '</span></div>').join('') +
        '</div>';
    }

    if (d.caveats && d.caveats.length) {
      html += '<div class="hd-sec"><div class="hd-sec-h">What this does not tell you</div>' +
        d.caveats.map(c => '<div class="hd-cav">• ' + hdMd(c) + '</div>').join('') + '</div>';
    }

    html += '<div class="hd-disc">' + d.disclaimer + '</div>';
    body.innerHTML = html;

  } catch (e) {
    body.innerHTML = '<div class="hd-msg err">' + e.message + '</div>';
  }
}

async function hdUpload(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  input.value = '';                       // allow re-uploading the same file

  if (file.size > 512 * 1024) {
    hdMsg('err', 'File is ' + Math.round(file.size / 1024) + ' KB — the limit is 512 KB.');
    return;
  }

  hdMsg('warn', 'Importing ' + file.name + '...');

  try {
    // Raw bytes, not multipart — keeps a file-upload dependency out of the backend.
    const res = await hiFetch(
      '/holdings-intel/import?filename=' + encodeURIComponent(file.name),
      { method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' } }
    );
    const json = await res.json();
    if (!json.ok) throw new Error(json.error || 'Import failed');

    const d = json.data;
    let html = '<b>Imported ' + d.imported + ' holdings</b>' +
               (d.asOf ? ' — statement as on ' + d.asOf : '') + '.';

    // Reconciliation is the headline, not a footnote. If the totals do not match
    // the broker's own summary, the user must know before trusting any number.
    if (d.reconciled) {
      html += '<br>✓ Totals reconcile exactly against the statement.';
    } else {
      html += '<br><b>⚠ Totals do NOT match the statement:</b> ' + d.reconcile.note;
    }
    if (d.deactivated)  html += '<br>' + d.deactivated + ' holding(s) no longer in the statement were marked exited.';
    if (d.unresolvedExchange && d.unresolvedExchange.length)
      html += '<br>No exchange resolved for: ' + d.unresolvedExchange.join(', ') + ' — these will show no live price.';
    if (d.warnings && d.warnings.length)
      html += '<br><br>' + d.warnings.map(w => '• ' + w).join('<br>');

    hdMsg(d.reconciled ? 'ok' : 'warn', html);
    await hdRefresh(false);

  } catch (e) {
    hdMsg('err', e.message);
  }
}

// ─── STATE ────────────────────────────────────────────────────────────────────
var allStocks=[], dispStocks=[], fKey='all', page=1, PS=8, showAll=false;
var sKey='conf', sDir=-1;
var mktChartInst=null, donutInst=null, activeTab='n50';
var sparks={};
var countdown=15, cdTimer=null;
var wsConn=null, wsReady=false;
var liveData={ indices:{}, sectors:[], advDec:{}, scanner:[], lastTs:0 };

// NSE symbol map for tabs
var TAB_MAP={
  n50:{sym:'NIFTY50',label:'NIFTY 50',srcKey:'NIFTY50'},
  bnk:{sym:'BANKNIFTY',label:'BANKNIFTY',srcKey:'BANKNIFTY'},
  mid:{sym:'MIDCAP150',label:'MIDCAP 50',srcKey:'MIDCAP150'},
  sml:{sym:'SMALLCAP',label:'NIFTY 500',srcKey:'SMALLCAP'},
};

var PAT={vcp:'VCP Stage 4',darvas:'Darvas Box',cup:'Cup & Handle',rs:'Stage 2 Base',vol:'Vol Surge',tight:'Tight Consol',stage2:'Stage 2'};

var AI_TIPS={
  vcp:'VCP (Minervini) — tightening price contractions with drying volume. Enter on pivot breakout with 1.5× volume. Stop 7–8% below entry.',
  darvas:'Darvas Box — price coiling inside defined box. Break above box top on 2× volume triggers entry. Stop just below box floor.',
  cup:'Cup & Handle (O\'Neil) — U-shaped base then handle pullback. Handle ≤15% deep. Breakout from handle high on volume.',
  rs:'RS Leader (IBD) — outperforming Nifty500 top 15%. Stage 2 uptrend confirmed. Strong institutional accumulation.',
  vol:'Volume Surge — 3–5× average volume on breakout. Institutional conviction signal. High follow-through probability.',
  tight:'Tight Base — 3–5% range for 10+ days, drying volume. Supply exhaustion. Very tight stop available.',
};

// ─── HELPERS ─────────────────────────────────────────────────────────────────
function f(n,d){if(n==null||n===undefined||isNaN(n))return '—';return Number(n).toLocaleString('en-IN',{minimumFractionDigits:d===undefined?2:d,maximumFractionDigits:d===undefined?2:d})}
function pc(n){if(n==null||isNaN(n))return '—';return (n>0?'+':'')+Number(n).toFixed(2)+'%'}
function nowIST(){return new Date().toLocaleTimeString('en-IN',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false,timeZone:'Asia/Kolkata'})}
function flash(id){var el=document.getElementById(id);if(el){el.classList.remove('flash');void el.offsetWidth;el.classList.add('flash')}}
function toast(msg,dur=2500){var t=document.getElementById('toast-el');t.textContent=msg;t.classList.add('show');setTimeout(()=>t.classList.remove('show'),dur)}
function setLiveBadge(state){
  var b=document.getElementById('live-badge');
  var cls={live:'live-badge live-on',stale:'live-badge live-off',err:'live-badge live-err'};
  var lbl={live:'<span class="pulse"></span>LIVE',stale:'⚠ Delayed',err:'✗ Offline'};
  b.className=cls[state]||cls.stale;
  b.innerHTML=lbl[state]||lbl.stale;
}

// ─── WEBSOCKET ────────────────────────────────────────────────────────────────
function connectWS(){
  var wsUrl=BACKEND.replace('https://','wss://').replace('http://','ws://')+'/ws';
  try{
    wsConn=new WebSocket(wsUrl);
    wsConn.onopen=()=>{
      wsReady=true;
      setLiveBadge('live');
      toast('Connected to live data feed ✓');
      console.log('[WS] Connected to',wsUrl);
    };
    wsConn.onmessage=(e)=>{
      try{
        var msg=JSON.parse(e.data);
        handleWSMessage(msg);
      }catch(err){}
    };
    wsConn.onclose=()=>{
      wsReady=false;
      setLiveBadge('stale');
      console.log('[WS] Disconnected — reconnecting in 5s...');
      setTimeout(connectWS,5000);
    };
    wsConn.onerror=()=>{
      wsReady=false;
      setLiveBadge('err');
    };
  }catch(e){
    setLiveBadge('err');
    console.warn('[WS] Failed to connect:',e.message);
  }
}

function handleWSMessage(msg){
  var type=msg.type, data=msg.data;
  if(type==='indices'||type==='snapshot'){
    if(data.indices) updateIndicesFromData(data.indices);
    if(data.advDec)  updateAdvDecFromData(data.advDec);
    if(data.sectors) updateSectorsFromData(data.sectors);
    liveData.lastTs=Date.now();
  }
  if(type==='scanner'&&data.stocks&&data.stocks.length>0){
    loadScannerFromData(data.stocks);
  }
  if(type==='sectors'&&data.sectors){
    updateSectorsFromData(data.sectors);
  }
  if(type==='heartbeat'){
    setLiveBadge('live');
    liveData.lastTs=Date.now();
  }
}

// ─── REST API POLLING (fallback when WS not available) ───────────────────────
async function fetchSnapshot(){
  try{
    var res=await fetch(BACKEND+'/market/snapshot',{signal:AbortSignal.timeout(8000)});
    if(!res.ok)throw new Error('HTTP '+res.status);
    var d=await res.json();
    if(d.ok&&d.data){
      if(d.data.indices) updateIndicesFromData(d.data.indices);
      if(d.data.advDec) updateAdvDecFromData(d.data.advDec);
      if(d.data.sectors) updateSectorsFromData(d.data.sectors);
      liveData.lastTs=Date.now();
      if(!wsReady) setLiveBadge('stale');
      return true;
    }
  }catch(e){
    if(!wsReady) setLiveBadge('err');
    console.warn('[REST] snapshot failed:',e.message);
  }
  return false;
}

async function fetchScanner(){
  try{
    // ?limit=500 — backend (Task 5) paginates with a default limit of 50;
    // the dashboard needs the full scan universe for client-side filter/sort/page.
    var res=await fetch(BACKEND+'/scanner/results?limit=500',{signal:AbortSignal.timeout(15000)});
    if(!res.ok)throw new Error('HTTP '+res.status);
    var d=await res.json();
    if(d.ok&&d.data&&d.data.length>0){
      loadScannerFromData(d.data);
      fetchScannerStats();
      return true;
    }
  }catch(e){
    console.warn('[REST] scanner failed:',e.message);
  }
  return false;
}

// Total Scanned / Total Matches / Scan Duration / Last Scan Time
async function fetchScannerStats(){
  try{
    var res=await fetch(BACKEND+'/scanner/stats',{signal:AbortSignal.timeout(10000)});
    var d=await res.json();
    if(d.ok&&d.data){
      var m=d.data;
      var durSec=m.duration?(m.duration/1000).toFixed(1)+'s':'—';
      var lastScan=m.lastScanAt?new Date(m.lastScanAt).toLocaleTimeString('en-IN',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false,timeZone:'Asia/Kolkata'}):'—';
      var univ=(m.universeSizeAfter!=null)?(m.universeSizeAfter+' of '+m.universeSizeBefore):(m.universeSize||'—');
      document.getElementById('scan-ts').textContent=
        univ+' scanned · '+(m.totalMatches!=null?m.totalMatches:'—')+' matches · '+durSec+' · Last scan: '+lastScan;
    }
  }catch(e){
    console.warn('[REST] scanner stats failed:',e.message);
  }
}

// Market Internals — computed from scanner's Yahoo Finance data (344 stocks)
// Populates: Advance/Decline, New 52W High/Low, Total Volume
// FII/DII genuinely requires licensed data — shown as N/A
async function fetchMarketInternals(){
  try{
    var res=await fetch(BACKEND+'/market/internals',{signal:AbortSignal.timeout(10000)});
    var d=await res.json();
    if(!d.ok||!d.data){
      // Scanner still warming up — leave existing values, update timestamp
      document.getElementById('int-ts').textContent=(d.message||'Scanner warming up')+'  ·  '+nowIST();
      return;
    }
    var data=d.data;

    // Advance / Decline
    var tot=(data.advances+data.declines)||1;
    document.getElementById('int-adv').textContent=data.advances!=null?f(data.advances,0):'—';
    document.getElementById('int-dec').textContent=data.declines!=null?f(data.declines,0):'—';
    if(document.getElementById('int-ab'))
      document.getElementById('int-ab').style.width=Math.round(data.advances/tot*100)+'%';
    if(document.getElementById('int-db'))
      document.getElementById('int-db').style.width=Math.round(data.declines/tot*100)+'%';
    // Also update the top-bar A/D ticker if NSE hasn't already populated it
    var topAd=document.getElementById('r-ad');
    if(topAd&&topAd.textContent==='— / —'){
      topAd.textContent=f(data.advances,0)+' / '+f(data.declines,0);
    }

    // 52W High / Low counts
    document.getElementById('int-nh').textContent=data.newHigh!=null?f(data.newHigh,0):'—';
    document.getElementById('int-nl').textContent=data.newLow!=null?f(data.newLow,0):'—';

    // Total Volume (in crores: 1 cr = 10M shares)
    var vol=data.totalVolume||0;
    var volStr=vol>0?(vol>=1e7?f(vol/1e7,1)+' Cr':f(vol/1e5,1)+' L'):'—';
    document.getElementById('int-vol').textContent=volStr;

    // FII / DII — not available on free tier
    document.getElementById('int-fii').textContent='N/A';
    document.getElementById('int-dii').textContent='N/A';

    var src=document.querySelector('#int-date')?.closest('.panel')?.querySelector('.data-src span');
    document.getElementById('int-ts').textContent=nowIST();
    document.getElementById('int-date').textContent=new Date().toLocaleDateString('en-IN',{day:'numeric',month:'short',year:'numeric'});
  }catch(e){
    console.warn('[REST] market internals failed:',e.message);
  }
}

// ─── DATA UPDATERS ────────────────────────────────────────────────────────────
function updateIndicesFromData(indices){
  var map={
    NIFTY50:['r-n50','r-n50c'],
    BANKNIFTY:['r-bnk','r-bnkc'],
    MIDCAP150:['r-mid','r-midc'],
    SMALLCAP:['r-sml','r-smlc'],
  };
  Object.entries(map).forEach(([key,[vid,cid]])=>{
    var d=indices[key];
    if(!d||!d.price)return;
    var vEl=document.getElementById(vid);
    var cEl=document.getElementById(cid);
    if(!vEl||!cEl)return;
    var newVal=f(d.price,key==='INDIAVIX'?2:2);
    if(vEl.textContent!==newVal){ vEl.textContent=newVal; flash(vid); }
    var chgTxt=(d.change>=0?'+':'')+f(d.change,2)+' ('+Math.abs(d.changePct||0).toFixed(2)+'%)';
    cEl.textContent=chgTxt;
    cEl.className='idx-ch '+(d.change>=0?'up':'dn');
  });
  // VIX
  var vix=indices['INDIAVIX'];
  if(vix&&vix.price){
    document.getElementById('r-vix').textContent=f(vix.price,2);
    var vc=document.getElementById('r-vixc');
    vc.textContent=(vix.change>=0?'+':'')+f(vix.change,2)+' ('+Math.abs(vix.changePct||0).toFixed(2)+'%)';
    vc.className='idx-ch '+(vix.change<0?'up':'dn');
  }
  liveData.indices=indices;
  // Rebuild the intraday chart with real chartData now that it's available —
  // previously this never happened post-init, leaving fabricated points on
  // screen indefinitely even after real data loaded.
  buildMktChart(activeTab);
  // Update active market tab
  updateMktTabDisplay();
  document.getElementById('mkt-ts').textContent=nowIST();
}

function updateAdvDecFromData(d){
  // ok:false means NSE was unreachable — show explicit "unavailable", never 0/0
  if(!d||d.ok===false){
    document.getElementById('r-ad').textContent='— / —';
    document.getElementById('int-adv').textContent='—';
    document.getElementById('int-dec').textContent='—';
    document.getElementById('int-ab').style.width='0%';
    document.getElementById('int-db').style.width='0%';
    document.getElementById('r-adb').style.width='4px';
    document.getElementById('r-dcb').style.width='4px';
    document.getElementById('int-ts').textContent='NSE unavailable · '+nowIST();
    return;
  }
  // Guard against null values (ok:true but advances/declines not yet populated)
  if(d.advances==null||d.declines==null)return;
  var tot=(d.advances+d.declines)||1;
  document.getElementById('r-ad').textContent=f(d.advances,0)+' / '+f(d.declines,0);
  document.getElementById('int-adv').textContent=f(d.advances,0);
  document.getElementById('int-dec').textContent=f(d.declines,0);
  document.getElementById('int-ab').style.width=Math.round(d.advances/tot*100)+'%';
  document.getElementById('int-db').style.width=Math.round(d.declines/tot*100)+'%';
  document.getElementById('r-adb').style.width=Math.round(d.advances/tot*64)+'px';
  document.getElementById('r-dcb').style.width=Math.round(d.declines/tot*64)+'px';
  // int-nh, int-nl, int-vol, int-fii, int-dii: real-time data unavailable — shown as '—' until a live feed is connected
  document.getElementById('int-ts').textContent=nowIST();
  document.getElementById('int-date').textContent=new Date().toLocaleDateString('en-IN',{day:'numeric',month:'short',year:'numeric'});
}

function updateSectorsFromData(sectors){
  if(!sectors||!sectors.length)return;
  // sectors from backend: [{name:'IT',changePct:2.1,ok:true},...]
  // Real data only: keep sectors whose fetch actually succeeded. Never pad
  // with fabricated values when fewer than expected sectors report ok:true.
  var mapped=sectors.map(s=>({
    n:({'IT':'IT / Technology','PHARMA':'Pharma','FMCG':'FMCG','AUTO':'Auto','METAL':'Metals','REALTY':'Realty','BANK':'Banking & Finance'}[s.name]||s.name),
    c:s.changePct||0,
    ok:s.ok
  })).filter(s=>s.ok!==false);
  if(!mapped.length) return; // leave existing/loading state — never fabricate
  renderSectors(mapped);
}

function loadScannerFromData(stocks){
  // Map real backend scanner fields (scanner.js v6) to UI format
  allStocks=stocks.map(s=>({
    sym:   s.sym||'—',
    name:  s.name||s.sym||'—',
    sec:   s.sector||'—',
    industry: s.industry||'—',
    cap:   s.cap||'—',
    foStock: !!s.foStock,
    cmp:   s.cmp||0,
    chg:   s.chg||0,
    st:    s.strat||'—',
    stratName: s.stratName||s.strat||'—',
    cat:   s.cat||'pre',
    rs:    s.rs||0,
    priceStrength: s.priceStrength||0,
    vol:   s.vol||0,
    avgVolume: s.avgVolume||0,
    curVolume: s.curVolume||0,
    turnoverLakhs: s.turnoverLakhs ?? null,
    entry: s.entry||0,
    sl:    s.stop||0,
    t1:    s.t1||0,
    t2:    s.t2||0,
    rr:    s.rr||0,
    conf:  s.conf||0,
    vcpStage: s.vcpStage||null,
    minerviniScore: s.minerviniScore||null,
    proximity52w: s.proximity52w||0,
    hi52w: s.hi52w||0,
    lo52w: s.lo52w||0,
    scannedAt: s.scannedAt||Date.now(),
  }));
  allStocks.sort((a,b)=>b.conf-a.conf);
  dispStocks=[...allStocks];
  renderScan();
  var ts=nowIST();
  document.getElementById('k-cand').textContent=allStocks.length;
  document.getElementById('k-cand-s').textContent=allStocks.filter(s=>s.conf>=8).length+' high-confidence';
  document.getElementById('sb-pre').textContent=allStocks.filter(s=>s.cat==='pre').length;
  document.getElementById('sb-act').textContent=allStocks.filter(s=>s.cat==='active').length;
  document.getElementById('sb-mom').textContent=allStocks.filter(s=>s.cat==='mom').length;
  document.getElementById('footer-ts').textContent='Last updated: '+ts;
  toast('Scanner updated — '+allStocks.length+' signals loaded');
  if (typeof activeView !== 'undefined' && activeView === 'strategies') renderStratTable();
  if (typeof activeView !== 'undefined' && activeView === 'scanner') renderScan2();
}

// ─── SPARKS ───────────────────────────────────────────────────────────────────
function buildSpark(id,data,col,fill){
  var c=document.getElementById(id);if(!c)return;
  if(sparks[id])sparks[id].destroy();
  sparks[id]=new Chart(c,{
    type:'line',
    data:{labels:data.map((_,i)=>i),datasets:[{data,borderColor:col,borderWidth:1.5,pointRadius:0,fill:true,backgroundColor:fill||'rgba(34,197,94,.07)',tension:.4}]},
    options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},tooltip:{enabled:false}},scales:{x:{display:false},y:{display:false}},animation:{duration:400}}
  });
}
// NOTE: KPI sparklines (sp1-sp6) intentionally render nothing until a real
// historical time-series source is wired up. The previous buildSparks()
// function populated them with hardcoded fake arrays — removed per the
// project's no-fabricated-data rule rather than replaced with another guess.

// ─── SECTORS ─────────────────────────────────────────────────────────────────
function renderSectors(secs){
  var sorted=[...secs].sort((a,b)=>b.c-a.c);
  document.getElementById('sec-bars').innerHTML=sorted.map(s=>{
    var w=Math.max(2,Math.min(100,(s.c+2.5)/5*100));
    return `<div class="sec-row"><span class="sec-nm">${s.n}</span><div class="sec-bw"><div class="sec-bf" style="width:${w.toFixed(0)}%;background:${s.c>=0?'var(--up)':'var(--dn)'}"></div></div><span class="sec-vl ${s.c>=0?'up':'dn'}">${pc(s.c)}</span></div>`;
  }).join('');
  var top=sorted[0],weak=sorted[sorted.length-1];
  document.getElementById('top-sec').textContent=top.n;
  document.getElementById('top-sec-v').textContent=pc(top.c);
  document.getElementById('weak-sec').textContent=weak.n;
  document.getElementById('weak-sec-v').textContent=pc(weak.c);
  document.getElementById('sec-ts').textContent="Today's movement";
  document.getElementById('sec-ts2').textContent=nowIST();
  buildDonut(sorted);
}

function buildDonut(secs){
  var c=document.getElementById('donutC');if(!c)return;
  if(donutInst)donutInst.destroy();
  var cols=['#22C55E','#16a34a','#15803d','#3B82F6','#60a5fa','#EF4444','#b91c1c'];
  donutInst=new Chart(c,{
    type:'doughnut',
    data:{labels:secs.map(s=>s.n),datasets:[{data:secs.map(s=>Math.max(0.1,Math.abs(s.c))),backgroundColor:secs.map((s,i)=>s.c>=0?cols[i%5]:cols[5+(i%2)]),borderWidth:0.5,borderColor:'#0C1526'}]},
    options:{responsive:true,maintainAspectRatio:false,cutout:'65%',plugins:{legend:{display:false},tooltip:{callbacks:{label:v=>v.label+': '+pc(secs[v.dataIndex].c)}}}}
  });
}

// ─── ALERTS — real data: scanner breakout/volume alerts + portfolio intelligence ──
// Replaces the previous hardcoded ALERTS array. Deferred call (see init()) so
// pfHeaders() and the stored Holdings token are available first.
async function loadAlerts(){
  var feed  = document.getElementById('alerts-feed');
  var cntEl = document.getElementById('al-cnt');
  var items = [];

  var results = await Promise.allSettled([
    fetch(BACKEND+'/scanner/breakout-alerts?limit=5',{signal:AbortSignal.timeout(15000)}).then(r=>r.json()),
    fetch(BACKEND+'/scanner/volume-alerts?limit=5',{signal:AbortSignal.timeout(15000)}).then(r=>r.json()),
    fetch(BACKEND+'/portfolio/intelligence/alerts?live=true',{headers:pfHeaders(),signal:AbortSignal.timeout(15000)}).then(r=>r.json()),
  ]);
  var boRes=results[0], volRes=results[1], intRes=results[2];

  if(boRes.status==='fulfilled' && boRes.value.ok){
    boRes.value.data.forEach(function(a){
      items.push({
        ic:'BO', ib:'#0d2e1a', ic2:'#22C55E',
        t:a.sym+' — '+(a.alertType||'Breakout'),
        s:'Conf '+(a.conf!=null?a.conf+'/10':'—')+' · RS '+(a.rs!=null?a.rs:'—')+' · CMP ₹'+f(a.cmp),
        tm:a.scannedAt?new Date(a.scannedAt).toLocaleTimeString('en-IN',{hour:'2-digit',minute:'2-digit',hour12:false,timeZone:'Asia/Kolkata'}):'—',
        sev:'#22C55E', ts:a.scannedAt||0,
      });
    });
  }
  if(volRes.status==='fulfilled' && volRes.value.ok){
    volRes.value.data.forEach(function(a){
      items.push({
        ic:'VOL', ib:'#2a1e06', ic2:'#F59E0B',
        t:a.sym+' — '+(a.alertType||'Volume Surge'),
        s:(a.volRatio!=null?f(a.volRatio,1)+'x avg volume':'')+' · CMP ₹'+f(a.cmp),
        tm:a.scannedAt?new Date(a.scannedAt).toLocaleTimeString('en-IN',{hour:'2-digit',minute:'2-digit',hour12:false,timeZone:'Asia/Kolkata'}):'—',
        sev:'#F59E0B', ts:a.scannedAt||0,
      });
    });
  }
  if(intRes.status==='fulfilled' && intRes.value.ok && intRes.value.data && intRes.value.data.alerts){
    var sevColor={CRITICAL:'#EF4444',WARNING:'#F59E0B',INFO:'#3B82F6'};
    var sevBg={CRITICAL:'#2e0d0d',WARNING:'#2a1e06',INFO:'#0d1b35'};
    intRes.value.data.alerts.forEach(function(a){
      items.push({
        ic:a.severity==='CRITICAL'?'!':a.severity==='WARNING'?'W':'i',
        ib:sevBg[a.severity]||'#0d1b35', ic2:sevColor[a.severity]||'#3B82F6',
        t:(a.symbol||'Portfolio')+' — '+a.type,
        s:a.message,
        tm:a.generatedAt?new Date(a.generatedAt).toLocaleTimeString('en-IN',{hour:'2-digit',minute:'2-digit',hour12:false,timeZone:'Asia/Kolkata'}):'—',
        sev:sevColor[a.severity]||'#3B82F6', ts:a.generatedAt?new Date(a.generatedAt).getTime():0,
      });
    });
  }

  items.sort(function(a,b){ return (b.ts||0)-(a.ts||0); });
  items = items.slice(0,8);
  if(cntEl) cntEl.textContent = items.length;

  // Update sidebar badges — Breakout Alerts and Volume Alerts counts
  var boCount  = (boRes.status==='fulfilled' && boRes.value.ok) ? (boRes.value.data||[]).length : 0;
  var volCount = (volRes.status==='fulfilled' && volRes.value.ok) ? (volRes.value.data||[]).length : 0;
  var sbBal = document.getElementById('sb-bal');
  var sbVol = document.getElementById('sb-vol');
  if (sbBal) sbBal.textContent = boCount  || '—';
  if (sbVol) sbVol.textContent = volCount || '—';

  if(!feed) return;
  feed.innerHTML = items.length ? items.map(a=>`
    <div class="al-it">
      <div class="al-ic" style="background:${a.ib};color:${a.ic2}">${a.ic}</div>
      <div class="al-b"><div class="al-t">${a.t}</div><div class="al-s">${a.s}</div></div>
      <div class="al-m"><div class="al-tm">${a.tm}</div><div class="sev" style="background:${a.sev}"></div></div>
    </div>`).join('')
    : '<div style="padding:20px;text-align:center;color:var(--t3);font-size:10px">No alerts currently — scanner and portfolio signals will appear here</div>';
}


// ─── SCANNER TABLE ────────────────────────────────────────────────────────────
function renderScan(){
  var total=dispStocks.length;
  var end=showAll?total:Math.min(page*PS,total);
  var start=showAll?0:(page-1)*PS;
  var slice=dispStocks.slice(start,end);
  document.getElementById('pag-info').textContent='Showing '+(total?start+1:0)+' to '+end+' of '+total+' candidates';
  document.getElementById('scan-cnt').textContent=total;
  document.getElementById('scan-body').innerHTML=slice.length?slice.map((s,i)=>`
    <tr onclick="openModal(${allStocks.indexOf(s)})">
      <td style="color:var(--t3)">${start+i+1}</td>
      <td><span class="sym">${s.sym}</span><div style="font-size:9px;color:var(--t3)">${s.sec}</div></td>
      <td style="color:var(--t1);font-weight:500">₹${f(s.cmp)}</td>
      <td>${s.cat==='active'?'<span class="cat-a">Active BO</span>':s.cat==='pre'?'<span class="cat-p">Pre-Breakout</span>':'<span class="cat-m">Momentum</span>'}</td>
      <td><span class="pat">${s.stratName||PAT[s.st]||s.st}</span></td>
      <td><span style="color:${s.vol>=3?'var(--up)':s.vol>=2?'var(--warn)':'var(--t2)'};font-weight:500">${f(s.vol,1)}×</span></td>
      <td><span style="color:${s.rs>=90?'var(--up)':s.rs>=80?'var(--warn)':'var(--t2)'}">${Math.round(s.rs)}</span></td>
      <td style="color:var(--acc2)">₹${f(s.entry)}</td>
      <td class="dn">₹${f(s.sl)}</td>
      <td class="up">₹${f(s.t1)}</td>
      <td class="up">₹${f(s.t2)}</td>
      <td><span class="cn ${s.conf>=8?'c-hi':s.conf>=6?'c-md':'c-lo'}">${Math.round(s.conf)}</span></td>
    </tr>`).join(''):
    '<tr><td colspan="12" style="padding:12px;color:var(--t3);text-align:center">No results match filter</td></tr>';
  var pages=Math.ceil(total/PS);
  var pb=document.getElementById('pag-btns');
  pb.innerHTML=(!showAll&&pages>1)?Array.from({length:Math.min(pages,5)},(_,i)=>`<button class="pag-btn${i+1===page?' active':''}" onclick="goPage(${i+1})">${i+1}</button>`).join(''):'';
}

function filterScan(){
  var q=document.getElementById('scan-q').value.toLowerCase().trim();
  dispStocks=allStocks.filter(s=>{
    var cm=fKey==='all'||s.st===fKey||(fKey==='pre'&&s.cat==='pre')||(fKey==='active'&&s.cat==='active')||(fKey==='mom'&&s.cat==='mom');
    var qm=!q||s.sym.toLowerCase().includes(q)||s.sec.toLowerCase().includes(q);
    return cm&&qm;
  });
  dispStocks.sort((a,b)=>{
    var av=a[sKey],bv=b[sKey];
    if(typeof av==='string')return av.localeCompare(bv)*sDir;
    return ((bv||0)-(av||0))*sDir;
  });
  page=1;renderScan();
}

function chipClick(el,k){
  fKey=k;
  document.querySelectorAll('.chip').forEach(b=>b.classList.remove('sel'));
  el.classList.add('sel');
  filterScan();
}

function setFilter(k){
  fKey=k;
  if(activeView!=='dashboard') switchView('dashboard');
  document.querySelectorAll('.chip').forEach(b=>b.classList.remove('sel'));
  var c=document.getElementById('chip-'+k);
  if(c)c.classList.add('sel'); else document.getElementById('chip-all').classList.add('sel');
  filterScan();
  setTimeout(function(){ document.getElementById('main').scrollTo({top:300,behavior:'smooth'}); },50);
}

function sortBy(k){
  if(sKey===k)sDir*=-1; else{sKey=k;sDir=-1;}
  filterScan();
}

function goPage(p){page=p;renderScan()}
function toggleAll(){showAll=!showAll;document.getElementById('va-btn').textContent=showAll?'Show Less ‹':'View All ›';renderScan()}

async function triggerRescan(){
  document.getElementById('scan-body').innerHTML='<tr><td colspan="12" style="padding:14px;color:var(--t3);text-align:center"><span class="spin">⟳</span> Rescanning NSE universe via live API...</td></tr>';
  document.getElementById('scan-ts').textContent='Scanning...';
  try{
    await fetch(BACKEND+'/scanner/rescan',{method:'POST',signal:AbortSignal.timeout(5000)});
  }catch(e){}
  // Fetch fresh results after 2s
  setTimeout(async()=>{
    var ok=await fetchScanner();
    if(!ok){
      document.getElementById('scan-ts').textContent='Scanner data unavailable · '+nowIST();
      document.getElementById('scan-body').innerHTML='<tr><td colspan="12" style="padding:14px;color:var(--t3);text-align:center">Scanner is initialising — check back in 60s</td></tr>';
    }
  },2000);
}

// ─── MARKET CHART ─────────────────────────────────────────────────────────────
function buildMktChart(tab){
  var d=liveData.indices[TAB_MAP[tab]?.srcKey];
  var c=document.getElementById('mktC');if(!c)return;
  if(mktChartInst)mktChartInst.destroy();
  // Real data only — Yahoo's chartData (5-min interval intraday closes),
  // already returned by fetchYahooQuote() on the backend. No fabricated
  // random-walk filler. If not yet loaded, the chart simply renders empty.
  var pts = (d && Array.isArray(d.chartData)) ? d.chartData.filter(v=>v!=null) : [];
  var labelsAll=[];
  for(var h=9;h<=15;h++)for(var m=0;m<60;m+=5){if(h===9&&m<15)continue;if(h===15&&m>30)continue;labelsAll.push(h+':'+(m<10?'0':'')+m)}
  var labels=labelsAll.slice(0,pts.length);
  var isUp=(d?.change||0)>=0;
  mktChartInst=new Chart(c,{
    type:'line',
    data:{labels:labels,datasets:[{data:pts,borderColor:isUp?'#22C55E':'#EF4444',borderWidth:1.5,pointRadius:0,fill:true,backgroundColor:isUp?'rgba(34,197,94,.06)':'rgba(239,68,68,.06)',tension:.3}]},
    options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},tooltip:{mode:'index',intersect:false,callbacks:{label:v=>'₹'+f(v.raw,2)}}},scales:{x:{grid:{color:'rgba(30,58,95,.3)'},ticks:{color:'#4B607E',font:{size:8},maxTicksLimit:8}},y:{grid:{color:'rgba(30,58,95,.3)'},ticks:{color:'#4B607E',font:{size:8},callback:v=>f(v,0)}}}}
  });
}

function updateMktTabDisplay(){
  var d=liveData.indices[TAB_MAP[activeTab]?.srcKey];
  if(!d||!d.price)return;
  document.getElementById('mkt-price').textContent=f(d.price,2);
  document.getElementById('mkt-chg').textContent=(d.change>=0?'+':'')+f(d.change,2)+' ('+Math.abs(d.changePct||0).toFixed(2)+'%)';
  document.getElementById('mkt-chg').className='mp-c '+(d.change>=0?'up':'dn');
  document.getElementById('mkt-h').textContent=f(d.dayHigh,2);
  document.getElementById('mkt-l').textContent=f(d.dayLow,2);
  document.getElementById('mkt-o').textContent=f(d.open,2);
  document.getElementById('mkt-pc').textContent=f(d.previousClose,2);
  document.getElementById('mkt-src').textContent='Yahoo Finance '+TAB_MAP[activeTab].sym+' · ~15s delayed';
}

function setMktTab(el,tab){
  activeTab=tab;
  document.querySelectorAll('.mkt-tab').forEach(b=>b.classList.remove('active'));
  el.classList.add('active');
  updateMktTabDisplay();
  buildMktChart(tab);
}

function switchMktTab(tab){
  var tabEls=document.querySelectorAll('.mkt-tab');
  var map={n50:0,bnk:1,mid:2,sml:3};
  var el=tabEls[map[tab]||0];
  if(el)setMktTab(el,tab);
  document.getElementById('main').scrollTo({top:500,behavior:'smooth'});
}

// ─── MODAL ────────────────────────────────────────────────────────────────────
function openModal(idx){
  var s=allStocks[idx];if(!s)return;
  var catLabel=s.cat==='active'?'Active BO':s.cat==='pre'?'Pre-Breakout':'Momentum';
  document.getElementById('modal-title').textContent=s.sym;
  document.getElementById('modal-sub').textContent=s.sec+' · '+catLabel+' · '+PAT[s.st];
  document.getElementById('modal-gr').innerHTML=`
    <div class="modal-cl"><div class="modal-ll">CMP</div><div class="modal-vl">₹${f(s.cmp)}</div></div>
    <div class="modal-cl"><div class="modal-ll">Volume Ratio</div><div class="modal-vl ${s.vol>=3?'up':'wc'}">${f(s.vol,1)}×</div></div>
    <div class="modal-cl"><div class="modal-ll">Entry Zone</div><div class="modal-vl" style="color:var(--acc2)">₹${f(s.entry)}</div></div>
    <div class="modal-cl"><div class="modal-ll">Stop Loss</div><div class="modal-vl dn">₹${f(s.sl)}</div></div>
    <div class="modal-cl"><div class="modal-ll">Target 1</div><div class="modal-vl up">₹${f(s.t1)}</div></div>
    <div class="modal-cl"><div class="modal-ll">Target 2</div><div class="modal-vl up">₹${f(s.t2)}</div></div>
    <div class="modal-cl"><div class="modal-ll">RS Score</div><div class="modal-vl ${s.rs>=90?'up':'wc'}">${Math.round(s.rs)}/100</div></div>
    <div class="modal-cl"><div class="modal-ll">Confidence</div><div class="modal-vl ${s.conf>=8?'up':'wc'}">${Math.round(s.conf)}/10</div></div>
    <div class="modal-cl"><div class="modal-ll">Risk:Reward</div><div class="modal-vl up">${((s.t1-s.entry)/(s.entry-s.sl)||0).toFixed(1)}:1</div></div>
    <div class="modal-cl"><div class="modal-ll">Category</div><div class="modal-vl" style="color:var(--t2)">${catLabel}</div></div>`;
  document.getElementById('modal-ai').textContent=AI_TIPS[s.st]||'No analysis available.';
  document.getElementById('modal').style.display='flex';
}

// ─── UI UTILS ─────────────────────────────────────────────────────────────────
function toggleSB(){
  var sb=document.getElementById('sidebar');
  sb.style.width=sb.style.width==='44px'?'178px':'44px';
}

// ─── CLOCK + COUNTDOWN ────────────────────────────────────────────────────────
function updateClock(){
  var ist=new Date(new Date().toLocaleString('en-US',{timeZone:'Asia/Kolkata'}));
  var h=ist.getHours(),m=ist.getMinutes(),ap=h>=12?'PM':'AM';
  h=h%12||12;
  document.getElementById('r-time').textContent=h+':'+(m<10?'0':'')+m+' '+ap;
  document.getElementById('r-date').textContent=ist.toLocaleDateString('en-IN',{day:'numeric',month:'long',year:'numeric'});
}

function startCountdown(){
  clearInterval(cdTimer);
  countdown=15;
  document.getElementById('r-cnt').textContent='15s';
  cdTimer=setInterval(()=>{
    countdown--;
    document.getElementById('r-cnt').textContent=countdown+'s';
    if(countdown<=0){
      countdown=15;
      // Only poll REST if WS is not connected
      if(!wsReady)fetchSnapshot();
      document.getElementById('footer-ts').textContent='Last updated: '+nowIST();
    }
  },1000);
}

// ─── MARKET HEALTH KPI (k-health / k-score) ──────────────────────────────────
// Calls GET /market/health — deterministic rule-based score (no randomness).
// Label colour: STRONGLY BULLISH/BULLISH → green, NEUTRAL → warn, BEARISH/STRONGLY BEARISH → red.
// Shows "—" and "Unavailable" when backend is unreachable or market service is initialising.
async function loadMarketHealth() {
  var healthEl = document.getElementById('k-health');
  var scoreEl  = document.getElementById('k-score');
  if (!healthEl || !scoreEl) return;

  try {
    var res = await fetch(BACKEND + '/market/health', { signal: AbortSignal.timeout(10000) });
    var d   = await res.json();

    if (!d.ok || d.score == null) {
      // Backend returned ok:false (market service initialising or error)
      healthEl.textContent = d.label || 'Unavailable';
      healthEl.className   = 'health-bull';
      healthEl.style.color = 'var(--t3)';
      scoreEl.textContent  = 'Score: — / 100' + (d.dataComplete === false ? ' · partial data' : '');
      return;
    }

    // Colour by label
    var col;
    if      (d.label === 'STRONGLY BULLISH') col = 'var(--up)';
    else if (d.label === 'BULLISH')          col = 'var(--up)';
    else if (d.label === 'NEUTRAL')          col = 'var(--warn)';
    else if (d.label === 'BEARISH')          col = 'var(--dn)';
    else                                     col = 'var(--dn)';   // STRONGLY BEARISH

    healthEl.textContent = d.label;
    healthEl.className   = 'health-bull';
    healthEl.style.color = col;
    scoreEl.textContent  = 'Score: ' + d.score + '/100' + (d.dataComplete ? '' : ' · partial');
    flash('k-health');

  } catch (e) {
    // Network error — show explicit unavailable, never stale static text
    console.warn('[MarketHealth] fetch failed:', e.message);
    if (healthEl) { healthEl.textContent = '—'; healthEl.style.color = 'var(--t3)'; }
    if (scoreEl)  scoreEl.textContent = 'Score: unavailable';
  }
}

// ─── SENTIMENT GAUGE (News view) — reuses GET /market/health, same real ──────
// deterministic score as the dashboard Market Health KPI. Replaces the
// previous hardcoded 72%/BULLISH bar. Lazy-loaded only when News view opens.
async function loadSentimentGauge(){
  var labelEl=document.getElementById('sent-label');
  var barEl=document.getElementById('sent-bar');
  var scoreEl=document.getElementById('sent-score');
  if(!labelEl||!barEl||!scoreEl) return;
  try{
    var res=await fetch(BACKEND+'/market/health',{signal:AbortSignal.timeout(10000)});
    var d=await res.json();
    if(!d.ok || d.score==null){
      labelEl.textContent=d.label||'Unavailable'; labelEl.style.color='var(--t3)';
      barEl.style.width='0%';
      scoreEl.textContent='Market health service unavailable';
      return;
    }
    var bullish = d.label==='STRONGLY BULLISH'||d.label==='BULLISH';
    var bearish = d.label==='STRONGLY BEARISH'||d.label==='BEARISH';
    var col = bullish?'var(--up)':bearish?'var(--dn)':'var(--warn)';
    labelEl.textContent=d.label;
    labelEl.style.color=col;
    barEl.style.width=Math.max(0,Math.min(100,d.score))+'%';
    barEl.style.background = bearish
      ? 'linear-gradient(90deg,var(--dn),#b91c1c)'
      : bullish
        ? 'linear-gradient(90deg,var(--up),#16a34a)'
        : 'linear-gradient(90deg,var(--warn),#b45309)';
    scoreEl.textContent = d.score+'% · '+d.label+(d.dataComplete===false?' · partial data':'');
  }catch(e){
    labelEl.textContent='Unavailable'; labelEl.style.color='var(--t3)';
    barEl.style.width='0%';
    scoreEl.textContent='Data unavailable';
  }
}

// ─── DASHBOARD PORTFOLIO KPIs ─────────────────────────────────────────────────
// Calls /portfolio/summary + /portfolio/analytics/health + /portfolio/analytics/risk
// in parallel and wires k-pos, k-ret, k-risk, k-wr on the dashboard.
// Zero-position / no-data state always shows — (never fabricated numbers).
async function loadDashboardPortfolioKPIs() {
  var headers = pfHeaders();
  try {
    var [sumRes, healthRes, riskRes] = await Promise.all([
      fetch(BACKEND + '/portfolio/summary',          { headers, signal: AbortSignal.timeout(12000) }),
      fetch(BACKEND + '/portfolio/analytics/health', { headers, signal: AbortSignal.timeout(12000) }),
      fetch(BACKEND + '/portfolio/analytics/risk',   { headers, signal: AbortSignal.timeout(12000) }),
    ]);

    var sumData    = await sumRes.json();
    var healthData = await healthRes.json();
    var riskData   = await riskRes.json();

    var sum    = (sumData.ok    && sumData.data)    ? sumData.data    : null;
    var health = (healthData.ok && healthData.data) ? healthData.data : null;
    var risk   = (riskData.ok   && riskData.data)   ? riskData.data   : null;

    // ── k-pos: Active Positions ───────────────────────────────────────────────
    // IMPORTANT: sum.positionCount (from /portfolio/summary) counts ALL
    // positions regardless of status, including closed ones — getPositions()
    // has no status filter. health.openTrades (from /portfolio/analytics/health)
    // correctly filters to status IN ('open','partial'), matching what "Active
    // Positions" actually means. Always use health.openTrades here — never the
    // unfiltered summary count, even as a fallback, or a closed position would
    // silently inflate this number the moment any trade is fully sold.
    var posEl  = document.getElementById('k-pos');
    var posSEl = document.getElementById('k-pos-s');
    if (posEl && posSEl) {
      var posCount = health ? health.openTrades : null;
      if (posCount != null) {
        posEl.textContent  = posCount;
        posEl.className    = 'kpi-v';
        posSEl.textContent = posCount === 0 ? 'No positions' : 'Open trades';
      } else {
        posEl.textContent  = '—';
        posEl.className    = 'kpi-v';
        posSEl.textContent = 'No positions';
      }
      flash('k-pos');
    }

    // ── k-ret: Total Return (unrealized, since inception) ─────────────────────
    // Use unrealized P&L % from /portfolio/summary (totalPnLPct). True
    // month-to-date return would require NAV-snapshot history this schema
    // doesn't have — labeled honestly as "Total Return" rather than "MTD".
    var retEl  = document.getElementById('k-ret');
    var retSEl = document.getElementById('k-ret-s');
    if (retEl && retSEl) {
      var posCount2 = health ? health.openTrades : 0;
      if (sum && (sum.netUnrealizedPnLPct != null || sum.totalPnLPct != null)) {
        var isNet = sum.netUnrealizedPnLPct != null;
        var pct   = isNet ? sum.netUnrealizedPnLPct : sum.totalPnLPct;
        retEl.textContent  = (pct >= 0 ? '+' : '') + pct.toFixed(2) + '%';
        retEl.className    = 'kpi-v ' + (pct >= 0 ? 'up' : 'dn');
        retSEl.textContent = isNet ? 'Net of est. charges' : 'Unrealized';
      } else if (posCount2 === 0) {
        retEl.textContent  = '—';
        retEl.className    = 'kpi-v';
        retSEl.textContent = 'No positions';
      } else {
        // Positions exist but live prices unavailable
        retEl.textContent  = '—';
        retEl.className    = 'kpi-v';
        retSEl.textContent = 'Prices unavailable';
      }
      flash('k-ret');
    }

    // ── k-risk: Portfolio Risk (exposure %) ───────────────────────────────────
    // exposurePct from /portfolio/analytics/risk = capital deployed / total capital.
    // Subtext: HHI concentration label.
    var riskEl  = document.getElementById('k-risk');
    var riskSEl = document.getElementById('k-risk-s');
    if (riskEl && riskSEl) {
      if (risk && risk.positionCount > 0 && risk.exposurePct != null) {
        var exp = risk.exposurePct;
        riskEl.textContent  = exp.toFixed(1) + '%';
        riskEl.className    = 'kpi-v ' + (exp > 80 ? 'dn' : exp > 50 ? 'wc' : 'up');
        riskSEl.textContent = 'Exposure · ' + (risk.hhiLabel || 'Portfolio');
      } else if (risk && risk.positionCount === 0) {
        riskEl.textContent  = '—';
        riskEl.className    = 'kpi-v';
        riskSEl.textContent = 'No positions';
      } else {
        riskEl.textContent  = '—';
        riskEl.className    = 'kpi-v';
        riskSEl.textContent = 'Unavailable';
      }
      flash('k-risk');
    }

    // ── k-wr: Win Rate ────────────────────────────────────────────────────────
    // winRate from /portfolio/analytics/health (all-time closed trades).
    // Subtext: winningTradesW / losingTradesL.
    var wrEl  = document.getElementById('k-wr');
    var wrSEl = document.getElementById('k-wr-s');
    if (wrEl && wrSEl) {
      if (health && health.winRate != null) {
        wrEl.textContent  = health.winRate.toFixed(1) + '%';
        wrEl.className    = 'kpi-v ' + (health.winRate >= 50 ? 'up' : 'dn');
        wrSEl.textContent = health.winningTrades + 'W / ' + health.losingTrades + 'L';
      } else if (health && health.closedTrades === 0) {
        wrEl.textContent  = '—';
        wrEl.className    = 'kpi-v';
        wrSEl.textContent = 'No closed trades';
      } else {
        wrEl.textContent  = '—';
        wrEl.className    = 'kpi-v';
        wrSEl.textContent = 'Unavailable';
      }
      flash('k-wr');
    }

  } catch (e) {
    // On any network/parse error: show — across all four cards, never fabricate
    console.warn('[KPI] Dashboard portfolio KPIs failed:', e.message);
    ['k-pos','k-ret','k-risk','k-wr'].forEach(function(id) {
      var el = document.getElementById(id);
      if (el) { el.textContent = '—'; el.className = 'kpi-v'; }
    });
    var subtexts = { 'k-pos-s':'No positions', 'k-ret-s':'Unavailable', 'k-risk-s':'Unavailable', 'k-wr-s':'Unavailable' };
    Object.entries(subtexts).forEach(function([id, txt]) {
      var el = document.getElementById(id); if (el) el.textContent = txt;
    });
  }
}

// ─── INIT ─────────────────────────────────────────────────────────────────────
async function init(){
  // buildMktChart/renderSectors are intentionally NOT seeded with fabricated
  // data here. The chart renders empty until real Yahoo chartData arrives
  // (buildMktChart is re-invoked from updateIndicesFromData). The sector
  // panel keeps its HTML "Fetching sector data..." placeholder until real
  // sector data arrives via updateSectorsFromData().
  buildMktChart('n50');
  updateClock();

  // Loading state — no fallback/fake data (real scan results load via fetchScanner below)
  allStocks=[];
  dispStocks=[];
  document.getElementById('scan-body').innerHTML='<tr><td colspan="12" style="padding:14px;color:var(--t3);text-align:center"><span class="spin">⟳</span> Connecting to live scanner...</td></tr>';
  document.getElementById('scan-ts').textContent='Connecting to live scanner...';
  document.getElementById('k-cand').textContent='—';
  document.getElementById('k-cand-s').textContent='loading...';
  document.getElementById('sb-pre').textContent='—';
  document.getElementById('sb-act').textContent='—';
  document.getElementById('sb-mom').textContent='—';

  // Connect WebSocket for real-time streaming
  connectWS();

  // Immediately try REST snapshot (don't wait for WS)
  setTimeout(async()=>{
    var ok=await fetchSnapshot();
    if(ok) toast('Live market data loaded ✓');
  },1000);

  // Fetch scanner from backend (real data)
  setTimeout(async()=>{
    var ok=await fetchScanner();
    if(ok) toast('Live breakout signals loaded ✓');
  },2500);

  // Market breadth (NSE Nifty 500 advance/decline + 52wk high/low) — real data
  setTimeout(fetchMarketInternals, 3500);

  setInterval(updateClock,1000);
  startCountdown();

  // REST polling every 15s as backup to WS
  setInterval(()=>{
    if(!wsReady){ fetchSnapshot(); }
    document.getElementById('footer-ts').textContent='Last updated: '+nowIST();
  },15000);

  // Scanner polling every 45s
  setInterval(()=>{ if(!wsReady) fetchScanner(); },45000);

  // Market breadth refresh every 60s
  setInterval(fetchMarketInternals, 60000);

  // Market Health KPI — load once on init, then refresh every 15s
  setTimeout(loadMarketHealth, 2000);
  setInterval(loadMarketHealth, 15000);

  // Dashboard portfolio KPIs — load once on init, then refresh every 15s
  setTimeout(loadDashboardPortfolioKPIs, 1500);
  setInterval(loadDashboardPortfolioKPIs, 15000);

  // Alerts Center — real scanner + portfolio intelligence data (deferred so
  // pfHeaders() and the stored Holdings token are available first)
  setTimeout(loadAlerts, 1800);
  setInterval(loadAlerts, 60000);

  document.getElementById('footer-ts').textContent='Initialized: '+nowIST();
}

init();

// ─── VIEW SWITCHING ───────────────────────────────────────────────────────────
var VIEWS = ['dashboard','scanner','strategies','portfolio','news','alerts-breakout','alerts-volume','alerts-news','fiidii','rankings','scanner-directory','observations','signal-perf','holdings'];
var activeView = 'dashboard';

function switchView(view) {
  if (!VIEWS.includes(view)) return;
  activeView = view;

  // Hide all views
  VIEWS.forEach(v => {
    var el = document.getElementById('view-' + v);
    if (el) el.style.display = 'none';
  });

  // Show target view
  var target = document.getElementById('view-' + view);
  if (target) {
    if (view === 'dashboard') target.style.display = 'contents';
    else if (view === 'rankings') { target.style.display = 'flex'; }
    else target.style.display = 'block';
  }
  // Rankings: fixed overlay from sidebar right edge
  var mainEl = document.getElementById('main');
  if (mainEl) mainEl.style.padding = (view === 'rankings') ? '0' : '7px';

  // #main is flex:1 and stays visible-but-empty when a sibling view is active, so
  // it splits the row with that view. Views that fill the pane must hide it
  // explicitly and own their own vertical scrolling.
  var fullPaneView = view === 'holdings' || view === 'scanner-directory' || view === 'observations';
  if (mainEl) mainEl.style.display = fullPaneView ? 'none' : '';
  var rkView = document.getElementById('view-rankings');
  if (rkView && view === 'rankings') {
    var sb = document.querySelector('.sidebar');
    rkView.style.left = (sb ? sb.offsetWidth : 178) + 'px';
  }

  // Update sidebar active state
  document.querySelectorAll('.sb-it').forEach(el => el.classList.remove('active'));
  var navEl = document.getElementById('nav-' + view);
  if (navEl) navEl.classList.add('active');

  // Update active item icon color
  document.querySelectorAll('.sb-it .ti').forEach(i => i.style.color = '');
  if (navEl) {
    var icon = navEl.querySelector('.ti');
    if (icon) icon.style.color = 'var(--acc2)';
  }

  // Lazy-load view content
  if (view === 'scanner') renderScan2();
  if (view === 'news') { initNewsView(); }
  if (view === 'alerts-news') { loadNewsAlerts(); }
  if (view === 'alerts-breakout') { loadBreakoutAlerts(); }
  if (view === 'alerts-volume') { loadVolumeAlerts(); }
  if (view === 'strategies') renderStrategiesView();
  if (view === 'fiidii') renderSmartMoneyView();
  if (view === 'holdings') hdRefresh(false);   // statement prices first; live is a click away
  if (view === 'portfolio') renderPortfolioView();
  if (view === 'rankings') renderRankingsView();
  if (view === 'scanner-directory') initScannerDirectory();
  if (view === 'observations') initObservations();
  if (view === 'signal-perf') loadSignalPerformance();

  // Scroll main to top
  document.getElementById('main').scrollTo({ top: 0, behavior: 'smooth' });
}

// ─── SCANNER VIEW 2 (full page) ───────────────────────────────────────────────
var scan2Filter = 'all';
var scan2Titles = {
  all:    'All Breakout Signals',
  pre:    'Pre-Breakout Candidates',
  active: 'Active Setups',
  mom:    'High Momentum Stocks',
};

function renderScan2() {
  var body  = document.getElementById('scan-body2');
  var cnt   = document.getElementById('scan-cnt2');
  var title = document.getElementById('scan2-title');
  if (!body) return;

  if (!allStocks.length) {
    body.innerHTML = '<tr><td colspan="16" style="padding:14px;color:var(--t3);text-align:center"><span class="spin">⟳</span> Loading scanner data...</td></tr>';
    if (cnt) cnt.textContent = '—';
    return;
  }

  var stocks = scan2Filter === 'all' ? allStocks : allStocks.filter(s => s.cat === scan2Filter);
  var q = (document.getElementById('scan-q2') || {}).value || '';
  if (q) {
    var ql = q.toLowerCase();
    stocks = stocks.filter(s =>
      s.sym.toLowerCase().includes(ql) ||
      (s.name||'').toLowerCase().includes(ql) ||
      (s.sec||'').toLowerCase().includes(ql)
    );
  }
  stocks = [...stocks].sort((a,b)=>b.conf-a.conf);

  if (title) title.textContent = scan2Titles[scan2Filter] || 'Scanner';
  if (cnt) cnt.textContent = stocks.length;

  body.innerHTML = stocks.length ? stocks.map((s, i) => `
    <tr onclick="openModal(${allStocks.indexOf(s)})">
      <td style="color:var(--t3)">${i + 1}</td>
      <td><span class="sym">${s.sym}</span></td>
      <td style="font-size:9px;color:var(--t2)">${s.name||''}</td>
      <td style="font-size:9px;color:var(--t2)">${s.sec}</td>
      <td style="font-size:9px;color:var(--t3)">${s.cap}</td>
      <td style="color:var(--t1);font-weight:500">₹${f(s.cmp)}</td>
      <td class="${s.chg>=0?'up':'dn'}">${s.chg>=0?'+':''}${f(s.chg,2)}%</td>
      <td><span style="color:${s.vol>=3?'var(--up)':s.vol>=2?'var(--warn)':'var(--t2)'}">${f(s.vol,1)}×</span></td>
      <td><span style="color:${s.rs>=90?'var(--up)':s.rs>=80?'var(--warn)':'var(--t2)'}">${s.rs}</span></td>
      <td style="color:var(--acc2)">₹${f(s.entry)}</td>
      <td class="dn">₹${f(s.sl)}</td>
      <td class="up">₹${f(s.t1)}</td>
      <td class="up">₹${f(s.t2)}</td>
      <td style="color:var(--t2)">${f(s.rr,1)}:1</td>
      <td><span class="cn ${s.conf>=8?'c-hi':s.conf>=6?'c-md':'c-lo'}">${s.conf}</span></td>
      <td style="font-size:9px;color:var(--t3)">${s.stratName||s.st}</td>
    </tr>`).join('') :
    `<tr><td colspan="16" style="padding:14px;color:var(--t3);text-align:center">No signals in this category</td></tr>`;

  var ts = document.getElementById('scan-ts2-label');
  if (ts) ts.textContent = 'Live scanner · ' + allStocks.length + ' total signals · ' + nowIST();
}

function scan2Tab(el, key) {
  scan2Filter = key;
  document.querySelectorAll('#scan2-tabs .mkt-tab').forEach(b => b.classList.remove('active'));
  el.classList.add('active');
  var qEl = document.getElementById('scan-q2');
  if (qEl) qEl.value = '';
  renderScan2();
}

function filterScan2() { renderScan2(); }

// ─── NEWS INTELLIGENCE CENTER ─────────────────────────────────────────────────
// All data sourced from real API calls — /news/*, /news/high-impact, etc.
// AI scoring is done on the backend by Claude (never fabricated client-side).
// Affected stock symbols are pre-validated against the UNIVERSE before storage.

var newsState     = {};          // per-tab session cache
var newsActiveTab = 'high-impact';
var newsViewLoaded  = false;     // sidebar panels loaded once per page load
var newsAlertsLoaded = false;    // alerts-news view loaded once per session

var NEWS_TAB_TITLES = {
  'high-impact': 'High Impact News',
  'latest':      'Latest News',
  'watchlist':   'My Watchlist News',
  'earnings':    'Earnings & Results',
  'corporate':   'Corporate Actions',
  'deals':       'Bulk / Block Deals',
};

// Called from switchView('news')
async function initNewsView() {
  if (!newsViewLoaded) {
    // Fire sidebar loaders in parallel — they fill in independently
    loadBreakingBanner();
    loadNewsStats();
    loadNewsTrending();
    loadSentimentGauge();
    newsViewLoaded = true;
  }
  await loadNewsTab(newsActiveTab);
}

// Tab switcher — called by onclick on each tab
async function newsTab(el, key) {
  newsActiveTab = key;
  document.querySelectorAll('#news-tabs .mkt-tab').forEach(b => b.classList.remove('active'));
  el.classList.add('active');
  var titleEl = document.getElementById('news-feed-title');
  if (titleEl) titleEl.textContent = NEWS_TAB_TITLES[key] || key;
  await loadNewsTab(key);
}

// Fetch and render data for the active tab
async function loadNewsTab(key) {
  var feed  = document.getElementById('news-main-feed');
  var cntEl = document.getElementById('news-feed-cnt');
  var srcEl = document.getElementById('news-feed-src');
  var tsEl  = document.getElementById('news-feed-ts');
  if (!feed) return;

  // Session cache — tab data stays fresh until page reload
  if (newsState[key]) { renderNewsItems(newsState[key], feed, cntEl, srcEl, tsEl, key); return; }

  feed.innerHTML = '<div style="padding:20px;text-align:center;color:var(--t3);font-size:10px"><span class="spin">⟳</span> Loading...</div>';
  if (cntEl) cntEl.textContent = '—';

  try {
    var data;
    if (key === 'high-impact') {
      var r = await fetch(BACKEND + '/news/high-impact?limit=40', { signal: AbortSignal.timeout(15000) });
      data = await r.json();

    } else if (key === 'latest') {
      var r = await fetch(BACKEND + '/news?limit=50', { signal: AbortSignal.timeout(15000) });
      data = await r.json();

    } else if (key === 'watchlist') {
      // Get open positions then cross-reference news
      var posR   = await fetch(BACKEND + '/portfolio/positions', {
        headers: pfHeaders(), signal: AbortSignal.timeout(10000),
      });
      var posD   = await posR.json();
      var syms   = [];
      if (posD.ok && posD.data) {
        syms = posD.data
          .filter(p => p.status === 'open' || p.status === 'partial')
          .map(p => (p.nse_symbol || p.sym || '').replace(/\.NS$/, ''))
          .filter(Boolean);
      }
      if (!syms.length) {
        data = { ok: true, data: [], message: 'No open positions — add positions in Portfolio to see watchlist news' };
      } else {
        var wR = await fetch(BACKEND + '/news/watchlist?symbols=' + encodeURIComponent(syms.join(',')), { signal: AbortSignal.timeout(15000) });
        data = await wR.json();
      }

    } else if (key === 'earnings') {
      var r = await fetch(BACKEND + '/news?category=Earnings&limit=50', { signal: AbortSignal.timeout(15000) });
      data = await r.json();

    } else if (key === 'corporate') {
      var r = await fetch(BACKEND + '/news?category=Corporate+Action&limit=50', { signal: AbortSignal.timeout(15000) });
      data = await r.json();

    } else if (key === 'deals') {
      // Merge Bulk Deal + Block Deal results
      var [bkR, blR] = await Promise.all([
        fetch(BACKEND + '/news?category=Bulk+Deal&limit=30',  { signal: AbortSignal.timeout(15000) }),
        fetch(BACKEND + '/news?category=Block+Deal&limit=30', { signal: AbortSignal.timeout(15000) }),
      ]);
      var bk = await bkR.json();
      var bl = await blR.json();
      var merged = [...(bk.data || []), ...(bl.data || [])];
      merged.sort((a, b) => new Date(b.published_at || b.fetched_at) - new Date(a.published_at || a.fetched_at));
      data = { ok: true, data: merged };

    } else {
      data = { ok: true, data: [] };
    }

    newsState[key] = data;
    renderNewsItems(data, feed, cntEl, srcEl, tsEl, key);
  } catch (e) {
    feed.innerHTML = `<div style="padding:20px;text-align:center;color:var(--t3);font-size:10px">Data unavailable — ${e.message}</div>`;
    if (cntEl) cntEl.textContent = '—';
  }
}

// Render a list of news items into a container
function renderNewsItems(d, container, cntEl, srcEl, tsEl, tabKey) {
  if (tsEl) tsEl.textContent = nowIST();
  if (srcEl) srcEl.textContent = 'AI-scored · NSE Corporate Announcements + RSS';

  if (!d || !d.ok) {
    container.innerHTML = `<div style="padding:20px;text-align:center;color:var(--t3);font-size:10px">Data unavailable${d && d.error ? ' — '+d.error : ''}</div>`;
    if (cntEl) cntEl.textContent = '—';
    return;
  }

  var items = d.data || [];
  if (cntEl) cntEl.textContent = items.length || '0';

  if (!items.length) {
    var msg = d.message || 'No items yet — the AI scoring engine is building up. Announcements are scored every 20 minutes.';
    container.innerHTML = `<div style="padding:30px 20px;text-align:center;color:var(--t3);font-size:10px;line-height:1.8">${msg}</div>`;
    return;
  }

  container.innerHTML = items.map(newsItemHtml).join('');
}

// Build HTML for a single news item card
function newsItemHtml(item) {
  var impact    = item.impact_score;
  var impactBg  = impact >= 80 ? '#2e0d0d' : impact >= 60 ? '#2a1e06' : impact >= 40 ? '#0d1b35' : '#111520';
  var impactCl  = impact >= 80 ? 'var(--dn)' : impact >= 60 ? 'var(--warn)' : impact >= 40 ? 'var(--acc2)' : 'var(--t3)';
  var leftBorder= impact >= 80 ? 'border-left:2px solid var(--dn);' : impact >= 60 ? 'border-left:2px solid var(--warn);' : '';

  var sentCl    = item.sentiment==='Bullish' ? 'var(--up)' : item.sentiment==='Bearish' ? 'var(--dn)' : 'var(--t3)';
  var sentBg    = item.sentiment==='Bullish' ? '#0d2e1a' : item.sentiment==='Bearish' ? '#2e0d0d' : '#111520';

  var cat       = item.category || 'General';
  var catCol    = CORP_ANN_COLORS[cat] || {c:'var(--t3)', bg:'#111520'};

  var affected  = Array.isArray(item.affected_stocks)  ? item.affected_stocks  : [];
  var sectors   = Array.isArray(item.affected_sectors) ? item.affected_sectors.slice(0,2) : [];
  var timeStr   = newsTimeAgo(item.published_at || item.fetched_at);

  return `<div style="padding:10px 12px;border-bottom:1px solid var(--bd);${leftBorder}${leftBorder ? 'padding-left:10px;' : ''}">
    <div style="display:flex;align-items:center;gap:5px;margin-bottom:4px;flex-wrap:wrap">
      ${item.symbol ? `<span class="sym" style="font-size:9px">${item.symbol}</span>` : ''}
      ${impact != null ? `<span style="font-size:8px;padding:1px 5px;border-radius:3px;font-weight:700;background:${impactBg};color:${impactCl}">⚡${impact}</span>` : ''}
      ${item.sentiment ? `<span style="font-size:8px;padding:1px 5px;border-radius:3px;background:${sentBg};color:${sentCl}">${item.sentiment}</span>` : ''}
      ${item.urgency && item.urgency !== 'Background' ? `<span style="font-size:8px;color:var(--t3)">${item.urgency}</span>` : ''}
      <span style="font-size:8px;padding:1px 5px;border-radius:3px;background:${catCol.bg};color:${catCol.c}">${cat}</span>
    </div>
    <div style="font-size:10px;font-weight:500;color:var(--t1);line-height:1.4;margin-bottom:${item.why_it_matters ? '6px' : '4px'}">${item.title || ''}</div>
    ${item.why_it_matters ? `<div style="font-size:9px;color:var(--t2);line-height:1.5;margin-bottom:4px;padding:5px 8px;background:var(--bg2);border-radius:4px;border-left:2px solid var(--acc2)"><span style="color:var(--acc2);font-weight:600">Why it matters · </span>${item.why_it_matters}</div>` : ''}
    ${item.trading_implication ? `<div style="font-size:9px;color:var(--t2);line-height:1.5;margin-bottom:5px;padding:5px 8px;background:var(--bg2);border-radius:4px;border-left:2px solid var(--warn)"><span style="color:var(--warn);font-weight:600">Trade · </span>${item.trading_implication}</div>` : ''}
    ${affected.length ? `<div style="display:flex;gap:4px;flex-wrap:wrap;margin-bottom:4px">${affected.map(s=>`<span class="sym" style="font-size:8px">${s}</span>`).join('')}</div>` : ''}
    <div style="display:flex;align-items:center;gap:8px;margin-top:3px">
      <span style="font-size:8px;color:var(--t3)">${item.source || 'NSE'}</span>
      ${timeStr ? `<span style="font-size:8px;color:var(--t3)">${timeStr}</span>` : ''}
      ${sectors.length ? `<span style="font-size:8px;color:var(--t3)">${sectors.join(' · ')}</span>` : ''}
      ${item.link ? `<a href="${item.link}" target="_blank" rel="noopener" style="font-size:8px;color:var(--acc2);text-decoration:none">↗ Source</a>` : ''}
    </div>
  </div>`;
}

// Relative timestamp formatter
function newsTimeAgo(iso) {
  if (!iso) return '';
  try {
    var mins = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return mins + 'm ago';
    var hrs = Math.floor(mins / 60);
    if (hrs < 24) return hrs + 'h ago';
    return Math.floor(hrs / 24) + 'd ago';
  } catch { return ''; }
}

// Breaking news banner — auto-shows when impact_score >= 80 items exist in last 6h
async function loadBreakingBanner() {
  var wrap   = document.getElementById('news-breaking-wrap');
  var ticker = document.getElementById('news-breaking-ticker');
  if (!wrap || !ticker) return;
  try {
    var r = await fetch(BACKEND + '/news/breaking', { signal: AbortSignal.timeout(10000) });
    var d = await r.json();
    if (!d.ok || !d.data || !d.data.length) { wrap.style.display = 'none'; return; }
    ticker.textContent = d.data.slice(0, 5)
      .map(i => (i.symbol ? i.symbol + ' — ' : '') + i.title)
      .join('  ·  ');
    wrap.style.display = 'block';
  } catch { wrap.style.display = 'none'; }
}

// Intelligence Stats sidebar panel
async function loadNewsStats() {
  var panel = document.getElementById('news-stats-panel');
  if (!panel) return;
  try {
    var r = await fetch(BACKEND + '/news/stats', { signal: AbortSignal.timeout(10000) });
    var d = await r.json();
    if (!d.ok || !d.data) {
      panel.innerHTML = '<div style="font-size:9px;color:var(--t3);padding:4px;text-align:center">No stats yet</div>';
      return;
    }
    var s = d.data;
    // Update sidebar News Alerts badge with real high-impact count
    var sbNws = document.getElementById('sb-nws');
    if (sbNws && s.highImpact != null) sbNws.textContent = s.highImpact || '—';
    panel.innerHTML = `
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px">
        <div style="text-align:center;padding:6px 4px;background:var(--bg2);border-radius:5px">
          <div style="font-size:18px;font-weight:500;color:var(--t1)">${s.total||0}</div>
          <div style="font-size:8px;color:var(--t3)">Total Items</div>
        </div>
        <div style="text-align:center;padding:6px 4px;background:var(--bg2);border-radius:5px">
          <div style="font-size:18px;font-weight:500;color:var(--acc2)">${s.scored||0}</div>
          <div style="font-size:8px;color:var(--t3)">AI Scored</div>
        </div>
        <div style="text-align:center;padding:6px 4px;background:var(--bg2);border-radius:5px">
          <div style="font-size:18px;font-weight:500;color:var(--dn)">${s.highImpact||0}</div>
          <div style="font-size:8px;color:var(--t3)">High Impact</div>
        </div>
        <div style="text-align:center;padding:6px 4px;background:var(--bg2);border-radius:5px">
          <div style="font-size:18px;font-weight:500;color:var(--t2)">${s.last24h||0}</div>
          <div style="font-size:8px;color:var(--t3)">Last 24h</div>
        </div>
      </div>
      <div style="display:flex;justify-content:space-between;margin-top:8px;font-size:9px;padding:0 2px">
        <span class="up">▲ ${(s.sentiment&&s.sentiment.bullish)||0} Bull</span>
        <span style="color:var(--t3)">${s.avgImpact != null ? '~'+s.avgImpact+' avg' : '—'}</span>
        <span class="dn">▼ ${(s.sentiment&&s.sentiment.bearish)||0} Bear</span>
      </div>`;
  } catch {
    panel.innerHTML = '<div style="font-size:9px;color:var(--t3);padding:4px;text-align:center">Unavailable</div>';
  }
}

// Trending Stocks sidebar panel — most-mentioned symbols in last 24h
async function loadNewsTrending() {
  var panel = document.getElementById('news-trending-panel');
  if (!panel) return;
  try {
    var r = await fetch(BACKEND + '/news/trending', { signal: AbortSignal.timeout(10000) });
    var d = await r.json();
    if (!d.ok || !d.data || !d.data.length) {
      panel.innerHTML = '<div style="padding:10px;text-align:center;font-size:9px;color:var(--t3)">No trending data yet</div>';
      return;
    }
    panel.innerHTML = d.data.map((r, i) => {
      var sentCl = r.dominant_sentiment==='Bullish' ? 'var(--up)' : r.dominant_sentiment==='Bearish' ? 'var(--dn)' : 'var(--t3)';
      var sentMk = r.dominant_sentiment==='Bullish' ? '▲' : r.dominant_sentiment==='Bearish' ? '▼' : '—';
      return `<div style="display:flex;align-items:center;gap:5px;padding:6px 10px;border-bottom:1px solid var(--bd)">
        <span style="font-size:9px;color:var(--t3);width:12px;flex-shrink:0">${i+1}</span>
        <span class="sym" style="font-size:9px;flex-shrink:0">${r.symbol}</span>
        <span style="font-size:9px;color:var(--t2);flex:1;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">${r.name||''}</span>
        <span style="font-size:8px;color:var(--t3);flex-shrink:0">${r.mention_count}×</span>
        <span style="font-size:9px;color:${sentCl};flex-shrink:0">${sentMk}</span>
      </div>`;
    }).join('');
  } catch {
    panel.innerHTML = '<div style="padding:10px;text-align:center;font-size:9px;color:var(--t3)">Unavailable</div>';
  }
}

// News Alerts view (alerts-news sidebar entry) — high-impact AI-scored news
// ─── BREAKOUT ALERTS VIEW ────────────────────────────────────────────────────
var breakoutAlertsLoaded = false;
async function loadBreakoutAlerts() {
  var body  = document.getElementById('ba-body');
  var cntEl = document.getElementById('ba-cnt');
  var srcEl = document.getElementById('ba-src');
  var tsEl  = document.getElementById('ba-ts');
  if (!body) return;
  // Always refresh (not cached — scanner results update every 45s)
  body.innerHTML = '<tr><td colspan="12" style="padding:14px;text-align:center;color:var(--t3)"><span class="spin">⟳</span> Fetching breakout alerts...</td></tr>';
  try {
    var r = await fetch(BACKEND + '/scanner/breakout-alerts?limit=200', { signal: AbortSignal.timeout(20000) });
    var d = await r.json();
    if (tsEl) tsEl.textContent = nowIST();
    if (!d.ok || !d.data || !d.data.length) {
      body.innerHTML = '<tr><td colspan="12" style="padding:24px;text-align:center;color:var(--t3)">No active breakout alerts right now — scanner refreshes every 45 seconds.</td></tr>';
      if (cntEl) cntEl.textContent = '0';
      if (srcEl) srcEl.textContent = 'Active breakouts · scanner universe';
      return;
    }
    if (cntEl) cntEl.textContent = d.data.length;
    if (srcEl) srcEl.textContent = d.data.length + ' active breakouts · scanner universe · ' + nowIST();
    body.innerHTML = d.data.map(function(a, i) {
      var chgCls = (a.chg||0) >= 0 ? 'up' : 'dn';
      var alertBg = a.alertType && a.alertType.toLowerCase().includes('extreme') ? '#2e0d0d'
                  : a.alertType && a.alertType.toLowerCase().includes('high') ? '#2a1e06' : '#0d2e1a';
      var alertCol = a.alertType && a.alertType.toLowerCase().includes('extreme') ? 'var(--dn)'
                   : a.alertType && a.alertType.toLowerCase().includes('high') ? 'var(--warn)' : 'var(--up)';
      return '<tr onclick="openModal(' + i + ')">' +
        '<td style="color:var(--t3)">' + (i+1) + '</td>' +
        '<td><span class="sym">' + (a.sym||'—') + '</span></td>' +
        '<td style="font-size:9px;color:var(--t2)">' + (a.name||'') + '</td>' +
        '<td style="font-size:9px;color:var(--t2)">' + (a.sector||'—') + '</td>' +
        '<td style="font-size:9px;color:var(--t3)">' + (a.cap||'—') + '</td>' +
        '<td style="color:var(--t1);font-weight:500">₹' + f(a.cmp) + '</td>' +
        '<td class="' + chgCls + '">' + ((a.chg||0)>=0?'+':'') + f(a.chg,2) + '%</td>' +
        '<td><span style="font-size:9px;padding:2px 6px;border-radius:3px;background:' + alertBg + ';color:' + alertCol + '">' + (a.alertType||'Breakout') + '</span></td>' +
        '<td style="color:var(--acc2)">₹' + f(a.entry) + '</td>' +
        '<td class="dn">₹' + f(a.stop) + '</td>' +
        '<td><span style="color:' + ((a.volRatio||0)>=3?'var(--up)':(a.volRatio||0)>=2?'var(--warn)':'var(--t2)') + '">' + f(a.volRatio,1) + '×</span></td>' +
        '<td><span class="cn ' + (a.conf>=8?'c-hi':a.conf>=6?'c-md':'c-lo') + '">' + (a.conf||'—') + '</span></td>' +
        '</tr>';
    }).join('');
    // Update sidebar badge too
    var sbBal = document.getElementById('sb-bal');
    if (sbBal) sbBal.textContent = d.data.length;
  } catch (e) {
    if (body) body.innerHTML = '<tr><td colspan="12" style="padding:20px;text-align:center;color:var(--t3)">Data unavailable — ' + e.message + '</td></tr>';
    if (cntEl) cntEl.textContent = '—';
  }
}

// ─── VOLUME ALERTS VIEW ───────────────────────────────────────────────────────
var volumeAlertsLoaded = false;
async function loadVolumeAlerts() {
  var body  = document.getElementById('va-body');
  var cntEl = document.getElementById('va-cnt');
  var srcEl = document.getElementById('va-src');
  var tsEl  = document.getElementById('va-ts');
  if (!body) return;
  body.innerHTML = '<tr><td colspan="12" style="padding:14px;text-align:center;color:var(--t3)"><span class="spin">⟳</span> Fetching volume alerts...</td></tr>';
  try {
    var r = await fetch(BACKEND + '/scanner/volume-alerts?limit=200', { signal: AbortSignal.timeout(20000) });
    var d = await r.json();
    if (tsEl) tsEl.textContent = nowIST();
    if (!d.ok || !d.data || !d.data.length) {
      body.innerHTML = '<tr><td colspan="12" style="padding:24px;text-align:center;color:var(--t3)">No volume alerts right now — scanner refreshes every 45 seconds.</td></tr>';
      if (cntEl) cntEl.textContent = '0';
      if (srcEl) srcEl.textContent = 'Stocks with vol ≥ 2.5× 20-day average';
      return;
    }
    if (cntEl) cntEl.textContent = d.data.length;
    if (srcEl) srcEl.textContent = d.data.length + ' volume spikes · vol ≥ 2.5× avg · ' + nowIST();
    body.innerHTML = d.data.map(function(a, i) {
      var chgCls = (a.chg||0) >= 0 ? 'up' : 'dn';
      var vol = a.volRatio || 0;
      var volCol = vol >= 5 ? 'var(--dn)' : vol >= 3 ? 'var(--warn)' : 'var(--up)';
      var alertLabel = vol >= 5 ? 'Extreme (5×+)' : vol >= 3 ? 'High (3×+)' : 'Elevated (2.5×+)';
      var alertBg   = vol >= 5 ? '#2e0d0d' : vol >= 3 ? '#2a1e06' : '#0d2e1a';
      return '<tr>' +
        '<td style="color:var(--t3)">' + (i+1) + '</td>' +
        '<td><span class="sym">' + (a.sym||'—') + '</span></td>' +
        '<td style="font-size:9px;color:var(--t2)">' + (a.name||'') + '</td>' +
        '<td style="font-size:9px;color:var(--t2)">' + (a.sector||'—') + '</td>' +
        '<td style="font-size:9px;color:var(--t3)">' + (a.cap||'—') + '</td>' +
        '<td style="color:var(--t1);font-weight:500">₹' + f(a.cmp) + '</td>' +
        '<td class="' + chgCls + '">' + ((a.chg||0)>=0?'+':'') + f(a.chg,2) + '%</td>' +
        '<td><span style="font-size:9px;padding:2px 6px;border-radius:3px;background:' + alertBg + ';color:' + volCol + '">' + alertLabel + '</span></td>' +
        '<td><span style="color:' + volCol + ';font-weight:500">' + f(vol,1) + '×</span></td>' +
        '<td style="color:var(--t3)">' + (a.avgVolume ? a.avgVolume.toLocaleString('en-IN') : '—') + '</td>' +
        '<td style="color:var(--t2)">' + (a.curVolume ? a.curVolume.toLocaleString('en-IN') : '—') + '</td>' +
        '<td>' + (a.breakoutConfirmed ? '<span style="color:var(--up);font-size:9px">✓ BO</span>' : '<span style="color:var(--t3);font-size:9px">—</span>') + '</td>' +
        '</tr>';
    }).join('');
    // Update sidebar badge too
    var sbVol = document.getElementById('sb-vol');
    if (sbVol) sbVol.textContent = d.data.length;
  } catch (e) {
    if (body) body.innerHTML = '<tr><td colspan="12" style="padding:20px;text-align:center;color:var(--t3)">Data unavailable — ' + e.message + '</td></tr>';
    if (cntEl) cntEl.textContent = '—';
  }
}

async function loadNewsAlerts() {
  if (newsAlertsLoaded) return;
  var feed  = document.getElementById('news-alerts-feed');
  var cntEl = document.getElementById('news-alerts-cnt');
  var tsEl  = document.getElementById('news-alerts-ts');
  if (!feed) return;
  try {
    var r = await fetch(BACKEND + '/news/high-impact?limit=40', { signal: AbortSignal.timeout(15000) });
    var d = await r.json();
    newsAlertsLoaded = true;
    if (tsEl) tsEl.textContent = nowIST();
    if (!d.ok || !d.data || !d.data.length) {
      feed.innerHTML = '<div style="padding:30px 20px;text-align:center;color:var(--t3);font-size:10px;line-height:1.8">No high-impact news scored yet.<br>The AI scoring engine builds up as new announcements arrive every 20 minutes.</div>';
      if (cntEl) cntEl.textContent = '0';
      return;
    }
    if (cntEl) cntEl.textContent = d.data.length;
    feed.innerHTML = d.data.map(newsItemHtml).join('');
  } catch (e) {
    newsAlertsLoaded = true;
    if (feed) feed.innerHTML = `<div style="padding:20px;text-align:center;color:var(--t3);font-size:10px">Data unavailable — ${e.message}</div>`;
    if (cntEl) cntEl.textContent = '—';
  }
}


// ─── SMART MONEY ACTIVITY (real NSE: Bulk/Block Deals, Delivery Volume, Institutional) ──
var smartMoneyData  = {};   // cache per tab: { ok, data, source, error }
var smartMoneyTab   = 'bulk';
var smartMoneyEndpoints = {
  bulk:     '/scanner/bulk-deals',
  block:    '/scanner/block-deals',
  delivery: '/scanner/delivery-volume',
  inst:     '/scanner/institutional',
};
var smartMoneyTitles = {
  bulk:     'Bulk Deal Scanner',
  block:    'Block Deal Scanner',
  delivery: 'Delivery Volume Spike',
  inst:     'Institutional Accumulation',
};
// Column headers per tab — all 12 columns wide
var smartMoneyHeaders = {
  bulk:     ['#','Symbol','Company','Sector','Cap','Client Name','Deal Type','Qty','Price (₹)','CMP (₹)','Chg%','Date'],
  block:    ['#','Symbol','Company','Sector','Cap','Client Name','Deal Type','Qty','Price (₹)','CMP (₹)','Chg%','Date'],
  delivery: ['#','Symbol','Company','Sector','Cap','Delivery %','Delivery Qty','Total Traded Qty','Turnover (₹L)','CMP (₹)','Chg%','Date'],
  inst:     ['#','Symbol','Company','Sector','Cap','Client Name','Bulk Qty','Bulk Price (₹)','Delivery %','CMP (₹)','Chg%','Bulk Deal Date'],
};

async function smTab(el, key) {
  smartMoneyTab = key;
  document.querySelectorAll('#sm-tabs .mkt-tab').forEach(b => b.classList.remove('active'));
  el.classList.add('active');
  var titleEl = document.getElementById('sm-title');
  if (titleEl) titleEl.textContent = smartMoneyTitles[key] || key;

  var thead = document.getElementById('sm-thead');
  if (thead) thead.innerHTML = '<tr>' + smartMoneyHeaders[key].map(h=>'<th>'+h+'</th>').join('') + '</tr>';

  await loadSmartMoneyData(key);
  renderSmartMoneyTable();
}

async function loadSmartMoneyData(key) {
  if (smartMoneyData[key]) return; // cache for session
  var body = document.getElementById('sm-body');
  if (body) body.innerHTML = '<tr><td colspan="12" style="padding:20px;text-align:center;color:var(--t3)"><span class="spin">⟳</span> Loading from NSE...</td></tr>';
  try {
    var res = await fetch(BACKEND + smartMoneyEndpoints[key] + '?limit=500', { signal: AbortSignal.timeout(25000) });
    var d = await res.json();
    smartMoneyData[key] = d;
  } catch (e) {
    smartMoneyData[key] = { ok: false, error: e.message, data: [], source: 'NSE' };
  }
}

function smRow(key, r, i) {
  var chgCls = (r.chg||0) >= 0 ? 'up' : 'dn';
  var chgTxt = r.chg != null ? ((r.chg>=0?'+':'')+f(r.chg,2)+'%') : '—';
  var cmpTxt = r.cmp != null ? '₹'+f(r.cmp) : '—';
  var sec = `<td style="font-size:9px;color:var(--t2)">${r.sector||'—'}</td><td style="font-size:9px;color:var(--t3)">${r.cap||'—'}</td>`;
  var head = `<td style="color:var(--t3)">${i+1}</td><td><span class="sym">${r.sym}</span></td><td style="font-size:9px;color:var(--t2)">${r.name||''}</td>${sec}`;
  var tail = `<td>${cmpTxt}</td><td class="${chgCls}">${chgTxt}</td>`;

  if (key === 'bulk' || key === 'block') {
    var dealCls = (r.dealType||'').toUpperCase().includes('BUY') ? 'up' : 'dn';
    return `<tr>${head}
      <td style="font-size:9px;color:var(--t2)">${r.clientName||'—'}</td>
      <td><span class="${dealCls}">${r.dealType||'—'}</span></td>
      <td>${r.qty!=null?r.qty.toLocaleString('en-IN'):'—'}</td>
      <td>₹${f(r.price)}</td>
      ${tail}
      <td style="font-size:9px;color:var(--t3)">${r.date||'—'}</td>
    </tr>`;
  }
  if (key === 'delivery') {
    return `<tr>${head}
      <td><span style="color:${r.deliveryPct>=75?'var(--up)':'var(--warn)'}">${f(r.deliveryPct,1)}%</span></td>
      <td>${r.deliveryQty!=null?r.deliveryQty.toLocaleString('en-IN'):'—'}</td>
      <td>${r.totalTradedQty!=null?r.totalTradedQty.toLocaleString('en-IN'):'—'}</td>
      <td>${r.tradedValueLakhs!=null?'₹'+f(r.tradedValueLakhs,1)+'L':'—'}</td>
      ${tail}
      <td style="font-size:9px;color:var(--t3)">${r.date||'—'}</td>
    </tr>`;
  }
  // inst
  return `<tr>${head}
    <td style="font-size:9px;color:var(--t2)">${r.clientName||'—'}</td>
    <td>${r.bulkDealQty!=null?r.bulkDealQty.toLocaleString('en-IN'):'—'}</td>
    <td>${r.bulkDealPrice!=null?'₹'+f(r.bulkDealPrice):'—'}</td>
    <td>${r.deliveryPct!=null?f(r.deliveryPct,1)+'%':'—'}</td>
    ${tail}
    <td style="font-size:9px;color:var(--t3)">${r.bulkDealDate||'—'}</td>
  </tr>`;
}

function renderSmartMoneyTable() {
  var key  = smartMoneyTab;
  var d    = smartMoneyData[key];
  var body = document.getElementById('sm-body');
  var cnt  = document.getElementById('sm-cnt');
  var src  = document.getElementById('sm-src');
  var ts   = document.getElementById('sm-ts');
  if (!body || !d) return;

  if (!d.ok) {
    body.innerHTML = `<tr><td colspan="12" style="padding:20px;text-align:center;color:var(--t3)">Data unavailable — ${d.error||'NSE unreachable'}</td></tr>`;
    if (cnt) cnt.textContent = '—';
    if (src) src.textContent = (d.source||'NSE') + ' — unreachable';
    if (ts)  ts.textContent  = nowIST();
    return;
  }

  if (cnt) cnt.textContent = d.data.length;
  if (src) src.textContent = d.source || 'NSE';
  if (ts)  ts.textContent  = nowIST();

  body.innerHTML = d.data.length
    ? d.data.map((r,i)=>smRow(key,r,i)).join('')
    : `<tr><td colspan="12" style="padding:20px;text-align:center;color:var(--t3)">No ${smartMoneyTitles[key].toLowerCase()} signals currently</td></tr>`;
}

function renderSmartMoneyView() {
  var activeTabEl = document.querySelector('#sm-tabs .mkt-tab.active');
  if (!smartMoneyData[smartMoneyTab] && activeTabEl) {
    smTab(activeTabEl, smartMoneyTab);
  } else {
    renderSmartMoneyTable();
  }
}

// ─── STRATEGIES VIEW (live, 15 strategy tabs) ─────────────────────────────────
var activeStrat = 'vcp';
var stratTitles = {
  vcp:        'VCP — Volatility Contraction Pattern',
  darvas:     'Darvas Box Breakout',
  rs:         'Stage 2 Base',
  vol:        'Volume Surge Breakout',
  tight:      'Tight Consolidation',
  pp:         'Pocket Pivot',
  '52wkhi':   '52-Week High Breakout',
  vol_shock:  'Volume Shock Scanner',
  minervini:  'Minervini Trend Template',
  ema_comp:   'EMA Compression',
  gap:        'Gap-Up Strength',
  momentum:   'High Momentum',
  rel_vol:    'Relative Volume Breakout',
  early:      'Early Breakout Candidates',
  mom_ignite: 'Momentum Ignition',
  earnings_mom: 'Earnings Momentum (Post-Earnings Drift)',
};

function stratTab(el, key) {
  activeStrat = key;
  document.querySelectorAll('#strat-tabs .mkt-tab').forEach(b => b.classList.remove('active'));
  el.classList.add('active');
  var titleEl = document.getElementById('strat-title');
  if (titleEl) titleEl.textContent = stratTitles[key] || key;
  var qEl = document.getElementById('strat-q');
  if (qEl) qEl.value = '';
  renderStratTable();
}

function renderStratTable() {
  var body = document.getElementById('strat-body');
  var cnt  = document.getElementById('strat-cnt');
  var ts   = document.getElementById('strat-ts');
  if (!body) return;

  if (!allStocks.length) {
    body.innerHTML = '<tr><td colspan="16" style="padding:20px;text-align:center;color:var(--t3)"><span class="spin">⟳</span> Loading scanner data...</td></tr>';
    if (cnt) cnt.textContent = '—';
    return;
  }

  var stocks = allStocks.filter(s => s.st === activeStrat);
  var q = (document.getElementById('strat-q') || {}).value || '';
  if (q) {
    var ql = q.toLowerCase();
    stocks = stocks.filter(s =>
      s.sym.toLowerCase().includes(ql) ||
      (s.name||'').toLowerCase().includes(ql) ||
      (s.sec||'').toLowerCase().includes(ql)
    );
  }
  stocks = [...stocks].sort((a,b)=>b.conf-a.conf);

  if (cnt) cnt.textContent = stocks.length;
  if (ts)  ts.textContent  = nowIST();

  body.innerHTML = stocks.length ? stocks.map((s,i) => `
    <tr onclick="openModal(${allStocks.indexOf(s)})">
      <td style="color:var(--t3)">${i+1}</td>
      <td><span class="sym">${s.sym}</span></td>
      <td style="font-size:9px;color:var(--t2)">${s.name||''}</td>
      <td style="font-size:9px;color:var(--t2)">${s.sec}</td>
      <td style="font-size:9px;color:var(--t3)">${s.cap}</td>
      <td style="color:var(--t1);font-weight:500">₹${f(s.cmp)}</td>
      <td class="${s.chg>=0?'up':'dn'}">${s.chg>=0?'+':''}${f(s.chg,2)}%</td>
      <td><span style="color:${s.vol>=3?'var(--up)':s.vol>=2?'var(--warn)':'var(--t2)'}">${f(s.vol,1)}×</span></td>
      <td><span style="color:${s.rs>=90?'var(--up)':s.rs>=80?'var(--warn)':'var(--t2)'}">${s.rs}</span></td>
      <td style="color:var(--acc2)">₹${f(s.entry)}</td>
      <td class="dn">₹${f(s.sl)}</td>
      <td class="up">₹${f(s.t1)}</td>
      <td class="up">₹${f(s.t2)}</td>
      <td style="color:var(--t2)">${f(s.rr,1)}:1</td>
      <td><span class="cn ${s.conf>=8?'c-hi':s.conf>=6?'c-md':'c-lo'}">${s.conf}</span></td>
      <td style="font-size:9px;color:var(--t3)">${s.stratName||s.st}</td>
    </tr>`).join('') :
    `<tr><td colspan="16" style="padding:20px;text-align:center;color:var(--t3)">No stocks currently match this strategy in the live scan</td></tr>`;
}

function renderStrategiesView() {
  renderStratTable();
}

// ─── PORTFOLIO (live, DB-backed via /portfolio/* — Phase 1/2 API) ────────────
// Identity comes from the Holdings JWT sent by pfHeaders(). Requests without a
// valid token get 401; users sign in on the Holdings Intel tab. The old fixed
// UUID and x-user-id placeholder header are gone — never share one account.

// NOTE: renderPortfolioView() is defined once, further down this file, in the
// "PORTFOLIO: UPDATED renderPortfolioView with Performance + History" section.
// An earlier, simpler version of this function used to be duplicated here;
// since JS function declarations are last-wins, it was silently dead code
// (audit hazard) — removed rather than left in place.

// ─── ADD POSITION MODAL ───────────────────────────────────────────────────
function openAddPositionModal(){
  openAddPosition(); // redirect to actual modal
}

function closeAddPositionModal(){
  document.getElementById('add-position-modal').style.display = 'none';
}

async function submitAddPosition(){
  var errEl = document.getElementById('ap-error');
  var btn   = document.getElementById('ap-submit-btn');
  if (errEl) errEl.style.display = 'none';

  // symbol + exchange come from the selected stock object, not form fields
  if (!apSelectedStock) {
    errEl.textContent = 'No stock selected. Please go back to Step 1 and search for a stock.';
    errEl.style.display = 'block';
    return;
  }
  var symbol   = (apSelectedStock.nseSymbol || apSelectedStock.sym || '').toUpperCase();
  var exchange = apSelectedStock.exchange || 'NSE';
  var quantity = parseFloat(document.getElementById('ap-qty').value);
  var price    = parseFloat(document.getElementById('ap-buy-price').value);
  var buyDate  = document.getElementById('ap-buy-date').value;
  var stopLoss = document.getElementById('ap-sl').value;
  var target   = document.getElementById('ap-target').value;
  var notes    = document.getElementById('ap-notes').value.trim();

  if (!symbol || !quantity || quantity<=0 || !price || price<=0){
    errEl.textContent = 'Symbol, quantity, and buy price are required and must be greater than 0.';
    errEl.style.display = 'block';
    return;
  }

  var payload = {
    symbol: symbol,
    exchange: exchange,
    quantity: quantity,
    average_buy_price: price,
    buy_date: buyDate || undefined,
    stop_loss: stopLoss ? parseFloat(stopLoss) : null,
    target: target ? parseFloat(target) : null,
    notes: notes || null,
  };

  btn.disabled = true; btn.textContent = 'Adding...';
  try{
    var res = await fetch(BACKEND+'/portfolio/positions', {
      method: 'POST',
      headers: pfHeaders(true),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20000),
    });
    var data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP '+res.status));

    closeAddPosition();
    toast('Position added — '+symbol+' ✓');
    renderPortfolioView();
  }catch(err){
    errEl.textContent = err.message;
    errEl.style.display = 'block';
  }finally{
    btn.disabled = false;
    btn.innerHTML = '<i class="ti ti-plus" style="font-size:11px"></i> Add Position';
  }
}

// ─── CORPORATE ANNOUNCEMENTS (real NSE, filtered to scan universe) ───────────
var CORP_ANN_COLORS = {
  'Bulk Deal':          {c:'var(--up)',   bg:'#0d2e1a'},
  'Block Deal':         {c:'var(--up)',   bg:'#0d2e1a'},
  'Insider Buying':     {c:'var(--up)',   bg:'#0d2e1a'},
  'Insider Selling':    {c:'var(--dn)',   bg:'#2e0d0d'},
  'Earnings':           {c:'var(--warn)', bg:'#2a1e06'},
  'Corporate Action':   {c:'var(--acc2)', bg:'#0d1b35'},
  'Shareholding Change':{c:'var(--acc2)', bg:'#0d1b35'},
  'Credit Rating':      {c:'var(--t2)',   bg:'#1a1f2e'},
  'General':            {c:'var(--t2)',   bg:'#1a1f2e'},
};

var corpAnnLoaded = false;

async function renderCorporateAnnouncements(){
  if (corpAnnLoaded) return; // load once per session
  var feed = document.getElementById('corp-ann-feed');
  var cnt  = document.getElementById('corp-ann-cnt');
  var src  = document.getElementById('corp-ann-src');
  var ts   = document.getElementById('corp-ann-ts');
  if (!feed) return;

  try{
    var res = await fetch(BACKEND+'/market/corporate-announcements?limit=30', {signal:AbortSignal.timeout(25000)});
    var d = await res.json();
    corpAnnLoaded = true;

    if (!d.ok){
      feed.innerHTML = `<div style="padding:20px;text-align:center;color:var(--t3);font-size:10px">Data unavailable — ${d.error||'NSE unreachable'}</div>`;
      if (cnt) cnt.textContent = '—';
      if (src) src.textContent = (d.source||'NSE')+' — unreachable';
      if (ts)  ts.textContent  = nowIST();
      return;
    }

    if (cnt) cnt.textContent = d.data.length;
    if (src) src.textContent = d.source || 'NSE Corporate Announcements';
    if (ts)  ts.textContent  = nowIST();

    feed.innerHTML = d.data.length ? d.data.map(a=>{
      var col = CORP_ANN_COLORS[a.category] || CORP_ANN_COLORS['General'];
      return `<div style="padding:8px 12px;border-bottom:1px solid var(--bd)">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px">
          <div style="flex:1">
            <span class="sym" style="font-size:10px">${a.sym}</span>
            <span style="font-size:9px;color:var(--t3);margin-left:4px">${a.sector||''}</span>
            <div style="font-size:9px;color:var(--t2);margin-top:2px;line-height:1.4">${a.subject||''}</div>
          </div>
          <span style="font-size:8px;padding:1px 6px;border-radius:3px;white-space:nowrap;background:${col.bg};color:${col.c}">${a.category}</span>
        </div>
        <div style="font-size:8px;color:var(--t3);margin-top:3px">${a.timestamp||''}</div>
      </div>`;
    }).join('') : `<div style="padding:20px;text-align:center;color:var(--t3);font-size:10px">No corporate announcements for your scan universe currently</div>`;
  }catch(e){
    corpAnnLoaded = true;
    feed.innerHTML = `<div style="padding:20px;text-align:center;color:var(--t3);font-size:10px">Data unavailable — ${e.message}</div>`;
    if (cnt) cnt.textContent = '—';
  }
}

// ─── ADD POSITION MODAL — Symbol Search/Autocomplete ─────────────────────────
var apSelectedStock = null;   // { sym, nseSymbol, name, exchange, sector, industry, cap }
var apLivePrice     = null;   // fetched live price for selected stock
var symSearchTimer  = null;   // debounce timer
var symDDFocusIdx   = -1;     // keyboard nav index in dropdown
var symDDItems      = [];     // current dropdown result set

// Open / close
function openAddPosition() {
  document.getElementById('ap-modal').style.display = 'flex';
  // Set today's date as default
  var today = new Date().toISOString().split('T')[0];
  document.getElementById('ap-buy-date').value = today;
  // Focus the search input after a short delay
  setTimeout(function() {
    var inp = document.getElementById('ap-sym-input');
    if (inp) inp.focus();
  }, 80);
}

function closeAddPosition() {
  document.getElementById('ap-modal').style.display = 'none';
  resetAddPositionForm();
}

function resetAddPositionForm() {
  var errEl = document.getElementById('ap-error');
  if (errEl) { errEl.style.display = 'none'; errEl.textContent = ''; }
  apSelectedStock = null;
  apLivePrice     = null;
  symDDFocusIdx   = -1;
  symDDItems      = [];
  clearTimeout(symSearchTimer);

  // Reset step 1
  var inp = document.getElementById('ap-sym-input');
  if (inp) { inp.value = ''; inp.classList.remove('filled','error'); }
  document.getElementById('ap-sym-clear').classList.remove('show');
  document.getElementById('ap-sym-dropdown').style.display = 'none';
  document.getElementById('ap-sym-hint').textContent = 'Start typing to search 346 NSE/BSE stocks';
  document.getElementById('ap-meta-strip').classList.remove('show');
  document.getElementById('ap-price-row').style.display = 'none';

  // Reset step 2
  document.getElementById('ap-step1').style.display = 'block';
  document.getElementById('ap-step2').style.display = 'none';
  document.getElementById('ap-step-label').textContent = 'Step 1 of 2 — Symbol';

  // Clear step 2 fields
  ['ap-qty','ap-buy-price','ap-sl','ap-target','ap-notes'].forEach(function(id) {
    var el = document.getElementById(id);
    if (el) { el.value = ''; el.classList.remove('filled','error'); }
  });
  document.getElementById('ap-strategy').value = '';
  document.getElementById('ap-pnl-preview').style.display = 'none';
  document.getElementById('ap-submit-btn').disabled = true;
}

// ── Debounced search input handler ──────────────────────────────────────────
function symSearchDebounced() {
  var inp = document.getElementById('ap-sym-input');
  var q   = inp.value.trim();

  // Show/hide clear button
  document.getElementById('ap-sym-clear').classList.toggle('show', q.length > 0);

  if (q.length === 0) {
    hideSymDropdown();
    document.getElementById('ap-sym-hint').textContent = 'Start typing to search 346 NSE/BSE stocks';
    return;
  }

  // Show loading state immediately
  showSymDropdownLoading();

  clearTimeout(symSearchTimer);
  symSearchTimer = setTimeout(function() { doSymSearch(q); }, 280);
}

async function doSymSearch(q) {
  try {
    var res = await fetch(BACKEND + '/portfolio/search?q=' + encodeURIComponent(q), {
      signal: AbortSignal.timeout(6000)
    });
    var d = await res.json();
    if (!d.ok || !d.data) {
      showSymDropdownEmpty('Search unavailable — backend not connected');
      return;
    }
    symDDItems = d.data;
    renderSymDropdown(symDDItems, q);
  } catch (e) {
    showSymDropdownEmpty('Search unavailable — ' + e.message);
  }
}

// ── Dropdown rendering ───────────────────────────────────────────────────────
function showSymDropdownLoading() {
  var dd = document.getElementById('ap-sym-dropdown');
  dd.innerHTML = '<div class="sym-dd-loading"><span class="spin">⟳</span> Searching...</div>';
  dd.style.display = 'block';
  symDDFocusIdx = -1;
}

function showSymDropdownEmpty(msg) {
  var dd = document.getElementById('ap-sym-dropdown');
  dd.innerHTML = '<div class="sym-dd-empty">' + (msg || 'No results found') + '</div>';
  dd.style.display = 'block';
  symDDFocusIdx = -1;
}

function hideSymDropdown() {
  document.getElementById('ap-sym-dropdown').style.display = 'none';
  symDDFocusIdx = -1;
}

function renderSymDropdown(items, q) {
  var dd = document.getElementById('ap-sym-dropdown');
  if (!items || items.length === 0) {
    showSymDropdownEmpty('No stocks found for "' + q + '"');
    return;
  }
  // Highlight matching text
  var ql = q.toUpperCase();
  dd.innerHTML = items.map(function(s, i) {
    var symHl = s.sym.includes(ql)
      ? s.sym.replace(ql, '<span style="color:var(--acc2)">' + ql + '</span>')
      : s.sym;
    return '<div class="sym-dd-item" data-idx="' + i + '" onclick="selectSymbol(' + i + ')">' +
      '<span class="sym-dd-sym">' + symHl + '</span>' +
      '<span class="sym-dd-name">' + (s.name || '') + '</span>' +
      '<span class="sym-dd-right">' +
        '<span class="sym-dd-exch">' + (s.exchange || 'NSE') + '</span>' +
        '<span class="sym-dd-cap">' + (s.cap || '') + '</span>' +
      '</span>' +
    '</div>';
  }).join('');
  dd.style.display = 'block';
  symDDFocusIdx = -1;
}

// ── Keyboard navigation ──────────────────────────────────────────────────────
function symSearchKeydown(e) {
  var dd = document.getElementById('ap-sym-dropdown');
  if (dd.style.display === 'none') return;
  var items = dd.querySelectorAll('.sym-dd-item');
  if (!items.length) return;

  if (e.key === 'ArrowDown') {
    e.preventDefault();
    symDDFocusIdx = Math.min(symDDFocusIdx + 1, items.length - 1);
    updateDDFocus(items);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    symDDFocusIdx = Math.max(symDDFocusIdx - 1, 0);
    updateDDFocus(items);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    if (symDDFocusIdx >= 0 && symDDFocusIdx < symDDItems.length) {
      selectSymbol(symDDFocusIdx);
    } else if (symDDItems.length > 0) {
      selectSymbol(0);
    }
  } else if (e.key === 'Escape') {
    hideSymDropdown();
  }
}

function updateDDFocus(items) {
  items.forEach(function(el, i) {
    el.classList.toggle('focused', i === symDDFocusIdx);
    if (i === symDDFocusIdx) el.scrollIntoView({ block: 'nearest' });
  });
}

// ── Symbol selection — fills metadata + fetches live price ──────────────────
function selectSymbol(idx) {
  var s = symDDItems[idx];
  if (!s) return;
  apSelectedStock = s;

  // Update search input to show selected symbol
  var inp = document.getElementById('ap-sym-input');
  inp.value = s.sym + (s.name ? '  —  ' + s.name : '');
  inp.classList.add('filled');
  document.getElementById('ap-sym-clear').classList.add('show');
  hideSymDropdown();

  // Show metadata strip
  document.getElementById('ap-meta-exch').textContent = s.exchange || 'NSE';
  document.getElementById('ap-meta-sec').textContent  = s.sector   || '—';
  document.getElementById('ap-meta-ind').textContent  = s.industry || '—';
  document.getElementById('ap-meta-cap').textContent  = s.cap      || '—';
  document.getElementById('ap-meta-strip').classList.add('show');

  // Update hint
  document.getElementById('ap-sym-hint').textContent =
    s.sym + ' selected · ' + (s.exchange || 'NSE') + ' · ' + (s.sector || '');

  // Fetch live price
  fetchLivePriceForSymbol(s);

  // Transition to Step 2 after a short delay
  setTimeout(function() { advanceToStep2(s); }, 350);
}

async function fetchLivePriceForSymbol(s) {
  var priceRow = document.getElementById('ap-price-row');
  var loading  = document.getElementById('ap-price-loading');
  var priceEl  = document.getElementById('ap-live-price');
  var nameEl   = document.getElementById('ap-live-name');
  var chgEl    = document.getElementById('ap-live-chg');

  priceRow.style.display = 'block';
  loading.style.display  = 'block';
  priceEl.textContent    = '—';
  chgEl.textContent      = '—';
  nameEl.textContent     = s.name || s.sym;

  try {
    var sym = s.nseSymbol || s.sym;
    var res = await fetch(BACKEND + '/market/quote/' + encodeURIComponent(sym), {
      signal: AbortSignal.timeout(8000)
    });
    var d = await res.json();
    loading.style.display = 'none';
    if (d.ok && d.data && d.data.price) {
      apLivePrice = d.data.price;
      priceEl.textContent = '₹' + f(d.data.price);
      var chg = d.data.change || 0;
      var chgPct = d.data.changePct || 0;
      chgEl.textContent = (chg >= 0 ? '+' : '') + f(chg) + ' (' + Math.abs(chgPct).toFixed(2) + '%)';
      chgEl.className = chg >= 0 ? 'up' : 'dn';
      // Pre-fill buy price with live price
      var buyPriceEl = document.getElementById('ap-buy-price');
      if (buyPriceEl && !buyPriceEl.value) {
        buyPriceEl.value = d.data.price.toFixed(2);
        buyPriceEl.classList.add('filled');
        document.getElementById('ap-buy-hint').textContent = 'Pre-filled with live price';
        apCalcPnl();
      }
    } else {
      priceEl.textContent = 'Price unavailable';
    }
  } catch (e) {
    loading.style.display = 'none';
    priceEl.textContent = 'Price unavailable';
  }
}

// ── Advance to Step 2 ────────────────────────────────────────────────────────
function advanceToStep2(s) {
  document.getElementById('ap-step1').style.display = 'none';
  document.getElementById('ap-step2').style.display = 'block';
  document.getElementById('ap-step-label').textContent = 'Step 2 of 2 — Trade Details';

  // Fill step 2 header
  document.getElementById('ap-s2-sym').textContent  = s.sym;
  document.getElementById('ap-s2-name').textContent = s.name || '';
  document.getElementById('ap-s2-exch').textContent = s.exchange || 'NSE';

  // Enable submit once qty + price are filled
  document.getElementById('ap-submit-btn').disabled = false;

  // Focus qty field
  setTimeout(function() {
    var qtyEl = document.getElementById('ap-qty');
    if (qtyEl) qtyEl.focus();
  }, 60);
}

// ── Reset symbol search (go back to step 1) ──────────────────────────────────
function resetSymSearch() {
  apSelectedStock = null;
  apLivePrice     = null;
  document.getElementById('ap-step2').style.display = 'none';
  document.getElementById('ap-step1').style.display = 'block';
  document.getElementById('ap-step-label').textContent = 'Step 1 of 2 — Symbol';
  document.getElementById('ap-submit-btn').disabled = true;

  var inp = document.getElementById('ap-sym-input');
  inp.value = '';
  inp.classList.remove('filled');
  document.getElementById('ap-sym-clear').classList.remove('show');
  document.getElementById('ap-meta-strip').classList.remove('show');
  document.getElementById('ap-price-row').style.display = 'none';
  document.getElementById('ap-sym-hint').textContent = 'Start typing to search 346 NSE/BSE stocks';
  document.getElementById('ap-pnl-preview').style.display = 'none';
  setTimeout(function() { inp.focus(); }, 60);
}

function clearSymSearch() {
  var inp = document.getElementById('ap-sym-input');
  inp.value = '';
  inp.classList.remove('filled');
  document.getElementById('ap-sym-clear').classList.remove('show');
  hideSymDropdown();
  document.getElementById('ap-sym-hint').textContent = 'Start typing to search 346 NSE/BSE stocks';
  inp.focus();
}

// ── P&L preview calculator ───────────────────────────────────────────────────
function apCalcPnl() {
  var qty   = parseFloat(document.getElementById('ap-qty').value) || 0;
  var price = parseFloat(document.getElementById('ap-buy-price').value) || 0;
  var sl    = parseFloat(document.getElementById('ap-sl').value) || 0;
  var tgt   = parseFloat(document.getElementById('ap-target').value) || 0;
  var lp    = apLivePrice || 0;

  if (qty <= 0 || price <= 0) {
    document.getElementById('ap-pnl-preview').style.display = 'none';
    return;
  }

  var cost    = qty * price;
  var pnl     = lp > 0 ? (lp - price) * qty : 0;
  var risk    = sl > 0 ? (price - sl) * qty : 0;
  var reward  = tgt > 0 ? (tgt - price) * qty : 0;
  var rr      = (risk > 0 && reward > 0) ? (reward / risk).toFixed(1) + ':1' : '—';

  document.getElementById('ap-pv-cost').textContent = '₹' + f(cost, 0);
  var pnlEl = document.getElementById('ap-pv-pnl');
  pnlEl.textContent = lp > 0 ? (pnl >= 0 ? '+' : '') + '₹' + f(pnl, 0) : '—';
  pnlEl.className = lp > 0 ? (pnl >= 0 ? 'up' : 'dn') : '';
  document.getElementById('ap-pv-risk').textContent = sl > 0 ? '₹' + f(risk, 0) : '—';
  document.getElementById('ap-pv-rr').textContent   = rr;
  document.getElementById('ap-pnl-preview').style.display = 'block';

  // Enable/disable submit
  document.getElementById('ap-submit-btn').disabled = !(qty > 0 && price > 0 && apSelectedStock);
}

// ── Form submission — POST to /portfolio/positions then refresh table ─────────

// ── Load live positions from API and re-render the portfolio table ────────────
var portfolioPositions = [];   // in-memory cache of positions

async function loadPortfolioPositions() {
  var tbody = document.getElementById('portfolio-tbody');
  var cntEl = document.getElementById('portfolio-pos-cnt');
  if (!tbody) return;

  tbody.innerHTML = '<tr><td colspan="11" style="padding:12px;color:var(--t3);text-align:center"><span class="spin">⟳</span> Loading positions...</td></tr>';

  try {
    var res = await fetch(BACKEND + '/portfolio/positions?live=true', {
      headers: pfHeaders(),
      signal: AbortSignal.timeout(15000),
    });
    var d = await res.json();

    if (d.ok && d.positions && d.positions.length > 0) {
      portfolioPositions = d.positions;
      renderPortfolioTable(d.positions);
      if (cntEl) cntEl.textContent = d.positions.length + ' Active';
    } else if (d.ok && d.positions && d.positions.length === 0) {
      portfolioPositions = [];
      tbody.innerHTML = '<tr><td colspan="11" style="padding:20px;color:var(--t3);text-align:center">No positions yet — click "Add Position" to get started</td></tr>';
      if (cntEl) cntEl.textContent = '0 Active';
    } else {
      // DB not configured — keep existing static rows
      if (cntEl) cntEl.textContent = '8 Active';
    }
  } catch (e) {
    // Network error — keep existing static rows
    console.warn('[Portfolio] Could not load positions:', e.message);
  }
}

function renderPortfolioTable(positions) {
  var tbody = document.getElementById('portfolio-tbody');
  if (!tbody) return;

  tbody.innerHTML = positions.map(function(p, i) {
    var sym      = p.symbol || '—';
    var qty      = Number(p.quantity) || 0;
    var buyPrice = Number(p.average_buy_price || p.buyPrice) || 0;
    var cmp      = p.cmp || null;
    var pnl      = p.pnl != null ? p.pnl : null;
    var pnlPct   = p.pnlPct != null ? p.pnlPct : null;
    var sl       = p.stop_loss || p.stopLoss || null;
    var tgt      = p.target || null;
    var strat    = p.strategy || '—';
    var days     = p.daysHeld != null ? p.daysHeld : '—';

    var cmpTxt   = cmp != null ? '₹' + f(cmp) : '—';
    var pnlTxt   = pnl != null ? (pnl >= 0 ? '+' : '') + '₹' + f(Math.abs(pnl), 0) : '—';
    var pnlPctTxt= pnlPct != null ? (pnlPct >= 0 ? '+' : '') + pnlPct.toFixed(2) + '%' : '—';
    var pnlCls   = pnl != null ? (pnl >= 0 ? 'up' : 'dn') : '';

    return '<tr>' +
      '<td style="color:var(--t3)">' + (i + 1) + '</td>' +
      '<td><span class="sym">' + sym + '</span></td>' +
      '<td>' + qty + '</td>' +
      '<td>₹' + f(buyPrice) + '</td>' +
      '<td class="' + (cmp != null ? (cmp >= buyPrice ? 'up' : 'dn') : '') + '">' + cmpTxt + '</td>' +
      '<td class="' + pnlCls + '">' + pnlTxt + '</td>' +
      '<td class="' + pnlCls + '">' + pnlPctTxt + '</td>' +
      '<td><span class="pat">' + strat + '</span></td>' +
      '<td class="dn">' + (sl ? '₹' + f(sl) : '—') + '</td>' +
      '<td class="up">' + (tgt ? '₹' + f(tgt) : '—') + '</td>' +
      '<td>' + days + '</td>' +
    '</tr>';
  }).join('');
}

// ── Add position to local table (when DB is offline) ─────────────────────────
function addPositionToLocalTable(payload) {
  var tbody = document.getElementById('portfolio-tbody');
  if (!tbody) return;

  // Remove "no positions" placeholder row if present
  var placeholder = tbody.querySelector('td[colspan="11"]');
  if (placeholder) tbody.innerHTML = '';

  var rowCount = tbody.querySelectorAll('tr').length + 1;
  var row = document.createElement('tr');
  row.innerHTML =
    '<td style="color:var(--t3)">' + rowCount + '</td>' +
    '<td><span class="sym">' + payload.symbol + '</span></td>' +
    '<td>' + payload.quantity + '</td>' +
    '<td>₹' + f(payload.buyPrice) + '</td>' +
    '<td class="up">₹' + f(apLivePrice || payload.buyPrice) + '</td>' +
    '<td class="' + (apLivePrice && apLivePrice > payload.buyPrice ? 'up' : 'dn') + '">' +
      (apLivePrice ? (apLivePrice >= payload.buyPrice ? '+' : '') + '₹' + f((apLivePrice - payload.buyPrice) * payload.quantity, 0) : '—') +
    '</td>' +
    '<td class="' + (apLivePrice && apLivePrice > payload.buyPrice ? 'up' : 'dn') + '">' +
      (apLivePrice ? (apLivePrice >= payload.buyPrice ? '+' : '') + (((apLivePrice - payload.buyPrice) / payload.buyPrice) * 100).toFixed(2) + '%' : '—') +
    '</td>' +
    '<td><span class="pat">' + (payload.strategy || '—') + '</span></td>' +
    '<td class="dn">' + (payload.stopLoss ? '₹' + f(payload.stopLoss) : '—') + '</td>' +
    '<td class="up">' + (payload.target ? '₹' + f(payload.target) : '—') + '</td>' +
    '<td>0</td>';
  tbody.insertBefore(row, tbody.firstChild);

  // Update count badge
  var cntEl = document.getElementById('portfolio-pos-cnt');
  if (cntEl) cntEl.textContent = tbody.querySelectorAll('tr').length + ' Active';
}

// Close dropdown when clicking outside
document.addEventListener('click', function(e) {
  var dd  = document.getElementById('ap-sym-dropdown');
  var inp = document.getElementById('ap-sym-input');
  if (dd && inp && !inp.contains(e.target) && !dd.contains(e.target)) {
    hideSymDropdown();
  }
});

// ─── PORTFOLIO: renderPortfolioView with Performance + History ────────────────
// Win Rate / Profit Factor are sourced from GET /portfolio/analytics/health —
// the exact same endpoint the Dashboard's loadDashboardPortfolioKPIs() calls
// for its Win Rate KPI. Previously this page called the separate
// /portfolio/performance route, which ran its own independent SQL against the
// same positions table — two implementations of the same calculation that
// could silently drift apart over time. Now both pages share one source.
async function renderPortfolioView() {
  var body = document.getElementById('pf-body');
  var cnt  = document.getElementById('pf-cnt');
  var src  = document.getElementById('pf-src');
  var ts   = document.getElementById('pf-ts');
  if (!body) return;

  body.innerHTML = '<tr><td colspan="11" style="padding:20px;text-align:center;color:var(--t3)"><span class="spin">⟳</span> Loading portfolio...</td></tr>';

  var headers = pfHeaders();

  try {
    // Fire all three requests in parallel
    var [posRes, sumRes, healthRes] = await Promise.all([
      fetch(BACKEND + '/portfolio/positions?live=true', { headers, signal: AbortSignal.timeout(20000) }),
      fetch(BACKEND + '/portfolio/summary',             { headers, signal: AbortSignal.timeout(20000) }),
      fetch(BACKEND + '/portfolio/analytics/health',    { headers, signal: AbortSignal.timeout(20000) }),
    ]);

    var posData    = await posRes.json();
    var sumData    = await sumRes.json();
    var healthData = await healthRes.json();

    if (!posData.ok) throw new Error(posData.error || ('HTTP ' + posRes.status));
    if (!sumData.ok) throw new Error(sumData.error || ('HTTP ' + sumRes.status));

    var positions = posData.positions || [];
    // getPositions()/getEnrichedPositions() return ALL positions regardless
    // of status (open, partial, AND closed) — there's no status filter at
    // that layer, since other features (e.g. position edit/history) may
    // legitimately need the full list. The "Open Positions" panel itself
    // must filter to open/partial only, or a fully-sold position would keep
    // appearing here indefinitely with quantity 0 and a broken-looking row.
    var openPositions = positions.filter(p => p.status === 'open' || p.status === 'partial');
    var summary   = sumData.data      || {};
    var health    = (healthData.ok && healthData.data) ? healthData.data : null;

    // ── KPI: Total Value ──────────────────────────────────────────────────────
    document.getElementById('pf-total').textContent =
      summary.currentValue != null ? '₹' + f(summary.currentValue, 0) :
      (summary.totalInvested != null ? '₹' + f(summary.totalInvested, 0) : '—');
    document.getElementById('pf-total-s').textContent =
      summary.currentValue != null ? 'Live value' : 'Invested (live prices unavailable)';

    // ── KPI: Open P&L (net of est. charges when the model is enabled) ─────────
    var pnlEl = document.getElementById('pf-pnl');
    var hasNet = summary.netUnrealizedPnL != null;
    var pnlVal = hasNet ? summary.netUnrealizedPnL : summary.totalPnL;
    if (pnlVal != null) {
      pnlEl.textContent = (pnlVal >= 0 ? '+' : '-') + '₹' + f(Math.abs(pnlVal), 0);
      pnlEl.className   = 'kpi-v ' + (pnlVal >= 0 ? 'up' : 'dn');
      var pnlSub = hasNet
        ? pc(summary.netUnrealizedPnLPct) + ' net of est. charges · gross ' +
          (summary.totalPnL >= 0 ? '+' : '-') + '₹' + f(Math.abs(summary.totalPnL), 0) +
          (summary.netPnlPositions != null ? ' (' + summary.netPnlPositions + ' of ' + openPositions.length + ')' : '')
        : pc(summary.totalPnLPct) + ' unrealized';
      document.getElementById('pf-pnl-s').textContent = pnlSub;
      pnlEl.closest('.kpi-card').title = hasNet
        ? 'Net = gross − recorded entry charges − modeled exit costs (STT, exchange, SEBI, GST, stamp, DP). Est. exit charges: ₹' + f(summary.estimatedExitCosts || 0, 2)
        : 'Gross unrealized P&L — live prices';
    } else {
      pnlEl.textContent = '—'; pnlEl.className = 'kpi-v';
      document.getElementById('pf-pnl-s').textContent = openPositions.length ? 'Prices unavailable' : 'No open positions';
    }

    // ── KPI: Win Rate — from /portfolio/analytics/health (same source the
    // Dashboard's Win Rate KPI uses) ────────────────────────────────────────
    var wrEl = document.getElementById('pf-winrate');
    var wrSEl = document.getElementById('pf-winrate-s');
    if (health && health.winRate != null) {
      wrEl.textContent  = health.winRate.toFixed(1) + '%';
      wrEl.className    = 'kpi-v ' + (health.winRate >= 50 ? 'up' : 'dn');
      wrSEl.textContent = health.winningTrades + 'W / ' + health.losingTrades + 'L · ' + health.closedTrades + ' closed';
    } else {
      wrEl.textContent  = '—';
      wrEl.className    = 'kpi-v';
      wrSEl.textContent = health ? 'No closed trades yet' : 'Unavailable';
    }

    // ── KPI: Profit Factor — from /portfolio/analytics/health ────────────────
    // getHealth() does not return a true historical max-drawdown (that needs
    // NAV-snapshot history this schema doesn't have); profitFactor is the
    // honest alternative (gross profit / gross loss). Shown as "—" when no
    // closed trades exist.
    var pfEl  = document.getElementById('pf-drawdown');
    var pfSEl = document.getElementById('pf-drawdown-s');
    if (health && health.profitFactor != null) {
      pfEl.textContent  = health.profitFactor.toFixed(2) + '×';
      pfEl.className    = 'kpi-v ' + (health.profitFactor >= 1.5 ? 'up' : health.profitFactor >= 1 ? 'wc' : 'dn');
      pfSEl.textContent = '₹' + f(health.grossProfit, 0) + ' / ₹' + f(health.grossLoss, 0);
    } else {
      pfEl.textContent  = '—';
      pfEl.className    = 'kpi-v';
      pfSEl.textContent = health ? 'No closed trades yet' : 'Unavailable';
    }

    // ── Open Positions count + source ─────────────────────────────────────────
    if (cnt) cnt.textContent = openPositions.length + ' Active';
    if (src) src.textContent = summary.partialPrices ? 'Live DB — some prices unavailable' : 'Live DB · Yahoo Finance prices';
    if (ts)  ts.textContent  = nowIST();

    // ── Open Positions table rows (status-filtered — open/partial only) ──────
    body.innerHTML = openPositions.length ? openPositions.map((p, i) => `
      <tr onclick="openPositionDetailModal(${JSON.stringify(p).replace(/"/g,'&quot;')})" style="cursor:pointer">
        <td style="color:var(--t3)">${i + 1}</td>
        <td><span class="sym">${p.symbol}</span><div style="font-size:9px;color:var(--t3)">${p.company_name || p.sector || ''}</div></td>
        <td>${f(p.quantity, 0)}</td>
        <td>₹${f(p.average_buy_price)}</td>
        <td>${p.cmp != null ? '₹' + f(p.cmp) : '—'}</td>
        <td class="${p.pnl > 0 ? 'up' : p.pnl < 0 ? 'dn' : ''}">${p.pnl != null ? (p.pnl >= 0 ? '+' : '-') + '₹' + f(Math.abs(p.pnl), 0) : '—'}${p.netPnl != null ? `<div style="font-size:9px;color:${p.netPnl >= 0 ? 'var(--up)' : 'var(--dn)'}" title="Net of ₹${f(p.entryCharges || 0, 2)} entry + ₹${f(p.estimatedExitCharges || 0, 2)} est. exit charges">net ${p.netPnl >= 0 ? '+' : '-'}₹${f(Math.abs(p.netPnl), 2)}</div>` : ''}</td>
        <td class="${p.pnlPct > 0 ? 'up' : p.pnlPct < 0 ? 'dn' : ''}">${pc(p.pnlPct)}</td>
        <td class="dn">${p.stop_loss ? '₹' + f(p.stop_loss) : '—'}</td>
        <td class="up">${p.target ? '₹' + f(p.target) : '—'}</td>
        <td>${p.daysHeld != null ? p.daysHeld : '—'}</td>
        <td>
          <span onclick="event.stopPropagation();openPositionDetailModal(${JSON.stringify(p).replace(/"/g,'&quot;')},'edit')"
                style="font-size:9px;padding:2px 7px;border-radius:3px;background:#0d1b35;color:var(--acc2);cursor:pointer;margin-right:3px"
                title="Edit">✎</span>
          <span onclick="event.stopPropagation();openPositionDetailModal(${JSON.stringify(p).replace(/"/g,'&quot;')},'sell')"
                style="font-size:9px;padding:2px 7px;border-radius:3px;background:#0d2e1a;color:var(--up);cursor:pointer;margin-right:3px"
                title="Sell">↓ Sell</span>
          <span onclick="event.stopPropagation();openPositionDetailModal(${JSON.stringify(p).replace(/"/g,'&quot;')},'delete')"
                style="font-size:9px;padding:2px 7px;border-radius:3px;background:#2e0d0d;color:var(--dn);cursor:pointer"
                title="Delete">✕</span>
        </td>
      </tr>`).join('') :
      '<tr><td colspan="11" style="padding:24px;text-align:center;color:var(--t3)">No open positions yet — add your first trade to get started.</td></tr>';

  } catch (e) {
    body.innerHTML = `<tr><td colspan="11" style="padding:20px;text-align:center;color:var(--t3)">Data unavailable — ${e.message}</td></tr>`;
    ['pf-total','pf-pnl','pf-winrate','pf-drawdown'].forEach(id => {
      var el = document.getElementById(id);
      if (el) { el.textContent = '—'; el.className = 'kpi-v'; }
    });
    if (cnt) cnt.textContent = '—';
    if (src) src.textContent = 'Backend unreachable';
    if (ts)  ts.textContent  = nowIST();
  }

  // Load trade history in parallel (non-blocking — failure just shows "—")
  renderTradeHistory();
}

// ─── RISK TOOLS (Phase 3) ────────────────────────────────────────────────────
// Sizing is pure arithmetic on user inputs. Trailing stops are computed from
// real daily bars and are NEVER written automatically — Apply is explicit.

function pfEscTool(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function(c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

function pfRiskNum(id) {
  var el = document.getElementById(id);
  if (!el || el.value === '') return null;
  return Number(el.value);
}

async function pfCalcSize() {
  var out = document.getElementById('pf-rs-out');
  var btn = document.getElementById('pf-rs-btn');
  if (!out) return;

  var payload = {
    capital: pfRiskNum('pf-rs-capital'),
    riskPct: pfRiskNum('pf-rs-risk'),
    entry: pfRiskNum('pf-rs-entry'),
    stop: pfRiskNum('pf-rs-stop'),
    target: pfRiskNum('pf-rs-target'),
    maxPositionPct: pfRiskNum('pf-rs-max') == null ? 25 : pfRiskNum('pf-rs-max'),
  };

  btn.disabled = true;
  out.innerHTML = '<span style="font-size:10px;color:var(--t3)">Calculating...</span>';
  try {
    var res = await fetch(BACKEND + '/portfolio/position-size', {
      method: 'POST',
      headers: pfHeaders(true),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
    var json = await res.json();
    if (!json.ok) throw new Error(json.error || 'Failed');
    var d = json.data || {};

    if (d.enabled === false) {
      out.innerHTML = '<div style="font-size:10px;color:var(--t3)">' + pfEscTool(d.message) + '</div>';
      return;
    }

    var rows = [
      ['Shares', f(d.shares, 0)],
      ['Position value', '₹' + f(d.positionValue, 0) + ' (' + f(d.positionPct, 1) + '% of capital)'],
      ['Risk at stop', '₹' + f(d.riskAmount, 0) + ' (' + f(d.actualRiskPct, 2) + '% of capital)'],
      ['Risk / share', '₹' + f(d.riskPerShare, 2)],
    ];
    if (d.rewardRisk != null) rows.push(['Reward : Risk', f(d.rewardRisk, 2) + ' : 1']);

    var html = '<div style="display:grid;grid-template-columns:auto 1fr;gap:2px 10px;font-size:10px;color:var(--t2)">';
    rows.forEach(function(r) {
      html += '<div style="color:var(--t3)">' + r[0] + '</div>' +
              '<div style="color:var(--t1);font-weight:500">' + r[1] + '</div>';
    });
    html += '</div>';
    if (d.cappedByPositionCap) {
      html += '<div style="font-size:9px;color:var(--warn);margin-top:4px">Capped at ' +
        f(d.maxPositionPct, 0) + '% of capital — risking less than the budget allows.</div>';
    }
    if (d.warning) {
      html += '<div style="font-size:9px;color:var(--warn);margin-top:4px">' + pfEscTool(d.warning) + '</div>';
    }
    out.innerHTML = html;
  } catch (e) {
    out.innerHTML = '<div style="font-size:10px;color:var(--dn)">' + pfEscTool(e.message) + '</div>';
  } finally {
    btn.disabled = false;
  }
}

async function pfLoadTrailingStops() {
  var tb = document.getElementById('pf-trail-body');
  var btn = document.getElementById('pf-trail-btn');
  var state = document.getElementById('pf-risk-state');
  if (!tb) return;

  btn.disabled = true;
  tb.innerHTML = '<tr><td colspan="7" style="padding:14px;text-align:center;color:var(--t3)"><span class="spin">⟳</span> Fetching daily bars...</td></tr>';

  try {
    var res = await fetch(BACKEND + '/portfolio/trailing-stops', {
      headers: pfHeaders(),
      signal: AbortSignal.timeout(45000),
    });
    var json = await res.json();
    if (!json.ok) throw new Error(json.error || 'Failed');
    var d = json.data || {};

    if (d.enabled === false) {
      if (state) state.textContent = 'disabled';
      tb.innerHTML = '<tr><td colspan="7" style="padding:14px;text-align:center;color:var(--t3)">' + pfEscTool(d.message) + '</td></tr>';
      return;
    }
    if (state) state.textContent = 'ATR(' + (d.atrPeriod || 14) + ') · ' + (d.atrMultiple || 2.5) + '×';

    if (!d.positions || !d.positions.length) {
      tb.innerHTML = '<tr><td colspan="7" style="padding:14px;text-align:center;color:var(--t3)">' + pfEscTool(d.message || 'No open positions.') + '</td></tr>';
      return;
    }

    tb.innerHTML = d.positions.map(function(t) {
      var sym = pfEscTool(t.symbol);

      if (t.applicable === false) {
        var why = t.reason === 'insufficient_bars' ? 'Not enough clean bars'
                : t.reason === 'no_bars_since_entry' ? 'No bars since entry'
                : t.reason === 'fetch_failed' ? 'Price history unavailable'
                : t.reason === 'atr_unavailable' ? 'ATR unavailable'
                : (t.reason || 'Not applicable');
        return '<tr><td><span class="sym">' + sym + '</span></td>' +
               '<td colspan="5" style="color:var(--t3);font-size:9px">' + pfEscTool(why) + '</td><td></td></tr>';
      }

      var act = { raise: 'Raise', keep: 'Keep', set_stop: 'Set stop', below_trail: 'Below trail' }[t.action] || (t.action || '—');
      var color = t.action === 'raise' ? 'var(--warn)'
                : t.action === 'below_trail' ? 'var(--dn)'
                : t.action === 'set_stop' ? 'var(--acc2)'
                : 'var(--t3)';
      var apply = (t.action === 'raise' || t.action === 'set_stop')
        ? '<span onclick="pfApplyTrail(' + JSON.stringify(String(t.positionId)).replace(/"/g, '&quot;') + ',' + Number(t.suggestedStop) + ',' + JSON.stringify(t.symbol).replace(/"/g, '&quot;') + ')" style="font-size:9px;padding:2px 7px;border-radius:3px;background:#0d2e1a;color:var(--up);cursor:pointer" title="Write this stop to the position">Apply</span>'
        : '';

      return '<tr title="' + pfEscTool(t.note || '') + '">' +
        '<td><span class="sym">' + sym + '</span><div style="font-size:9px;color:var(--t3)">' +
          (t.windowStart ? 'high since ' + pfEscTool(t.windowStart) : '') + '</div></td>' +
        '<td class="r num">' + (t.currentStop == null ? '—' : '₹' + f(t.currentStop)) + '</td>' +
        '<td class="r num">₹' + f(t.atr) + '</td>' +
        '<td class="r num">₹' + f(t.highestHigh) + '</td>' +
        '<td class="r num" style="font-weight:600;color:' + color + '">₹' + f(t.suggestedStop) + '</td>' +
        '<td style="color:' + color + ';font-size:9px">' + act + '</td>' +
        '<td>' + apply + '</td>' +
      '</tr>';
    }).join('');
  } catch (e) {
    tb.innerHTML = '<tr><td colspan="7" style="padding:14px;text-align:center;color:var(--dn)">' + pfEscTool(e.message) + '</td></tr>';
  } finally {
    btn.disabled = false;
  }
}

async function pfApplyTrail(positionId, stop, symbol) {
  if (!positionId || !isFinite(stop)) return;
  if (!confirm('Set ' + symbol + ' stop-loss to ₹' + f(stop) + ' ?')) return;

  try {
    var res = await fetch(BACKEND + '/portfolio/positions/' + encodeURIComponent(positionId), {
      method: 'PUT',
      headers: pfHeaders(true),
      body: JSON.stringify({ stop_loss: stop }),
      signal: AbortSignal.timeout(15000),
    });
    var json = await res.json();
    if (!json.ok) throw new Error(json.error || 'Failed');
    renderPortfolioView();
    pfLoadTrailingStops();
  } catch (e) {
    document.getElementById('pf-trail-body').insertAdjacentHTML('afterbegin',
      '<tr><td colspan="7" style="padding:8px;color:var(--dn);font-size:10px">' + pfEscTool(e.message) + '</td></tr>');
  }
}

// ─── TRADE HISTORY ────────────────────────────────────────────────────────────
async function renderTradeHistory() {
  var body = document.getElementById('th-body');
  var cnt  = document.getElementById('th-cnt');
  var src  = document.getElementById('th-src');
  var ts   = document.getElementById('th-ts');
  var rlz  = document.getElementById('th-realized');
  if (!body) return;

  body.innerHTML = '<tr><td colspan="10" style="padding:12px;text-align:center;color:var(--t3)"><span class="spin">⟳</span> Loading...</td></tr>';

  try {
    var res = await fetch(BACKEND + '/portfolio/history', {
      headers: pfHeaders(),
      signal: AbortSignal.timeout(15000),
    });
    var d = await res.json();
    if (!d.ok) throw new Error(d.error || ('HTTP ' + res.status));

    var history = d.data || [];
    if (cnt) cnt.textContent = history.length;
    if (src) src.textContent = 'Live DB · trade_history table';
    if (ts)  ts.textContent  = nowIST();

    // Compute total realized P&L from SELL/PARTIAL_SELL rows.
    // Net = gross − sell charges − allocated entry charges (when recorded).
    var sellRows = history.filter(h => h.transaction_type === 'SELL' || h.transaction_type === 'PARTIAL_SELL');
    var totalRealized = sellRows.reduce((s, h) => s + (Number(h.pnl) || 0), 0);
    var netRows  = sellRows.filter(h => h.net_pnl != null);
    var totalRealizedNet = netRows.reduce((s, h) => s + (Number(h.net_pnl) || 0), 0);
    var hasNetRealized = netRows.length > 0;

    if (rlz && history.length > 0) {
      if (hasNetRealized) {
        rlz.textContent = 'Realized P&L (net): ' + (totalRealizedNet >= 0 ? '+' : '') + '₹' + f(Math.abs(totalRealizedNet), 0) +
          ' · gross ' + (totalRealized >= 0 ? '+' : '') + '₹' + f(Math.abs(totalRealized), 0) +
          ' (' + netRows.length + '/' + sellRows.length + ' net)';
        rlz.style.color = totalRealizedNet >= 0 ? 'var(--up)' : 'var(--dn)';
      } else {
        rlz.textContent = 'Realized P&L: ' + (totalRealized >= 0 ? '+' : '') + '₹' + f(Math.abs(totalRealized), 0);
        rlz.style.color = totalRealized >= 0 ? 'var(--up)' : 'var(--dn)';
      }
    } else if (rlz) {
      rlz.textContent = '';
    }

    if (!history.length) {
      body.innerHTML = '<tr><td colspan="10" style="padding:16px;text-align:center;color:var(--t3)">No trade history yet — buy/sell transactions will appear here.</td></tr>';
      return;
    }

    body.innerHTML = history.map((h, i) => {
      var isSell = h.transaction_type === 'SELL' || h.transaction_type === 'PARTIAL_SELL';
      var isBuy  = h.transaction_type === 'BUY';
      var actionCls = isBuy ? 'cat-m' : 'cat-a';
      var actionBg  = isBuy ? '#0d1b35' : '#0d2e1a';
      var actionCol = isBuy ? 'var(--acc2)' : 'var(--up)';
      if (isSell && h.pnl != null && h.pnl < 0) { actionBg = '#2e0d0d'; actionCol = 'var(--dn)'; }

      var pnlTxt = (isSell && h.pnl != null)
        ? (h.pnl >= 0 ? '+' : '') + '₹' + f(Math.abs(h.pnl), 0)
        : '—';
      if (isSell && h.net_pnl != null) {
        pnlTxt += `<div style="font-size:9px;color:${h.net_pnl >= 0 ? 'var(--up)' : 'var(--dn)'}" title="Charges ₹${f(h.charges_total || 0, 2)} on this sell + allocated entry charges">net ${h.net_pnl >= 0 ? '+' : '-'}₹${f(Math.abs(h.net_pnl), 2)}</div>`;
      }
      var pnlCls = (isSell && h.pnl != null) ? (h.pnl >= 0 ? 'up' : 'dn') : '';
      var pnlPctTxt = (isSell && h.pnl_pct != null)
        ? (h.pnl_pct >= 0 ? '+' : '') + Number(h.pnl_pct).toFixed(2) + '%'
        : '—';

      var dateStr = h.executed_at
        ? new Date(h.executed_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: '2-digit' })
        : '—';

      return `<tr>
        <td style="color:var(--t3)">${i + 1}</td>
        <td><span class="sym">${h.symbol || '—'}</span><div style="font-size:9px;color:var(--t3)">${h.company_name || ''}</div></td>
        <td><span style="font-size:9px;padding:2px 6px;border-radius:3px;background:${actionBg};color:${actionCol};font-weight:500">${h.transaction_type || h.action || '—'}</span></td>
        <td>${f(h.quantity, 0)}</td>
        <td>₹${f(h.price)}</td>
        <td>₹${f(h.total_value, 0)}</td>
        <td class="${pnlCls}">${pnlTxt}</td>
        <td class="${pnlCls}">${pnlPctTxt}</td>
        <td style="color:var(--t3)">${h.holding_days != null ? h.holding_days + 'd' : '—'}</td>
        <td style="font-size:9px;color:var(--t3)">${dateStr}</td>
      </tr>`;
    }).join('');

  } catch (e) {
    if (body) body.innerHTML = `<tr><td colspan="10" style="padding:12px;text-align:center;color:var(--t3)">History unavailable — ${e.message}</td></tr>`;
    if (cnt) cnt.textContent = '—';
  }
}

// ─── POSITION DETAIL MODAL ────────────────────────────────────────────────────
// State for the currently open position
var pdCurrentPosition = null;

function openPositionDetailModal(positionData, initialTab) {
  // positionData may be a plain object (from onclick) or a JSON string
  var p = (typeof positionData === 'string') ? JSON.parse(positionData) : positionData;
  pdCurrentPosition = p;

  // Header
  document.getElementById('pd-title').textContent = p.symbol + (p.exchange ? ' · ' + p.exchange : '');
  document.getElementById('pd-sub').textContent   =
    (p.company_name || p.sector || '') +
    (p.strategy ? ' · ' + p.strategy : '') +
    (p.status ? ' · ' + p.status.toUpperCase() : '');

  // Overview grid
  var cmp = p.cmp != null ? '₹' + f(p.cmp) : '—';
  var pnlTxt = p.pnl != null ? (p.pnl >= 0 ? '+' : '-') + '₹' + f(Math.abs(p.pnl), 0) : '—';
  var pnlPctTxt = p.pnlPct != null ? (p.pnlPct >= 0 ? '+' : '') + Number(p.pnlPct).toFixed(2) + '%' : '—';
  var pnlCls = p.pnl != null ? (p.pnl >= 0 ? 'up' : 'dn') : '';
  document.getElementById('pd-info-grid').innerHTML = `
    <div class="pd-info-cell"><div class="pd-info-l">Symbol</div><div class="pd-info-v">${p.symbol}</div></div>
    <div class="pd-info-cell"><div class="pd-info-l">Exchange</div><div class="pd-info-v">${p.exchange || 'NSE'}</div></div>
    <div class="pd-info-cell"><div class="pd-info-l">Quantity</div><div class="pd-info-v">${f(p.quantity, 0)}</div></div>
    <div class="pd-info-cell"><div class="pd-info-l">Avg Buy Price</div><div class="pd-info-v">₹${f(p.average_buy_price)}</div></div>
    <div class="pd-info-cell"><div class="pd-info-l">CMP</div><div class="pd-info-v">${cmp}</div></div>
    <div class="pd-info-cell"><div class="pd-info-l">Unrealized P&L</div><div class="pd-info-v ${pnlCls}">${pnlTxt} (${pnlPctTxt})</div></div>
    <div class="pd-info-cell"><div class="pd-info-l">Net P&L (est.)</div><div class="pd-info-v ${p.netPnl != null ? (p.netPnl >= 0 ? 'up' : 'dn') : ''}">${p.netPnl != null ? (p.netPnl >= 0 ? '+' : '-') + '₹' + f(Math.abs(p.netPnl), 2) : '—'}${p.netPnl != null ? `<div style="font-size:8px;color:var(--t3)">entry ₹${f(p.entryCharges || 0, 2)} · exit ₹${f(p.estimatedExitCharges || 0, 2)}</div>` : ''}</div></div>
    <div class="pd-info-cell"><div class="pd-info-l">Stop Loss</div><div class="pd-info-v dn">${p.stop_loss ? '₹' + f(p.stop_loss) : '—'}</div></div>
    <div class="pd-info-cell"><div class="pd-info-l">Target</div><div class="pd-info-v up">${p.target ? '₹' + f(p.target) : '—'}</div></div>
    <div class="pd-info-cell"><div class="pd-info-l">Days Held</div><div class="pd-info-v">${p.daysHeld != null ? p.daysHeld : '—'}</div></div>
    <div class="pd-info-cell"><div class="pd-info-l">Buy Date</div><div class="pd-info-v">${p.buy_date ? new Date(p.buy_date).toLocaleDateString('en-IN', {day:'numeric',month:'short',year:'numeric'}) : '—'}</div></div>
    <div class="pd-info-cell" style="grid-column:span 2"><div class="pd-info-l">Notes</div><div class="pd-info-v" style="font-size:10px;color:var(--t2)">${p.notes || '—'}</div></div>
  `;

  // Pre-fill Edit tab fields
  document.getElementById('pd-edit-qty').value    = p.quantity || '';
  document.getElementById('pd-edit-price').value  = p.average_buy_price || '';
  document.getElementById('pd-edit-sl').value     = p.stop_loss || '';
  document.getElementById('pd-edit-target').value = p.target || '';
  document.getElementById('pd-edit-date').value   = p.buy_date ? p.buy_date.slice(0, 10) : '';
  document.getElementById('pd-edit-notes').value  = p.notes || '';

  // Pre-fill Sell tab
  document.getElementById('pd-sell-holding').textContent = f(p.quantity, 0);
  document.getElementById('pd-sell-avgcost').textContent = '₹' + f(p.average_buy_price);
  document.getElementById('pd-sell-qty').value   = '';
  document.getElementById('pd-sell-price').value = p.cmp ? p.cmp.toFixed(2) : '';
  document.getElementById('pd-sell-notes').value = '';
  document.getElementById('pd-sell-preview').style.display = 'none';
  pdCalcSellPreview();

  // Delete tab
  document.getElementById('pd-del-title').textContent =
    'Delete ' + p.symbol + ' (' + f(p.quantity, 0) + ' shares)?';

  // Reset button states
  document.getElementById('pd-update-btn').disabled = false;
  document.getElementById('pd-update-btn').innerHTML = '<i class="ti ti-check" style="font-size:11px"></i> Save Changes';
  document.getElementById('pd-sell-btn').disabled = false;
  document.getElementById('pd-sell-btn').innerHTML = '<i class="ti ti-trending-down" style="font-size:11px"></i> Confirm Sell';
  document.getElementById('pd-delete-btn').disabled = false;
  document.getElementById('pd-delete-btn').innerHTML = '<i class="ti ti-trash" style="font-size:11px"></i> Delete Position';

  // Switch to requested tab (default: view)
  pdSwitchTab(initialTab || 'view');

  document.getElementById('pd-modal').style.display = 'flex';
}

function closePdModal() {
  document.getElementById('pd-modal').style.display = 'none';
  pdCurrentPosition = null;
}

function pdSwitchTab(tab) {
  var tabs  = ['view', 'edit', 'sell', 'delete'];
  tabs.forEach(function(t) {
    var tabEl  = document.getElementById('pd-tab-' + t);
    var paneEl = document.getElementById('pd-pane-' + t);
    if (tabEl)  tabEl.classList.toggle('active', t === tab);
    if (paneEl) paneEl.style.display = (t === tab) ? 'block' : 'none';
  });
}

// ── Sell preview calculator ───────────────────────────────────────────────────
function pdCalcSellPreview() {
  var p = pdCurrentPosition;
  if (!p) return;
  var qty   = parseFloat(document.getElementById('pd-sell-qty').value)   || 0;
  var price = parseFloat(document.getElementById('pd-sell-price').value) || 0;
  var avgCost = Number(p.average_buy_price) || 0;
  var holding = Number(p.quantity) || 0;

  if (qty <= 0 || price <= 0) {
    document.getElementById('pd-sell-preview').style.display = 'none';
    return;
  }

  var proceeds  = qty * price;
  var costBasis = qty * avgCost;
  var pnl       = proceeds - costBasis;
  var pnlPct    = avgCost > 0 ? (pnl / costBasis) * 100 : 0;
  var remaining = holding - qty;

  document.getElementById('pd-sp-proceeds').textContent  = '₹' + f(proceeds, 0);
  var pnlEl = document.getElementById('pd-sp-pnl');
  pnlEl.textContent = (pnl >= 0 ? '+' : '') + '₹' + f(pnl, 0);
  pnlEl.className   = pnl >= 0 ? 'up' : 'dn';
  var pnlPctEl = document.getElementById('pd-sp-pnlpct');
  pnlPctEl.textContent = (pnlPct >= 0 ? '+' : '') + pnlPct.toFixed(2) + '%';
  pnlPctEl.className   = pnlPct >= 0 ? 'up' : 'dn';
  document.getElementById('pd-sp-remaining').textContent = remaining >= 0 ? f(remaining, 0) + ' shares' : '⚠ exceeds holding';
  document.getElementById('pd-sell-preview').style.display = 'block';
}

// ── Submit: Update position (PUT /portfolio/positions/:id) ────────────────────
async function submitUpdatePosition() {
  var p = pdCurrentPosition;
  if (!p || !p.id) { toast('No position selected'); return; }

  var qty   = parseFloat(document.getElementById('pd-edit-qty').value);
  var price = parseFloat(document.getElementById('pd-edit-price').value);
  if (!qty || qty <= 0)    { toast('Quantity must be > 0'); return; }
  if (!price || price <= 0){ toast('Buy price must be > 0'); return; }

  var btn = document.getElementById('pd-update-btn');
  btn.disabled = true;
  btn.innerHTML = '<span class="spin">⟳</span> Saving...';

  var payload = {
    quantity:          qty,
    average_buy_price: price,
    stop_loss:         parseFloat(document.getElementById('pd-edit-sl').value)     || null,
    target:            parseFloat(document.getElementById('pd-edit-target').value) || null,
    buy_date:          document.getElementById('pd-edit-date').value               || null,
    notes:             document.getElementById('pd-edit-notes').value              || null,
  };

  try {
    var res = await fetch(BACKEND + '/portfolio/positions/' + p.id, {
      method:  'PUT',
      headers: pfHeaders(true),
      body:    JSON.stringify(payload),
      signal:  AbortSignal.timeout(10000),
    });
    var d = await res.json();
    if (!d.ok) throw new Error(d.error || ('HTTP ' + res.status));

    toast('✓ ' + p.symbol + ' updated', 2500);
    closePdModal();
    renderPortfolioView();
  } catch (e) {
    toast('Update failed: ' + e.message, 4000);
    btn.disabled = false;
    btn.innerHTML = '<i class="ti ti-check" style="font-size:11px"></i> Save Changes';
  }
}

// ── Submit: Sell position (POST /portfolio/sell) ──────────────────────────────
async function submitSellPosition() {
  var p = pdCurrentPosition;
  if (!p || !p.id) { toast('No position selected'); return; }

  var qty   = parseFloat(document.getElementById('pd-sell-qty').value);
  var price = parseFloat(document.getElementById('pd-sell-price').value);
  var notes = document.getElementById('pd-sell-notes').value || null;

  if (!qty || qty <= 0)    { toast('Sell quantity must be > 0'); return; }
  if (!price || price <= 0){ toast('Sell price must be > 0'); return; }
  if (qty > Number(p.quantity)) { toast('Sell qty exceeds holding (' + f(p.quantity, 0) + ')'); return; }

  var btn = document.getElementById('pd-sell-btn');
  btn.disabled = true;
  btn.innerHTML = '<span class="spin">⟳</span> Processing...';

  var payload = {
    position_id: p.id,
    quantity:    qty,
    price:       price,
    notes:       notes,
  };

  try {
    var res = await fetch(BACKEND + '/portfolio/sell', {
      method:  'POST',
      headers: pfHeaders(true),
      body:    JSON.stringify(payload),
      signal:  AbortSignal.timeout(10000),
    });
    var d = await res.json();
    if (!d.ok) throw new Error(d.error || ('HTTP ' + res.status));

    var isFull = qty >= Number(p.quantity);
    toast('✓ ' + p.symbol + ' — ' + (isFull ? 'fully exited' : f(qty, 0) + ' shares sold @ ₹' + f(price)), 3500);
    closePdModal();
    renderPortfolioView();
  } catch (e) {
    toast('Sell failed: ' + e.message, 4000);
    btn.disabled = false;
    btn.innerHTML = '<i class="ti ti-trending-down" style="font-size:11px"></i> Confirm Sell';
  }
}

// ── Submit: Delete position (DELETE /portfolio/positions/:id) ─────────────────
async function submitDeletePosition() {
  var p = pdCurrentPosition;
  if (!p || !p.id) { toast('No position selected'); return; }

  var btn = document.getElementById('pd-delete-btn');
  btn.disabled = true;
  btn.innerHTML = '<span class="spin">⟳</span> Deleting...';

  try {
    var res = await fetch(BACKEND + '/portfolio/positions/' + p.id, {
      method:  'DELETE',
      headers: pfHeaders(),
      signal:  AbortSignal.timeout(10000),
    });
    var d = await res.json();
    if (!d.ok) throw new Error(d.error || ('HTTP ' + res.status));

    toast('✓ ' + p.symbol + ' position deleted', 2500);
    closePdModal();
    renderPortfolioView();
  } catch (e) {
    toast('Delete failed: ' + e.message, 4000);
    btn.disabled = false;
    btn.innerHTML = '<i class="ti ti-trash" style="font-size:11px"></i> Delete Position';
  }
}


// ─── RECOMMENDATION LABEL (backend tier is the single source of truth) ───────

function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function(c) {
    return { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c];
  });
}

// The backend consensus record owns `signal` (BUY / SELL / WAIT). Derive it
// only as a fallback for records cached before that field existed.
function getActionSignal(r) {
  if (r && (r.signal === 'BUY' || r.signal === 'SELL' || r.signal === 'WAIT')) return r.signal;
  if (!r || !r.tier || r.tier === 'REJECT') return 'WAIT';
  if (r.direction === 'long') return 'BUY';
  if (r.direction === 'short') return 'SELL';
  return 'WAIT';
}

function getRecommendation(r) {
  var conf = r.confidenceScore != null ? r.confidenceScore : 50;
  var tier = r.tier || 'REJECT';
  var signal = getActionSignal(r);
  var STYLE = {
    BUY:  { cls: 'rec-buy',  color: '#22C55E' },
    SELL: { cls: 'rec-sell', color: '#EF4444' },
    WAIT: { cls: 'rec-wait', color: '#EAB308' }
  };
  var st = STYLE[signal] || STYLE.WAIT;
  var strength = { S: 'strongest', A: 'strong', B: 'moderate', C: 'lower-conviction' }[tier] || '';
  var ACTIONS = {
    BUY:  'BUY: backend consensus selected a long setup' + (strength ? ' (' + strength + ' evidence)' : '') + '.',
    SELL: 'SELL: backend consensus selected a short setup' + (strength ? ' (' + strength + ' evidence)' : '') + '.',
    WAIT: 'WAIT: no qualified setup from this scan — see the reason below.'
  };
  var confLabel = conf >= 80 ? 'Very High Data Confidence'
               : conf >= 65 ? 'High Data Confidence'
               : conf >= 50 ? 'Medium Data Confidence' : 'Low Data Confidence';
  var why = r.signalWhy || '';
  if (!why && signal === 'WAIT') {
    why = 'WAIT: ' + (r.rejectDetail || r.rejectReason || 'not enough qualified evidence in this scan') + '.';
  }
  return { label: signal, cls: st.cls, color: st.color,
           action: ACTIONS[signal], confLabel: confLabel,
           tierLabel: tier === 'REJECT' ? 'No tier' : ('Tier ' + tier), why: why };
}

function getRecReasons(r) {
  var agree = r.agreementPct != null ? r.agreementPct : 0;
  var brk   = r.breakoutProb != null ? r.breakoutProb : null;
  var inst  = r.institutionalProb != null ? r.institutionalProb : null;
  var fb    = r.falseBORisk != null ? r.falseBORisk : null;
  var score = r.consensusScore != null ? r.consensusScore : 0;
  var signal = getActionSignal(r);
  var explain = r.explainData || r.explain || {};
  var bull = [], risk = [];

  function add(arr, text) {
    if (text && arr.indexOf(text) === -1 && arr.length < 5) arr.push(text);
  }

  // Backend explain lists are direction-aware: positiveSignals are evidence
  // for the selected side (bullish for BUY/long, bearish for SELL/short) and
  // riskSignals are counter-evidence or adverse conditions.
  (explain.positiveSignals || []).forEach(function(s){ add(bull, s); });
  (explain.riskSignals     || []).forEach(function(s){ add(risk, s); });

  if (agree >= 80) add(bull, 'High engine agreement (' + agree + '%)');
  else if (agree > 0 && agree < 60) add(risk, 'Low engine agreement (' + agree + '%)');

  if (signal === 'BUY') {
    if (score >= 85) add(bull, 'High consensus score (' + score + ')');
    if (inst != null && inst >= 65) add(bull, 'Strong institutional participation score (' + inst + ')');
    else if (inst != null && inst < 40) add(risk, 'Institutional participation weak (' + inst + ')');
    if (brk != null && brk >= 65) add(bull, 'Breakout score above threshold (' + brk + ')');
    else if (brk != null && brk < 40) add(risk, 'Breakout score weak (' + brk + ')');
    if (fb != null && fb <= 20) add(bull, 'Low false-breakout risk score (' + fb + ')');
    else if (fb != null && fb > 50) add(risk, 'High false-breakout risk score (' + fb + ')');
    else if (fb != null && fb > 30) add(risk, 'Elevated false-breakout risk score (' + fb + ')');
  } else if (signal === 'SELL') {
    if (score >= 85) add(bull, 'High bearish consensus score (' + score + ')');
    // inst/brk are computed from long-side sub-scores; do not present them as
    // bearish support. Only list false-breakout risk when it is a genuine risk.
    if (fb != null && fb > 50) add(risk, 'Elevated late-entry / false-breakout risk (' + fb + ')');
  } else {
    if (r.rejectReason) add(risk, 'Wait reason: ' + r.rejectReason.replace(/_/g, ' '));
    else if (r.signalWhy) add(risk, r.signalWhy);
  }

  if (!bull.length) add(bull, signal === 'WAIT' ? 'No qualifying side yet' : 'Backend consensus selected this setup');
  if (!risk.length) add(risk, signal === 'WAIT' ? 'Waiting for stronger agreement and score' : 'No adverse engine flags on record');
  return { bull: bull, risk: risk };
}


// ─── RANKINGS VIEW ────────────────────────────────────────────────────────────
var rkState = { category:'ALL', tier:'ALL', data:[], loading:false, lastFetch:0 };

async function renderRankingsView() {
  updateRankingStatus();
  if (!rkState.data.length || Date.now() - rkState.lastFetch > 300000) {
    try { await fetchRankings(); } catch(e) { console.warn('[Rankings]', e.message); }
  }
  try { renderRankingsTable(); } catch(e) {
    var tbody = document.getElementById('rk-tbody');
    if (tbody) tbody.innerHTML = '<tr><td colspan="9" class="rk-empty" style="color:var(--warn)">Table error: ' + e.message + ' — please hard refresh (Ctrl+Shift+R)</td></tr>';
  }
}

async function fetchRankings() {
  if (rkState.loading) return;
  rkState.loading = true;
  var tbody = document.getElementById('rk-tbody');
  if (tbody) tbody.innerHTML = '<tr><td colspan="9" class="rk-empty"><i class="ti ti-loader"></i> Fetching rankings...</td></tr>';
  try {
    var params = new URLSearchParams({ limit: 100 });
    if (rkState.category !== 'ALL') params.set('category', rkState.category);
    if (rkState.tier !== 'ALL') params.set('tier', rkState.tier);
    var resp = await fetch(BACKEND + '/rankings?' + params.toString(), { signal: AbortSignal.timeout(15000) });
    var json = await resp.json();
    if (json.ok && Array.isArray(json.data)) { rkState.data = json.data; rkState.lastFetch = Date.now(); }
  } catch(e) { console.warn('[Rankings]', e.message); }
  rkState.loading = false;
}

function renderRankingsTable() {
  var tbody = document.getElementById('rk-tbody');
  if (!tbody) return;
  var rows = rkState.data;
  if (!rows || !rows.length) {
    var emptyMsg = rkState.tier === 'WAIT'
      ? 'No WAIT rows in the latest scan snapshot.'
      : 'No rankings yet — click <b>Scan Now</b> to trigger a scan, or wait for the scheduled EOD scan (16:30 IST)';
    tbody.innerHTML = '<tr><td colspan="9" class="rk-empty"><i class="ti ti-database-off" style="font-size:22px;display:block;margin-bottom:8px"></i>' + emptyMsg + '</td></tr>';
    return;
  }
  var TIER_C = { S:'#F59E0B', A:'#22C55E', B:'#2563EB', C:'#94A3C0', REJECT:'#4B607E' };
  var CAT_C  = { LARGECAP:'#2563EB', MIDCAP:'#22C55E', SMALLCAP:'#F59E0B', MICROCAP:'#EF4444' };
  try { tbody.innerHTML = rows.map(function(r, i) {
    var tier = r.tier || '—';
    var tc   = TIER_C[tier] || '#94A3C0';
    var cc   = CAT_C[r.category] || '#94A3C0';
    var score = r.consensusScore != null ? r.consensusScore : '—';
    var barW = typeof score === 'number' ? score : 0;
    var barC = tc;
    var dirIcon = r.direction === 'long' ? '▲' : r.direction === 'short' ? '▼' : '—';
    var dirColor = r.direction === 'long' ? 'var(--up)' : r.direction === 'short' ? 'var(--dn)' : 'var(--t3)';
    var fbr = r.falseBORisk != null ? r.falseBORisk : '—';
    var fbC = fbr < 25 ? 'var(--up)' : fbr < 45 ? 'var(--warn)' : 'var(--dn)';
    var brk = r.breakoutProb != null ? r.breakoutProb : '—';
    var brkC = (brk !== '—' && brk >= 65) ? 'var(--up)' : 'var(--t2)';
    var rec  = getRecommendation(r);
    return '<tr class="rk-row" data-ticker="' + r.ticker + '">' +
      '<td style="color:var(--t3)">' + (i+1) + '</td>' +
      '<td><div style="display:flex;align-items:center;gap:5px"><span style="font-weight:600">' + r.ticker + '</span>' +
        '<span style="font-size:9px;padding:1px 5px;border-radius:3px;background:' + cc + '22;color:' + cc + '">' + (r.category||'').slice(0,3) + '</span></div>' +
        '<div style="font-size:9px;color:var(--t3)">' + (r.sector||'') + '</div></td>' +
      '<td><span class="rec-badge ' + rec.cls + '" title="' + escHtml(rec.why || rec.action) + '">' + rec.label + '</span>' +
        '<div style="font-size:8px;color:var(--t3);margin-top:2px;white-space:nowrap">' + escHtml(rec.tierLabel) + '</div></td>' +
      '<td><div style="display:flex;align-items:center;gap:6px">' +
        '<div class="rk-bar-track" style="width:65px"><div class="rk-bar-fill" style="width:' + barW + '%;background:' + barC + '"></div></div>' +
        '<span style="font-weight:600;color:var(--t1)">' + score + '</span></div></td>' +
      '<td style="color:' + dirColor + ';font-weight:600">' + dirIcon + '</td>' +
      '<td style="color:var(--t2)">' + (r.agreementPct != null ? r.agreementPct + '%' : '—') + '</td>' +
      '<td style="color:var(--t2)">' + (r.institutionalProb != null ? r.institutionalProb : '—') + '</td>' +
      '<td style="color:' + brkC + '">' + brk + '</td>' +
      '<td style="color:' + fbC + '">' + fbr + '</td>' +
    '</tr>';
  }).join('');
  tbody.querySelectorAll('.rk-row').forEach(function(tr) {
    tr.addEventListener('click', function() { openRankDrill(this.dataset.ticker); });
  });
  } catch(e) {
    console.error('[Rankings render]', e);
    tbody.innerHTML = '<tr><td colspan="9" class="rk-empty" style="color:var(--warn)"><i class="ti ti-alert-triangle" style="font-size:20px;display:block;margin-bottom:6px"></i>Render error: ' + e.message + '<br><small style="color:var(--t3)">Hard refresh (Ctrl+Shift+R) to reload latest code</small></td></tr>';
  }
}

function setRankCat(cat) {
  rkState.category = cat; rkState.data = [];
  document.querySelectorAll('#rk-cat-tabs .rk-tab').forEach(function(t){ t.classList.toggle('active', t.dataset.cat === cat); });
  fetchRankings().then(renderRankingsTable);
}

function setRankTier(tier) {
  rkState.tier = tier; rkState.data = [];
  document.querySelectorAll('#rk-tier-tabs .rk-tier-btn').forEach(function(t){ t.classList.toggle('active', t.dataset.tier === tier); });
  fetchRankings().then(renderRankingsTable);
}

async function triggerRankingScan() {
  var btn = document.querySelector('.rk-scan-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Triggering...'; }
  try {
    await fetch(BACKEND + '/rankings/scan', { method:'POST', signal: AbortSignal.timeout(5000) });
    var s = document.getElementById('rk-status');
    if (s) { s.textContent = 'Scan triggered — auto-refresh in ~4 min'; s.style.color = 'var(--warn)'; }
    setTimeout(async function() {
      if (activeView !== 'rankings') return;
      rkState.data = []; rkState.lastFetch = 0;
      try { await fetchRankings(); renderRankingsTable(); } catch(e) {}
    }, 240000);
  } catch(e) {}
  setTimeout(function(){ if (btn) { btn.disabled = false; btn.innerHTML = '<i class="ti ti-refresh"></i> Scan Now'; } }, 3000);
}

async function refreshRankingData() {
  rkState.data = []; rkState.lastFetch = 0;
  var s = document.getElementById('rk-status');
  if (s) s.textContent = 'Refreshing...';
  try { await fetchRankings(); renderRankingsTable(); } catch(e) {}
}


async function openRankDrill(ticker) {
  var panel = document.getElementById('rk-panel');
  if (!panel) return;
  panel.className = 'rk-panel open';
  panel.innerHTML = '<div style="padding:20px;color:var(--t3);text-align:center"><i class="ti ti-loader" style="font-size:20px;display:block;margin-bottom:8px"></i>Loading ' + ticker + '...</div>';
  try {
    var resp = await fetch(BACKEND + '/rankings/stock/' + ticker, { signal: AbortSignal.timeout(10000) });
    var json = await resp.json();
    if (!json.ok || !json.data) { panel.innerHTML = '<div style="padding:20px;color:var(--dn)">No data for ' + ticker + '</div>'; return; }
    var r = json.data;
    var engines = r.engines || {};
    var explain = r.explainData || r.explain || {};

    // Recommendation (presentation layer — no engine calculations changed)
    var rec = getRecommendation(r);
    var reasons = getRecReasons(r);

    var bullTags = reasons.bull.slice(0, 4).map(function(b) {
      return '<span style="font-size:9px;background:#052e16;color:#22C55E;padding:2px 7px;border-radius:4px;white-space:nowrap">\u2713 ' + b + '</span>';
    }).join('');
    var riskTags = reasons.risk.slice(0, 4).map(function(b) {
      return '<span style="font-size:9px;background:#2d0d0d;color:#EF4444;padding:2px 7px;border-radius:4px;white-space:nowrap">\u2717 ' + b + '</span>';
    }).join('');

    var ENG_NAMES = { emavol:'EMA + Vol', lux:'LuxAlgo', trendspider:'TrendSpider', chartprime:'ChartPrime', algoalpha:'AlgoAlpha' };

    function chip(label, val, positive, inverse) {
      var c = inverse ? (positive ? 'var(--up)' : 'var(--dn)') : (positive ? 'var(--up)' : 'var(--t2)');
      return '<div class="rk-metric"><div class="rk-metric-label">' + label + '</div><div class="rk-metric-val" style="color:' + c + '">' + val + '</div></div>';
    }

    var engBars = Object.entries(engines).map(function(entry) {
      var id = entry[0], e = entry[1];
      var s = e.score || 0;
      var bc = s >= 80 ? '#22C55E' : s >= 60 ? '#2563EB' : '#94A3C0';
      var dc = e.direction === 'long' ? 'var(--up)' : e.direction === 'short' ? 'var(--dn)' : 'var(--t3)';
      var di = e.direction === 'long' ? '\u25b2' : e.direction === 'short' ? '\u25bc' : '\u2014';
      return '<div class="rk-eng-bar"><span class="rk-eng-name">' + (ENG_NAMES[id]||id) + '</span>' +
        '<div class="rk-bar-track"><div class="rk-bar-fill" style="width:' + s + '%;background:' + bc + '"></div></div>' +
        '<span style="font-size:11px;font-weight:600;color:var(--t1);width:26px;text-align:right;flex-shrink:0">' + s + '</span>' +
        '<span style="width:14px;font-size:10px;color:' + dc + ';flex-shrink:0">' + di + '</span></div>';
    }).join('');

    var posHtml = (explain.positiveSignals||[]).map(function(s){ return '<div class="rk-signal" style="color:var(--up)">\u2713 ' + s + '</div>'; }).join('');
    var rskHtml = (explain.riskSignals||[]).map(function(s){ return '<div class="rk-signal" style="color:var(--dn)">\u26a0 ' + s + '</div>'; }).join('');
    var whyText = r.signalWhy || rec.why || rec.action;

    panel.innerHTML =
      '<div style="display:flex;align-items:flex-start;justify-content:space-between;margin-bottom:10px">' +
        '<div>' +
          '<div style="font-size:15px;font-weight:700;color:var(--t1)">' + ticker + '</div>' +
          '<div style="font-size:9px;color:var(--t3);margin-top:2px">' + (r.category||'') + ' \u00b7 ' + (r.sector||'Unknown') + '</div>' +
        '</div>' +
        '<div style="display:flex;align-items:center;gap:6px">' +
          '<span style="font-size:22px;font-weight:700;color:' + rec.color + '">' + (r.consensusScore||0) + '</span>' +
          '<button onclick="closeRkPanel()" style="background:none;border:none;color:var(--t3);cursor:pointer;font-size:18px;padding:2px 4px">\u00d7</button>' +
        '</div>' +
      '</div>' +
      '<div style="background:var(--bg2);border:1px solid ' + rec.color + '44;border-radius:8px;padding:12px;margin-bottom:10px">' +
        '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:5px">' +
          '<span style="font-size:14px;font-weight:700;letter-spacing:.04em;color:' + rec.color + '">' + rec.label + '</span>' +
          '<span style="font-size:9px;padding:2px 8px;border-radius:10px;border:1px solid var(--bd);color:var(--t2)">' + rec.tierLabel + ' \u00b7 ' + rec.confLabel + '</span>' +
        '</div>' +
        '<div style="font-size:10px;color:var(--t2);font-style:italic;margin-bottom:8px">' + rec.action + '</div>' +
        '<div style="display:flex;flex-wrap:wrap;gap:4px">' + bullTags + riskTags + '</div>' +
      '</div>' +
      '<div class="rk-why"><div class="rk-why-label">Why ' + rec.label + '</div>' + escHtml(whyText) + '</div>' +
      '<div class="rk-metric-grid">' +
        chip('Agreement', (r.agreementPct != null ? r.agreementPct + '%' : '\u2014'), r.agreementPct >= 80) +
        chip('Confidence', r.confidenceScore != null ? r.confidenceScore : '\u2014', r.confidenceScore >= 65) +
        chip('Inst Prob', r.institutionalProb != null ? r.institutionalProb : '\u2014', r.institutionalProb >= 60) +
        chip('Trend Cont', r.trendContinuationProb != null ? r.trendContinuationProb : '\u2014', r.trendContinuationProb >= 60) +
        chip('Breakout', r.breakoutProb != null ? r.breakoutProb : '\u2014', r.breakoutProb >= 65) +
        chip('FB Risk', r.falseBORisk != null ? r.falseBORisk : '\u2014', (r.falseBORisk||100) < 25, true) +
      '</div>' +
      '<div class="rk-sec-label">Engine Breakdown</div>' +
      (engBars || '<div class="rk-signal" style="color:var(--t3)">No engine breakdown stored for this row.</div>') +
      (posHtml || rskHtml ? (
        '<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:12px">' +
          '<div><div class="rk-sec-label" style="margin-top:0">Signals</div>' + (posHtml || '<div class="rk-signal" style="color:var(--t3)">\u2014</div>') + '</div>' +
          '<div><div class="rk-sec-label" style="margin-top:0">Risk Factors</div>' + (rskHtml || '<div class="rk-signal" style="color:var(--t3)">\u2014</div>') + '</div>' +
        '</div>'
      ) : '') +
      (explain.summary ? '<div style="font-size:10px;color:var(--t3);border-top:1px solid var(--bd);padding-top:8px;margin-top:8px;line-height:1.5">' + explain.summary + '</div>' : '');
  } catch(e) {
    panel.innerHTML = '<div style="padding:20px;color:var(--dn)">Error: ' + e.message + '</div>';
  }
}

async function updateRankingStatus() {
  try {
    var resp = await fetch(BACKEND + '/rankings/status', { signal: AbortSignal.timeout(5000) });
    var json = await resp.json();
    var el = document.getElementById('rk-status'); if (!el) return;
    if (json.ok && json.data) {
      var d = json.data;
      if (d.isRunning) { el.textContent = 'Scanning...'; el.style.color = 'var(--warn)'; }
      else if (d.lastRunAt) {
        var ago = Math.round((Date.now()-d.lastRunAt)/60000);
        var cal = d.lastRun && d.lastRun.tierCalibration;
        var tiers = '';
        if (cal && cal.method === 'percentile' && cal.cutoffs) {
          tiers = ' · relative tiers S≥' + cal.cutoffs.S + ' A≥' + cal.cutoffs.A +
                  ' B≥' + cal.cutoffs.B + ' C≥' + cal.cutoffs.C + ' (n=' + cal.sample + ')';
        }
        el.textContent = 'Last scan: ' + (ago < 1 ? 'just now' : ago + 'm ago') + tiers;
        el.style.color = 'var(--t3)';
      }
      else { el.textContent = 'No scan yet'; el.style.color = 'var(--t3)'; }
    }
  } catch(e) {}
}


// ─── PHASE 8: VALIDATION ──────────────────────────────────────────────────────

function closeRkPanel(){var p=document.getElementById('rk-panel');if(p)p.className='rk-panel';}

async function openValidationPanel() {
  var panel = document.getElementById('rk-panel');
  if (!panel) return;
  panel.className = 'rk-panel open';
  panel.innerHTML = '<div style="padding:20px;text-align:center;color:var(--color-text-tertiary)"><i class="ti ti-shield-check" style="font-size:28px;display:block;margin-bottom:8px"></i>Running validation...</div>';

  try {
    var resp = await fetch(BACKEND + '/rankings/validate', { signal: AbortSignal.timeout(20000) });
    var r = await resp.json();

    if (!r.ok) {
      panel.innerHTML = '<div style="padding:16px"><div style="font-size:12px;font-weight:500;color:var(--color-text-primary);margin-bottom:10px"><i class="ti ti-shield-check" style="font-size:14px"></i> Validation</div>' +
        '<div style="font-size:11px;color:var(--color-text-danger);background:var(--color-background-danger);padding:10px;border-radius:6px">' + (r.error || 'No data') + '</div>' +
        '<div style="font-size:11px;color:var(--color-text-tertiary);margin-top:12px">Trigger a scan first: click Scan Now and wait ~3 minutes.</div>' +
        '<button onclick="closeRkPanel()" style="margin-top:12px;font-family:var(--font-mono);font-size:10px;padding:4px 10px;cursor:pointer;border-radius:4px">Close</button></div>';
      return;
    }

    var healthColor = r.health >= 80 ? 'var(--color-text-success)' : r.health >= 60 ? 'var(--color-text-warning)' : 'var(--color-text-danger)';
    var CORR_C = { correlated: 'var(--color-text-danger)', moderate: 'var(--color-text-warning)', independent: 'var(--color-text-success)' };

    var corrRows = (r.correlations?.pairs || []).map(function(p) {
      return '<tr><td style="padding:4px 6px;font-size:11px">' + p.labelA + '</td>' +
        '<td style="padding:4px 6px;font-size:11px">' + p.labelB + '</td>' +
        '<td style="padding:4px 6px;font-size:11px;font-weight:500;color:' + (CORR_C[p.status]||'var(--color-text-secondary)') + '">' + (p.r != null ? p.r : '—') + '</td>' +
        '<td style="padding:4px 6px;font-size:10px;color:' + (CORR_C[p.status]||'var(--color-text-secondary)') + '">' + (p.status||'—') + '</td></tr>';
    }).join('');

    var tiers = r.tierStats?.counts || {};
    var tierBar = ['S','A','B','C','REJECT'].map(function(t) {
      var pct = r.tierStats?.percentages?.[t] || 0;
      var c = {S:'var(--color-text-warning)',A:'var(--color-text-success)',B:'var(--color-text-info)',C:'var(--color-text-secondary)',REJECT:'var(--color-border-secondary)'}[t];
      return '<div style="display:flex;align-items:center;gap:6px;margin-bottom:3px">' +
        '<span style="width:40px;font-size:10px;font-weight:500;color:'+c+'">'+t+'</span>' +
        '<div style="flex:1;height:4px;background:var(--color-background-tertiary);border-radius:2px">' +
          '<div style="width:'+pct+'%;height:100%;background:'+c+';border-radius:2px"></div></div>' +
        '<span style="font-size:10px;color:var(--color-text-secondary);width:48px;text-align:right">'+(tiers[t]||0)+' ('+pct+'%)</span></div>';
    }).join('');

    var allAlerts = r.alerts || [];
    var alertsHtml = allAlerts.length
      ? allAlerts.map(function(a) { return '<div style="font-size:10px;color:var(--color-text-warning);margin-bottom:5px;line-height:1.4">⚠ '+a+'</div>'; }).join('')
      : '<div style="font-size:11px;color:var(--color-text-success)">✓ No alerts — system behaving correctly</div>';

    var dirStats = r.directionStats || {};
    var distRows = Object.entries(r.distributions?.distributions || {}).map(function(e) {
      var id = e[0], d = e[1];
      if (!d) return '';
      return '<tr><td style="padding:3px 6px;font-size:10px;color:var(--color-text-secondary)">' + (id === 'consensus' ? 'Consensus' : id) + '</td>' +
        '<td style="padding:3px 6px;font-size:10px;text-align:right">' + d.mean + '</td>' +
        '<td style="padding:3px 6px;font-size:10px;text-align:right">' + d.std + '</td>' +
        '<td style="padding:3px 6px;font-size:10px;text-align:right">' + d.min + '–' + d.max + '</td></tr>';
    }).join('');

    panel.innerHTML =
      '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px">' +
        '<div style="font-size:13px;font-weight:500;color:var(--color-text-primary)"><i class="ti ti-shield-check" style="font-size:14px"></i> Validation Report</div>' +
        '<div style="display:flex;align-items:center;gap:8px">' +
          '<span style="font-size:22px;font-weight:500;color:'+healthColor+'">' + r.health + '</span>' +
          '<span style="font-size:11px;padding:2px 8px;border-radius:4px;font-weight:500;color:'+healthColor+';background:var(--color-background-secondary)">' + r.status + '</span>' +
          '<button onclick="closeRkPanel()" style="background:none;border:none;color:var(--color-text-tertiary);cursor:pointer;font-size:16px;padding:2px 4px">✕</button>' +
        '</div></div>' +

      '<div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;margin-bottom:14px">' +
        '<div style="background:var(--color-background-secondary);border:0.5px solid var(--color-border-tertiary);border-radius:6px;padding:8px;text-align:center">' +
          '<div style="font-size:10px;color:var(--color-text-tertiary);margin-bottom:3px">stocks</div>' +
          '<div style="font-size:16px;font-weight:500">' + r.stocksEvaluated + '</div></div>' +
        '<div style="background:var(--color-background-secondary);border:0.5px solid var(--color-border-tertiary);border-radius:6px;padding:8px;text-align:center">' +
          '<div style="font-size:10px;color:var(--color-text-tertiary);margin-bottom:3px">gate pass</div>' +
          '<div style="font-size:16px;font-weight:500;color:var(--color-text-success)">' + (dirStats.passRate || 0) + '%</div></div>' +
        '<div style="background:var(--color-background-secondary);border:0.5px solid var(--color-border-tertiary);border-radius:6px;padding:8px;text-align:center">' +
          '<div style="font-size:10px;color:var(--color-text-tertiary);margin-bottom:3px">tier S+A</div>' +
          '<div style="font-size:16px;font-weight:500;color:var(--color-text-warning)">' + ((tiers.S||0)+(tiers.A||0)) + '</div></div>' +
      '</div>' +

      '<div style="font-size:10px;color:var(--color-text-tertiary);text-transform:uppercase;letter-spacing:.06em;margin-bottom:6px">Tier distribution</div>' +
      '<div style="margin-bottom:14px">' + tierBar + '</div>' +

      '<div style="font-size:10px;color:var(--color-text-tertiary);text-transform:uppercase;letter-spacing:.06em;margin-bottom:6px">Engine correlation matrix</div>' +
      '<div style="margin-bottom:14px;overflow-x:auto">' +
        '<table style="width:100%;border-collapse:collapse;font-family:var(--font-mono)">' +
          '<thead><tr>' +
            '<th style="padding:3px 6px;font-size:10px;color:var(--color-text-tertiary);text-align:left;font-weight:400">Engine A</th>' +
            '<th style="padding:3px 6px;font-size:10px;color:var(--color-text-tertiary);text-align:left;font-weight:400">Engine B</th>' +
            '<th style="padding:3px 6px;font-size:10px;color:var(--color-text-tertiary);text-align:right;font-weight:400">r</th>' +
            '<th style="padding:3px 6px;font-size:10px;color:var(--color-text-tertiary);text-align:right;font-weight:400">status</th>' +
          '</tr></thead>' +
          '<tbody>' + corrRows + '</tbody>' +
        '</table></div>' +

      '<div style="font-size:10px;color:var(--color-text-tertiary);text-transform:uppercase;letter-spacing:.06em;margin-bottom:6px">Score distributions</div>' +
      '<div style="margin-bottom:14px;overflow-x:auto">' +
        '<table style="width:100%;border-collapse:collapse;font-family:var(--font-mono)">' +
          '<thead><tr>' +
            '<th style="padding:3px 6px;font-size:10px;color:var(--color-text-tertiary);text-align:left;font-weight:400">engine</th>' +
            '<th style="padding:3px 6px;font-size:10px;color:var(--color-text-tertiary);text-align:right;font-weight:400">mean</th>' +
            '<th style="padding:3px 6px;font-size:10px;color:var(--color-text-tertiary);text-align:right;font-weight:400">std</th>' +
            '<th style="padding:3px 6px;font-size:10px;color:var(--color-text-tertiary);text-align:right;font-weight:400">range</th>' +
          '</tr></thead>' +
          '<tbody>' + distRows + '</tbody>' +
        '</table></div>' +

      '<div style="font-size:10px;color:var(--color-text-tertiary);text-transform:uppercase;letter-spacing:.06em;margin-bottom:6px">Alerts</div>' +
      '<div style="margin-bottom:12px">' + alertsHtml + '</div>' +

      '<div style="font-size:10px;color:var(--color-text-tertiary);border-top:0.5px solid var(--color-border-tertiary);padding-top:10px;line-height:1.6">' +
        (r.forwardReturns?.note || '') + '</div>';

  } catch(e) {
    panel.innerHTML = '<div style="padding:16px;color:var(--color-text-danger)">Error: ' + e.message + '</div>';
  }
}

// ─── SIGNAL PERFORMANCE (Phase 4) ─────────────────────────────────────────────
// Forward outcomes of persisted consensus signals. All numbers come from
// /signals/performance; pending signals are shown but never counted as 0%.
var spfHorizon = 5;

function spfSetHorizon(h) {
  spfHorizon = h;
  document.querySelectorAll('[data-spf-h]').forEach(function(el) {
    el.classList.toggle('sel', parseInt(el.getAttribute('data-spf-h'), 10) === h);
  });
  loadSignalPerformance();
}

function spfEsc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function(c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

function spfSetKpi(id, value, sub, cls) {
  var v = document.getElementById(id);
  var s = document.getElementById(id + '-s');
  if (v) { v.textContent = value; v.className = 'kpi-v' + (cls ? ' ' + cls : ''); }
  if (s && sub != null) s.textContent = sub;
}

function spfGroupTable(groups) {
  if (!groups || !groups.length) {
    return '<div style="padding:10px;color:var(--t3);font-size:10px">No completed signals in this window.</div>';
  }
  var head = '<tr>' +
    ['Group', 'n', 'Win%', 'Avg', 'Med', 'MFE', 'MAE', 'PF'].map(function(h, i) {
      return '<th style="padding:3px 6px;font-size:9px;color:var(--t3);font-weight:400;border-bottom:1px solid var(--bd);' +
        (i ? 'text-align:right;' : 'text-align:left;') + '">' + h + '</th>';
    }).join('') + '</tr>';
  var rows = groups.map(function(g) {
    var cls = g.avgReturnPct == null ? '' : (g.avgReturnPct >= 0 ? 'up' : 'dn');
    return '<tr>' +
      '<td style="padding:3px 6px;font-size:10px;color:var(--t2)">' + spfEsc(g.key) + '</td>' +
      '<td style="padding:3px 6px;font-size:10px;text-align:right">' + g.n + '</td>' +
      '<td style="padding:3px 6px;font-size:10px;text-align:right">' + (g.winRate != null ? g.winRate.toFixed(1) + '%' : '—') + '</td>' +
      '<td style="padding:3px 6px;font-size:10px;text-align:right" class="' + cls + '">' + (g.avgReturnPct != null ? pc(g.avgReturnPct) : '—') + '</td>' +
      '<td style="padding:3px 6px;font-size:10px;text-align:right">' + (g.medianReturnPct != null ? pc(g.medianReturnPct) : '—') + '</td>' +
      '<td style="padding:3px 6px;font-size:10px;text-align:right;color:var(--up)">' + (g.avgMfePct != null ? pc(g.avgMfePct) : '—') + '</td>' +
      '<td style="padding:3px 6px;font-size:10px;text-align:right;color:var(--dn)">' + (g.avgMaePct != null ? pc(g.avgMaePct) : '—') + '</td>' +
      '<td style="padding:3px 6px;font-size:10px;text-align:right">' + (g.profitFactor != null ? g.profitFactor.toFixed(2) + '×' : '—') + '</td>' +
    '</tr>';
  }).join('');
  return '<table style="width:100%;border-collapse:collapse;font-family:var(--font-mono)">' +
    '<thead>' + head + '</thead><tbody>' + rows + '</tbody></table>';
}

function renderSignalPerformance(d) {
  var statusEl = document.getElementById('spf-status');
  var tsEl     = document.getElementById('spf-ts');
  if (tsEl) tsEl.textContent = nowIST();

  if (!d.enabled) {
    if (statusEl) statusEl.textContent = 'disabled';
    ['spf-n', 'spf-win', 'spf-avg', 'spf-med', 'spf-pf', 'spf-pending'].forEach(function(id) {
      spfSetKpi(id, '—', null, '');
    });
    var msg = 'Signal outcomes are disabled (SIGNAL_OUTCOMES_ENABLED is not true). No data is fabricated.';
    document.getElementById('spf-tier').innerHTML = '<div style="padding:10px;color:var(--t3);font-size:10px">' + msg + '</div>';
    document.getElementById('spf-cat').innerHTML  = '<div style="padding:10px;color:var(--t3);font-size:10px">' + msg + '</div>';
    document.getElementById('spf-list').innerHTML = '<div style="padding:16px;color:var(--t3);font-size:10px">' + msg + '</div>';
    return;
  }
  if (!d.available) {
    if (statusEl) statusEl.textContent = 'unavailable';
    var reason = spfEsc(d.message || d.reason || 'Unavailable');
    document.getElementById('spf-tier').innerHTML = '<div style="padding:10px;color:var(--t3);font-size:10px">' + reason + '</div>';
    document.getElementById('spf-cat').innerHTML  = '<div style="padding:10px;color:var(--t3);font-size:10px">' + reason + '</div>';
    document.getElementById('spf-list').innerHTML = '<div style="padding:16px;color:var(--t3);font-size:10px">' + reason + '</div>';
    return;
  }

  var t = d.totals || {};
  var cov = d.coverage || {};
  if (statusEl) {
    statusEl.textContent = cov.signals + ' signals · ' + cov.completed + ' completed';
  }

  spfSetKpi('spf-n', t.n != null ? String(t.n) : '—',
    cov.signals != null ? cov.signals + ' total' : null, '');
  spfSetKpi('spf-win', t.winRate != null ? t.winRate.toFixed(1) + '%' : '—',
    'directional', t.winRate != null ? (t.winRate >= 50 ? 'up' : 'dn') : '');
  spfSetKpi('spf-avg', t.avgReturnPct != null ? pc(t.avgReturnPct) : '—',
    'per signal', t.avgReturnPct != null ? (t.avgReturnPct >= 0 ? 'up' : 'dn') : '');
  spfSetKpi('spf-med', t.medianReturnPct != null ? pc(t.medianReturnPct) : '—',
    'per signal', t.medianReturnPct != null ? (t.medianReturnPct >= 0 ? 'up' : 'dn') : '');
  spfSetKpi('spf-pf', t.profitFactor != null ? t.profitFactor.toFixed(2) + '×' : '—',
    t.profitFactor != null ? 'gains / losses' : (t.n ? 'no losing trades' : 'gains / losses'), '');
  spfSetKpi('spf-pending', cov.pending != null ? String(cov.pending) : '—',
    'insufficient bars', '');

  document.getElementById('spf-tier').innerHTML = spfGroupTable(d.byTier);
  document.getElementById('spf-cat').innerHTML  = spfGroupTable(d.byCategory);

  var tierNote = document.getElementById('spf-tier-note');
  if (tierNote) tierNote.textContent = d.horizon + ' trading days · n=' + (t.n || 0);
  var catNote = document.getElementById('spf-cat-note');
  if (catNote) catNote.textContent = d.windowDays + '-day window';

  var listNote = document.getElementById('spf-list-note');
  if (listNote) {
    listNote.textContent = (d.truncated ? 'capped at ' + d.signalCap + ' signals · ' : '') +
      'latest ' + (d.signals ? d.signals.length : 0);
  }

  if (!d.signals || !d.signals.length) {
    document.getElementById('spf-list').innerHTML =
      '<div style="padding:16px;color:var(--t3);font-size:10px">No accepted signals in this window. Run a ranking scan and backfill symbol_bars to build history.</div>';
    return;
  }

  var rows = d.signals.map(function(s) {
    var retCls = s.returnPct == null ? '' : (s.returnPct >= 0 ? 'up' : 'dn');
    var tierColor = { S: '#F59E0B', A: '#22C55E', B: '#2563EB', C: '#94A3C0' }[s.tier] || 'var(--t2)';
    var statusTxt = s.status === 'completed' ? 'done'
      : s.status === 'pending' ? 'pending ' + s.barsAvailable + '/' + d.horizon + 'd'
      : 'no bars';
    return '<tr>' +
      '<td style="padding:3px 6px;font-size:9px;color:var(--t3)">' + spfEsc(s.signalDate || '—') + '</td>' +
      '<td style="padding:3px 6px;font-size:10px"><span class="sym">' + spfEsc(s.ticker) + '</span>' +
        (s.sector ? '<div style="font-size:8px;color:var(--t3)">' + spfEsc(s.sector) + '</div>' : '') + '</td>' +
      '<td style="padding:3px 6px;font-size:9px;color:' + tierColor + '">' + spfEsc(s.tier) + '</td>' +
      '<td style="padding:3px 6px;font-size:9px;color:var(--t3)">' + spfEsc(s.direction || '—') + '</td>' +
      '<td style="padding:3px 6px;font-size:10px;text-align:right">' + (s.entry != null ? '₹' + f(s.entry) : '—') + '</td>' +
      '<td style="padding:3px 6px;font-size:10px;text-align:right">' + (s.exitClose != null ? '₹' + f(s.exitClose) : '—') + '</td>' +
      '<td style="padding:3px 6px;font-size:10px;text-align:right" class="' + retCls + '">' + (s.returnPct != null ? pc(s.returnPct) : '—') + '</td>' +
      '<td style="padding:3px 6px;font-size:9px;text-align:right;color:var(--t3)">' +
        (s.mfePct != null ? '<span style="color:var(--up)">' + pc(s.mfePct) + '</span> / <span style="color:var(--dn)">' + pc(s.maePct) + '</span>' : '—') + '</td>' +
      '<td style="padding:3px 6px;font-size:9px;color:var(--t3)">' + statusTxt + '</td>' +
    '</tr>';
  }).join('');

  document.getElementById('spf-list').innerHTML =
    '<table style="width:100%;border-collapse:collapse;font-family:var(--font-mono)">' +
      '<thead><tr>' +
        ['Date', 'Stock', 'Tier', 'Dir', 'Entry', 'Exit', 'Return', 'MFE / MAE', 'Status'].map(function(h, i) {
          return '<th style="padding:3px 6px;font-size:9px;color:var(--t3);font-weight:400;border-bottom:1px solid var(--bd);' +
            (i >= 4 && i <= 7 ? 'text-align:right;' : 'text-align:left;') + '">' + h + '</th>';
        }).join('') +
      '</tr></thead><tbody>' + rows + '</tbody></table>';
}

async function loadSignalPerformance() {
  var statusEl = document.getElementById('spf-status');
  var days = parseInt((document.getElementById('spf-days') || {}).value, 10) || 90;
  if (statusEl) statusEl.textContent = 'loading...';
  try {
    var res = await fetch(BACKEND + '/signals/performance?days=' + days + '&horizon=' + spfHorizon + '&limit=100', {
      signal: AbortSignal.timeout(20000),
    });
    var json = await res.json();
    if (!json.ok) throw new Error(json.error || ('HTTP ' + res.status));
    renderSignalPerformance(json.data || {});
  } catch (e) {
    if (statusEl) statusEl.textContent = 'error';
    document.getElementById('spf-list').innerHTML =
      '<div style="padding:16px;color:var(--t3);font-size:10px">Signal performance unavailable — ' + spfEsc(e.message) + '</div>';
  }
}

// ─── SCANNERS DIRECTORY (29 screens) ─────────────────────────────────────────

var SD_DEFAULT_DISCLAIMER = 'Research and educational tool only — not investment advice. Scanner matches are mechanical screens on cached public data and can be incomplete, delayed, or wrong; verify against primary filings before acting.';

var sdState = {
  started: false,
  meta: null,
  defs: [],
  summaries: {},
  summaryAt: null,
  summaryLoading: false,
  summaryErr: null,
  dirError: null,
  loadingDir: false,
  reloading: false,
  filter: 'all',
  selected: null,
  detail: null,
  detailLoading: false,
  detailErr: null,
  detailToken: 0,
  matchSort: 'mcap',
  matchQuery: '',
  matchExpanded: false
};

function sdFindDef(id) {
  var defs = sdState.defs || [];
  for (var i = 0; i < defs.length; i++) {
    if (defs[i] && defs[i].id === id) return defs[i];
  }
  if (sdState.detail && sdState.detail.scanner && sdState.detail.scanner.id === id) {
    return sdState.detail.scanner;
  }
  return null;
}

function sdFmtNum(v) {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'number') {
    if (!isFinite(v)) return String(v);
    var abs = Math.abs(v);
    if (abs >= 1000) return v.toLocaleString('en-IN', { maximumFractionDigits: 1 });
    if (Number.isInteger(v)) return String(v);
    return String(Math.round(v * 100) / 100);
  }
  return String(v);
}

function sdFmtTime(iso) {
  if (!iso) return '—';
  var d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('en-IN', {
    day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit'
  });
}

async function sdFetchJson(path, timeoutMs) {
  var resp = await fetch(BACKEND + path, { signal: AbortSignal.timeout(timeoutMs || 30000) });
  var json = null;
  try { json = await resp.json(); } catch (e) { json = null; }
  if (!resp.ok || !json || json.ok !== true) {
    var msg = (json && json.error) || ('HTTP ' + resp.status);
    throw new Error(msg);
  }
  return json.data;
}

function initScannerDirectory() {
  if (!sdState.started) {
    sdState.started = true;
    sdReload();
    return;
  }
  if (!(sdState.defs || []).length && !sdState.reloading && !sdState.loadingDir) {
    sdReload();
  }
}

function sdSetReloadDisabled(disabled) {
  var btn = document.getElementById('sd-reload-btn');
  if (!btn) return;
  btn.disabled = !!disabled;
  btn.innerHTML = disabled
    ? '<i class="ti ti-refresh sd-spin"></i> Reloading…'
    : '<i class="ti ti-refresh"></i> Reload';
}

async function sdReload(force) {
  force = force === true;
  if (sdState.reloading) return;
  sdState.reloading = true;
  sdSetReloadDisabled(true);
  try {
    var tasks = [sdLoadDirectory(force)];
    if (sdState.selected) tasks.push(sdOpen(sdState.selected, force));
    await Promise.all(tasks);
  } finally {
    sdState.reloading = false;
    sdSetReloadDisabled(false);
  }
}

async function sdLoadDirectory(force) {
  if (sdState.loadingDir) return;
  sdState.loadingDir = true;
  try {
    var meta = await sdFetchJson('/scanner-directory', 25000);
    sdState.meta = meta || {};
    sdState.defs = Array.isArray(meta.definitions) ? meta.definitions : [];
    sdState.dirError = null;
  } catch (e) {
    sdState.dirError = e.message || String(e);
  } finally {
    sdState.loadingDir = false;
  }
  sdUpdateCacheChip();
  sdUpdateBanner();
  sdRenderList();
  if (!sdState.dirError) sdLoadSummary(force);
}

async function sdLoadSummary(force) {
  if (sdState.summaryLoading) return;
  sdState.summaryLoading = true;
  sdState.summaryErr = null;
  sdUpdateBanner();
  sdRenderList();
  try {
    var data = await sdFetchJson('/scanner-directory/summary' + (force ? '?refresh=1' : ''), 60000);
    var byId = {};
    (data.definitions || []).forEach(function(s) {
      if (s && s.id) byId[s.id] = s;
    });
    sdState.summaries = byId;
    sdState.summaryAt = data.generatedAt || null;
  } catch (e) {
    sdState.summaryErr = e.message || String(e);
  } finally {
    sdState.summaryLoading = false;
    sdUpdateBanner();
    sdRenderList();
  }
}

function sdUpdateCacheChip() {
  var chip = document.getElementById('sd-cache-chip');
  if (!chip) return;
  var meta = sdState.meta;
  if (!meta) {
    chip.textContent = 'Cache —';
    chip.title = '';
    return;
  }
  var fc = meta.fundamentalsCache || {};
  var bars = meta.priceBars || {};
  var total = meta.universeTotal || 1000;
  var fTxt = 'Fundamentals ' + (fc.symbols || 0) + '/' + total;
  if (fc.coveragePct != null) fTxt += ' (' + sdFmtNum(fc.coveragePct) + '%)';
  var bTxt = bars.ok ? 'Prices ' + (bars.symbols || 0) + ' symbols' : 'Prices n/a';
  chip.textContent = fTxt + ' · ' + bTxt;
  var title = [];
  if (fc.latestFetchedAt) title.push('Latest fundamental snapshot: ' + sdFmtTime(fc.latestFetchedAt));
  if (bars.latest) title.push('Latest price bar: ' + bars.latest);
  if (meta.generatedAt) title.push('Directory computed: ' + sdFmtTime(meta.generatedAt));
  chip.title = title.join(' · ');
}

function sdUpdateBanner() {
  var el = document.getElementById('sd-banner');
  if (!el) return;
  var meta = sdState.meta;
  var parts = [escHtml((meta && meta.disclaimer) || SD_DEFAULT_DISCLAIMER)];
  if (sdState.dirError) {
    parts.push('<span style="color:var(--dn)">Directory API error: ' + escHtml(sdState.dirError) + '</span>');
  }
  if (sdState.summaryLoading) {
    parts.push('Computing match counts for all 29 scanners…');
  } else if (sdState.summaryErr) {
    parts.push('<span style="color:var(--warn)">Summary counts unavailable: ' + escHtml(sdState.summaryErr) + '</span>');
  }
  if (meta) {
    var fc = meta.fundamentalsCache || {};
    if (!fc.available) {
      parts.push('<span style="color:var(--warn)">Fundamentals cache unavailable' +
        (fc.error ? ': ' + escHtml(fc.error) : '') + '.</span>');
    } else if (!fc.symbols) {
      parts.push('<span style="color:var(--warn)">No fundamentals snapshots cached yet — fundamental scanners will report insufficient_data until the sync job runs.</span>');
    }
    var bars = meta.priceBars;
    if (bars && bars.ok === false) {
      parts.push('<span style="color:var(--warn)">Price-bar store unavailable' +
        (bars.error ? ': ' + escHtml(bars.error) : '') + '.</span>');
    } else if (bars && bars.ok && !bars.symbols) {
      parts.push('<span style="color:var(--warn)">No daily price bars are stored yet — swing scanners cannot evaluate technical criteria.</span>');
    }
  }
  el.innerHTML = parts.join('<br>');
}

function sdSetFilter(filter) {
  sdState.filter = (filter === 'fundamental' || filter === 'swing') ? filter : 'all';
  sdRenderList();
}

function sdBindActions(root) {
  if (!root) return;
  root.querySelectorAll('[data-sd-open]').forEach(function(el) {
    el.addEventListener('click', function() {
      sdOpen(el.getAttribute('data-sd-open'), false);
    });
    el.addEventListener('keydown', function(ev) {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        sdOpen(el.getAttribute('data-sd-open'), false);
      }
    });
  });
  root.querySelectorAll('[data-sd-back]').forEach(function(el) {
    el.addEventListener('click', sdCloseDetail);
  });
  root.querySelectorAll('[data-sd-refresh]').forEach(function(el) {
    el.addEventListener('click', function() {
      if (sdState.selected) sdOpen(sdState.selected, true);
    });
  });
  root.querySelectorAll('[data-sd-reload]').forEach(function(el) {
    el.addEventListener('click', function() { sdReload(false); });
  });
  var mq = root.querySelector('#sd-match-q');
  if (mq) {
    mq.addEventListener('input', function() {
      sdState.matchQuery = mq.value;
      sdState.matchExpanded = false;
      sdRenderMatchesList();
    });
  }
  var ms = root.querySelector('#sd-match-sort');
  if (ms) {
    ms.addEventListener('change', function() {
      sdState.matchSort = ms.value;
      sdRenderMatchesList();
    });
  }
  sdMatchBindList(root);
}

function sdCardHtml(def) {
  var isSwing = def.category === 'swing';
  var sum = sdState.summaries[def.id];
  var rules = Array.isArray(def.rules) ? def.rules : [];
  var catCls = isSwing ? 'swing' : 'fund';
  var countsHtml;
  if (sum && sum.universe) {
    countsHtml = '<span class="sd-count' + (sum.universe.matched > 0 ? ' hit' : '') + '">' +
        sdFmtNum(sum.universe.matched) + ' matched</span>' +
      '<span class="sd-count gap">' + sdFmtNum(sum.universe.insufficient) + ' insufficient</span>' +
      (sum.universe.excluded > 0
        ? '<span class="sd-count ex">' + sdFmtNum(sum.universe.excluded) + ' excluded</span>'
        : '');
  } else if (sdState.summaryLoading) {
    countsHtml = '<span class="sd-count">Computing counts…</span>';
  } else if (sdState.summaryErr) {
    countsHtml = '<span class="sd-count">Counts unavailable</span>';
  } else {
    countsHtml = '<span class="sd-count">' + rules.length + ' rules</span>';
  }
  var extra = '';
  if (isSwing && def.id === 'volume-surge-delivery') {
    extra = '<div class="sd-card-src" style="color:var(--warn)">Delivery % unavailable — technical pass only; manual delivery confirmation required.</div>';
  }
  return '<div class="sd-card" role="button" tabindex="0" data-sd-open="' + escHtml(def.id) + '">' +
    '<div class="sd-card-top">' +
      '<span class="sd-code">' + escHtml(def.code) + '</span>' +
      '<span class="sd-pill ' + catCls + '">' + (isSwing ? 'Swing' : 'Long-term') + '</span>' +
    '</div>' +
    '<div class="sd-card-name">' + escHtml(def.name) + '</div>' +
    '<div class="sd-card-src">' + escHtml(def.source || '') + '</div>' +
    '<div class="sd-card-summary">' + escHtml(def.summary || '') + '</div>' +
    extra +
    (rules.length ? '<div class="sd-card-rules">' + escHtml(rules.join(' · ')) + '</div>' : '') +
    '<div class="sd-card-foot">' +
      '<div class="sd-card-counts">' + countsHtml + '</div>' +
      '<span>Open →</span>' +
    '</div>' +
  '</div>';
}

function sdRenderList() {
  var defs = sdState.defs || [];
  var counts = { fundamental: 0, swing: 0 };
  defs.forEach(function(d) {
    if (d && counts[d.category] != null) counts[d.category]++;
  });
  var nAll = document.getElementById('sd-n-all');
  var nFund = document.getElementById('sd-n-fund');
  var nSwing = document.getElementById('sd-n-swing');
  if (nAll) nAll.textContent = String(defs.length || 29);
  if (nFund) nFund.textContent = String(defs.length ? counts.fundamental : 20);
  if (nSwing) nSwing.textContent = String(defs.length ? counts.swing : 9);

  var tabs = document.querySelectorAll('#sd-tabs .sd-tab');
  tabs.forEach(function(t) {
    t.classList.toggle('active', t.getAttribute('data-sd-filter') === sdState.filter);
  });

  var grid = document.getElementById('sd-grid');
  if (!grid) return;

  if (sdState.dirError && !defs.length) {
    grid.innerHTML = '<div class="sd-empty">Scanners Directory API unavailable.<br>' +
      escHtml(sdState.dirError) +
      '<br><button class="sd-btn" data-sd-reload style="margin-top:8px"><i class="ti ti-refresh"></i> Retry</button></div>';
    sdBindActions(grid);
    return;
  }
  if (!defs.length) {
    grid.innerHTML = '<div class="sd-empty">Loading directory…</div>';
    return;
  }

  var qEl = document.getElementById('sd-q');
  var q = qEl ? String(qEl.value || '').trim().toLowerCase() : '';
  var list = defs.filter(function(def) {
    if (sdState.filter !== 'all' && def.category !== sdState.filter) return false;
    if (!q) return true;
    var hay = [
      def.code, def.name, def.category, def.source, def.summary, def.horizon,
      def.evidence, def.caveat, def.dataNotes,
      (def.rules || []).join(' '),
      (def.manualChecks || []).join(' ')
    ].join(' ').toLowerCase();
    return hay.indexOf(q) !== -1;
  });

  if (!list.length) {
    grid.innerHTML = '<div class="sd-empty">No scanners match &quot;' + escHtml(q) + '&quot; in this category.</div>';
    return;
  }
  grid.innerHTML = list.map(sdCardHtml).join('');
  sdBindActions(grid);
}

function sdShowDirectoryArea() {
  var open = !!sdState.selected;
  var detail = document.getElementById('sd-detail');
  var grid = document.getElementById('sd-grid');
  var toolbar = document.getElementById('sd-toolbar');
  if (detail) detail.style.display = open ? 'flex' : 'none';
  if (grid) grid.style.display = open ? 'none' : 'grid';
  if (toolbar) toolbar.style.display = open ? 'none' : 'flex';
}

async function sdOpen(id, refresh) {
  if (!id) return;
  var token = ++sdState.detailToken;
  sdState.selected = id;
  sdState.detail = null;
  sdState.detailLoading = true;
  sdState.detailErr = null;
  sdState.matchSort = 'mcap';
  sdState.matchQuery = '';
  sdState.matchExpanded = false;
  sdShowDirectoryArea();
  sdRenderDetail();
  var main = document.getElementById('main');
  if (main) main.scrollTop = 0;

  try {
    var qs = ['framework=1'];
    if (refresh) qs.push('refresh=1');
    var path = '/scanner-directory/' + encodeURIComponent(id) + (qs.length ? '?' + qs.join('&') : '');
    var data = await sdFetchJson(path, refresh ? 45000 : 30000);
    if (token !== sdState.detailToken || sdState.selected !== id) return;
    sdState.detail = data;
    sdState.detailLoading = false;
    if (data && data.scanner && data.universe) {
      sdState.summaries[id] = {
        id: data.scanner.id,
        code: data.scanner.code,
        name: data.scanner.name,
        category: data.scanner.category,
        universe: data.universe,
        coverage: data.coverage,
        topDataGaps: (data.dataGaps || []).slice(0, 3)
      };
    }
    sdRenderDetail();
  } catch (e) {
    if (token !== sdState.detailToken || sdState.selected !== id) return;
    sdState.detailLoading = false;
    sdState.detailErr = e.message || String(e);
    sdRenderDetail();
  }
}

function sdCloseDetail() {
  sdState.detailToken++;
  sdState.selected = null;
  sdState.detail = null;
  sdState.detailErr = null;
  sdState.detailLoading = false;
  var detail = document.getElementById('sd-detail');
  if (detail) detail.innerHTML = '';
  sdShowDirectoryArea();
  sdRenderList();
  var main = document.getElementById('main');
  if (main) main.scrollTop = 0;
}

function sdStatHtml(cls, value, label) {
  return '<div class="sd-stat' + (cls ? ' ' + cls : '') + '">' +
    '<div class="sd-stat-v">' + escHtml(sdFmtNum(value)) + '</div>' +
    '<div class="sd-stat-l">' + escHtml(label) + '</div>' +
  '</div>';
}

function sdSection(title, sub, bodyHtml) {
  return '<div class="sd-section">' +
    '<div class="sd-section-h"><span>' + escHtml(title) + '</span>' +
    (sub ? '<small>' + escHtml(sub) + '</small>' : '') + '</div>' +
    bodyHtml +
  '</div>';
}

function sdCriterionHtml(c) {
  var st = c.status === 'pass' ? 'pass' : c.status === 'fail' ? 'fail' : 'missing';
  var lbl = st === 'pass' ? 'PASS' : st === 'fail' ? 'FAIL' : 'MISSING';
  var actual = c.actual;
  if (actual === null || actual === undefined || actual === '') {
    actual = '—';
  } else if (typeof actual === 'number') {
    actual = sdFmtNum(actual);
  } else if (typeof actual === 'object') {
    try { actual = JSON.stringify(actual); } catch (e) { actual = String(actual); }
  } else {
    actual = String(actual);
  }
  var detail = c.detail != null ? String(c.detail) : '';
  return '<div class="sd-crit ' + st + '">' +
    '<div class="sd-crit-top">' +
      '<span class="sd-crit-label">' + escHtml(c.label || c.key || 'Criterion') + '</span>' +
      '<span class="sd-status-pill ' + st + '">' + lbl + '</span>' +
    '</div>' +
    '<div class="sd-crit-exp">Required: ' + escHtml(c.expected == null ? '—' : c.expected) + '</div>' +
    '<div class="sd-crit-act">Observed: ' + escHtml(actual) + '</div>' +
    (detail ? '<div class="sd-crit-exp">' + escHtml(detail) + '</div>' : '') +
  '</div>';
}

var SD_MATCH_LIMIT = 50;

function sdFmtPx(v) {
  if (typeof v !== 'number' || !isFinite(v)) return '—';
  return '₹' + v.toLocaleString('en-IN', { maximumFractionDigits: 2 });
}

function sdFmtCr(v) {
  if (typeof v !== 'number' || !isFinite(v)) return '—';
  if (v >= 100000) return '₹' + sdFmtNum(v / 100000) + ' L Cr';
  return '₹' + sdFmtNum(v) + ' Cr';
}

function sdFmtPct(v) {
  if (typeof v !== 'number' || !isFinite(v)) return '—';
  return sdFmtNum(v) + '%';
}

function sdFmtSignedPct(v) {
  if (typeof v !== 'number' || !isFinite(v)) return '—';
  return (v > 0 ? '+' : '') + sdFmtNum(v) + '%';
}

function sdChgCls(v) {
  if (typeof v !== 'number' || !isFinite(v) || v === 0) return '';
  return v > 0 ? 'up' : 'dn';
}

function sdMatchQuotedNum(m, key) {
  var v = m && m.metrics ? m.metrics[key] : null;
  return (typeof v === 'number' && isFinite(v)) ? v : null;
}

function sdSortMatches(list) {
  var sort = sdState.matchSort || 'mcap';
  var numOf = function(v) { return (typeof v === 'number' && isFinite(v)) ? v : null; };
  var bySym = function(a, b) { return String(a.symbol).localeCompare(String(b.symbol)); };
  return list.sort(function(a, b) {
    if (sort === 'symbol') return bySym(a, b);
    if (sort === 'name') return String(a.name || a.symbol).localeCompare(String(b.name || b.symbol));
    if (sort === 'change') {
      var ca = numOf(a.quote && a.quote.changePct);
      var cb = numOf(b.quote && b.quote.changePct);
      if (ca == null && cb == null) return bySym(a, b);
      if (ca == null) return 1;
      if (cb == null) return -1;
      return (cb - ca) || bySym(a, b);
    }
    if (sort === 'pe') {
      var pa = sdMatchQuotedNum(a, 'pe');
      var pb = sdMatchQuotedNum(b, 'pe');
      if (pa == null && pb == null) return bySym(a, b);
      if (pa == null) return 1;
      if (pb == null) return -1;
      return (pa - pb) || bySym(a, b);
    }
    if (sort === 'roce') {
      var ra = sdMatchQuotedNum(a, 'rocePct');
      var rb = sdMatchQuotedNum(b, 'rocePct');
      if (ra == null && rb == null) return bySym(a, b);
      if (ra == null) return 1;
      if (rb == null) return -1;
      return (rb - ra) || bySym(a, b);
    }
    var ma = numOf(a.marketCapCr != null ? a.marketCapCr : sdMatchQuotedNum(a, 'marketCapCr'));
    var mb = numOf(b.marketCapCr != null ? b.marketCapCr : sdMatchQuotedNum(b, 'marketCapCr'));
    if (ma == null && mb == null) return bySym(a, b);
    if (ma == null) return 1;
    if (mb == null) return -1;
    return (mb - ma) || bySym(a, b);
  });
}

function sdFilteredMatches(d) {
  var matches = Array.isArray(d && d.matches) ? d.matches.slice() : [];
  var q = String(sdState.matchQuery || '').trim().toLowerCase();
  if (q) {
    matches = matches.filter(function(m) {
      var hay = [m.symbol, m.name, m.sector, m.industry, m.cap, (m.quote && m.quote.asOf)].join(' ').toLowerCase();
      return hay.indexOf(q) !== -1;
    });
  }
  return sdSortMatches(matches);
}

function sdMatchCountText(d) {
  var total = Array.isArray(d && d.matches) ? d.matches.length : 0;
  var shown = sdFilteredMatches(d).length;
  if (shown === total) return total + (total === 1 ? ' match' : ' matches');
  return shown + ' of ' + total + ' matches';
}

function sdMatchesToolbarHtml(d) {
  var current = sdState.matchSort || 'mcap';
  var sorts = [
    ['mcap', 'Sort: Market cap (high → low)'],
    ['symbol', 'Sort: Symbol (A → Z)'],
    ['name', 'Sort: Name (A → Z)'],
    ['change', 'Sort: Day change (high → low)'],
    ['pe', 'Sort: P/E (low → high)'],
    ['roce', 'Sort: ROCE (high → low)']
  ];
  var opts = sorts.map(function(s) {
    return '<option value="' + s[0] + '"' + (current === s[0] ? ' selected' : '') + '>' + escHtml(s[1]) + '</option>';
  }).join('');
  return '<div class="sd-matches-bar">' +
    '<input id="sd-match-q" class="sd-search sd-match-q" type="search" placeholder="Filter by symbol, name, sector…" value="' + escHtml(sdState.matchQuery || '') + '" autocomplete="off">' +
    '<select id="sd-match-sort" class="sd-search sd-match-sort" title="Sort matches">' + opts + '</select>' +
    '<span class="sd-match-count" id="sd-match-count">' + escHtml(sdMatchCountText(d)) + '</span>' +
  '</div>';
}

function sdSnapItemHtml(label, value, cls) {
  if (value == null || value === '' || value === '—') return '';
  return '<div class="sd-snap-item' + (cls ? ' ' + cls : '') + '">' +
    '<div class="sd-snap-l">' + escHtml(label) + '</div>' +
    '<div class="sd-snap-v">' + escHtml(value) + '</div>' +
  '</div>';
}

function sdSnapHtml(m, sc) {
  var mt = m.metrics || {};
  var q = m.quote || {};
  var isSwing = sc.category === 'swing';
  var num = function(v) { return (typeof v === 'number' && isFinite(v)) ? v : null; };
  var items = [];
  var add = function(label, text, cls) {
    if (text == null || text === '' || text === '—') return;
    items.push(sdSnapItemHtml(label, text, cls));
  };

  if (num(q.price) != null) add('Price', sdFmtPx(q.price), 'strong');
  if (num(q.changePct) != null) add('Day change', sdFmtSignedPct(q.changePct), sdChgCls(q.changePct));
  if (num(q.prevClose) != null) add('Prev close', sdFmtPx(q.prevClose));
  if (q.asOf) add('Price date', q.asOf + (q.source === 'screener' ? ' · Screener snapshot' : ' · stored daily bar'));

  if (isSwing) {
    add('50-DMA', sdFmtPx(mt.sma50));
    add('150-DMA', sdFmtPx(mt.sma150));
    add('200-DMA', sdFmtPx(mt.sma200));
    add('200-DMA 1M ago', sdFmtPx(mt.sma200Prev1M));
    add('52W high', sdFmtPx(mt.high52));
    add('52W low', sdFmtPx(mt.low52));
    add('6M return', sdFmtSignedPct(mt.return6MPct), sdChgCls(mt.return6MPct));
    add('Nifty 500 6M', sdFmtSignedPct(mt.benchmarkReturn6MPct), sdChgCls(mt.benchmarkReturn6MPct));
    add('RS vs Nifty 500', sdFmtSignedPct(mt.relativeStrength6MPct), sdChgCls(mt.relativeStrength6MPct));
    add('Volume / 20D avg', num(mt.volumeRatio20) != null ? sdFmtNum(mt.volumeRatio20) + '×' : null);
    add('ATR(14)', sdFmtNum(mt.atr14));
    add('ATR change (20D)', sdFmtSignedPct(mt.atr14ChangePct), sdChgCls(mt.atr14ChangePct));
    add('RSI(2)', sdFmtNum(mt.rsi2));
    add('Bars stored', sdFmtNum(mt.barsCount));
  } else {
    add('Market cap', sdFmtCr(mt.marketCapCr));
    add('P/E', sdFmtNum(mt.pe));
    add('Industry P/E', sdFmtNum(mt.industryPe));
    add('PEG', sdFmtNum(mt.pegRatio));
    add('P/B', sdFmtNum(mt.priceToBook));
    add('Book value', num(mt.bookValue) != null ? sdFmtPx(mt.bookValue) : null);
    add('ROCE', sdFmtPct(mt.rocePct));
    add('ROE', sdFmtPct(mt.roePct));
    add('Debt / equity', num(mt.debtToEquity) != null ? sdFmtNum(mt.debtToEquity) + '×' : null);
    add('OPM', sdFmtPct(mt.opmPct));
    add('5Y avg OPM', sdFmtPct(mt.avgOpm5YPct));
    add('Dividend yield', sdFmtPct(mt.dividendYieldPct));
    add('Earnings yield', sdFmtPct(mt.earningsYieldPct));
    add('Sales growth 3Y', num(mt.salesGrowth3Pct) != null ? sdFmtSignedPct(mt.salesGrowth3Pct) : null);
    add('Sales growth 5Y', num(mt.salesGrowth5Pct) != null ? sdFmtSignedPct(mt.salesGrowth5Pct) : null);
    add('Sales growth 10Y', num(mt.salesGrowth10Pct) != null ? sdFmtSignedPct(mt.salesGrowth10Pct) : null);
    add('Profit growth 3Y', num(mt.profitGrowth3Pct) != null ? sdFmtSignedPct(mt.profitGrowth3Pct) : null);
    add('Profit growth 5Y', num(mt.profitGrowth5Pct) != null ? sdFmtSignedPct(mt.profitGrowth5Pct) : null);
    add('Profit growth 10Y', num(mt.profitGrowth10Pct) != null ? sdFmtSignedPct(mt.profitGrowth10Pct) : null);
    add('Promoter holding', sdFmtPct(mt.promoterHoldingPct));
    add('FII holding', sdFmtPct(mt.fiiHoldingPct));
    add('DII holding', sdFmtPct(mt.diiHoldingPct));
    add('52W high', sdFmtPx(mt.high52));
    add('52W low', sdFmtPx(mt.low52));
  }

  if (!items.length) return '';
  return '<div class="sd-snap">' +
    '<div class="sd-snap-h">Stock snapshot <small>' + escHtml((m.name || m.symbol) + ' · ' + m.symbol) + '</small></div>' +
    '<div class="sd-snap-grid">' + items.join('') + '</div>' +
  '</div>';
}

var FW_GROUP_ORDER = ['trend', 'pattern', 'event', 'derivatives', 'fundamental', 'academic'];
var FW_GROUP_LABELS = {
  trend: 'Trend & momentum',
  pattern: 'Chart patterns',
  event: 'Event-driven',
  derivatives: 'India derivatives',
  fundamental: 'Fundamentals',
  academic: 'Academic factors'
};
var FW_CORE_ORDER = ['tsmom', 'high52proximity', 'high20', 'rs6m', 'stage2', 'vcp', 'pocketPivot', 'episodicPivot', 'momentumBurst4', 'gapHold', 'darvasBox'];
var FW_CORE_SHORT = {
  tsmom: '200DMA', high52proximity: '52W high', high20: '20D high', rs6m: 'RS 6M',
  stage2: 'Stage 2', vcp: 'VCP', pocketPivot: 'Pocket', episodicPivot: 'Episodic',
  momentumBurst4: '4% Burst', gapHold: 'Gap hold', darvasBox: 'Darvas'
};

function fwStatus(c) {
  return c && (c.status === 'pass' || c.status === 'fail') ? c.status : 'na';
}

function fwStatusLabel(st) {
  return st === 'pass' ? 'PASS' : st === 'fail' ? 'FAIL' : 'N/A';
}

function fwGlyph(st) {
  return st === 'pass' ? '&#10003;' : st === 'fail' ? '&#10007;' : '&#8212;';
}

function fwTickHtml(status) {
  var st = fwStatus({ status: status });
  return '<span class="fw-tick ' + st + '" title="' + fwStatusLabel(st) + '">' + fwGlyph(st) + ' ' + fwStatusLabel(st) + '</span>';
}

function fwMerge(catalog, results) {
  var byId = {};
  (results || []).forEach(function(r) { if (r && r.id) byId[r.id] = r; });
  return (catalog || []).map(function(def) {
    var r = byId[def.id] || {};
    return {
      id: def.id,
      group: def.group || 'market',
      label: def.label || def.id,
      expected: def.expected || '',
      note: def.note || '',
      actual: r.actual == null || r.actual === '' ? '—' : String(r.actual),
      status: fwStatus(r)
    };
  });
}

function fwCheckHtml(c) {
  return '<div class="fw-check ' + c.status + '">' +
    '<div class="fw-check-top"><span class="fw-check-l">' + escHtml(c.label) + '</span>' + fwTickHtml(c.status) + '</div>' +
    '<div class="fw-check-exp">Expected: ' + escHtml(c.expected || '—') + '</div>' +
    '<div class="fw-check-act">Observed: ' + escHtml(c.actual) + '</div>' +
    (c.note ? '<div class="fw-check-note">' + escHtml(c.note) + '</div>' : '') +
  '</div>';
}

function fwRegimeHtml(fw) {
  if (!fw) return '';
  var checks = fwMerge(fw.regimeCatalog, fw.regime);
  var pass = 0, fail = 0, na = 0;
  checks.forEach(function(c) {
    if (c.status === 'pass') pass++;
    else if (c.status === 'fail') fail++;
    else na++;
  });
  var b = fw.breadth || {};
  var stats = [];
  var addStat = function(label, val) {
    if (val == null || val === '') return;
    stats.push('<span class="fw-bstat">' + escHtml(label) + '<b>' + escHtml(val) + '</b></span>');
  };
  addStat('Universe', b.symbols != null ? sdFmtNum(b.symbols) + ' symbols' : null);
  addStat('Up ≥4% today', b.up4Pct != null ? sdFmtNum(b.up4Pct) + '% (' + sdFmtNum(b.up4) + ')' : null);
  addStat('Above 20-DMA', b.above20Pct != null ? sdFmtNum(b.above20Pct) + '%' + (b.eligible20 ? ' (' + sdFmtNum(b.above20) + '/' + sdFmtNum(b.eligible20) + ')' : '') : null);
  addStat('Above 50-DMA', b.above50Pct != null ? sdFmtNum(b.above50Pct) + '%' + (b.eligible50 ? ' (' + sdFmtNum(b.above50) + '/' + sdFmtNum(b.eligible50) + ')' : '') : null);
  addStat('New 52W highs / lows', b.eligible52 ? sdFmtNum(b.newHighs52) + ' / ' + sdFmtNum(b.newLows52) : null);
  addStat('Breadth as of', b.asOf || null);
  return '<div class="fw-panel">' +
    (stats.length ? '<div class="fw-breadth">' + stats.join('') + '</div>' : '') +
    '<div class="fw-regime-grid">' + checks.map(fwCheckHtml).join('') + '</div>' +
    (fw.note ? '<div class="fw-note">' + escHtml(fw.note) + '</div>' : '') +
  '</div>';
}

function fwMatchChecks(m, fw) {
  if (!m || !m.framework || !Array.isArray(m.framework.checks)) return [];
  return fwMerge(fw && fw.stockCatalog, m.framework.checks);
}

function fwStripHtml(m, fw) {
  var checks = fwMatchChecks(m, fw);
  if (!checks.length) return '';
  var byId = {};
  checks.forEach(function(c) { byId[c.id] = c; });
  var parts = [];
  FW_CORE_ORDER.forEach(function(id) {
    var c = byId[id];
    if (!c) return;
    var shortLabel = FW_CORE_SHORT[id] || c.label;
    var title = shortLabel + ' — ' + fwStatusLabel(c.status) + ': ' + c.actual;
    parts.push('<span class="fw-chip ' + c.status + '" title="' + escHtml(title) + '">' +
      fwGlyph(c.status) + ' ' + escHtml(shortLabel) + '</span>');
  });
  if (!parts.length) return '';
  var s = m.framework.summary || {};
  parts.push('<span class="fw-chip fw-chip-sum" title="Full theory checklist: pass / fail / unavailable">' +
    (s.pass || 0) + ' pass, ' + (s.fail || 0) + ' fail, ' + (s.na || 0) + ' n/a</span>');
  return '<div class="fw-strip">' + parts.join('') + '</div>';
}

function fwDetailHtml(m, fw) {
  var checks = fwMatchChecks(m, fw);
  if (!checks.length) return '';
  var groups = {};
  checks.forEach(function(c) { (groups[c.group] = groups[c.group] || []).push(c); });
  var order = FW_GROUP_ORDER.filter(function(g) { return groups[g] && groups[g].length; });
  Object.keys(groups).forEach(function(g) { if (order.indexOf(g) === -1) order.push(g); });
  var s = m.framework.summary || {};
  var body = order.map(function(g) {
    return '<div class="fw-group-h">' + escHtml(FW_GROUP_LABELS[g] || g) + '</div>' +
      '<div class="fw-detail-grid">' + groups[g].map(fwCheckHtml).join('') + '</div>';
  }).join('');
  return '<div class="fw-detail">' +
    '<div class="fw-group-h fw-detail-title">Theory framework checklist (not scanner rules)' +
      '<span class="fw-sum">' + (s.pass || 0) + ' pass · ' + (s.fail || 0) + ' fail · ' + (s.na || 0) + ' unavailable</span>' +
    '</div>' + body +
  '</div>';
}

function sdMatchHtml(m, sc, fw) {
  var isSwing = sc.category === 'swing';
  var q = m.quote || {};
  var mt = m.metrics || {};
  var metaBits = [];
  if (sc.id === 'volume-surge-delivery') {
    metaBits.push('technical pass only — delivery confirmation pending manual check');
  }
  if (m.sector) metaBits.push(m.sector);
  if (m.cap) metaBits.push(m.cap + ' cap');
  if (m.industry && m.industry !== m.sector) metaBits.push(m.industry);
  if (m.passCount != null && m.totalCount != null) metaBits.push(m.passCount + '/' + m.totalCount + ' passed');
  if (m.fundamentalFetchedAt) {
    metaBits.push('Snapshot ' + sdFmtTime(m.fundamentalFetchedAt) + (m.fundamentalStale ? ' (stale)' : ''));
  } else if (m.priceAsOf) {
    metaBits.push('Price as of ' + m.priceAsOf);
  }

  var quoteBits = [];
  if (typeof q.price === 'number' && isFinite(q.price)) {
    quoteBits.push('<span class="sd-q-price">' + escHtml(sdFmtPx(q.price)) + '</span>');
  }
  if (typeof q.changePct === 'number' && isFinite(q.changePct)) {
    quoteBits.push('<span class="sd-q-chg ' + sdChgCls(q.changePct) + '">' + escHtml(sdFmtSignedPct(q.changePct)) + '</span>');
  }
  var extraBits = [];
  if (isSwing) {
    if (sc.id === 'cup-handle') {
      if (typeof mt.cupDepthPct === 'number') extraBits.push('Cup ' + sdFmtNum(mt.cupDepthPct) + '%');
      if (typeof mt.cupRecoveryPct === 'number') extraBits.push('Recovery ' + sdFmtNum(mt.cupRecoveryPct) + '%');
      if (typeof mt.handleDepthPct === 'number') extraBits.push('Handle ' + sdFmtNum(mt.handleDepthPct) + '%');
    }
    if (typeof mt.sma50 === 'number') extraBits.push('50-DMA ' + sdFmtNum(mt.sma50));
    if (typeof mt.sma200 === 'number') extraBits.push('200-DMA ' + sdFmtNum(mt.sma200));
    if (typeof mt.relativeStrength6MPct === 'number') extraBits.push('RS 6M ' + sdFmtSignedPct(mt.relativeStrength6MPct));
    if (typeof mt.rsi2 === 'number') extraBits.push('RSI(2) ' + sdFmtNum(mt.rsi2));
  } else {
    var mcap = typeof m.marketCapCr === 'number' ? m.marketCapCr : mt.marketCapCr;
    if (typeof mcap === 'number') extraBits.push('MCap ' + sdFmtCr(mcap));
    if (typeof mt.pe === 'number') extraBits.push('P/E ' + sdFmtNum(mt.pe));
    if (typeof mt.rocePct === 'number') extraBits.push('ROCE ' + sdFmtPct(mt.rocePct));
  }
  if (q.asOf) extraBits.push('as of ' + q.asOf + (q.source === 'screener' ? ' (Screener snapshot)' : ''));

  var passLabel = m.passCount != null && m.totalCount != null
    ? m.passCount + '/' + m.totalCount + ' PASS'
    : 'PASS';
  var crits = (m.criteria || []).map(sdCriterionHtml).join('');

  return '<details class="sd-match">' +
    '<summary>' +
      '<div class="sd-match-head">' +
        '<div class="sd-match-title">' +
          '<span class="sd-match-sym">' + escHtml(m.symbol) + '</span>' +
          '<span class="sd-match-name">' + escHtml(m.name || m.symbol) + '</span>' +
          '<span class="sd-match-tags">' + escHtml(metaBits.join(' · ')) + '</span>' +
        '</div>' +
        '<div class="sd-match-quote">' + quoteBits.join('') +
          (extraBits.length ? '<span class="sd-q-meta">' + escHtml(extraBits.join(' · ')) + '</span>' : '') +
        '</div>' +
        (isSwing ? fwStripHtml(m, fw) : '') +
      '</div>' +
      '<span class="sd-match-actions">' +
        '<button type="button" class="sd-btn sd-ob-btn' + (obIsObserved(m.symbol) ? ' on' : '') + '"' +
          ' data-ob-add="' + escHtml(m.symbol) + '"' +
          ' data-ob-name="' + escHtml(m.name || m.symbol) + '"' +
          ' data-ob-sector="' + escHtml(m.sector || '') + '"' +
          ' data-ob-source="' + escHtml(sc.id || 'scanner') + '"' +
          ' data-ob-source-label="' + escHtml(sc.name || sc.id || 'Scanner') + '"' +
          ' title="Add ' + escHtml(m.symbol) + ' to observations — captures current price">' +
          '<i class="ti ti-eye"></i><span class="sd-ob-lb">' + (obIsObserved(m.symbol) ? 'Observing' : 'Observe') + '</span>' +
        '</button>' +
        '<span class="sd-pill pass">' + escHtml(passLabel) + '</span>' +
      '</span>' +
    '</summary>' +
    sdSnapHtml(m, sc) +
    (isSwing ? fwDetailHtml(m, fw) : '') +
    '<div class="sd-match-body">' + crits + '</div>' +
  '</details>';
}

function sdMatchBindList(root) {
  if (!root) return;
  root.querySelectorAll('[data-sd-show-all]').forEach(function(el) {
    el.addEventListener('click', function() {
      sdState.matchExpanded = el.getAttribute('data-sd-show-all') === '1';
      sdRenderMatchesList();
    });
  });
  root.querySelectorAll('[data-ob-add]').forEach(function(btn) {
    btn.addEventListener('click', function(ev) {
      ev.preventDefault();
      ev.stopPropagation();
      obAddFromBtn(btn);
    });
  });
}

function sdMatchesListHtml(d) {
  var all = Array.isArray(d && d.matches) ? d.matches : [];
  if (!all.length) {
    var ins = d && d.universe && d.universe.insufficient ? d.universe.insufficient : 0;
    return '<div class="sd-empty" style="margin:8px 9px;padding:14px 10px">No stocks matched all criteria in this evaluation. ' +
      (ins > 0
        ? 'Some symbols could not be fully evaluated — see data gaps below.'
        : 'That is a valid outcome of a mechanical screen, not a data error.') +
      '</div>';
  }
  var list = sdFilteredMatches(d);
  if (!list.length) {
    return '<div class="sd-empty" style="margin:8px 9px;padding:14px 10px">No matches for &quot;' + escHtml(sdState.matchQuery) + '&quot;.</div>';
  }
  var total = list.length;
  var limit = sdState.matchExpanded ? total : Math.min(total, SD_MATCH_LIMIT);
  var sc = d.scanner || {};
  var fw = d.framework || null;
  var html = list.slice(0, limit).map(function(m) { return sdMatchHtml(m, sc, fw); }).join('');
  if (total > SD_MATCH_LIMIT) {
    html += '<div class="sd-match-more">' +
      (sdState.matchExpanded
        ? 'Showing all ' + total + ' matches. <button class="sd-btn" data-sd-show-all="0">Show top ' + SD_MATCH_LIMIT + ' only</button>'
        : 'Showing top ' + SD_MATCH_LIMIT + ' of ' + total + ' matches. <button class="sd-btn" data-sd-show-all="1">Show all ' + total + '</button>') +
      '</div>';
  }
  return html;
}

function sdRenderMatchesList() {
  var d = sdState.detail;
  if (!d) return;
  var count = document.getElementById('sd-match-count');
  if (count) count.textContent = sdMatchCountText(d);
  var listEl = document.getElementById('sd-matches-list');
  if (!listEl) return;
  listEl.innerHTML = sdMatchesListHtml(d);
  sdMatchBindList(listEl);
}

function sdMatchesHtml(d) {
  return sdMatchesToolbarHtml(d) +
    '<div id="sd-matches-list" class="sd-match-list">' + sdMatchesListHtml(d) + '</div>';
}

function sdCoverageHtml(d) {
  var c = d.coverage || {};
  var sc = d.scanner || {};
  var rows = [];
  if (sc.category === 'fundamental') {
    var evald = d.universe ? d.universe.evaluated : 0;
    rows.push(['Source', c.source]);
    rows.push(['Cached / evaluated', (c.cachedSymbols || 0) + ' / ' + evald]);
    rows.push(['Fresh / stale / missing', (c.freshSymbols || 0) + ' / ' + (c.staleSymbols || 0) + ' / ' + (c.missingSymbols || 0)]);
    rows.push(['Latest snapshot', sdFmtTime(c.latestFetchedAt)]);
    rows.push(['Cache TTL', c.ttlHours != null ? c.ttlHours + ' h' : '—']);
    rows.push(['Database', c.databaseConfigured ? 'configured' : 'not configured']);
  } else {
    rows.push(['Source', c.source]);
    rows.push(['Symbols with bars / SMA200', (c.symbolsWithBars || 0) + ' / ' + (c.symbolsWithSma200 || 0)]);
    rows.push(['Missing bars', c.missingBars != null ? sdFmtNum(c.missingBars) : '—']);
    rows.push(['Latest price bar', c.latestBarDate || '—']);
    rows.push(['Benchmark (6M)', c.benchmarkAvailable
      ? (c.benchmarkReturn6MPct != null ? sdFmtNum(c.benchmarkReturn6MPct) + '%' : 'available')
      : 'unavailable']);
    if (c.groupedHistory) rows.push(['Window', c.groupedHistory]);
  }
  var inner = rows.map(function(r) {
    return '<div><b>' + escHtml(r[0]) + ':</b> ' + escHtml(r[1] == null || r[1] === '' ? '—' : r[1]) + '</div>';
  }).join('');
  return '<div class="sd-coverage">' + inner + '</div>';
}

function sdDataGapsHtml(d) {
  var gaps = Array.isArray(d.dataGaps) ? d.dataGaps : [];
  if (!gaps.length) {
    return '<div class="sd-section-b">No missing-input gaps were recorded. Every evaluated symbol had the inputs needed to apply the rules.</div>';
  }
  var rows = gaps.map(function(g) {
    return '<tr>' +
      '<td>' + escHtml(g.criterion) + '</td>' +
      '<td class="num">' + escHtml(sdFmtNum(g.missingSymbols)) + '</td>' +
      '<td class="num">' + (g.shareOfEvaluatedPct != null ? escHtml(sdFmtNum(g.shareOfEvaluatedPct)) + '%' : '—') + '</td>' +
    '</tr>';
  }).join('');
  return '<div class="sd-gap-wrap"><table class="sd-gap-tbl">' +
    '<thead><tr><th>Criterion missing an input</th><th style="text-align:right">Symbols</th><th style="text-align:right">Share evaluated</th></tr></thead>' +
    '<tbody>' + rows + '</tbody></table></div>';
}

function sdInsufficientHtml(d) {
  var ins = d.insufficientSamples || {};
  var items = Array.isArray(ins.items) ? ins.items : [];
  if (!items.length) return '';
  var rows = items.map(function(it) {
    var missing = Array.isArray(it.missingInputs) ? it.missingInputs : [];
    return '<tr>' +
      '<td><span class="sym">' + escHtml(it.symbol) + '</span></td>' +
      '<td>' + escHtml(it.name || it.symbol) + '</td>' +
      '<td>' + escHtml(it.sector || '—') + '</td>' +
      '<td>' + escHtml(missing.join(', ') || '—') +
        (it.missingCount != null ? ' (' + escHtml(sdFmtNum(it.missingCount)) + ')' : '') + '</td>' +
    '</tr>';
  }).join('');
  return '<div class="sd-section-b" style="padding-bottom:4px">No criterion failed; at least one required input was unavailable. Sample shows ' +
      escHtml(sdFmtNum(items.length)) + ' of ' + escHtml(sdFmtNum(ins.total)) + ' symbols' +
      (ins.truncated ? ' (capped at 50)' : '') + '.</div>' +
    '<div class="sd-gap-wrap"><table class="sd-gap-tbl">' +
      '<thead><tr><th>Symbol</th><th>Stock</th><th>Sector</th><th>Missing inputs (count)</th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table></div>';
}

function sdExcludedHtml(d) {
  var ex = d.excluded || {};
  var sectors = Array.isArray(ex.sectors) ? ex.sectors : [];
  var symbols = Array.isArray(ex.symbols) ? ex.symbols : [];
  var html = '<div class="sd-section-b">' +
    '<p><b>Sector rule:</b> ' + escHtml(sectors.join(', ') || '—') + '</p>' +
    '<p>Excluded names are outside the scope of this screen and are not counted as failures.</p>' +
  '</div>';
  if (symbols.length) {
    html += '<div class="sd-note"><details><summary style="cursor:pointer;color:var(--acc2)">Show ' +
      escHtml(sdFmtNum(symbols.length)) + ' excluded symbols</summary>' +
      '<div style="margin-top:5px;line-height:1.6">' + escHtml(symbols.join(', ')) + '</div>' +
    '</details></div>';
  }
  return html;
}

function sdRenderDetail() {
  var el = document.getElementById('sd-detail');
  if (!el) return;
  if (!sdState.selected) {
    el.style.display = 'none';
    return;
  }
  sdShowDirectoryArea();
  var def = sdFindDef(sdState.selected) || {};
  var back = '<button class="sd-btn" data-sd-back><i class="ti ti-arrow-left"></i> Back to directory</button>';

  if (sdState.detailLoading) {
    el.innerHTML = '<div class="sd-detail-head">' +
      '<div class="sd-detail-main">' +
        '<div class="sd-detail-title"><span class="sd-code">' + escHtml(def.code || '') + '</span> ' +
          escHtml(def.name || sdState.selected) + '</div>' +
        '<div class="sd-detail-sub">Evaluating rules…</div>' +
      '</div>' +
      '<div class="sd-detail-actions">' + back + '</div>' +
    '</div>' +
    '<div class="sd-loading"><i class="ti ti-refresh sd-spin"></i>Loading scanner results…</div>';
    sdBindActions(el);
    return;
  }

  if (sdState.detailErr || !sdState.detail) {
    el.innerHTML = '<div class="sd-detail-head">' +
      '<div class="sd-detail-main">' +
        '<div class="sd-detail-title"><span class="sd-code">' + escHtml(def.code || '') + '</span> ' +
          escHtml(def.name || sdState.selected) + '</div>' +
        '<div class="sd-detail-sub">Could not load this scanner</div>' +
      '</div>' +
      '<div class="sd-detail-actions">' + back + '</div>' +
    '</div>' +
    '<div class="sd-banner err">' + escHtml(sdState.detailErr || 'No result returned') +
      '<br><button class="sd-btn" data-sd-refresh style="margin-top:6px"><i class="ti ti-refresh"></i> Retry</button></div>';
    sdBindActions(el);
    return;
  }

  var d = sdState.detail;
  var sc = d.scanner || def;
  var u = d.universe || {};
  var isSwing = sc.category === 'swing';
  var evaluated = u.evaluated || 0;
  var matched = u.matched || 0;
  var insufficient = u.insufficient || 0;
  var notMatched = u.notMatched || 0;
  var excluded = u.excluded || 0;
  var catCls = isSwing ? 'swing' : 'fund';
  var parts = [];

  parts.push('<div class="sd-detail-head">' +
    '<div class="sd-detail-main">' +
      '<div class="sd-detail-title"><span class="sd-code">' + escHtml(sc.code || '') + '</span> ' +
        escHtml(sc.name || '') +
        ' <span class="sd-pill ' + catCls + '">' + (isSwing ? 'Swing / technical' : 'Long-term / fundamental') + '</span>' +
      '</div>' +
      '<div class="sd-detail-sub">' + escHtml(sc.source || '') +
        ' · Horizon: ' + escHtml(sc.horizon || '—') +
        ' · Generated ' + escHtml(sdFmtTime(d.generatedAt)) + '</div>' +
    '</div>' +
    '<div class="sd-detail-actions">' + back +
      (isSwing
        ? '<button class="sd-btn" data-sd-refresh title="Bypass cached technical facts and refetch the benchmark"><i class="ti ti-refresh"></i> Refresh prices</button>'
        : '<span class="sd-chip">Cached fundamentals</span>') +
    '</div>' +
  '</div>');

  if (sc.id === 'volume-surge-delivery') {
    parts.push('<div class="sd-banner">Delivery percentage is not available from cached OHLCV. This screen evaluates technical criteria only; every match still requires manual delivery confirmation before the setup is complete.</div>');
  }

  var insPct = evaluated ? Math.round((insufficient / evaluated) * 1000) / 10 : null;
  parts.push('<div class="sd-stats">' +
    sdStatHtml('hit', matched, 'Matched') +
    sdStatHtml('miss', notMatched, 'Not matched') +
    sdStatHtml('gap', insufficient, 'Insufficient data' + (insPct != null ? ' (' + insPct + '%)' : '')) +
    sdStatHtml('ex', excluded, 'Excluded sectors') +
    sdStatHtml('', evaluated, 'Evaluated / ' + (u.total != null ? u.total : evaluated) + ' universe') +
  '</div>');

  parts.push(sdSection('Universe coverage', 'Inputs available at evaluation time', sdCoverageHtml(d)));

  if (isSwing && d.framework) {
    var fwChecks = fwMerge(d.framework.regimeCatalog, d.framework.regime);
    var fwPass = fwChecks.filter(function(c) { return c.status === 'pass'; }).length;
    var fwBreadth = d.framework.breadth || {};
    parts.push(sdSection('Market-timing & breadth checklist',
      fwPass + ' of ' + fwChecks.length + ' regime rules passed' + (fwBreadth.asOf ? ' · breadth as of ' + fwBreadth.asOf : ''),
      fwRegimeHtml(d.framework)));
  }

  parts.push(sdSection('Matches', matched + ' of ' + evaluated + ' evaluated', sdMatchesHtml(d)));

  var gaps = Array.isArray(d.dataGaps) ? d.dataGaps : [];
  parts.push(sdSection('Data gaps',
    gaps.length ? gaps.length + (gaps.length === 1 ? ' criterion' : ' criteria') + ' missing inputs' : 'none',
    sdDataGapsHtml(d)));

  var ins = d.insufficientSamples || {};
  if ((ins.total || 0) > 0) {
    parts.push(sdSection('Insufficient-data samples',
      ins.shown != null ? ins.shown + ' shown of ' + ins.total : ins.total + ' symbols',
      sdInsufficientHtml(d)));
  }

  if (excluded > 0) {
    parts.push(sdSection('Excluded symbols', sdFmtNum(excluded) + ' not evaluated', sdExcludedHtml(d)));
  }

  var rules = Array.isArray(sc.rules) ? sc.rules : [];
  var ruleBody = '<div class="sd-section-b">' +
    (sc.summary ? '<p>' + escHtml(sc.summary) + '</p>' : '') +
    (rules.length
      ? '<ul class="sd-rules">' + rules.map(function(r) { return '<li>' + escHtml(r) + '</li>'; }).join('') + '</ul>'
      : '<p>No rule description supplied.</p>') +
    (Array.isArray(sc.excludedSectors) && sc.excludedSectors.length
      ? '<p><b>Sector exclusions:</b> ' + escHtml(sc.excludedSectors.join(', ')) + '</p>'
      : '') +
  '</div>';
  parts.push(sdSection('Rules', rules.length + (rules.length === 1 ? ' rule' : ' rules'), ruleBody));

  parts.push(sdSection('Evidence & limitations', null,
    '<div class="sd-section-b">' +
      '<p><b>Source:</b> ' + escHtml(sc.source || '—') + '</p>' +
      '<p><b>Evidence:</b> ' + escHtml(sc.evidence || '—') + '</p>' +
      '<p><b>Caveat:</b> ' + escHtml(sc.caveat || '—') + '</p>' +
    '</div>'));

  var checks = Array.isArray(sc.manualChecks) ? sc.manualChecks : [];
  if (checks.length) {
    parts.push(sdSection('Manual checks', checks.length + ' to verify',
      '<div class="sd-section-b"><ul class="sd-rules">' +
        checks.map(function(c) { return '<li>' + escHtml(c) + '</li>'; }).join('') +
      '</ul></div>'));
  }

  if (sc.dataNotes) {
    parts.push(sdSection('Data notes', null,
      '<div class="sd-section-b">' + escHtml(sc.dataNotes) + '</div>'));
  }

  var disc = d.disclaimer || (sdState.meta && sdState.meta.disclaimer) || SD_DEFAULT_DISCLAIMER;
  parts.push('<div class="sd-note">Generated ' + escHtml(sdFmtTime(d.generatedAt)) +
    (d.durationMs != null ? ' · computed in ' + escHtml(sdFmtNum(d.durationMs)) + ' ms' : '') +
    '. ' + escHtml(disc) + '</div>');

  el.innerHTML = parts.join('');
  sdBindActions(el);
}

// ─── STOCK OBSERVATIONS ──────────────────────────────────────────────────────
var obState = {
  started: false,
  loading: false,
  loadedAt: 0,
  items: [],
  summary: null,
  bySource: [],
  generatedAt: null,
  err: null,
  observed: {},
  addBusy: false,
  bound: false,
  suggestTimer: null,
  suggestSeq: 0
};

function obIsObserved(sym) {
  return !!(obState.observed && sym && obState.observed[sym]);
}

async function obFetch(path, opts) {
  opts = opts || {};
  var init = { method: opts.method || 'GET', signal: AbortSignal.timeout(opts.timeoutMs || 30000) };
  if (opts.body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(opts.body);
  }
  var resp = await fetch(BACKEND + path, init);
  var json = null;
  try { json = await resp.json(); } catch (e) { json = null; }
  if (!resp.ok || !json || json.ok !== true) {
    var msg = (json && json.error) || ('HTTP ' + resp.status);
    throw new Error(msg);
  }
  return json.data;
}

function obBindListOnce() {
  if (obState.bound) return;
  var list = document.getElementById('ob-list');
  if (!list) return;
  obState.bound = true;
  list.addEventListener('click', function(ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest('[data-ob-remove]') : null;
    if (!btn || !list.contains(btn)) return;
    ev.preventDefault();
    obRemove(btn.getAttribute('data-ob-remove'));
  });
}

function initObservations() {
  obBindListOnce();
  if (!obState.started) {
    obState.started = true;
    obLoad(false);
    return;
  }
  if (!obState.loading && Date.now() - obState.loadedAt > 120000) {
    obLoad(false);
    return;
  }
  obRender();
}

function obPreload() {
  if (obState.started || obState.loading || obState.loadedAt) return;
  obLoad(false);
}

async function obLoad(refresh) {
  if (obState.loading) return;
  obState.loading = true;
  var doRefresh = refresh === true;
  obSyncControls();
  if (!obState.items.length) obRender();
  try {
    var data = await obFetch('/observations' + (doRefresh ? '?refresh=1' : ''), { timeoutMs: doRefresh ? 90000 : 30000 });
    var items = (data && Array.isArray(data.items)) ? data.items : [];
    obState.items = items;
    obState.summary = (data && data.summary) || null;
    obState.bySource = (data && Array.isArray(data.bySource)) ? data.bySource : [];
    obState.generatedAt = (data && data.generatedAt) || null;
    obState.loadedAt = Date.now();
    obState.err = null;
    obState.observed = {};
    items.forEach(function(it) {
      if (it && it.symbol) obState.observed[it.symbol] = it;
    });
  } catch (e) {
    obState.err = (e && e.message) ? e.message : String(e);
  } finally {
    obState.loading = false;
    obSyncControls();
    obRender();
    obSyncMatchButtons();
  }
}

function obRefresh() {
  if (obState.loading) return;
  obLoad(true);
}

function obSyncControls() {
  var rbtn = document.getElementById('ob-refresh-btn');
  if (rbtn) {
    rbtn.disabled = obState.loading;
    rbtn.innerHTML = obState.loading
      ? '<i class="ti ti-refresh sd-spin"></i> Loading…'
      : '<i class="ti ti-refresh"></i> Refresh prices';
  }
  var abtn = document.getElementById('ob-add-btn');
  if (abtn) abtn.disabled = obState.addBusy;
  var chip = document.getElementById('ob-cache-chip');
  if (chip) {
    chip.textContent = obState.generatedAt
      ? 'Updated ' + sdFmtTime(obState.generatedAt)
      : (obState.loading ? 'Loading…' : 'Updated —');
    chip.title = obState.generatedAt || '';
  }
}

function obSetAddMsg(text, cls) {
  var el = document.getElementById('ob-addmsg');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'ob-addmsg' + (cls ? ' ' + cls : '');
}

function obToast(msg, cls) {
  var el = document.getElementById('ob-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'ob-toast';
    el.className = 'ob-toast';
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.className = 'ob-toast show ' + (cls || '');
  clearTimeout(obToast._t);
  obToast._t = setTimeout(function() {
    el.className = 'ob-toast ' + (cls || '');
  }, 3800);
}

function obFmtAbs(v) {
  if (typeof v !== 'number' || !isFinite(v)) return '—';
  if (v === 0) return sdFmtPx(0);
  return (v < 0 ? '-' : '+') + sdFmtPx(Math.abs(v));
}

function obStatTile(label, value, cls, sub) {
  return '<div class="ob-stat" title="' + escHtml(sub || '') + '">' +
    '<div class="ob-stat-l">' + escHtml(label) + '</div>' +
    '<div class="ob-stat-v ' + (cls || '') + '">' + escHtml(value) + '</div>' +
    (sub ? '<div class="ob-stat-s">' + escHtml(sub) + '</div>' : '') +
  '</div>';
}

function obPhaseText(it) {
  if (it.phase === 'extended') {
    return 'Extended · day ' + it.daysTracked + ' of ' + it.maxDays;
  }
  return 'Primary · day ' + it.daysTracked + ' of ' + it.trackingDays;
}

function obMilestoneTile(label, pct, daysTracked, targetDays) {
  var hasPct = typeof pct === 'number' && isFinite(pct);
  var pending = !hasPct && daysTracked < targetDays;
  var val = pending ? 'Day ' + daysTracked + '/' + targetDays : sdFmtSignedPct(pct);
  var cls = pending ? 'ob-pending' : sdChgCls(pct);
  var sub = label + ' return from entry' + (pending ? ' (pending)' : '');
  return '<div class="ob-m" title="' + escHtml(sub) + '">' +
    '<div class="ob-m-l">' + escHtml(label) + ' return</div>' +
    '<div class="ob-m-v ' + cls + '">' + escHtml(val) + '</div>' +
  '</div>';
}

function obSparkHtml(it) {
  var hist = Array.isArray(it.history) ? it.history : [];
  var pts = hist.filter(function(h) {
    return h && typeof h.close === 'number' && isFinite(h.close);
  });
  if (pts.length < 2) {
    return '<div class="ob-spark ob-spark-empty">No stored closes after entry yet — the chart appears after the next daily bar.</div>';
  }
  var closes = pts.map(function(h) { return h.close; });
  var min = Math.min.apply(null, closes);
  var max = Math.max.apply(null, closes);
  var flat = max === min;
  var span = flat ? 1 : (max - min);
  var W = 170, H = 46, padX = 3, padY = 4;
  var yOf = function(v) {
    if (flat) return H / 2;
    return padY + (1 - (v - min) / span) * (H - padY * 2);
  };
  var coords = pts.map(function(h, i) {
    var x = padX + (i / (pts.length - 1)) * (W - padX * 2);
    return x.toFixed(1) + ',' + yOf(h.close).toFixed(1);
  }).join(' ');
  var up = closes[closes.length - 1] >= closes[0];
  var entryLine = '';
  if (typeof it.entryPrice === 'number' && isFinite(it.entryPrice)) {
    var ey = yOf(it.entryPrice);
    if (ey < 0) ey = 0;
    if (ey > H) ey = H;
    entryLine = '<line x1="0" y1="' + ey.toFixed(1) + '" x2="' + W + '" y2="' + ey.toFixed(1) + '" style="stroke:var(--t3)" stroke-width="1" stroke-dasharray="3 3" opacity=".55"/>';
  }
  return '<div class="ob-spark">' +
    '<svg class="ob-spark-svg ' + (up ? 'up' : 'dn') + '" viewBox="0 0 ' + W + ' ' + H + '" width="' + W + '" height="' + H + '" role="img" aria-label="Close since entry: ' + escHtml(sdFmtPx(it.entryPrice)) + ' to ' + escHtml(sdFmtPx(it.currentPrice)) + '">' +
      entryLine +
      '<polyline fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" points="' + coords + '"/>' +
    '</svg>' +
    '<div class="ob-spark-lb"><span>Entry ' + escHtml(sdFmtPx(it.entryPrice)) + '</span><span>Latest ' + escHtml(sdFmtPx(it.currentPrice)) + (it.currentDate ? ' · ' + escHtml(it.currentDate) : '') + '</span></div>' +
  '</div>';
}

function obItemHtml(it) {
  var sym = String(it.symbol || '').toUpperCase();
  var totalCls = sdChgCls(it.totalReturnPct);
  var dayCls = sdChgCls(it.dayChangePct);
  var phaseCls = it.phase === 'extended' ? 'ext' : 'pri';
  var srcTxt = it.sourceLabel || it.source || 'Manual add';
  var entryOn = it.addedAt ? sdFmtTime(it.addedAt) : (it.entryDate || '—');
  var subBits = [
    'Added ' + entryOn + ' at ' + sdFmtPx(it.entryPrice),
    'prev close ' + sdFmtPx(it.prevClose),
    (it.entryChangePct != null ? 'entry day ' + sdFmtSignedPct(it.entryChangePct) : null),
    (it.priceSource === 'screener' ? 'entry price from Screener snapshot' : null)
  ].filter(Boolean);
  var noteHtml = it.note ? '<div class="ob-note">' + escHtml(it.note) + '</div>' : '';
  var metrics = [
    '<div class="ob-m" title="Latest close' + (it.currentDate ? ' on ' + escHtml(it.currentDate) : '') + ' and day change">' +
      '<div class="ob-m-l">Current</div>' +
      '<div class="ob-m-v">' + escHtml(sdFmtPx(it.currentPrice)) + '</div>' +
      '<div class="ob-m-s ' + dayCls + '">' + (it.dayChangePct == null ? 'Day —' : 'Day ' + escHtml(sdFmtSignedPct(it.dayChangePct))) + '</div>' +
    '</div>',
    '<div class="ob-m" title="Total return from entry price to latest close">' +
      '<div class="ob-m-l">Total return</div>' +
      '<div class="ob-m-v ' + totalCls + '">' + escHtml(sdFmtSignedPct(it.totalReturnPct)) + '</div>' +
      '<div class="ob-m-s ' + totalCls + '">' + escHtml(obFmtAbs(it.totalReturnAbs)) + '</div>' +
    '</div>',
    obMilestoneTile('1W', it.return1WPct, it.daysTracked, 7),
    obMilestoneTile('15D', it.return15DPct, it.daysTracked, 15),
    '<div class="ob-m" title="Best close since entry (entry counts as 0%)">' +
      '<div class="ob-m-l">Max</div>' +
      '<div class="ob-m-v ' + sdChgCls(it.maxReturnPct) + '">' + escHtml(sdFmtSignedPct(it.maxReturnPct)) + '</div>' +
    '</div>',
    '<div class="ob-m" title="Worst close since entry (entry counts as 0%)">' +
      '<div class="ob-m-l">Min</div>' +
      '<div class="ob-m-v ' + sdChgCls(it.minReturnPct) + '">' + escHtml(sdFmtSignedPct(it.minReturnPct)) + '</div>' +
    '</div>'
  ].join('');
  return '<div class="ob-item" data-ob-item="' + escHtml(sym) + '">' +
    '<div class="ob-item-head">' +
      '<div class="ob-item-main">' +
        '<div class="ob-item-title">' +
          '<span class="ob-sym">' + escHtml(sym) + '</span>' +
          '<span class="ob-name">' + escHtml(it.name || sym) + '</span>' +
          '<span class="ob-tag src" title="Added from: ' + escHtml(srcTxt) + '">' + escHtml(srcTxt) + '</span>' +
          (it.sector ? '<span class="ob-tag">' + escHtml(it.sector) + '</span>' : '') +
          '<span class="ob-tag phase ' + phaseCls + '">' + escHtml(obPhaseText(it)) + (it.daysLeft != null ? ' · ' + escHtml(String(it.daysLeft)) + 'd left' : '') + '</span>' +
        '</div>' +
        '<div class="ob-item-sub">' + escHtml(subBits.join(' · ')) + '</div>' +
        noteHtml +
      '</div>' +
      '<div class="ob-item-actions">' +
        '<span class="ob-total ' + totalCls + '">' + escHtml(sdFmtSignedPct(it.totalReturnPct)) +
          '<small>' + (it.currentDate ? 'at ' + escHtml(it.currentDate) : 'no bars yet') + '</small>' +
        '</span>' +
        '<button type="button" class="sd-btn ob-rm" data-ob-remove="' + escHtml(String(it.id)) + '" title="Remove ' + escHtml(sym) + ' from observations"><i class="ti ti-x"></i> Remove</button>' +
      '</div>' +
    '</div>' +
    '<div class="ob-item-body">' +
      '<div class="ob-metrics">' + metrics + '</div>' +
      obSparkHtml(it) +
    '</div>' +
  '</div>';
}

function obRender() {
  var list = document.getElementById('ob-list');
  if (!list) return;
  obSyncControls();
  var items = obState.items || [];
  var sum = obState.summary;
  var stats = document.getElementById('ob-stats');
  var srcs = document.getElementById('ob-srcs');
  var badge = document.getElementById('sb-ob');
  if (badge) badge.textContent = sum ? String(sum.active) : (items.length ? String(items.length) : '—');

  if (stats) {
    if (sum) {
      stats.innerHTML = [
        obStatTile('Active', String(sum.active), '', 'primary 15D: ' + sum.inPrimaryWindow + ' · extended: ' + sum.inExtendedWindow),
        obStatTile('Avg total return', sdFmtSignedPct(sum.avgTotalReturnPct), sdChgCls(sum.avgTotalReturnPct), 'entry to latest close'),
        obStatTile('Median return', sdFmtSignedPct(sum.medianTotalReturnPct), sdChgCls(sum.medianTotalReturnPct), 'across active observations'),
        obStatTile('Win rate', (sum.winRatePct == null ? '—' : sdFmtNum(sum.winRatePct) + '%'), '', 'observations above entry price'),
        obStatTile('Avg day change', sdFmtSignedPct(sum.avgDayChangePct), sdChgCls(sum.avgDayChangePct), 'latest close-to-close move')
      ].join('');
    } else {
      stats.innerHTML = '';
    }
  }
  if (srcs) {
    var groups = obState.bySource || [];
    if (groups.length) {
      srcs.innerHTML = '<span class="ob-srcs-lb">By source</span>' + groups.map(function(g) {
        var ret = (typeof g.avgTotalReturnPct === 'number' && isFinite(g.avgTotalReturnPct)) ? g.avgTotalReturnPct : null;
        var tip = (g.sourceLabel || g.source) + ' · ' + g.count + ' active · avg ' + sdFmtSignedPct(g.avgTotalReturnPct) + ' · win ' + (g.winRatePct == null ? '—' : g.winRatePct + '%');
        return '<span class="ob-src-chip" title="' + escHtml(tip) + '">' +
          escHtml(g.sourceLabel || g.source) +
          ' <b>' + escHtml(sdFmtNum(g.count)) + '</b>' +
          (ret == null ? '' : ' <span class="' + sdChgCls(ret) + '">' + escHtml(sdFmtSignedPct(ret)) + '</span>') +
        '</span>';
      }).join('');
    } else {
      srcs.innerHTML = '';
    }
  }

  var errHtml = obState.err ? '<div class="sd-banner err">' + escHtml(obState.err) + '</div>' : '';
  if (obState.loading && !items.length) {
    list.innerHTML = errHtml + '<div class="sd-loading"><i class="ti ti-refresh sd-spin"></i> Loading observations…</div>';
    return;
  }
  if (!items.length) {
    list.innerHTML = errHtml +
      '<div class="sd-empty ob-empty"><i class="ti ti-eye" style="font-size:18px;display:block;margin-bottom:5px;opacity:.6"></i>' +
      'No observations yet.<br>Add any stock in the bar above, or click <b>Observe</b> on any scanner match to capture its current price and track it for 15 days (max 30).</div>';
    return;
  }
  list.innerHTML = errHtml + items.map(obItemHtml).join('');
}

function obSyncMatchButtons() {
  document.querySelectorAll('[data-ob-add]').forEach(function(btn) {
    var sym = btn.getAttribute('data-ob-add');
    var isObs = obIsObserved(sym);
    btn.classList.toggle('on', isObs);
    var lbl = btn.querySelector('.sd-ob-lb');
    if (lbl) lbl.textContent = isObs ? 'Observing' : 'Observe';
    btn.title = isObs
      ? sym + ' is already in your observations'
      : 'Add ' + sym + ' to observations — captures current price';
  });
}

function obAddFromBtn(btn) {
  if (!btn) return;
  var sym = btn.getAttribute('data-ob-add');
  if (!sym) return;
  obAdd(sym, {
    name: btn.getAttribute('data-ob-name') || null,
    sector: btn.getAttribute('data-ob-sector') || null,
    source: btn.getAttribute('data-ob-source') || 'manual',
    sourceLabel: btn.getAttribute('data-ob-source-label') || null
  });
}

async function obAdd(symbol, opts) {
  opts = opts || {};
  var sym = String(symbol || '').trim();
  if (!sym) return null;
  if (obState.addBusy) return null;
  obState.addBusy = true;
  obSyncControls();
  obSetAddMsg('Adding ' + sym.toUpperCase() + '…', '');
  try {
    var data = await obFetch('/observations', {
      method: 'POST',
      body: {
        symbol: sym,
        name: opts.name || null,
        sector: opts.sector || null,
        source: opts.source || 'manual',
        sourceLabel: opts.sourceLabel || null,
        note: opts.note || null
      },
      timeoutMs: 60000
    });
    var item = data && data.item;
    var already = !!(data && data.already);
    if (item && item.symbol) {
      obState.observed[item.symbol] = item;
      var exists = (obState.items || []).some(function(x) { return x && x.id === item.id; });
      if (!exists) obState.items.unshift(item);
    }
    var msg;
    if (already) {
      msg = (item && item.symbol ? item.symbol : sym.toUpperCase()) + ' is already in your observations' +
        (item && item.entryDate ? ' (since ' + item.entryDate + ')' : '') + ' — not re-added';
    } else if (item) {
      msg = 'Added ' + item.symbol + ' at ' + sdFmtPx(item.entryPrice) +
        (item.prevClose != null ? ' (prev close ' + sdFmtPx(item.prevClose) + ')' : '') +
        ' · tracking up to ' + item.maxDays + ' days';
    } else {
      msg = 'Added ' + sym.toUpperCase();
    }
    obSetAddMsg(msg, already ? 'warn' : 'ok');
    obToast(msg, already ? 'warn' : 'ok');
    obSyncMatchButtons();
    obRender();
    if (obState.started) await obLoad(false);
    return data;
  } catch (e) {
    var emsg = (e && e.message) ? e.message : String(e);
    obSetAddMsg('Could not add ' + sym.toUpperCase() + ': ' + emsg, 'err');
    obToast('Could not add ' + sym.toUpperCase() + ': ' + emsg, 'err');
    return null;
  } finally {
    obState.addBusy = false;
    obSyncControls();
  }
}

function obAddManual() {
  if (obState.addBusy) return;
  var symEl = document.getElementById('ob-sym');
  var noteEl = document.getElementById('ob-note');
  var sym = symEl ? String(symEl.value || '').trim() : '';
  if (!sym) {
    obSetAddMsg('Type an NSE symbol or company name first', 'warn');
    if (symEl) symEl.focus();
    return;
  }
  var note = noteEl ? String(noteEl.value || '').trim() : '';
  obAdd(sym, { source: 'manual', sourceLabel: 'Manual add', note: note || null }).then(function(data) {
    if (data && data.item && symEl) {
      symEl.value = '';
      if (noteEl) noteEl.value = '';
      var dl = document.getElementById('ob-sym-dl');
      if (dl) dl.innerHTML = '';
    }
  });
}

function obOnSymInput() {
  var inp = document.getElementById('ob-sym');
  if (!inp) return;
  var q = String(inp.value || '').trim();
  clearTimeout(obState.suggestTimer);
  var seq = ++obState.suggestSeq;
  var dl0 = document.getElementById('ob-sym-dl');
  if (q.length < 1) {
    if (dl0) dl0.innerHTML = '';
    return;
  }
  obState.suggestTimer = setTimeout(async function() {
    try {
      var data = await obFetch('/observations/symbols?q=' + encodeURIComponent(q), { timeoutMs: 15000 });
      if (seq !== obState.suggestSeq) return;
      var items = (data && Array.isArray(data.items)) ? data.items : [];
      var dl = document.getElementById('ob-sym-dl');
      if (!dl) return;
      dl.innerHTML = items.map(function(it) {
        return '<option value="' + escHtml(it.symbol) + '">' + escHtml(it.name || it.symbol) + '</option>';
      }).join('');
    } catch (e) { /* suggestions are best-effort */ }
  }, 220);
}

async function obRemove(id) {
  if (id == null) return;
  var it = (obState.items || []).find(function(x) { return String(x.id) === String(id); });
  var label = it ? it.symbol : ('#' + id);
  if (!window.confirm('Remove ' + label + ' from observations?')) return;
  try {
    await obFetch('/observations/' + encodeURIComponent(id), { method: 'DELETE', timeoutMs: 20000 });
    if (it) delete obState.observed[it.symbol];
    obState.items = (obState.items || []).filter(function(x) { return String(x.id) !== String(id); });
    obToast('Removed ' + label + ' from observations', 'ok');
    obSyncMatchButtons();
    obRender();
    if (obState.started) await obLoad(false);
  } catch (e) {
    var emsg = (e && e.message) ? e.message : String(e);
    obToast('Remove failed: ' + emsg, 'err');
    if (/not found|already removed/i.test(emsg) && obState.started) await obLoad(false);
  }
}

obBindListOnce();
setTimeout(obPreload, 2500);

// ----- Watchlist & Price‑alert (client‑side only) -----
const WS_KEY = 'breakoutWatchlist';
function loadWatchlist(){ return JSON.parse(localStorage.getItem(WS_KEY)||'[]'); }
function saveWatchlist(arr){ localStorage.setItem(WS_KEY, JSON.stringify(arr)); }
// Display watchlist at top of the directory page
function renderWatchlist(){
  const wl = loadWatchlist();
  if(!wl.length) return;
  const bar = document.createElement('div');
  bar.style.margin='8px 0'; bar.style.fontWeight='bold';
  bar.textContent = 'Saved symbols: '+wl.join(', ');
  const main = document.getElementById('main');
  const header = document.querySelector('.sd-header');
  if(header) header.parentNode.insertBefore(bar, header);
}
if(document.getElementById('sd-main')) renderWatchlist();

// Price‑alert widget
const ALERT_KEY = 'breakoutPriceAlerts';
function loadAlerts(){ return JSON.parse(localStorage.getItem(ALERT_KEY)||'[]'); }
function saveAlerts(arr){ localStorage.setItem(ALERT_KEY, JSON.stringify(arr)); }
// Add a small form to set an alert
const alertForm = document.createElement('div');
alertForm.style.margin='8px 0'; alertForm.style.padding='8px'; alertForm.style.background='#f0f0f0';
alertForm.innerHTML = '<label>Symbol: <input type="text" id="alertSym" style="width:120px"></label> <label>Price: <input type="number" id="alertPrice" step="0.01" style="width:80px"></label> <button id="setAlertBtn">Set alert</button>';
const main = document.getElementById('main');
const header = document.querySelector('.sd-header');
if(header) header.parentNode.insertBefore(alertForm, header);
document.getElementById('setAlertBtn').addEventListener('click', ()=>{
  const sym = document.getElementById('alertSym').value.trim().toUpperCase();
  const price = parseFloat(document.getElementById('alertPrice').value);
  if(!sym) return;
  let alerts = loadAlerts();
  alerts.push({sym, price, condition: '>='});
  saveAlerts(alerts);
  alert('Alert set for '+sym+' at $'+price);
});
// Check alerts every 5 minutes
setInterval(async ()=>{
  const alerts = loadAlerts();
  for(const a of alerts){
    try{
      const resp = await fetch('/price?sym='+a.sym);
      const data = await resp.json();
      const price = data.price||0;
      if(price >= a.price){
        alert('Alert: '+a.sym+' is now $'+price.toFixed(2));
        const newAlerts = alerts.filter(x=>x!==a);
        saveAlerts(newAlerts);
      }
    }catch(e){/*ignore*/}
  }
},5*60*1000);
