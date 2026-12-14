// Single-file dashboard, no external assets. All dynamic text goes through esc(): token names, symbols and trader
// reasons come from chain data or model output and are untrusted. Every number renders from /api/state; no copy hardcodes one.
export const PAGE = /* html */ `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Hydra-lite · autonomous Solana long-tail trader (paper run)</title>
<meta name="description" content="Open-source agent trading Solana long-tail tokens on CoinGecko API data. Every trade, LLM reason and risk-rail verdict shown, 1h delayed. Paper money, $1,000 start.">
<meta property="og:title" content="Hydra-lite · autonomous Solana long-tail trader (paper run)">
<meta property="og:description" content="Open-source agent trading Solana long-tail tokens on CoinGecko API data. Every trade, LLM reason and risk-rail verdict shown, 1h delayed. Paper money, $1,000 start.">
<meta property="og:type" content="website"><meta name="twitter:card" content="summary"><meta name="theme-color" content="#0A0D12">
<style>
:root{--bg:#0A0D12;--s1:#11151C;--s2:#171C25;--line:#222935;--line2:#2E3746;--text:#E6EAF0;--mute:#8B95A7;--faint:#5C6678;
--gain:#34D399;--gainbg:rgba(52,211,153,.12);--loss:#F87171;--lossbg:rgba(248,113,113,.12);--warn:#F5B544;--warnbg:rgba(245,181,68,.12);
--acc:#7AA7FF;--accbg:rgba(122,167,255,.10);--trader:#B394F5;--zero:#C9D1DC;
--ui:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
--mono:ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font:15px/22px var(--ui)}
a{color:var(--acc);text-decoration:none}a:hover{text-decoration:underline}
:focus-visible{outline:2px solid var(--acc);outline-offset:2px}
.num,td.n,.kpi .v,.mono{font-family:var(--mono);font-variant-numeric:tabular-nums slashed-zero}
.mute{color:var(--mute)}.faint{color:var(--faint)}.up{color:var(--gain)}.down{color:var(--loss)}.flat{color:var(--zero)}
/* status strip */
.bar{position:sticky;top:0;z-index:5;background:rgba(10,13,18,.94);backdrop-filter:blur(6px);border-bottom:1px solid var(--line)}
.bar .in{max-width:1280px;margin:0 auto;padding:8px 24px;display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px}
.brand{font-weight:650;font-size:16px;letter-spacing:.2px}
.pill{display:inline-flex;align-items:center;gap:6px;border-radius:999px;padding:2px 9px;font:600 11px/18px var(--ui);letter-spacing:.08em;text-transform:uppercase;white-space:nowrap}
.paper{background:var(--warn);color:#1A1204}.real{background:var(--loss);color:#1a0505}
.delay{border:1px solid var(--acc);color:var(--acc);background:var(--accbg)}
.asof{font:13px/18px var(--mono);color:var(--mute)}
.dot{width:8px;height:8px;border-radius:50%;display:inline-block;background:var(--faint)}
.dot.live{background:var(--gain);box-shadow:0 0 0 0 rgba(52,211,153,.6);animation:pulse 2s infinite}.dot.quiet{background:var(--warn)}.dot.err{background:var(--loss)}
@keyframes pulse{70%{box-shadow:0 0 0 6px rgba(52,211,153,0)}100%{box-shadow:0 0 0 0 rgba(52,211,153,0)}}
.grow{flex:1}.credit{font-size:13px;color:var(--text);text-decoration:underline;text-decoration-color:var(--line2)}
.run{display:flex;align-items:center;gap:10px;font-size:12px;color:var(--mute);width:100%}
.prog{flex:1;max-width:320px;height:4px;background:var(--line);border-radius:2px;overflow:hidden}.prog i{display:block;height:100%;background:var(--acc)}
.banner{display:none;max-width:1280px;margin:8px auto 0;padding:8px 24px;font-size:13px}.banner.on{display:block}
.banner.warn{color:var(--warn)}.banner.err{color:var(--loss)}
/* layout */
main{max-width:1280px;margin:0 auto;padding:16px 24px 32px;display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:16px}
.card{background:var(--s1);border:1px solid var(--line);border-radius:8px;padding:16px;min-width:0}
.c12{grid-column:span 12}.c7{grid-column:span 7}.c5{grid-column:span 5}.c4{grid-column:span 4}.c8{grid-column:span 8}
h2{font:600 11px/16px var(--ui);letter-spacing:.06em;text-transform:uppercase;color:var(--mute);margin:0 0 12px;display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}
h2 b{color:var(--text);font-weight:600;letter-spacing:0;text-transform:none;font-size:13px}
/* hero */
.hero{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,7fr);gap:24px}
.eq{font:650 44px/48px var(--mono);font-variant-numeric:tabular-nums;letter-spacing:-.5px}
.delta{font:600 18px/24px var(--mono);margin-left:6px}
.cap{font-size:13px;color:var(--mute);margin-top:4px}
.kpis{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-top:16px}
.kpi .k{font:600 11px/16px var(--ui);letter-spacing:.06em;text-transform:uppercase;color:var(--mute)}
.kpi .v{font-size:18px;line-height:24px;font-weight:600}.kpi .s{font-size:12px;color:var(--mute);line-height:16px}
.wl{height:4px;border-radius:2px;background:var(--lossbg);overflow:hidden;margin-top:4px}.wl i{display:block;height:100%;background:var(--gain)}
.cardfoot{display:flex;flex-wrap:wrap;gap:6px 16px;margin-top:16px;padding-top:12px;border-top:1px solid var(--line);font-size:12px;color:var(--mute)}
.btn{background:var(--s2);border:1px solid var(--line2);color:var(--text);border-radius:6px;padding:4px 10px;font:500 12px/18px var(--ui);cursor:pointer;min-height:32px}
.btn:hover{border-color:var(--acc)}
/* chart */
.chart{position:relative}.chart svg{width:100%;height:auto;display:block}.legend{display:flex;gap:16px;font-size:12px;color:var(--mute);margin-top:6px;flex-wrap:wrap}
.tip{position:absolute;pointer-events:none;background:var(--s2);border:1px solid var(--line2);border-radius:6px;padding:4px 8px;font:12px/16px var(--mono);white-space:nowrap;display:none;transform:translate(-50%,-110%)}
.empty{color:var(--mute);font-style:italic;font-size:13px}
/* rows */
.rows{display:flex;flex-direction:column}.row{padding:10px 0;border-top:1px solid var(--line)}.row:first-child{border-top:0;padding-top:0}
.r1{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}.r1 .sym{font-weight:600}.r1 .right{margin-left:auto;text-align:right}
.r2{font-size:13px;color:var(--mute);margin-top:2px;display:flex;flex-wrap:wrap;gap:4px 12px}
.chip{display:inline-block;border-radius:4px;padding:0 6px;font:600 11px/18px var(--ui);letter-spacing:.04em;background:var(--s2);color:var(--mute);border:1px solid var(--line);white-space:nowrap}
.chip.k{font-family:var(--mono);font-weight:500;letter-spacing:0}
.chip.ok{background:var(--gainbg);color:var(--gain);border-color:transparent}.chip.no{background:var(--lossbg);color:var(--loss);border-color:transparent}
.chip.tp{color:var(--gain);border-color:var(--gain)}.chip.sl{color:var(--loss);border-color:var(--loss)}.chip.tr{color:var(--trader);border-color:var(--trader)}
.chip.open{color:var(--acc);border-color:var(--acc)}
.pos.open{border-left:3px solid var(--acc);padding-left:10px}
.refused{background:linear-gradient(90deg,var(--lossbg),transparent 70%);margin:0 -16px;padding-left:16px;padding-right:16px}
.why{font-size:13px;color:var(--mute);margin-top:4px}.why summary{cursor:pointer;color:var(--acc);list-style:none;display:inline}.why summary::-webkit-details-marker{display:none}
.quote{font-size:14px;line-height:21px;color:var(--text);border-left:2px solid var(--line2);padding-left:10px;margin:8px 0}
.ev{font:12px/18px var(--mono);color:var(--mute);margin-top:6px}.ev div{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.more{margin-top:8px}
/* lanes */
.lane .big{font:600 20px/26px var(--mono)}.funnel{display:flex;flex-direction:column;gap:6px;margin:12px 0}
.fr{display:grid;grid-template-columns:88px 1fr 64px;gap:8px;align-items:center;font-size:13px}.fr .b{height:4px;background:var(--line);border-radius:2px}.fr .b i{display:block;height:100%;background:var(--acc);border-radius:2px}
.fr .n{text-align:right;font-family:var(--mono)}
/* api bars */
.api .fr{grid-template-columns:minmax(0,1fr) 72px}.api .lbl{font:12px/16px var(--mono);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.api .b{grid-column:1/3}
/* how it works */
.steps{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px}.step b{display:block;margin-bottom:4px}.step p{margin:0;font-size:14px;color:var(--mute)}
table{width:100%;border-collapse:collapse;font-size:13px}td{padding:6px 0;border-top:1px solid var(--line)}td.n{text-align:right}
details.sec>summary{cursor:pointer;list-style:none}details.sec>summary::-webkit-details-marker{display:none}details.sec>summary h2{margin:0}details.sec[open]>summary h2{margin-bottom:12px}
footer{max-width:1280px;margin:0 auto;padding:0 24px 40px;font-size:12px;color:var(--mute);line-height:18px}
footer p{margin:6px 0}
.skel{color:transparent;background:var(--s2);border-radius:4px}
@media (max-width:1023px){.c7,.c5,.c4,.c8{grid-column:span 12}.hero{grid-template-columns:1fr}}
@media (min-width:640px) and (max-width:1023px){.lanes3{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px}}
@media (max-width:599px){.bar .in,main,footer,.banner{padding-left:12px;padding-right:12px}main{gap:12px}.card{padding:12px}
.eq{font-size:34px;line-height:40px}.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.steps{grid-template-columns:1fr}.refused{margin:0 -12px;padding-left:12px;padding-right:12px}
.hide-s{display:none}}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
</style></head><body>
<div class="bar" role="banner"><div class="in">
  <span class="brand">Hydra-lite</span>
  <span id="mode" class="pill paper" title="Simulated trades. No real money. REAL_TRADING=false">Paper · no real money</span>
  <span class="pill delay" title="Everything on this page is at least 60 minutes old. Live trades are not shown."><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="5" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M6 3v3l2 1.4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg><span id="delaytxt">1h delayed</span></span>
  <span class="asof" id="asof">As of … UTC</span>
  <span class="asof" aria-live="polite"><span class="dot" id="dot"></span> <span id="fresh"></span></span>
  <span class="grow"></span>
  <a class="credit" id="credit" href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">Data by CoinGecko API ↗</a>
  <div class="run"><span id="runtxt">24h paper run</span><span class="prog" aria-hidden="true"><i id="runbar" style="width:0"></i></span></div>
</div></div>
<div class="banner" id="banner" role="status"></div>
<main>
  <section class="card c12" aria-labelledby="h-hero">
    <h2 id="h-hero">Performance (paper) <b id="runline"></b></h2>
    <div class="hero">
      <div>
        <div><span class="eq" id="equity">$—</span><span class="delta" id="delta"></span></div>
        <div class="cap">equity since start · <span id="startcap">$1,000</span> paper bankroll · <span id="basis"></span></div>
        <div class="kpis" id="kpis"></div>
      </div>
      <div class="chart" id="chart"></div>
    </div>
    <div class="cardfoot">
      <span class="mono" id="foot-asof"></span>
      <a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">Data by CoinGecko API</a>
      <a href="https://github.com/needsmorergb/HYDRA-Lite" target="_blank" rel="noopener">github.com/needsmorergb/HYDRA-Lite</a>
      <span class="grow"></span><button class="btn" id="copy" type="button">Copy summary</button>
    </div>
    <p class="mute" style="font-size:12px;margin:10px 0 0">24-hour paper run. Small sample: not evidence of future performance. Paper fills use CoinGecko prices; real slippage and fees would differ. Break-even trades count as losses.</p>
  </section>

  <section class="card c12" id="doh" aria-labelledby="h-doh"></section>

  <section class="card c7" aria-labelledby="h-open"><h2 id="h-open">Open positions <b id="opencount"></b></h2><div class="rows" id="open"></div></section>
  <section class="card c5" aria-labelledby="h-dec"><h2 id="h-dec">Latest decisions <b id="deccount"></b></h2><div class="rows" id="decisions"></div></section>

  <section class="c12 lanes3" id="lanes" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px"></section>

  <section class="card c7" aria-labelledby="h-closed"><h2 id="h-closed">Closed trades <b id="closedcount"></b></h2><div class="rows" id="closed"></div></section>
  <section class="card c5 api" aria-labelledby="h-api"><h2 id="h-api">CoinGecko API calls <b id="apitotal"></b></h2><div id="api"></div></section>

  <section class="card c12" id="learn" aria-labelledby="h-learn"><h2 id="h-learn">Self-learning <b id="learnline"></b></h2>
    <div class="hero"><div><div class="kpis" id="learnkpis"></div><p class="mute" style="font-size:13px;margin:12px 0 0">After every closed trade the agent compares winners with losers and writes evidence-cited lessons. Lessons can only make it more selective: they hide or refuse entries, never raise size, positions or loss limits.</p></div>
    <div class="chart" id="learnchart"></div></div>
    <div class="rows" id="lessons" style="margin-top:12px"></div>
  </section>

  <section class="card c12" aria-labelledby="h-how">
    <h2 id="h-how">How it works</h2>
    <div class="steps">
      <div class="step"><b>1 · Scout</b><p>Three scouts read CoinGecko API data: new and trending Solana pools (GeckoTerminal onchain), tokenized stocks on Solana, and /derivatives. Every number keeps its source endpoint.</p></div>
      <div class="step"><b>2 · Trader</b><p>An LLM (<span id="model">—</span>) reads the evidence, checks each coin's 5-minute pool candles (CoinGecko OHLCV) for chased tops, wick rejection and falling knives, and proposes enter or exit, in writing, with reasons. It proposes; it does not decide.</p></div>
      <div class="step"><b>3 · Cage</b><p>Deterministic risk rails approve or refuse every proposal with a code: <span id="railsline">—</span>. Spot buys also need a chart the cage has read, and are refused on farm (bot-made), spike-and-dump, bleeding or wick-distribution candles.</p></div>
    </div>
    <p class="mute" style="font-size:13px;margin:12px 0 0" id="funnelline"></p>
  </section>

  <details class="card c12 sec" id="railsec"><summary><h2>Rails &amp; pipeline counts <b>code-enforced; the trader cannot change them</b></h2></summary><div id="rails"></div></details>
</main>
<footer>
  <p><b>Paper trading only.</b> No real money is traded. Nothing here is financial advice or a recommendation to buy any token. Long-tail Solana tokens are extremely risky; many go to zero. Data is delayed <span class="delaymin">60</span> minutes.</p>
  <p><a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">Data by CoinGecko API</a> · Every candidate carries its CoinGecko evidence (endpoint · field · value). · Built for the CoinGecko Long Tail Hackathon · Not affiliated with or endorsed by CoinGecko.</p>
  <p>Open source (MIT): <a href="https://github.com/needsmorergb/HYDRA-Lite" target="_blank" rel="noopener">github.com/needsmorergb/HYDRA-Lite</a> · Model <span id="model2">—</span> · CoinGecko <span id="tier">—</span></p>
</footer>
<script>
"use strict";
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const MINUS='\\u2212';
const money=(v,d=2)=>v==null?'—':(v<0?MINUS:'')+'$'+Math.abs(v).toLocaleString('en-US',{minimumFractionDigits:d,maximumFractionDigits:d});
const signed=(v,d=2)=>v==null?'—':(v>0?'+':v<0?MINUS:'')+'$'+Math.abs(v).toLocaleString('en-US',{minimumFractionDigits:d,maximumFractionDigits:d});
const pct=v=>v==null?'—':(v>0?'+':v<0?MINUS:'')+Math.abs(v).toFixed(2)+'%';
const arrow=v=>v>0?' ▲':v<0?' ▼':'';
const cls=v=>v>0?'up':v<0?'down':'flat';
const int=v=>Number(v||0).toLocaleString('en-US');
const price=v=>{if(v==null)return'—';if(v>=1)return'$'+v.toLocaleString('en-US',{maximumFractionDigits:4});
  const s=Number(v).toPrecision(4);return'$'+(s.includes('e')?Number(s).toFixed(Math.min(20,-Math.floor(Math.log10(v))+3)):s)};
const pad=n=>String(n).padStart(2,'0');
const hm=t=>{const d=new Date(t);return pad(d.getUTCHours())+':'+pad(d.getUTCMinutes())};
const MON=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const day=t=>{const d=new Date(t);return MON[d.getUTCMonth()]+' '+d.getUTCDate()};
const utc=(t,ref)=>t==null?'—':(ref!=null&&day(t)===day(ref)?'':day(t)+' ')+hm(t)+' UTC';
const iso=t=>new Date(t).toISOString().replace('.000Z','Z');
const dur=ms=>{const m=Math.max(0,Math.round(ms/60000));return m<60?m+'m':Math.floor(m/60)+'h '+pad(m%60)+'m'};
const ago=t=>dur(Date.now()-t)+' ago';
const time=(t,ref)=>'<time datetime="'+iso(t)+'" title="'+iso(t)+'">'+utc(t,ref)+'</time>';
const short=m=>m&&m.length>12?m.slice(0,4)+'…'+m.slice(-4):m||'';
const LANE={spot:'Spot',stock:'Stocks',perp:'Perps'};
const CODE={ok:'Approved',exit_ok:'Exit approved',max_positions:'Position limit reached',already_open:'Already holding this token',
  stale_candidate:'Data too old to act on',daily_loss:'Daily loss limit hit',low_liquidity:'Pool too thin',low_gt_score:'Score below minimum',
  price_gap:'Price sources disagree',no_cash:'Not enough paper cash',kill_switch:'Kill switch on',not_verified:'Not past scout checks',
  bad_size:'Invalid size',no_such_position:'No such position',side_not_allowed:'Side not allowed',perp_not_real:'Perps are paper only',
  real_daily_cap:'Real-money daily cap hit',cage_error:'Cage check failed (refused)',mint_authority_unknown:"Can't verify token safety",
  honeypot:'Honeypot risk',sell_impact:'Sell impact too high',no_sell_route:'No sell route',no_buy_route:'No buy route',
  cooldown:'Cooling down after exit (learned)',learned_block:'Blocked by a learned lesson',
  chart_unseen:'Bad chart: not seen, no blind buys',chart_farm:'Bad chart: farm token (bot-made)',chart_dump:'Bad chart: spike-and-dump',
  chart_bleed:'Bad chart: bleeding downtrend',chart_distribution:'Bad chart: sellers dumping into highs'};
const codeLabel=c=>CODE[c]||'';
const exitChip=r=>{if(!r)return'';if(r==='stop_loss')return'<span class="chip sl">Stop-loss hit</span>';
  if(r==='take_profit')return'<span class="chip tp">Take-profit hit</span>';if(r==='time_stop'||r==='max_hold')return'<span class="chip">Time limit reached</span>';
  if(r.startsWith('trader'))return'<span class="chip tr">Trader closed</span>';return'<span class="chip k">'+esc(r)+'</span>'};
const traderText=r=>r&&r.startsWith('trader')?r.replace(/^trader:\\s*/,''):'';
const solscan=(mint,sym)=>mint?'<a href="https://solscan.io/token/'+encodeURIComponent(mint)+'" target="_blank" rel="noopener" aria-label="View '+esc(sym)+' on Solscan (opens new tab)">Solscan ↗</a> <span class="mono faint">'+esc(short(mint))+'</span>':'';
const openKeys=new Set();
document.addEventListener('toggle',e=>{const k=e.target.dataset&&e.target.dataset.k;if(k){e.target.open?openKeys.add(k):openKeys.delete(k)}},true);
const det=(k,summary,body)=>'<details class="why" data-k="'+esc(k)+'"'+(openKeys.has(k)?' open':'')+'><summary>'+summary+'</summary>'+body+'</details>';
const evidence=ev=>ev&&ev.length?'<div class="ev">'+ev.map(e=>'<div title="'+esc(e.endpoint)+'">'+esc(e.endpoint.replace('/onchain/networks/solana',''))+' · '+esc(e.field)+' · '+esc(typeof e.value==='number'?e.value.toLocaleString('en-US',{maximumFractionDigits:6}):e.value)+'</div>').join('')+'</div>':'';
let S=null,lastOk=0,fails=0,showAll={};

function verdictChip(v){if(!v)return'<span class="chip">Pending</span>';
  return v.allowed?'<span class="chip ok">✓ Allowed</span>':'<span class="chip no">✕ Refused</span>'}
function decisionRow(d,i,full){const p=d.proposal,v=d.verdict,refused=v&&!v.allowed;const sym=d.symbol||p.candidateId.split(':')[1].slice(0,6);
  const reason=p.reason||'';const k='d'+p.id;
  return'<div class="row'+(refused?' refused':'')+'"><div class="r1"><span class="chip">'+esc(p.action.toUpperCase())+'</span><span class="sym">'+esc(sym)+'</span>'+
  '<span class="num mute">'+money(p.sizeUsd)+'</span><span class="right">'+verdictChip(v)+'</span></div>'+
  (refused?'<div style="font-weight:600;font-size:14px;margin-top:4px">'+esc(codeLabel(v.code)||v.code)+(v.detail?' <span class="mute" style="font-weight:400">· '+esc(v.detail)+'</span>':'')+'</div>':'')+
  '<div class="r2"><span>'+time(p.createdAt,S.asOf)+' ('+ago(p.createdAt)+')</span><span>'+(LANE[d.kind]||'')+'</span>'+(v?'<span class="mono">code '+esc(v.code)+'</span>':'')+'</div>'+
  (reason?det(k,'Why ▸','<div class="quote">“'+esc(reason)+'”</div>'+evidence(d.evidence)+'<div class="faint" style="font-size:12px">Trader reasoning is model output, shown unedited. The Cage decides.</div>'):'')+'</div>'}

function posRow(p,isOpen){const mk=p.mark;const pnl=isOpen?(mk?mk.pnlUsd:null):p.pnlUsd;const pp=isOpen?(mk?mk.pnlPct:null):(p.pnlUsd!=null?p.pnlUsd*100/p.sizeUsd:null);
  const k='p'+p.id;const held=isOpen?S.asOf-p.openedAt:(p.closedAt-p.openedAt);
  return'<div class="row pos'+(isOpen?' open':'')+'"><div class="r1"><span class="sym">'+esc(p.symbol)+'</span><span class="chip">'+(LANE[p.kind]||esc(p.kind)).toUpperCase()+'</span>'+
  (isOpen?'<span class="chip open">Open</span>':'')+'<span class="right num '+cls(pnl)+'">'+(pnl==null?'<span class="mute" title="no price mark at the watermark yet">unmarked</span>':signed(pnl)+arrow(pnl)+' <span class="mute">('+pct(pp)+')</span>')+'</span></div>'+
  '<div class="r2"><span class="num">'+money(p.sizeUsd)+' · '+price(p.entryPrice)+' → '+(isOpen?(mk?price(mk.price):'—'):price(p.exitPrice))+'</span>'+
  (isOpen?(mk?'<span>marked '+hm(S.account.markedAt)+' UTC</span>':''):exitChip(p.exitReason))+'<span>held '+dur(held)+'</span>'+
  '<span>'+(isOpen?'opened ':'closed ')+time(isOpen?p.openedAt:p.closedAt,S.asOf)+'</span><span>'+solscan(p.mint,p.symbol)+'</span></div>'+
  (traderText(p.exitReason)?det(k,'Trader’s exit reason ▸','<div class="quote">“'+esc(traderText(p.exitReason))+'”</div>'):'')+'</div>'}

function chart(){const s=S,c=s.curve,start=s.account.startUsd;const W=640,H=220,L=52,R=12,T=12,B=26;
  const x0=s.run.startedAt??(c.realized[0]?.t??s.asOf-3600e3),x1=Math.max(s.run.endsAt??s.asOf,s.asOf);
  const pts=c.realized.concat(c.marked);const now={t:s.asOf,v:s.account.equityUsd};
  let lo=Math.min(start,...pts.map(p=>p.v),now.v),hi=Math.max(start,...pts.map(p=>p.v),now.v);
  if(hi-lo<20){const m=(hi+lo)/2;lo=m-10;hi=m+10}const padv=(hi-lo)*.08;lo-=padv;hi+=padv;
  const X=t=>L+(W-L-R)*(t-x0)/Math.max(1,x1-x0),Y=v=>T+(H-T-B)*(hi-v)/(hi-lo);
  let g='<defs><pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="6" stroke="#222935" stroke-width="3"/></pattern></defs>';
  for(let i=0;i<=3;i++){const v=lo+(hi-lo)*i/3;g+='<line x1="'+L+'" x2="'+(W-R)+'" y1="'+Y(v)+'" y2="'+Y(v)+'" stroke="#222935"/><text x="'+(L-6)+'" y="'+(Y(v)+4)+'" fill="#5C6678" font-size="10" text-anchor="end" font-family="ui-monospace,Menlo,monospace">$'+v.toLocaleString('en-US',{maximumFractionDigits:0})+'</text>'}
  if(x1>s.asOf+60e3){g+='<rect x="'+X(s.asOf)+'" y="'+T+'" width="'+(X(x1)-X(s.asOf))+'" height="'+(H-T-B)+'" fill="url(#hatch)"/>'+
    '<text x="'+((X(s.asOf)+X(x1))/2)+'" y="'+(T+14)+'" fill="#5C6678" font-size="10" text-anchor="middle">'+(s.run.ended?'':'not yet visible ('+s.delayMin+'m delay)')+'</text>'}
  for(let t=x0;t<=x1+1;t+=6*3600e3){g+='<text x="'+X(t)+'" y="'+(H-8)+'" fill="#5C6678" font-size="10" text-anchor="middle" font-family="ui-monospace,Menlo,monospace">'+hm(t)+'</text>'}
  g+='<line x1="'+L+'" x2="'+(W-R)+'" y1="'+Y(start)+'" y2="'+Y(start)+'" stroke="#8B95A7" stroke-dasharray="4 4"/><text x="'+(W-R)+'" y="'+(Y(start)-4)+'" fill="#8B95A7" font-size="10" text-anchor="end">'+money(start,0)+' start</text>';
  if(c.realized.length){let d='M'+X(c.realized[0].t)+' '+Y(c.realized[0].v);for(const p of c.realized.slice(1))d+=' H'+X(p.t)+' V'+Y(p.v);d+=' H'+X(s.asOf);
    g+='<path d="'+d+'" fill="none" stroke="#E6EAF0" stroke-width="2"/>';
    let prev=start;for(const p of c.realized.slice(1)){g+='<line x1="'+X(p.t)+'" x2="'+X(p.t)+'" y1="'+(H-B)+'" y2="'+(H-B-5)+'" stroke="'+(p.v>prev?'#34D399':'#F87171')+'"/>';prev=p.v}}
  if(c.marked.length){g+='<path d="M'+c.marked.map(p=>X(p.t)+' '+Y(p.v)).join(' L')+'" fill="none" stroke="#7AA7FF" stroke-width="1" stroke-dasharray="3 3"/>';
    for(const p of c.marked)g+='<circle cx="'+X(p.t)+'" cy="'+Y(p.v)+'" r="2.5" fill="#7AA7FF"/>'}
  g+='<line id="xh" y1="'+T+'" y2="'+(H-B)+'" stroke="#2E3746" visibility="hidden"/><rect id="hit" x="'+L+'" y="0" width="'+(W-L-R)+'" height="'+H+'" fill="transparent"/>';
  const desc='Equity '+money(s.account.equityUsd)+' at '+utc(s.asOf)+'; start '+money(start)+'; '+c.realized.length+' realized points, '+c.marked.length+' marked snapshots.';
  const note=!c.realized.length||c.realized.length<2?'<div class="empty">No trades closed before the watermark yet.</div>':'';
  const mnote=!c.marked.length?'<div class="empty">'+(c.firstSnapshotAt?'Marked snapshots appear from '+utc(c.firstSnapshotAt+s.delayMin*60e3)+' (recorded '+hm(c.firstSnapshotAt)+' UTC, shown after the delay). Realized steps only until then.':'No marked snapshot recorded yet.')+'</div>':'';
  $('chart').innerHTML='<svg viewBox="0 0 '+W+' '+H+'" role="img" aria-label="Equity curve"><title>Equity curve</title><desc>'+esc(desc)+'</desc>'+g+'</svg><div class="tip" id="tip"></div>'+
    '<div class="legend"><span><svg width="18" height="8"><line x1="0" x2="18" y1="4" y2="4" stroke="#E6EAF0" stroke-width="2"/></svg> Realized (closed trades)</span><span><svg width="18" height="8"><circle cx="9" cy="4" r="2.5" fill="#7AA7FF"/></svg> Marked (open positions at price)</span></div>'+note+mnote;
  const all=c.realized.map(p=>({...p,k:'realized'})).concat(c.marked.map(p=>({...p,k:'marked'}))).sort((a,b)=>a.t-b.t);
  const svg=$('chart').querySelector('svg'),hit=$('hit'),xh=$('xh'),tip=$('tip');
  const move=e=>{if(!all.length)return;const r=svg.getBoundingClientRect();const sx=(e.clientX-r.left)*W/r.width;const t=x0+(sx-L)*(x1-x0)/(W-L-R);
    let best=all[0];for(const p of all)if(Math.abs(p.t-t)<Math.abs(best.t-t))best=p;
    xh.setAttribute('x1',X(best.t));xh.setAttribute('x2',X(best.t));xh.setAttribute('visibility','visible');
    tip.style.display='block';tip.style.left=(X(best.t)*r.width/W)+'px';tip.style.top=(Y(best.v)*r.height/H)+'px';tip.textContent=hm(best.t)+' UTC · '+money(best.v)+' · '+best.k};
  hit.addEventListener('pointermove',move);hit.addEventListener('pointerdown',move);
  hit.addEventListener('pointerleave',()=>{tip.style.display='none';xh.setAttribute('visibility','hidden')})}

function render(){const s=S,a=s.account;
  $('mode').className='pill '+(s.mode==='real'?'real':'paper');$('mode').textContent=s.mode==='real'?'Real money (capped)':'Paper · no real money';
  $('delaytxt').textContent=s.delayMin?(s.delayMin%60===0?s.delayMin/60+'h':s.delayMin+'m')+' delayed':'live';
  document.querySelectorAll('.delaymin').forEach(e=>e.textContent=s.delayMin);
  $('asof').textContent='As of '+utc(s.asOf)+(s.delayMin?' ('+($('delaytxt').textContent)+')':'');
  $('foot-asof').textContent='As of '+iso(s.asOf).slice(0,16).replace('T',' ')+' UTC'+(s.delayMin?' ('+$('delaytxt').textContent+')':'');
  const r=s.run;if(r.startedAt){const h=Math.min(r.hours,Math.max(1,Math.floor((s.asOf-r.startedAt)/3600e3)+1));
    $('runtxt').textContent=r.ended?'Run complete · '+r.hours+' of '+r.hours+' hours · ended '+utc(r.endsAt):r.hours+'h paper run · hour '+h+' of '+r.hours+' · '+dur(s.asOf-r.startedAt)+' shown · ends '+utc(r.endsAt);
    $('runbar').style.width=Math.min(100,100*(s.asOf-r.startedAt)/(r.endsAt-r.startedAt))+'%';
    $('runline').textContent=r.ended?'run complete':'hour '+h+' of '+r.hours}
  const eqd=a.equityUsd-a.startUsd;$('equity').textContent=money(a.equityUsd);$('equity').className='eq '+cls(eqd);
  $('delta').innerHTML='<span class="'+cls(eqd)+'">'+pct(eqd*100/a.startUsd)+arrow(eqd)+'</span>';$('startcap').textContent=money(a.startUsd,0);
  $('basis').textContent=a.unrealizedUsd==null?'open positions at cost (no mark yet)':'open positions marked '+hm(a.markedAt)+' UTC'+(a.unmarked?' · '+a.unmarked+' at cost':'');
  const n=a.wins+a.losses,openN=s.open.length;
  $('kpis').innerHTML=[
    ['Realized P&L','<span class="'+cls(a.realizedUsd)+'">'+signed(a.realizedUsd)+arrow(a.realizedUsd)+'</span>',n+' closed trades'],
    ['Unrealized P&L',a.unrealizedUsd==null?'<span class="mute">—</span>':'<span class="'+cls(a.unrealizedUsd)+'">'+signed(a.unrealizedUsd)+arrow(a.unrealizedUsd)+'</span>',a.unrealizedUsd==null?'awaiting first delayed mark':'marked '+hm(a.markedAt)+' UTC'],
    ['Wins / losses',a.wins+' / '+a.losses,'<div class="wl"><i style="width:'+(n?100*a.wins/n:0)+'%"></i></div>'],
    ['Open',openN+' / '+s.rails.maxOpenPositions,money(a.openCostUsd)+' at cost'],
    ['Cash',money(a.cashUsd),'paper'],
    ['Cage refused',int(s.lanes.spot.refused+s.lanes.stock.refused+s.lanes.perp.refused),'of '+int(s.lanes.spot.proposals+s.lanes.stock.proposals+s.lanes.perp.proposals)+' proposals']
  ].map(([k,v,sub])=>'<div class="kpi"><div class="k">'+k+'</div><div class="v num">'+v+'</div><div class="s">'+sub+'</div></div>').join('');
  chart();
  // decision of the hour: a refusal in the last hour of the window if any (it shows the rails working), else the newest decision
  const hr=s.decisions.filter(d=>d.proposal.createdAt>=s.asOf-3600e3);const dh=hr.find(d=>d.verdict&&!d.verdict.allowed)||s.decisions[0];
  if(!dh){$('doh').innerHTML='<h2 id="h-doh">Decision of the hour</h2><div class="empty">No trader decisions before the watermark yet.</div>'}else{
    const p=dh.proposal,v=dh.verdict,sym=dh.symbol||'';const pos=s.open.concat(s.closed).find(x=>x.candidateId===p.candidateId&&x.openedAt>=p.createdAt-5e3&&x.openedAt<=p.createdAt+120e3);
    const out=p.action==='enter'&&v&&v.allowed&&pos?(pos.status==='open'?'Still open at the watermark':'Closed · '+(exitChip(pos.exitReason))+' · <span class="num '+cls(pos.pnlUsd)+'">'+signed(pos.pnlUsd)+'</span>'):'';
    $('doh').innerHTML='<h2 id="h-doh">'+(hr.includes(dh)?'Decision of the hour':'Latest decision')+' <b>'+time(p.createdAt,s.asOf)+' · '+esc(p.action.toUpperCase())+' '+esc(sym)+' · '+money(p.sizeUsd)+'</b></h2>'+
      '<div class="quote" style="font-size:15px;line-height:23px">“'+esc((p.reason||'').length>280&&!openKeys.has('doh')?(p.reason.slice(0,280)+'…'):p.reason)+'”</div>'+
      '<div class="r1">'+verdictChip(v)+(v?'<span>'+esc(codeLabel(v.code)||v.code)+'</span><span class="mono mute" style="font-size:12px">code '+esc(v.code)+(v.detail?' · '+esc(v.detail):'')+'</span>':'')+'<span class="right">'+out+'</span></div>'+
      evidence(dh.evidence)+'<div class="faint" style="font-size:12px;margin-top:6px">Trader reasoning is model output, shown unedited. The Cage decides.</div>'}
  // open positions
  $('opencount').textContent=openN+' of '+s.rails.maxOpenPositions;
  $('open').innerHTML=openN?s.open.map(p=>posRow(p,true)).join(''):'<div class="empty">No open positions at the watermark.</div>';
  // decisions
  const refusedN=s.decisions.filter(d=>d.verdict&&!d.verdict.allowed).length;
  $('deccount').textContent='Cage refused '+refusedN+' of the last '+s.decisions.length;
  const dN=showAll.dec?s.decisions.length:(matchMedia('(max-width:599px)').matches?3:6);
  $('decisions').innerHTML=(s.decisions.length?s.decisions.slice(0,dN).map(decisionRow).join(''):'<div class="empty">No proposals before the watermark yet.</div>')+
    (s.decisions.length>dN?'<div class="more"><button class="btn" data-more="dec">Show '+(s.decisions.length-dN)+' more</button></div>':'');
  // lanes
  const L=s.lanes,lanes=[['spot','Spot',[['Found',L.spot.found],['Passed scout checks',L.spot.verified],['Entered',L.spot.entered],['Closed',L.spot.closed]],'Scout rejections: '+int(L.spot.rejected)],
    ['stock','Stocks',[['Found',L.stock.found],['Proposals',L.stock.proposals],['Entered',L.stock.entered],['Closed',L.stock.closed]],'Price-gap rejections: '+int(L.stock.priceGapRejects)],
    ['perp','Perps',[['Found',L.perp.found],['Proposals',L.perp.proposals],['Entered',L.perp.entered],['Closed',L.perp.closed]],L.perp.entered?'':'Scanning: most CoinGecko derivatives venues aren’t on Solana, so the trader skips them.']];
  $('lanes').innerHTML=lanes.map(([k,name,rows,note])=>{const l=L[k];const mx=Math.log10(Math.max(10,...rows.map(r=>r[1]))+1);
    return'<div class="card lane"><h2>'+name+' <b class="mute" style="font-weight:400">'+l.open+' open</b><span class="grow"></span><span class="big '+cls(l.realizedUsd)+'" title="realized P&L">'+signed(l.realizedUsd)+'</span></h2>'+
    '<div class="funnel">'+rows.map(([lab,v])=>'<div class="fr"><span class="mute">'+lab+'</span><span class="b"><i style="width:'+(v?Math.max(2,100*Math.log10(v+1)/mx):0)+'%"></i></span><span class="n">'+int(v)+'</span></div>').join('')+'</div>'+
    '<div class="r2"><span>Cage '+int(l.allowed)+' allowed · '+int(l.refused)+' refused</span><span>'+esc(note)+'</span><span class="faint">bars: log scale</span></div></div>'}).join('');
  // closed
  $('closedcount').textContent=a.wins+'W / '+a.losses+'L';const cN=showAll.closed?s.closed.length:5;
  $('closed').innerHTML=(s.closed.length?s.closed.slice(0,cN).map(p=>posRow(p,false)).join(''):'<div class="empty">No closed trades before the watermark yet.</div>')+
    (s.closed.length>cN?'<div class="more"><button class="btn" data-more="closed">Show all '+s.closed.length+'</button></div>':'');
  // api usage
  const c=s.calls;if(!c){$('apitotal').textContent='';$('api').innerHTML='<div class="empty">First delayed reading appears '+(s.curve.firstSnapshotAt?'at '+utc(s.curve.firstSnapshotAt+s.delayMin*60e3):'one delay after the recorder starts')+'.</div>'}else{
    $('apitotal').textContent=int(c.total)+' calls on '+c.day+' (UTC) · '+s.coingeckoTier;const top=showAll.api?c.rows:c.rows.slice(0,6),mx=c.rows[0]?.calls||1;
    $('api').innerHTML='<div class="funnel">'+top.map(r=>'<div class="fr"><span class="lbl" title="'+esc(r.endpoint)+'">'+esc(r.endpoint.replace('/onchain/networks/solana','…/solana').replace('/onchain/simple/networks/solana','…/simple/solana'))+'</span><span class="n">'+int(r.calls)+'</span><span class="b"><i style="width:'+(100*r.calls/mx)+'%"></i></span></div>').join('')+'</div>'+
    '<div class="r2"><span>snapshot '+utc(c.at)+'</span><span>'+c.rows.length+' endpoints</span></div>'+(c.rows.length>6&&!showAll.api?'<div class="more"><button class="btn" data-more="api">All endpoints</button></div>':'')}
  learning(s.learning);
  // how it works + rails
  const R=s.rails;$('model').textContent=s.model;$('model2').textContent=s.model;$('tier').textContent=s.coingeckoTier==='pro'?'Pro API':'Demo API';
  $('railsline').textContent='max '+money(R.maxPositionUsd,0)+' per position, max '+R.maxOpenPositions+' open, daily loss limit '+money(R.dailyLossLimitUsd,0)+', stop-loss '+R.stopLossPct+'%, take-profit '+R.takeProfitPct+'%, max hold '+R.maxHoldMin+'m';
  const tot=k=>L.spot[k]+L.stock[k]+L.perp[k];
  $('funnelline').textContent='So far: '+int(tot('found'))+' candidates found → '+int(L.spot.verified)+' spot tokens passed scout checks → '+int(tot('proposals'))+' trader proposals → '+int(tot('entered'))+' paper entries → '+int(tot('closed'))+' closed.';
  $('rails').innerHTML='<table>'+[['Max position',money(R.maxPositionUsd,0)],['Max open positions',R.maxOpenPositions],['Daily loss limit',money(R.dailyLossLimitUsd,0)],['Min pool liquidity',money(R.minLiquidityUsd,0)],
    ['Min GeckoTerminal score',R.minGtScore],['Max price gap',R.maxPriceGapBps+' bps'],['Stop-loss',R.stopLossPct+'%'],['Take-profit',R.takeProfitPct+'%'],['Max hold',R.maxHoldMin+' min'],['Kill switch',R.killSwitch?'ON':'off'],
    ['Scout rejections (spot)',int(L.spot.rejected)],['Trader skips',int(s.trader.skips)],['Malformed LLM outputs blocked',int(s.trader.invalidOutputs)],['Cage refusals',int(tot('refused'))]]
    .map(([k,v])=>'<tr><td>'+k+'</td><td class="n num">'+v+'</td></tr>').join('')+'</table>';
  if(openKeys.has('rails'))$('railsec').open=true}

const SEV={block:['no','BLOCK'],avoid:['sl','AVOID'],prefer:['ok','PREFER']};
function learning(g){const sc=g.scorecard,P=g.progression,last=P.at(-1);
  $('learnline').textContent=g.reflectedAt?g.lessons.length+' active lessons · '+int(g.reflections)+' reflections · last '+utc(g.reflectedAt,S.asOf):'';
  if(!g.reflectedAt&&!P.length){$('learnkpis').innerHTML='<div class="empty">No reflections before the watermark yet.</div>';$('learnchart').innerHTML='';$('lessons').innerHTML='';return}
  const r10=last?last.last10WinRate:null,wr=last?last.winRate:null;
  const k=[['Win rate',wr==null?'—':Math.round(wr*100)+'%',last?last.trades+' closed trades':''],
    ['Last 10 win rate',r10==null?'—':Math.round(r10*100)+'%',r10!=null&&wr!=null?(r10>wr?'improving':r10<wr?'below average':'flat'):''],
    ['Expectancy',last?signed(last.expectancyUsd):'—','per trade'],
    ['Avg win / loss',sc?signed(sc.avgWinUsd)+' / '+signed(sc.avgLossUsd):'—',sc&&sc.profitFactor!=null?'profit factor '+sc.profitFactor:''],
    ['Active lessons',int(g.lessons.length),g.lessons.filter(l=>l.severity==='block').length+' block · '+g.lessons.filter(l=>l.severity==='avoid').length+' avoid'],
    ['Cooldown replay',g.cooldownReplay?int(g.cooldownReplay.blocked)+' re-entries':'—',g.cooldownReplay?'would have saved '+signed(-g.cooldownReplay.blockedPnlUsd):'']];
  $('learnkpis').innerHTML=k.map(([a,b,c])=>'<div class="kpi"><div class="k">'+a+'</div><div class="v">'+esc(b)+'</div><div class="s">'+esc(c)+'</div></div>').join('');
  if(P.length>1){const W=480,H=160,L=36,R=8,T=8,B=20,t0=P[0].t,t1=P.at(-1).t||t0+1,x=t=>L+(W-L-R)*(t-t0)/Math.max(1,t1-t0),y=v=>T+(H-T-B)*(1-v);
    const line=(f,col,dash)=>'<polyline fill="none" stroke="'+col+'" stroke-width="2"'+(dash?' stroke-dasharray="4 3"':'')+' points="'+P.map(p=>x(p.t).toFixed(1)+','+y(f(p)).toFixed(1)).join(' ')+'"/>';
    let g2=[0,.5,1].map(v=>'<line x1="'+L+'" x2="'+(W-R)+'" y1="'+y(v)+'" y2="'+y(v)+'" stroke="#222935"/><text x="'+(L-6)+'" y="'+(y(v)+4)+'" text-anchor="end" font-size="11" fill="#8B95A7">'+v*100+'%</text>').join('');
    g2+=line(p=>p.winRate,'#7AA7FF')+line(p=>p.last10WinRate,'#34D399',true);
    g2+='<text x="'+L+'" y="'+(H-4)+'" font-size="11" fill="#8B95A7">'+esc(utc(t0,S.asOf))+'</text><text x="'+(W-R)+'" y="'+(H-4)+'" text-anchor="end" font-size="11" fill="#8B95A7">'+esc(utc(t1,S.asOf))+'</text>';
    $('learnchart').innerHTML='<svg viewBox="0 0 '+W+' '+H+'" role="img" aria-label="Win rate over closed trades"><title>Win rate progression</title>'+g2+'</svg><div class="legend"><span><span style="color:#7AA7FF">━</span> cumulative win rate</span><span><span style="color:#34D399">┅</span> last 10 trades</span></div>'}
  else $('learnchart').innerHTML='';
  $('lessons').innerHTML=g.lessons.length?g.lessons.map(l=>{const c=SEV[l.severity]||['','?'];
    return'<div class="row"><div class="r1"><span class="chip '+c[0]+'">'+c[1]+'</span> <span class="chip k">'+esc(l.id)+'</span> <span class="chip">'+esc(l.market)+'</span></div><div class="r2"><span>'+esc(l.text)+'</span></div><div class="r2 faint"><span>evidence: '+l.trades+' trades · '+l.wins+'W/'+l.losses+'L · '+signed(l.pnlUsd)+'</span><span>since '+utc(l.createdAt,S.asOf)+'</span></div></div>'}).join('')
    :'<div class="empty">No lessons yet: the agent learns after 6 closed trades with a repeated pattern.</div>'}

document.addEventListener('click',e=>{const b=e.target.closest('[data-more]');if(b){showAll[b.dataset.more]=true;render()}});
$('railsec').dataset.k='rails';
$('copy').addEventListener('click',async()=>{if(!S)return;const a=S.account,r=S.run,h=r.startedAt?Math.min(r.hours,Math.floor((S.asOf-r.startedAt)/3600e3)+1):null;
  const txt='Hydra-lite paper run'+(h?', hour '+h+'/'+r.hours:'')+': equity '+money(a.equityUsd)+' ('+pct((a.equityUsd-a.startUsd)*100/a.startUsd)+'), '+(S.lanes.spot.entered+S.lanes.stock.entered+S.lanes.perp.entered)+' trades, '+a.wins+'W/'+a.losses+'L, Cage refused '+(S.lanes.spot.refused+S.lanes.stock.refused+S.lanes.perp.refused)+'. Autonomous Solana long-tail agent on CoinGecko API data. 1h delayed. github.com/needsmorergb/HYDRA-Lite';
  try{await navigator.clipboard.writeText(txt);$('copy').textContent='Copied'}catch{$('copy').textContent='Copy failed'}setTimeout(()=>$('copy').textContent='Copy summary',1200)});

function freshness(){const b=$('banner'),dot=$('dot'),f=$('fresh');if(!S){f.textContent='loading…';return}
  if(S.run.ended){dot.className='dot';f.textContent='run finished'}
  else{const lag=(Date.now()-S.asOf)/60000,quiet=S.decisions[0]?(S.asOf-S.decisions[0].proposal.createdAt)/60000:null;
    dot.className='dot '+(fails?'err':quiet!=null&&quiet>15?'quiet':'live');f.textContent=fails?'offline':quiet!=null&&quiet>15?'quiet '+Math.round(quiet)+'m':'running';
    if(lag>S.delayMin+15&&!fails){b.className='banner on warn';b.textContent='Delayed more than usual ('+Math.round(lag)+' min).'}}
  if(fails){b.className='banner on err';b.textContent='Couldn’t refresh. Showing data as of '+utc(S.asOf)+'. Retrying in 30s.'}else if(!(Date.now()-S.asOf>(S.delayMin+15)*60e3))b.className='banner'}
async function load(){if(document.hidden)return;try{const r=await fetch('api/state',{cache:'no-store',credentials:'same-origin'});if(!r.ok)throw new Error(r.status);
  S=await r.json();fails=0;lastOk=Date.now();render()}catch(e){fails++}freshness()}
load();setInterval(load,30000);document.addEventListener('visibilitychange',()=>{if(!document.hidden)load()});
</script></body></html>`;
