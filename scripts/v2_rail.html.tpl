<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<style>
@font-face{font-family:'Fraunces';src:url('__FONT_FRAUNCES__') format('woff2');font-style:normal;font-weight:400 900}
@font-face{font-family:'Public Sans';src:url('__FONT_SANS__') format('woff2');font-style:normal;font-weight:300 900}
*{box-sizing:border-box;margin:0;padding:0}html,body{width:440px;height:990px;overflow:hidden;background:#0a2e24}
.rail{position:relative;width:440px;height:990px;overflow:hidden;background:radial-gradient(circle at 85% 12%,#195845 0,#0d3b2e 42%,#08271f 100%);color:#fff8e8;font-family:'Public Sans',Arial,sans-serif;display:flex;flex-direction:column;align-items:center;padding:44px 34px 0}
.rail::before{content:'';position:absolute;left:0;right:0;top:0;height:4px;background:#dfa63a}
.pill{min-height:34px;display:inline-flex;align-items:center;justify-content:center;text-align:center;border:1.5px solid rgba(245,223,170,.46);color:#f5dfaa;border-radius:999px;padding:8px 14px;font-size:13px;line-height:1.2;font-weight:800;letter-spacing:.105em;text-transform:uppercase;max-width:372px}
.icon-ring{margin-top:52px;width:152px;height:152px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:rgba(255,255,255,.035);border:1.5px solid rgba(245,223,170,.33);box-shadow:0 0 0 16px rgba(245,223,170,.04),0 16px 34px rgba(0,0,0,.2)}
.icon{width:86px;height:86px;color:#f0c46c}.icon svg{display:block;width:86px;height:86px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.rule{width:44px;height:2px;background:rgba(245,223,170,.58);margin-top:44px;border-radius:99px}
.caption-area{height:344px;width:100%;display:flex;align-items:center;justify-content:center;padding-top:6px}
.caption{font-family:'Fraunces',Georgia,serif;font-weight:600;font-size:60px;line-height:1.08;letter-spacing:-.025em;text-align:center;color:#fff9ea;max-width:372px;text-wrap:balance}
.caption.empty{opacity:0}
.step-label{margin-top:17px;font-size:14px;font-weight:800;letter-spacing:.13em;text-transform:uppercase;color:#d9c89f;opacity:.82}
.dots{position:absolute;left:42px;right:42px;bottom:48px;display:flex;gap:7px;justify-content:center}
.dots i{display:block;height:6px;flex:1;border-radius:99px;background:rgba(255,255,255,.2)}
.dots i.on{background:#dfa63a}
</style>
</head>
<body>
<div class="rail">
  <div class="pill" id="pill"></div>
  <div class="icon-ring"><div class="icon" id="icon"></div></div>
  <div class="rule"></div>
  <div class="caption-area"><div class="caption" id="caption"></div></div>
  <div class="rule" style="margin-top:0;width:34px;opacity:.7"></div>
  <div class="step-label" id="step-label"></div>
  <div class="dots" id="dots"></div>
</div>
<script>
const ICONS = {
  1: '<svg viewBox="0 0 32 32"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M9 9h8M9 13h5"/></svg>',
  2: '<svg viewBox="0 0 32 32"><rect x="6" y="5" width="20" height="23" rx="2.5"/><path d="M11 11h10M11 16h10M11 21h6"/></svg>',
  3: '<svg viewBox="0 0 32 32"><path d="M4 18l3-11h18l3 11v8H4z"/><path d="M4 18h8l2 3h4l2-3h8"/></svg>',
  4: '<svg viewBox="0 0 32 32"><circle cx="16" cy="16" r="12"/><path d="M10 16l4 4 8-9"/></svg>',
  5: '<svg viewBox="0 0 32 32"><rect x="4" y="7" width="24" height="18" rx="3"/><path d="M5 9l11 8 11-8M17 22l3 3 6-7"/></svg>',
  6: '<svg viewBox="0 0 32 32"><path d="M8 11h14l-3-3M24 21H10l3 3"/><path d="M24 11a8 8 0 0 1 0 10M8 21a8 8 0 0 1 0-10" opacity=".55"/></svg>',
  7: '<svg viewBox="0 0 32 32"><circle cx="16" cy="16" r="12"/><path d="M4 16h24M16 4c4 4 4 20 0 24M16 4c-4 4-4 20 0 24"/></svg>',
  8: '<svg viewBox="0 0 32 32"><path d="M16 3l10 4v8c0 7-4 11-10 14C10 26 6 22 6 15V7z"/><path d="M11 16l4 4 7-8"/></svg>'
};
const STEP_NAMES = ['Problem','The customer','The team','Approval','The record','Repeat business','Online test','Limits'];
const PILLS = {1:'Local test · synthetic data',2:'Local test · synthetic data',3:'Local test · synthetic data',4:'Local test · synthetic data',5:'Saved locally for testing · no email sent',6:'Local test · synthetic data',7:'Separate online test',8:'What was tested · and where'};
window.renderRail = ({ caption, section, closing }) => {
  const sec = Math.max(1, Math.min(8, Number(section) || 1));
  document.getElementById('pill').textContent = closing ? 'Intake Relay · V2.0' : PILLS[sec];
  document.getElementById('icon').innerHTML = ICONS[sec];
  const cap = document.getElementById('caption');
  cap.textContent = caption || '';
  cap.classList.toggle('empty', !caption);
  document.getElementById('step-label').textContent = closing ? 'One clear record' : `Step ${String(sec).padStart(2,'0')} of 08 · ${STEP_NAMES[sec - 1]}`;
  document.getElementById('dots').innerHTML = Array.from({ length: 8 }, (_, i) => `<i class="${i < sec ? 'on' : ''}"></i>`).join('');
  return { caption: cap.textContent, section: sec };
};
window.measureRail = () => {
  const cap = document.getElementById('caption');
  const rect = cap.getBoundingClientRect();
  const area = cap.parentElement.getBoundingClientRect();
  return { caption: cap.textContent, width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight, capRect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }, areaRect: { left: area.left, right: area.right, top: area.top, bottom: area.bottom } };
};
</script>
</body>
</html>
