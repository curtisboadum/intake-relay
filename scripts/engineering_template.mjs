const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

const esc = (value) => String(value).replace(/[&<>"']/g, (char) => ENTITIES[char])
const sec = (ms) => (Number(ms) / 1000).toFixed(3)
const share = (part, whole) => `${((Number(part) / Number(whole)) * 100).toFixed(1)}%`
const words = (code) => esc(String(code).toLowerCase().replace(/_/g, ' '))

const STYLE = `@font-face{font-family:Fraunces;src:url(media/fonts/fraunces.woff2) format('woff2');font-weight:530;font-display:swap}
@font-face{font-family:'Public Sans';src:url(media/fonts/public-sans.woff2) format('woff2');font-weight:400 700;font-display:swap}
:root{--pine:#123e35;--ivory:#f8f4e9;--ink:#1e2e29;--muted:#5a6a61;--sage:#a9bfae;--copper:#984725;--line:#d6cfba;--amber:#f0d9a8}
*{box-sizing:border-box}
body{min-height:100vh;margin:0;display:flex;flex-direction:column;background:var(--ivory);color:var(--ink);font:400 20px/1.48 'Public Sans',system-ui,sans-serif}
h1,h2,p{margin:0}
h1,h2{font-family:Fraunces,Georgia,serif;font-weight:530;line-height:1.03;letter-spacing:-.015em}
a{color:var(--copper)}
:focus-visible{outline:2px solid var(--copper);outline-offset:3px}
.top{display:flex;align-items:center;gap:24px;flex-wrap:wrap;padding:15px clamp(18px,4vw,42px);background:var(--pine);color:#f5efe1}
.mark{margin:0;font-size:17px;font-weight:700;letter-spacing:.16em;text-transform:uppercase}
.views{display:flex;margin-left:auto}
.views button{padding:11px 13px;border:0;border-bottom:2px solid transparent;background:none;color:#dbe4da;font:600 15px/1 'Public Sans',sans-serif;cursor:pointer}
.views button[aria-current]{border-bottom-color:var(--copper);color:#fff}
.status{display:flex;align-items:center;gap:8px;margin:0;padding:7px 10px;border:1px solid #d9bd8f;color:var(--amber);font-size:14px;font-weight:700;letter-spacing:.12em;text-transform:uppercase}
.status span{width:7px;height:7px;border-radius:50%;background:var(--amber)}
main{flex:1;width:100%;max-width:1240px;margin:auto;padding:clamp(20px,3.4vh,36px) clamp(18px,5vw,60px) 0}
.kicker{margin-bottom:9px;color:var(--copper);font-size:14px;font-weight:700;letter-spacing:.16em;text-transform:uppercase}
h1{font-size:clamp(34px,4.5vw,60px)}
.lede{max-width:74ch;margin-top:12px;color:var(--muted)}
footer{padding:16px clamp(18px,5vw,60px);color:var(--muted);font-size:16px}
.flow{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:12px;margin:44px 0 0;padding:0;list-style:none}
.step{position:relative;display:flex;flex-direction:column;gap:8px;min-height:193px;padding:16px 12px 14px 0;border-top:3px solid var(--pine)}
.step:nth-child(3){border-top-color:var(--copper)}
.step:not(:last-child)::after{content:'→';position:absolute;top:-14px;right:-14px;background:var(--ivory);color:var(--copper);font-size:19px;line-height:1}
.step .n{color:var(--muted);font-size:14px;font-weight:700;letter-spacing:.14em}
.step strong{font-family:Fraunces,Georgia,serif;font-size:24px;font-weight:530;line-height:1.15}
.step p{color:var(--muted);font-size:17px;line-height:1.45}
.branch{margin-top:16px;color:var(--copper);font-size:17px;font-weight:600}
.nodes{margin-top:20px;padding-top:12px;border-top:1px solid var(--line)}
.nodes summary{color:var(--pine);font-size:17px;font-weight:600;cursor:pointer}
.nodes ol{columns:3;column-gap:28px;margin:10px 0 0;padding-left:18px;color:var(--muted);font-size:17px;line-height:1.5}
.nodes li{break-inside:avoid;margin-bottom:6px;overflow-wrap:anywhere}
.bars{display:grid;gap:26px;max-width:1120px;margin-top:32px}
.bar-head{display:flex;align-items:baseline;justify-content:space-between;margin-bottom:9px;font-size:16px;font-weight:600}
.bar-num{color:var(--muted);font-variant-numeric:tabular-nums}
.track{height:46px;overflow:hidden;background:#e2e6d8}
.track span{display:block;height:100%;background:var(--pine)}
.bar:first-child .track span{background:var(--copper)}
.mismatch{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px 12px;max-width:1120px;margin-top:28px;padding:12px 0;border-block:1px solid var(--line);font-size:18px}
.mismatch b{font-family:Fraunces,Georgia,serif;font-size:20px;font-weight:530}
.mismatch .lbl{color:var(--copper);font-size:14px;font-weight:700;letter-spacing:.12em;text-transform:uppercase}
.note{max-width:70ch;margin-top:28px;color:var(--muted);font-size:18px}
.fine{margin-top:14px;color:var(--muted);font-size:16px}
.figures{display:grid;grid-template-columns:repeat(3,1fr);max-width:1120px;margin-top:55px;border-block:1px solid var(--line)}
.figures p{padding:18px 20px 18px 0}
.figures p+p{padding-left:20px;border-left:1px solid var(--line)}
.figures strong{display:block;font-family:Fraunces,Georgia,serif;font-size:clamp(30px,4.8vw,68px);font-weight:530;line-height:1}
.figures span{display:block;margin-top:7px;color:var(--muted);font-size:17px}
.timeline{display:flex;max-width:1120px;height:52px;margin-top:50px;overflow:hidden;background:#e2e6d8}
.seg{height:100%}
.seg.draft{background:var(--copper)}
.seg.wait{background:var(--pine)}
.seg.rest{background:var(--sage)}
.tl-label{display:flex;flex-wrap:wrap;gap:8px 20px;margin-top:10px;color:var(--muted);font-size:16px;font-variant-numeric:tabular-nums}
.tl-label b{color:var(--ink)}
@media(min-width:821px){.step{padding:18px 9px 10px 11px}.step:hover{background:#ece3cb;border-top-color:var(--copper)}.step:hover .n{color:var(--copper)}.step:hover strong{color:var(--pine)}}
@media(max-width:820px){.top{gap:12px 18px;padding:14px 18px}.views{order:3;width:100%;margin-left:0}.status{margin-left:auto}main{padding-top:22px}.flow{grid-template-columns:1fr;gap:0;margin-top:22px}.step{min-height:0;padding:14px 0 14px 16px;border-top:0;border-left:3px solid var(--pine)}.step:nth-child(3){border-left-color:var(--copper)}.step:not(:last-child)::after{content:'↓';top:auto;right:auto;bottom:-6px;left:-9px}.nodes ol{columns:1}.track{height:38px}.figures{grid-template-columns:1fr}.figures p+p{padding-left:0;border-top:1px solid var(--line);border-left:0}}`

function viewFlow(data) {
  const nodes = data.path.map((name) => `<li>${esc(name)}</li>`).join('')
  return `<section id="flow" class="view" data-view="flow" aria-labelledby="flow-title">
  <p class="kicker">Recorded path</p>
  <h1 id="flow-title">From enquiry to reply</h1>
  <p class="lede">Jordan wants a quote for a leaking water heater. Here's how the team gets a draft to check before anyone replies.</p>
  <ol class="flow">
    <li class="step"><span class="n">01</span><strong>Signed webhook</strong><p>The gateway signs the form data and passes it to n8n.</p></li>
    <li class="step"><span class="n">02</span><strong>Duplicate check</strong><p>The TypeScript service checks SQLite for a matching enquiry.</p></li>
    <li class="step"><span class="n">03</span><strong>Quote approval</strong><p>n8n waits for a decision. A script approves this test quote request.</p></li>
    <li class="step"><span class="n">04</span><strong>Test reply</strong><p>The approved draft goes to a local test inbox.</p></li>
    <li class="step"><span class="n">05</span><strong>CRM dry run</strong><p>The service logs the update locally. No live CRM changes.</p></li>
  </ol>
  <p class="branch">If the operator rejects the draft, the workflow stops before delivery.</p>
  <details class="nodes"><summary>Inside n8n · ${data.path.length} nodes</summary><ol>${nodes}</ol></details>
</section>`
}

function viewFlowCapture(data) {
  const nodes = data.path.map((name) => `<li>${esc(name)}</li>`).join('')
  return `<section id="flow" class="view" data-view="flow" aria-labelledby="flow-title">
  <p class="kicker">Recorded path</p>
  <h1 id="flow-title">From enquiry to reply</h1>
  <p class="lede">Jordan reports a kitchen sink leak. He gives consent for a reply and asks for a plumber.</p>
  <ol class="flow">
    <li class="step"><span class="n">01</span><strong>Website form</strong><p>The gateway signs the request and sends it to n8n.</p></li>
    <li class="step"><span class="n">02</span><strong>TypeScript service</strong><p>n8n passes the form to my service, which checks the signature and consent.</p></li>
    <li class="step"><span class="n">03</span><strong>Duplicate check</strong><p>SQLite holds the original job. A repeat submission returns the same record.</p></li>
    <li class="step"><span class="n">04</span><strong>Plumbing queue</strong><p>The rules classify the leak as SUPPORT. The service choice puts it in the plumbing queue.</p></li>
    <li class="step"><span class="n">05</span><strong>Test inbox</strong><p>The local mail server accepts one confirmation. I can open it in the test inbox.</p></li>
  </ol>
  <p class="branch">Jordan’s price question is held separately. Staff check the reply before it can go out.</p>
  <p class="fine">I tested qwen3:4b via Ollama on the development examples. It matched ${data.matched} of ${data.eligible} reference labels.</p>
  <details class="nodes"><summary>Inside n8n · ${data.path.length} nodes</summary><ol>${nodes}</ol></details>
</section>`
}

function viewModel(data) {
  const modelShare = share(data.matched, data.eligible)
  const rulesShare = share(data.rules, data.eligible)
  return `<section id="model" class="view" data-view="model" aria-labelledby="model-title" hidden>
  <p class="kicker">Routing</p>
  <h1 id="model-title">Who decides?</h1>
  <p class="lede">I compared each suggestion with the category assigned to the example before the run.</p>
  <div class="bars">
    <div class="bar">
      <p class="bar-head"><span>Qwen3 4B · Ollama</span><span class="bar-num">${data.matched} of ${data.eligible} · ${modelShare}</span></p>
      <div class="track" role="img" aria-label="Model ${data.matched} of ${data.eligible}"><span style="width:${modelShare}"></span></div>
    </div>
    <div class="bar">
      <p class="bar-head"><span>Rules</span><span class="bar-num">${data.rules} of ${data.eligible} · ${rulesShare}</span></p>
      <div class="track" role="img" aria-label="Rules ${data.rules} of ${data.eligible}"><span style="width:${rulesShare}"></span></div>
    </div>
  </div>
  <p class="mismatch"><span class="lbl">Example mismatch</span><span>Expected <b>${words(data.mismatch.expected)}</b></span><span>Model suggested <b>${words(data.mismatch.advisory)}</b></span></p>
  <p class="note">Of ${data.sample} synthetic enquiries, ${data.eligible} passed the input checks. These results cover that development sample alone.</p>
  <p class="fine">The model suggests a category. The service and review rules decide where the job goes.</p>
</section>`
}

function viewTiming(data) {
  const rest = Number(data.totalMs) - Number(data.draftMs) - Number(data.waitMs)
  return `<section id="timing" class="view" data-view="timing" aria-labelledby="timing-title" hidden>
  <p class="kicker">One recorded run</p>
  <h1 id="timing-title">Where the time went</h1>
  <div class="figures">
    <p><strong>${sec(data.draftMs)}</strong><span>seconds to draft</span></p>
    <p><strong>${sec(data.waitMs)}</strong><span>seconds awaiting approval</span></p>
    <p><strong>${sec(data.totalMs)}</strong><span>seconds to first reply</span></p>
  </div>
  <div class="timeline" role="img" aria-label="Draft ${sec(data.draftMs)} seconds, scripted approval ${sec(data.waitMs)} seconds, other ${rest} milliseconds">
    <span class="seg draft" style="width:${share(data.draftMs, data.totalMs)}"></span>
    <span class="seg wait" style="width:${share(data.waitMs, data.totalMs)}"></span>
    <span class="seg rest" style="width:${share(rest, data.totalMs)}"></span>
  </div>
  <p class="tl-label"><b>Draft</b> ${sec(data.draftMs)} s <b>Approval</b> ${sec(data.waitMs)} s <b>Other</b> ${rest} ms</p>
  <p class="note">A script approved this test reply. The wait accounts for ${share(data.waitMs, data.totalMs)} of the time to first reply.</p>
  <p class="fine"><a href="metrics.html">View the benchmark</a></p>
</section>`
}

function viewTimingCapture(data) {
  const mailMs = Number(data.totalMs) - Number(data.draftMs)
  return `<section id="timing" class="view" data-view="timing" aria-labelledby="timing-title" hidden>
  <p class="kicker">One recorded run</p>
  <h1 id="timing-title">Where the time went</h1>
  <div class="figures">
    <p><strong>${sec(data.draftMs)}</strong><span>seconds to draft</span></p>
    <p><strong>${sec(mailMs)}</strong><span>seconds in the mail step</span></p>
    <p><strong>${sec(data.totalMs)}</strong><span>seconds to SMTP acceptance</span></p>
  </div>
  <div class="timeline" role="img" aria-label="Draft ${sec(data.draftMs)} seconds, mail step ${sec(mailMs)} seconds">
    <span class="seg draft" style="width:${share(data.draftMs, data.totalMs)}"></span>
    <span class="seg rest" style="width:${share(mailMs, data.totalMs)}"></span>
  </div>
  <p class="tl-label"><b>Draft</b> ${sec(data.draftMs)} s <b>Mail step</b> ${sec(mailMs)} s <b>Total</b> ${sec(data.totalMs)} s</p>
  <p class="note">I measured from receipt of the form to acceptance by the local mail server. The team still had to follow up.</p>
  <p class="fine"><a href="metrics.html">View the benchmark</a></p>
</section>`
}

const SCRIPT = `
const buttons = Array.from(document.querySelectorAll('[data-view-target]'))
const views = Array.from(document.querySelectorAll('[data-view]'))
const show = (name) => {
  const active = views.some((view) => view.dataset.view === name) ? name : 'flow'
  views.forEach((view) => { view.hidden = view.dataset.view !== active })
  buttons.forEach((button) => {
    if (button.dataset.viewTarget === active) button.setAttribute('aria-current', 'page')
    else button.removeAttribute('aria-current')
  })
}
buttons.forEach((button) => button.addEventListener('click', () => {
  location.hash = button.dataset.viewTarget
  show(button.dataset.viewTarget)
}))
window.addEventListener('hashchange', () => show(location.hash.slice(1)))
show(location.hash.slice(1))
`

export function renderView(data) {
  return `<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Intake Relay · How it works</title>
<style>${STYLE}</style>
</head>
<body>
<header class="top">
  <p class="mark">Intake Relay</p>
  <nav class="views" aria-label="Views">
    <button type="button" data-view-target="flow" aria-controls="flow">Flow</button>
    <button type="button" data-view-target="model" aria-controls="model">Model</button>
    <button type="button" data-view-target="timing" aria-controls="timing">Timing</button>
  </nav>
  <p class="status"><span aria-hidden="true"></span>Synthetic test</p>
</header>
<main>
${data.capture ? viewFlowCapture(data) : viewFlow(data)}
${viewModel(data)}
${data.capture ? viewTimingCapture(data) : viewTiming(data)}
</main>
<footer>
  <p><a href="index.html">Replay the enquiry</a> 　/　 <a href="metrics.html">Explore the measurements</a></p>
</footer>
<script>${SCRIPT}</script>
</body>
</html>`
}
