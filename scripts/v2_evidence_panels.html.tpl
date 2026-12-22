<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<style>
@font-face{font-family:'Fraunces';src:url('__FONT_FRAUNCES__') format('woff2');font-style:normal;font-weight:400 900}
@font-face{font-family:'Public Sans';src:url('__FONT_SANS__') format('woff2');font-style:normal;font-weight:300 900}
:root{--forest:#0d3b2e;--deep:#08271f;--ink:#122a24;--cream:#f8f4e9;--paper:#fffdf7;--gold:#dfa63a;--goldsoft:#f5dfaa;--mint:#e4efe5;--line:rgba(13,59,46,.16);--coral:#b94f3c}
*{box-sizing:border-box;margin:0;padding:0}html,body{width:1320px;height:990px;overflow:hidden;background:var(--cream);font-family:'Public Sans',Arial,sans-serif;color:var(--ink)}
.panel{position:relative;width:1320px;height:990px;display:none;overflow:hidden;background:linear-gradient(135deg,#fbf8ef 0%,#f1ebdc 100%)}.panel.active{display:block}
.panel::after{content:'';position:absolute;right:-190px;top:-220px;width:620px;height:620px;border-radius:50%;border:1px solid rgba(13,59,46,.07);box-shadow:0 0 0 72px rgba(13,59,46,.025),0 0 0 152px rgba(13,59,46,.018);pointer-events:none}
.top{position:absolute;left:0;right:0;top:0;height:76px;background:var(--forest);color:#fff9e9;display:flex;align-items:center;justify-content:space-between;padding:0 44px;z-index:3}.brand{font-size:16px;font-weight:850;letter-spacing:.14em;text-transform:uppercase;display:flex;align-items:center;gap:12px}.dot{width:11px;height:11px;border-radius:50%;background:var(--gold);box-shadow:0 0 0 6px rgba(223,166,58,.18)}.top-pill{font-size:14px;font-weight:800;letter-spacing:.11em;text-transform:uppercase;color:var(--goldsoft);border:1.5px solid rgba(245,223,170,.48);border-radius:999px;padding:9px 16px}
.content{position:absolute;left:68px;right:68px;top:128px;bottom:64px;z-index:2}
.kicker{font-size:17px;font-weight:850;letter-spacing:.14em;text-transform:uppercase;color:#855c16;margin-bottom:14px}.title{font-family:'Fraunces',Georgia,serif;font-weight:650;font-size:78px;line-height:.99;letter-spacing:-.03em;color:var(--forest);margin-bottom:20px}.title.small{font-size:67px}.lede{font-size:28px;line-height:1.4;color:#465b53;max-width:1000px;font-weight:550}
.center{text-align:center}.center .lede{margin-inline:auto}
.flow{display:flex;align-items:stretch;justify-content:center;gap:18px;margin-top:52px}.node{flex:1;background:var(--paper);border:1.5px solid var(--line);border-radius:24px;padding:28px 24px;min-height:170px;display:flex;flex-direction:column;justify-content:center;box-shadow:0 16px 36px rgba(20,43,33,.08)}.node .step{font-size:14px;font-weight:850;letter-spacing:.12em;text-transform:uppercase;color:#8b621d;margin-bottom:9px}.node b{font-family:'Fraunces',Georgia,serif;font-size:37px;line-height:1.06;font-weight:650;color:var(--ink)}.node span.sub{font-size:20px;color:#5c6c65;margin-top:8px;font-weight:600}.arrow{display:flex;align-items:center;justify-content:center;color:#9d752d;font-size:52px;width:46px;flex:0 0 auto}
.chip-row{display:flex;justify-content:center;margin-top:38px}.chip{display:inline-flex;align-items:center;gap:12px;background:var(--goldsoft);color:#4f370d;border:1.5px solid rgba(106,74,15,.2);border-radius:999px;padding:16px 28px;font-size:25px;font-weight:800;box-shadow:0 12px 26px rgba(65,47,15,.1)}
.no-row{display:flex;gap:20px;margin-top:42px}.no-card{flex:1;background:#fffaf0;border:1.5px solid rgba(120,63,38,.2);border-radius:22px;padding:24px 24px;min-height:150px;display:flex;align-items:center;gap:18px;box-shadow:0 14px 30px rgba(37,32,20,.07)}.no-mark{width:56px;height:56px;border-radius:50%;background:#f3d6cc;color:#a23f2d;display:flex;align-items:center;justify-content:center;font-weight:900;font-size:31px;flex:0 0 auto}.no-card b{font-family:'Fraunces',Georgia,serif;font-size:29px;line-height:1.08;display:block;color:var(--ink)}.no-card > div span{display:block;font-size:18px;color:#625e55;margin-top:6px;font-weight:600}
.receipt-line{display:flex;justify-content:center;gap:14px;margin-top:30px}.green-chip{border-radius:14px;padding:13px 20px;font-size:21px;font-weight:750;background:var(--mint);color:#1f4d3d;border:1.5px solid rgba(13,59,46,.14)}
.limit-note{margin-top:38px;background:#fff2d7;border:2px solid var(--gold);border-radius:22px;padding:24px 30px;display:flex;align-items:center;justify-content:space-between;gap:24px;box-shadow:0 14px 30px rgba(56,42,15,.09)}.limit-note b{font-family:'Fraunces',Georgia,serif;font-size:35px;color:#51390d;flex:0 0 auto}.limit-note span{font-size:21px;line-height:1.35;font-weight:750;color:#5e4517;max-width:580px;text-align:left}.small-line{margin-top:28px;text-align:center;font-size:21px;color:#55675f;font-weight:650}
.close-wrap{display:grid;grid-template-columns:1fr 430px;gap:46px;align-items:center;height:100%}.close-title{font-family:'Fraunces',Georgia,serif;font-size:64px;line-height:1.06;letter-spacing:-.03em;font-weight:650;color:var(--forest);margin-bottom:24px;white-space:nowrap}.close-sub{font-size:30px;line-height:1.4;color:#4c6158;font-weight:600}.close-meta{display:flex;gap:10px;flex-wrap:wrap;margin-top:30px}.close-meta span{border:1.5px solid var(--line);background:rgba(255,255,255,.6);border-radius:999px;padding:8px 14px;font-size:18px;font-weight:750;color:#36574b}.shot{background:var(--paper);border:1.5px solid var(--line);border-radius:22px;padding:12px;box-shadow:0 20px 44px rgba(19,43,33,.16);transform:rotate(0.7deg)}.shot img{display:block;width:100%;height:auto;border-radius:14px;border:1px solid var(--line)}.shot-cap{text-align:center;font-size:17px;font-weight:750;color:#5d6d66;margin-top:10px}
</style>
</head>
<body>
<section class="panel" id="p7a">
  <div class="top"><div class="brand"><span class="dot"></span>Intake Relay · V2.0</div><div class="top-pill">Separate online test</div></div>
  <div class="content center" style="top:190px">
    <div class="kicker">Separate from the local capture</div>
    <div class="title" style="font-size:96px">One made-up message.</div>
    <p class="lede" style="margin-top:26px;font-size:31px">The separate online test went further than the local recording.</p>
  </div>
</section>
<section class="panel" id="p7b">
  <div class="top"><div class="brand"><span class="dot"></span>Intake Relay · V2.0</div><div class="top-pill">Separate online test</div></div>
  <div class="content">
    <div class="kicker">Separate online test · 22 December 2026</div>
    <div class="title small">One made-up message through Gmail.</div>
    <div class="flow">
      <div class="node"><div class="step">Step 1</div><b>One made-up message</b><span class="sub">No real customer</span></div>
      <div class="arrow">→</div>
      <div class="node"><div class="step">Step 2</div><b>Gmail</b><span class="sub">Used to send the single message</span></div>
      <div class="arrow">→</div>
      <div class="node"><div class="step">Step 3</div><b>Throwaway test inbox</b><span class="sub">The message was received there</span></div>
    </div>
    <div class="chip-row"><div class="chip">◉&nbsp;&nbsp;Temporary secure web address</div></div>
    <p class="small-line">One synthetic message · separate from the local capture</p>
  </div>
</section>
<section class="panel" id="p7c">
  <div class="top"><div class="brand"><span class="dot"></span>Intake Relay · V2.0</div><div class="top-pill">Separate online test</div></div>
  <div class="content">
    <div class="kicker">What it was not</div>
    <div class="title small">One made-up message through Gmail.</div>
    <div class="flow" style="margin-top:32px">
      <div class="node" style="min-height:140px;padding:22px 20px"><div class="step">Step 1</div><b style="font-size:32px">One made-up message</b><span class="sub" style="font-size:18px">No real customer</span></div>
      <div class="arrow">→</div>
      <div class="node" style="min-height:140px;padding:22px 20px"><div class="step">Step 2</div><b style="font-size:32px">Gmail</b><span class="sub" style="font-size:18px">Free account</span></div>
      <div class="arrow">→</div>
      <div class="node" style="min-height:140px;padding:22px 20px"><div class="step">Step 3</div><b style="font-size:32px">Throwaway test inbox</b><span class="sub" style="font-size:18px">Received there</span></div>
    </div>
    <div class="no-row">
      <div class="no-card"><span class="no-mark">×</span><div><b>No real customer</b><span>Made-up details only.</span></div></div>
      <div class="no-card"><span class="no-mark">×</span><div><b>No paid provider</b><span>Free Gmail and throwaway inbox.</span></div></div>
      <div class="no-card"><span class="no-mark">×</span><div><b>No permanent public website</b><span>The secure address was temporary.</span></div></div>
    </div>
    <div class="chip-row" style="margin-top:28px"><div class="chip" style="font-size:22px;padding:13px 24px">Temporary secure web address</div></div>
  </div>
</section>
<section class="panel" id="p8a">
  <div class="top"><div class="brand"><span class="dot"></span>Intake Relay · V2.0</div><div class="top-pill">What was tested</div></div>
  <div class="content">
    <div class="kicker">A clear limit</div>
    <div class="title">If the outcome is unclear.</div>
    <div class="flow" style="margin-top:36px">
      <div class="node" style="min-height:166px"><div class="step">Situation</div><b>Reply outcome unclear</b><span class="sub">Nobody knows if it arrived</span></div>
      <div class="arrow">→</div>
      <div class="node" style="min-height:166px"><div class="step">Action</div><b>Held for a person</b><span class="sub">A person checks the record</span></div>
      <div class="arrow">→</div>
      <div class="node" style="min-height:166px"><div class="step">Result</div><b>Not sent again</b><span class="sub">No automatic resend</span></div>
    </div>
    <div class="limit-note"><b>Tested locally only</b><span>No live test of an unclear reply outcome was run.</span></div>
    <p class="small-line">Resending was checked locally and in the separate online test.</p>
  </div>
</section>
<section class="panel" id="p8b">
  <div class="top"><div class="brand"><span class="dot"></span>Intake Relay · V2.0</div><div class="top-pill">Synthetic local walkthrough</div></div>
  <div class="content">
    <div class="close-wrap">
      <div>
        <div class="kicker">The outcome</div>
        <div class="close-title">One request. One job.<br>One approved reply.</div>
        <p class="close-sub">A clear record of what happened.</p>
        <div class="close-meta"><span>Fictional customer</span><span>Local test</span><span>Recorded 22 December 2026</span></div>
      </div>
      <div class="shot"><img id="closed-shot" alt="Recorded local job with status Closed"><div class="shot-cap">Recorded local test · Closed job</div></div>
    </div>
  </div>
</section>
<script>
document.getElementById('closed-shot').src = '__CLOSED_SHOT__';
window.showPanel = (id) => { for (const panel of document.querySelectorAll('.panel')) panel.classList.toggle('active', panel.id === id); };
window.showPanel('p7a');
</script>
</body>
</html>
