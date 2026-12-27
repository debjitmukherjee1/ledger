// Escape every string written into HTML; only http(s) links allowed
// (red-team finding, 23-Nov-2026).
function escL(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function safeUrlL(u) { return /^https?:\/\//i.test(String(u || "")) ? escL(u) : "#"; }
/* Ledger — 100% static. Reads pre-computed JSON; no API keys, no live server. */

const state = {
  calls: [],
  summary: null,
  statusFilter: "all",
  marketFilter: "all",
};

// ---- boot -------------------------------------------------------------
async function boot() {
  try {
    const [callsDoc, summary] = await Promise.all([
      fetch("data/calls.json").then(r => r.json()),
      fetch("data/summary.json").then(r => r.json()),
    ]);
    // The pipeline already withholds these; this is a second gate in case
    // a stale data file is ever served.
    state.calls = callsDoc.calls.filter(isPublishable);
    state.summary = summary;
    document.getElementById("updated-at").textContent = summary.updated_at || "—";
    renderSummary();
    renderTable();
    renderEventsStrip();
  } catch (e) {
    console.error(e);
    document.getElementById("calls-tbody").innerHTML =
      `<tr><td colspan="12" class="muted">Could not load data. If running locally, serve with <code>python -m http.server</code>.</td></tr>`;
    const strip = document.getElementById("events-strip");
    if (strip) strip.innerHTML = "";
  }
}

// ---- publication rule -----------------------------------------------------
// Indian-market calls are published only once they are 365 days old
// (mirrors pipeline/publish.py and the portfolio site).
const INDIA_EMBARGO_DAYS = 365;
function isIndia(c) {
  const sym = (c.yahoo_symbol || "").toUpperCase();
  return c.market === "India" || c.currency === "INR" || sym.endsWith(".NS") || sym.endsWith(".BO");
}
function isPublishable(c) {
  if (!isIndia(c)) return true;
  const [y, m, d] = c.call_date.split("-").map(Number);
  const ageDays = (Date.now() - Date.UTC(y, m - 1, d)) / 86400000;
  return ageDays >= INDIA_EMBARGO_DAYS;
}

// ---- helpers ------------------------------------------------------------
const pct = n => (n == null ? "—" : (n >= 0 ? "+" : "") + Number(n).toFixed(2) + "%");
const cls = n => n == null ? "" : n > 0.001 ? "pos" : n < -0.001 ? "neg" : "flat";
const ratingClass = r => "rating-" + r.toLowerCase();

function fmtPrice(value, currency) {
  const symbol = currency === "INR" ? "₹" : "$";
  const locale = currency === "INR" ? "en-IN" : "en-US";
  return symbol + Number(value).toLocaleString(locale, { maximumFractionDigits: 2, minimumFractionDigits: 2 });
}

function sparkSvg(series) {
  if (!series || series.length < 2) return "";
  const closes = series.map(p => p.c);
  const w = 110, h = 32, pad = 3;
  const min = Math.min(...closes), max = Math.max(...closes);
  const range = (max - min) || 1;
  const stepX = (w - pad * 2) / (closes.length - 1);
  const points = closes.map((c, i) => {
    const x = pad + i * stepX;
    const y = h - pad - ((c - min) / range) * (h - pad * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const color = closes[closes.length - 1] >= closes[0] ? "var(--bull)" : "var(--bear)";
  return `<svg class="sparkline" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="Price trend since call date">
    <path class="line" d="M${points.join(" L")}" stroke="${color}" />
  </svg>`;
}

// ---- summary header -------------------------------------------------------
function renderSummary() {
  const s = state.summary;
  const stats = [
    ["Call alpha (avg)", s.avg_signed_alpha_pct == null ? "—" : pct(s.avg_signed_alpha_pct), s.directional_calls ? `${s.directional_right} of ${s.directional_calls} BUY/REDUCE calls right so far · ${s.hold_calls} HOLDs excluded` : ""],
    ["Closed calls (avg)", s.avg_signed_alpha_closed_pct == null ? "—" : pct(s.avg_signed_alpha_closed_pct), s.directional_closed_calls ? `call alpha on ${s.directional_closed_calls} BUY/REDUCE calls, final` : ""],
    ["Open calls (avg)", s.avg_signed_alpha_open_pct == null ? "—" : pct(s.avg_signed_alpha_open_pct), s.directional_open_calls ? `call alpha on ${s.directional_open_calls} BUY/REDUCE calls, still moving` : ""],
    ["Total calls", s.total_calls, ""],
    ["Hit rate (closed)", s.hit_rate_pct == null ? "—" : `${s.hit_rate_pct}%`, s.closed_calls ? `${s.closed_calls} closed` : "no closed calls yet"],
    ["Best call", s.best_call ? `${escL(s.best_call.company)}` : "—", s.best_call ? `${escL(s.best_call.rating)} · ${pct(s.best_call.signed_alpha)} call alpha` : ""],
    ["Worst call", s.worst_call ? `${escL(s.worst_call.company)}` : "—", s.worst_call ? `${escL(s.worst_call.rating)} · ${pct(s.worst_call.signed_alpha)} call alpha` : ""],
  ];
  document.getElementById("summary-stats").innerHTML = stats.map(([label, val, sub]) => `
    <div class="stat">
      <div class="stat-label">${label}</div>
      <div class="stat-value">${val}</div>
      ${sub ? `<div class="small muted">${sub}</div>` : ""}
    </div>`).join("");
}

// ---- table ------------------------------------------------------------
function filteredCalls() {
  return state.calls.filter(c => {
    if (state.statusFilter !== "all" && c.status !== state.statusFilter) return false;
    if (state.marketFilter !== "all" && c.market !== state.marketFilter) return false;
    return true;
  }).sort((a, b) => b.call_date.localeCompare(a.call_date));
}

function renderTable() {
  const rows = filteredCalls();
  const tbody = document.getElementById("calls-tbody");
  if (!rows.length) {
    const msg = state.marketFilter === "India"
      ? "Indian-market calls are published here 12 months after their call date. None have reached that point yet."
      : "No calls match this filter.";
    tbody.innerHTML = `<tr><td colspan="12" class="muted empty-row">${msg}</td></tr>`;
    return;
  }
  tbody.innerHTML = rows.map(c => {
    const targetCell = c.target
      ? fmtPrice(c.target, c.currency)
      : `<span class="no-target">No target (by design)</span>`;
    const distCell = c.target_distance_pct == null
      ? `<span class="no-target">—</span>`
      : `<span class="${cls(c.target_distance_pct)}">${pct(c.target_distance_pct)}</span>`;
    const hitBadge = c.status === "closed" && c.hit != null
      ? ` <span class="small ${c.hit ? "pos" : "neg"}">${c.hit ? "hit" : "miss"}</span>` : "";
    return `
      <tr data-ticker="${escL(c.ticker)}">
        <td class="company-cell">
          <div class="company-name">${escL(c.company)}</div>
          <div class="company-sub">${escL(c.ticker)} · ${escL(c.market)}${c.report_url ? ` · <a href="${safeUrlL(c.report_url)}" target="_blank" rel="noopener">note</a>` : ""}</div>
        </td>
        <td><span class="rating-badge ${ratingClass(c.rating)}">${escL(c.rating)}</span></td>
        <td class="num">${escL(c.call_date)}</td>
        <td class="num">${fmtPrice(c.price_at_call, c.currency)}</td>
        <td class="num">${targetCell}</td>
        <td class="num">${fmtPrice(c.live_price, c.currency)}</td>
        <td class="num"><span class="${cls(c.return_pct)}">${pct(c.return_pct)}</span></td>
        <td class="num"><span class="${cls(c.alpha)}">${pct(c.alpha)}</span></td>
        <td class="num">${c.direction ? `<span class="${cls(c.signed_alpha)}">${pct(c.signed_alpha)}</span>` : `<span class="no-target">HOLD</span>`}</td>
        <td class="num">${distCell}</td>
        <td class="num sparkline-cell">${sparkSvg(c.series)}</td>
        <td class="num"><span class="status-pill ${c.status === "open" ? "is-open" : ""}">${escL(c.status)}</span>${hitBadge}</td>
      </tr>`;
  }).join("");
}

// ---- next events strip --------------------------------------------------
// Calendar-day difference between "today" and an exchange-local YYYY-MM-DD
// date. Both sides are read as UTC calendar dates (via getUTC*/Date.UTC,
// ignoring time-of-day) -- matching the pipeline's own definition of
// "today" (datetime.now(timezone.utc).date() in run_all.py) -- rather than
// the viewer's local date, which would make the same event read as a
// different day-count (or even flip to "past") depending on which
// timezone the viewer happens to be in.
function daysToGo(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const eventUTC = Date.UTC(y, m - 1, d);
  const now = new Date();
  const todayUTC = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.round((eventUTC - todayUTC) / 86400000);
}

function daysLabel(days) {
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  return `in ${days}d`;
}

// One entry per ticker: the row with the latest call_date represents the
// company (matches the row renderTable() would surface first for that
// ticker, since the table itself sorts call_date descending). The pipeline
// already drops past dates as of its last run, but that run could be up to
// a day stale by the time this loads -- so re-check "in the past" against
// the viewer's own clock too, and treat it the same as no date at all,
// rather than ever rendering a negative day-count as if it were current.
function nextEventsData() {
  const byTicker = new Map();
  for (const c of state.calls) {
    const cur = byTicker.get(c.ticker);
    if (!cur || c.call_date > cur.call_date) byTicker.set(c.ticker, c);
  }
  const items = [...byTicker.values()].map(c => {
    const ne = c.next_earnings;
    const days = ne ? daysToGo(ne.date) : null;
    return { ticker: c.ticker, company: c.company, next_earnings: days != null && days < 0 ? null : ne, days };
  });
  items.sort((a, b) => {
    const da = a.next_earnings && a.next_earnings.date;
    const db = b.next_earnings && b.next_earnings.date;
    if (da && db) return da.localeCompare(db);
    if (da) return -1;
    if (db) return 1;
    return a.company.localeCompare(b.company);
  });
  return items;
}

function renderEventsStrip() {
  const el = document.getElementById("events-strip");
  if (!el) return;
  const items = nextEventsData();
  el.innerHTML = items.map(it => {
    const ne = it.next_earnings;
    const days = ne ? it.days : null;
    const soon = days != null && days <= 7;
    const dateHtml = ne ? escL(ne.date) : `<span class="no-date">—</span>`;
    const daysHtml = days != null ? `<span class="event-days">${daysLabel(days)}</span>` : "";
    const title = ne ? `${escL(ne.date)} · source: ${escL(ne.source)} · as of ${escL(ne.as_of || "—")}` : "No confirmed earnings date yet";
    return `
      <button type="button" class="event-chip${soon ? " soon" : ""}" data-ticker="${escL(it.ticker)}" title="${title}">
        <span class="event-ticker">${escL(it.ticker)}</span>
        <span class="event-date">${dateHtml}</span>
        ${daysHtml}
      </button>`;
  }).join("");
}

function scrollToTicker(ticker) {
  let row = document.querySelector(`#calls-tbody tr[data-ticker="${CSS.escape(ticker)}"]`);
  if (!row) {
    // The company's row may be hidden by the active filter -- reset to
    // "all" so it actually exists in the DOM, then try again.
    state.statusFilter = "all";
    state.marketFilter = "all";
    document.querySelectorAll("#status-filter button").forEach(b => b.classList.toggle("active", b.dataset.status === "all"));
    document.querySelectorAll("#market-filter button").forEach(b => b.classList.toggle("active", b.dataset.market === "all"));
    renderTable();
    row = document.querySelector(`#calls-tbody tr[data-ticker="${CSS.escape(ticker)}"]`);
  }
  if (!row) return;
  row.scrollIntoView({ behavior: "smooth", block: "center" });
  row.classList.remove("row-flash");
  void row.offsetWidth; // restart the animation if the same row was just flashed
  row.classList.add("row-flash");
}

document.getElementById("events-strip").addEventListener("click", e => {
  const btn = e.target.closest(".event-chip");
  if (!btn) return;
  scrollToTicker(btn.dataset.ticker);
});

// ---- filters ------------------------------------------------------------
document.getElementById("status-filter").addEventListener("click", e => {
  const btn = e.target.closest("button"); if (!btn) return;
  document.querySelectorAll("#status-filter button").forEach(b => b.classList.remove("active"));
  btn.classList.add("active");
  state.statusFilter = btn.dataset.status;
  renderTable();
});
document.getElementById("market-filter").addEventListener("click", e => {
  const btn = e.target.closest("button"); if (!btn) return;
  document.querySelectorAll("#market-filter button").forEach(b => b.classList.remove("active"));
  btn.classList.add("active");
  state.marketFilter = btn.dataset.market;
  renderTable();
});

// ---- tabs + sliding indicator ---------------------------------------------
const indicator = document.getElementById("tab-indicator");
function moveIndicator(tab) {
  indicator.style.left = tab.offsetLeft + "px";
  indicator.style.width = tab.offsetWidth + "px";
}
function positionIndicatorToActive() {
  const a = document.querySelector(".tab.active"); if (a) moveIndicator(a);
}
document.querySelectorAll(".tab").forEach(t => {
  t.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach(x => {
      x.classList.remove("active");
      x.setAttribute("aria-selected", "false");
    });
    document.querySelectorAll(".panel").forEach(p => p.classList.remove("active"));
    t.classList.add("active");
    t.setAttribute("aria-selected", "true");
    document.getElementById(t.dataset.tab).classList.add("active");
    moveIndicator(t);
  });
});
window.addEventListener("resize", positionIndicatorToActive);
window.addEventListener("load", positionIndicatorToActive);

boot();
