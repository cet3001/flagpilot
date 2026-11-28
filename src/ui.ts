// ui.ts - FlagPilot mobile-web console (also the iOS fallback UI).
// Single-page, polls /api/state. No build step; served by the Worker.

export function renderUi(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>FlagPilot</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; font-family: -apple-system, "SF Pro Text", system-ui, sans-serif; }
  body { margin: 0; background: #0b0e14; color: #e8ebf0; }
  .wrap { max-width: 480px; margin: 0 auto; padding: 16px; }
  h1 { font-size: 20px; margin: 8px 0 2px; }
  .sub { color: #8a93a5; font-size: 13px; margin-bottom: 16px; }
  .card { background: #141924; border: 1px solid #232b3d; border-radius: 14px; padding: 14px; margin-bottom: 12px; }
  .card h2 { font-size: 15px; margin: 0 0 6px; }
  .pill { display: inline-block; font-size: 11px; font-weight: 700; letter-spacing: .04em; padding: 3px 9px; border-radius: 999px; }
  .pill.SHIP { background: #123f2b; color: #4ade80; }
  .pill.WATCH { background: #3a3320; color: #fbbf24; }
  .pill.PAUSE, .pill.ROLLBACK { background: #452328; color: #f87171; }
  .pill.running { background: #1c2a44; color: #60a5fa; }
  .pill.shipped { background: #123f2b; color: #4ade80; }
  .pill.verdict_ready { background: #3a3320; color: #fbbf24; }
  .meta { color: #8a93a5; font-size: 12px; }
  .rationale { font-size: 14px; line-height: 1.45; margin: 8px 0; padding-left: 18px; }
  .metrics { width: 100%; font-size: 12px; border-collapse: collapse; margin-top: 6px; }
  .metrics td, .metrics th { text-align: left; padding: 4px 6px; border-bottom: 1px solid #232b3d; }
  .btns { display: flex; gap: 8px; margin-top: 10px; }
  button { flex: 1; border: 0; border-radius: 10px; padding: 12px; font-size: 15px; font-weight: 700; cursor: pointer; }
  .approve { background: #22c55e; color: #052e12; }
  .reject { background: #263146; color: #cbd5e1; }
  textarea { width: 100%; background: #0f1420; color: #e8ebf0; border: 1px solid #232b3d; border-radius: 10px; padding: 10px; font-size: 14px; min-height: 74px; }
  .launch { width: 100%; background: #3b82f6; color: #fff; margin-top: 8px; }
  .audit { font-size: 12px; color: #8a93a5; }
  .audit div { padding: 4px 0; border-bottom: 1px solid #1b2231; }
  .conf { font-size: 12px; color: #8a93a5; margin-top: 4px; }
  .empty { color: #8a93a5; text-align: center; padding: 30px 0; font-size: 14px; }
</style>
</head>
<body>
<div class="wrap">
  <h1>FlagPilot</h1>
  <div class="sub">The agent proposes. You dispose. &nbsp;<a href="/demo" style="color:#60a5fa">Demo storefront</a></div>

  <div class="card">
    <h2>Describe an experiment</h2>
    <textarea id="brief" placeholder='Test the pricing banner: "control" vs "green button" copy, 50/50 split, goal is clicks'></textarea>
    <button class="launch" onclick="launch()">Launch experiment</button>
  </div>

  <div id="experiments"></div>
</div>
<script>
async function api(path, opts) {
  opts = opts || {};
  if (opts.method === 'POST') {
    let pc = localStorage.getItem('flagpilot_passcode');
    if (!pc) { pc = prompt('Approver passcode'); if (!pc) throw new Error('passcode required'); localStorage.setItem('flagpilot_passcode', pc); }
    opts.headers = Object.assign({}, opts.headers, { 'X-Approver-Passcode': pc });
  }
  const res = await fetch(path, opts);
  if (res.status === 401) { localStorage.removeItem('flagpilot_passcode'); alert('Wrong passcode'); throw new Error('unauthorized'); }
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}
async function launch() {
  const brief = document.getElementById('brief').value.trim();
  if (!brief) return;
  await api('/api/brief', { method: 'POST', body: JSON.stringify({ brief }) });
  document.getElementById('brief').value = '';
  refresh();
}
async function decide(expId, cardId, decision) {
  await api('/api/decide', { method: 'POST', body: JSON.stringify({ experiment_id: expId, card_id: cardId, decision }) });
  refresh();
}
async function monitor(expId) {
  await api('/api/monitor', { method: 'POST', body: JSON.stringify({ experiment_id: expId }) });
  refresh();
}
function esc(s) { return String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }
async function refresh() {
  const data = await api('/api/state');
  const root = document.getElementById('experiments');
  if (!data.experiments.length) { root.innerHTML = '<div class="empty">No experiments yet.</div>'; return; }
  root.innerHTML = data.experiments.map(e => {
    const v = e.latest_verdict;
    let html = '<div class="card">';
    html += '<h2>' + esc(e.flag_name) + ' <span class="pill ' + e.status + '">' + esc(e.status.replace('_',' ')) + '</span></h2>';
    html += '<div class="meta">' + esc(e.variants.join(' vs ')) + ' | split ' + e.split.join('/') + ' | goal: ' + esc(e.goal_metric) + ' | ' + esc(e.environment_name) + '</div>';
    if (e.counts) {
      html += '<table class="metrics"><tr><th>variant</th><th>exposures</th><th>conv</th><th>rate</th></tr>';
      for (const c of e.counts) html += '<tr><td>' + esc(c.name) + '</td><td>' + c.exposures + '</td><td>' + c.conversions + '</td><td>' + (c.exposures ? (100*c.conversions/c.exposures).toFixed(1)+'%' : '-') + '</td></tr>';
      html += '</table>';
    }
    if (v) {
      html += '<div style="margin-top:10px"><span class="pill ' + v.verdict + '">' + v.verdict + '</span> <span class="conf">confidence ' + v.confidence + '</span></div>';
      html += '<ul class="rationale">' + v.rationale.map(r => '<li>' + esc(r) + '</li>').join('') + '</ul>';
      html += '<div class="meta">' + esc(v.proposed_action.summary) + '</div>';
      if (v.decision && v.decision.state === 'pending' && v.proposed_action.kind !== 'none') {
        html += '<div class="btns"><button class="approve" onclick="decide(&quot;' + e.id + '&quot;,&quot;' + v.card_id + '&quot;,&quot;approved&quot;)">Approve &amp; ship</button><button class="reject" onclick="decide(&quot;' + e.id + '&quot;,&quot;' + v.card_id + '&quot;,&quot;rejected&quot;)">Keep running</button></div>';
      } else if (v.decision && v.decision.state !== 'pending') {
        html += '<div class="meta" style="margin-top:8px">Decision: ' + v.decision.state + ' by ' + esc(v.decision.decided_by || '') + '</div>';
      } else {
        html += '<div class="meta" style="margin-top:8px">Awaiting your decision.</div>';
      }
    }
    if (e.status === 'running' || e.status === 'verdict_ready') html += '<div class="btns"><button class="reject" onclick="monitor(&quot;' + e.id + '&quot;)">Run agent check now</button></div>';
    if (e.audit && e.audit.length) {
      html += '<div class="audit" style="margin-top:10px">' + e.audit.slice(-5).map(a => '<div>' + esc(new Date(a.at).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})) + ' - ' + esc(a.actor) + ': ' + esc(a.line) + '</div>').join('') + '</div>';
    }
    html += '</div>';
    return html;
  }).join('');
}
refresh(); setInterval(refresh, 10000);
</script>
</body>
</html>`;
}

// The demo target page: behavior driven by the live Flagsmith flag.
export function renderDemoPage(envKey: string, flagName: string, projectApiBase: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Demo Shop - FlagPilot target</title>
<style>
  body { margin: 0; font-family: system-ui, sans-serif; background: #fafafa; color: #111; }
  .wrap { max-width: 420px; margin: 40px auto; padding: 20px; }
  .banner { display: none; background: #0ea5e9; color: #fff; padding: 14px; border-radius: 10px; margin-bottom: 16px; font-weight: 600; }
  .banner.green { background: #16a34a; }
  .product { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 20px; }
  button.cta { width: 100%; padding: 14px; font-size: 16px; font-weight: 700; border: 0; border-radius: 10px; cursor: pointer; background: #111827; color: #fff; }
  button.cta.green { background: #16a34a; }
  .tag { color: #9ca3af; font-size: 12px; margin-top: 14px; text-align: center; }
</style>
</head>
<body>
<div class="wrap">
  <div class="banner" id="banner">New pricing is here. Lock in the launch rate this week.</div>
  <div class="product">
    <h2>Demo Shop</h2>
    <p>A tiny storefront whose UI is driven by a live Flagsmith experiment.</p>
    <button class="cta" id="cta" onclick="convert()">Buy now</button>
  </div>
  <div class="tag" id="tag">resolving flags...</div>
</div>
<script src="https://cdn.jsdelivr.net/npm/flagsmith@9/index.js"></script>
<script>
let VARIANT = 'control';
const VISITOR_KEY = 'flagpilot_visitor_id';
let visitorId = localStorage.getItem(VISITOR_KEY);
if (!visitorId) { visitorId = 'v-' + Math.random().toString(36).slice(2, 12); localStorage.setItem(VISITOR_KEY, visitorId); }
flagsmith.init({
  environmentID: ${JSON.stringify(envKey)},
  api: ${JSON.stringify(projectApiBase)},
  identity: visitorId,
  onChange: () => {
    const v = flagsmith.getValue(${JSON.stringify(flagName)});
    VARIANT = v || 'control';
    const banner = document.getElementById('banner');
    const cta = document.getElementById('cta');
    if (VARIANT === 'green_button') { banner.style.display = 'block'; banner.classList.add('green'); cta.classList.add('green'); cta.textContent = 'Get the deal'; }
    else { banner.style.display = VARIANT === 'control' ? 'none' : 'block'; }
    document.getElementById('tag').textContent = 'variant: ' + VARIANT;
    fetch('/api/event', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ flag: ${JSON.stringify(flagName)}, variant: VARIANT, kind: 'exposure', visitor: visitorId }) });
  }
});
function convert() {
  fetch('/api/event', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ flag: ${JSON.stringify(flagName)}, variant: VARIANT, kind: 'click', visitor: visitorId }) });
  document.getElementById('tag').textContent = 'conversion recorded (' + VARIANT + ')';
}
</script>
</body>
</html>`;
}
