// Single-file dashboard. All dynamic text goes through esc(): token names and symbols come from chain data and are untrusted.
export const PAGE = /* html */ `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Hydra-lite</title>
<style>
:root{--bg:#0b0f14;--panel:#121922;--line:#1f2a36;--text:#e6edf3;--mute:#8b98a5;--up:#3fb950;--down:#f85149;--warn:#d29922;--acc:#58a6ff}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.45 ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
header{display:flex;align-items:center;gap:12px;padding:16px 24px;border-bottom:1px solid var(--line)}
h1{font-size:18px;margin:0;letter-spacing:.3px}h2{font-size:13px;text-transform:uppercase;letter-spacing:.8px;color:var(--mute);margin:0 0 10px}
.badge{padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600;border:1px solid var(--line)}
.paper{color:var(--acc);border-color:var(--acc)}.real{color:var(--warn);border-color:var(--warn)}.kill{color:var(--down);border-color:var(--down)}
main{display:grid;grid-template-columns:repeat(12,1fr);gap:16px;padding:16px 24px}
section{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px;min-width:0}
.s12{grid-column:span 12}.s8{grid-column:span 8}.s6{grid-column:span 6}.s4{grid-column:span 4}
@media(max-width:1000px){.s8,.s6,.s4{grid-column:span 12}}
.tiles{display:grid;grid-template-columns:repeat(5,1fr);gap:12px}.tile .v{font-size:22px;font-weight:600;font-variant-numeric:tabular-nums}.tile .k{color:var(--mute);font-size:12px}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--mute);font-weight:500;font-size:12px}td.n{text-align:right}
.up{color:var(--up)}.down{color:var(--down)}.mute{color:var(--mute)}.mint{font:11px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--mute);word-break:break-all}
a{color:var(--acc);text-decoration:none}a:hover{text-decoration:underline}
.ok{color:var(--up);font-weight:600}.no{color:var(--down);font-weight:600}
.reason{color:var(--mute);font-size:12px;margin-top:2px}
footer{padding:12px 24px 24px;color:var(--mute);font-size:12px}
.tabs button{background:none;border:1px solid var(--line);color:var(--mute);padding:4px 10px;border-radius:6px;cursor:pointer;margin-right:6px}
.tabs button.on{color:var(--text);border-color:var(--acc)}
</style></head><body>
<header><h1>HYDRA-lite</h1><span id="mode" class="badge"></span><span id="kill"></span>
<span class="mute" id="meta"></span><span style="flex:1"></span>
<a id="attr" target="_blank" rel="noopener"></a></header>
<main>
<section class="s12"><div class="tiles" id="tiles"></div></section>
<section class="s8"><h2>Decisions: HYDRA proposes, the cage decides</h2><table id="decisions"></table></section>
<section class="s4"><h2>Rails (hard, code-enforced)</h2><table id="rails"></table></section>
<section class="s12"><h2>Open positions</h2><table id="open"></table></section>
<section class="s12"><h2>Scout candidates</h2><div class="tabs" id="tabs"></div><table id="cands"></table></section>
<section class="s6"><h2>Closed positions</h2><table id="closed"></table></section>
<section class="s6"><h2>Activity</h2><table id="events"></table></section>
<section class="s12"><h2>CoinGecko API calls today</h2><table id="calls"></table></section>
</main>
<footer>Paper results are simulated fills priced from live Jupiter quotes; they are not real trades. Real mode, when enabled, is capped per trade and per day.
<span id="attr2"></span></footer>
<script>
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const usd=(v,d=2)=>v==null?'--':(v<0?'-':'')+'$'+Math.abs(v).toLocaleString(undefined,{minimumFractionDigits:d,maximumFractionDigits:d});
const px=v=>v==null?'--':v>=1?usd(v,4):'$'+Number(v).toPrecision(4);
const cls=v=>v>0?'up':v<0?'down':'';
const ago=t=>{const s=Math.max(0,(Date.now()-t)/1000);return s<60?Math.round(s)+'s':s<3600?Math.round(s/60)+'m':Math.round(s/3600)+'h'};
const KIND={spot:'Spot',stock:'Tokenized Stock',perp:'Perp'};
const coin=(sym,name,mint,market)=>'<b>'+esc(sym)+'</b> <span class="mute">'+esc(name||'')+'</span>'+
  (mint?'<div class="mint"><a target="_blank" rel="noopener" href="https://solscan.io/token/'+encodeURIComponent(mint)+'">'+esc(mint)+'</a></div>':'')+
  (market?'<div class="mint">'+esc(market)+'</div>':'');
let tab='spot',last=null;
function rows(el,head,body){document.getElementById(el).innerHTML='<tr>'+head.map(h=>'<th>'+h+'</th>').join('')+'</tr>'+(body.length?body.join(''):'<tr><td class="mute" colspan="'+head.length+'">--</td></tr>')}
function render(s){
  last=s;
  const m=document.getElementById('mode');m.textContent=s.mode==='real'?'REAL (capped)':'PAPER';m.className='badge '+(s.mode==='real'?'real':'paper');
  document.getElementById('kill').innerHTML=s.rails.killSwitch?'<span class="badge kill">KILL SWITCH ON</span>':'';
  document.getElementById('meta').textContent='trader '+s.model+' · CoinGecko '+s.coingeckoTier;
  for(const id of ['attr','attr2']){const a=document.getElementById(id);a.innerHTML='<a target="_blank" rel="noopener" href="'+esc(s.attribution.url)+'">'+esc(s.attribution.text)+'</a>'}
  const a=s.account,eq=a.cashUsd+a.openUsd;
  document.getElementById('tiles').innerHTML=[['Equity (paper, at cost)',usd(eq)],['Cash',usd(a.cashUsd)],['Realized P&L','<span class="'+cls(a.realizedUsd)+'">'+usd(a.realizedUsd)+'</span>'],['Open positions',s.open.length],['Wins / losses',a.wins+' / '+a.losses]]
    .map(([k,v])=>'<div class="tile"><div class="k">'+k+'</div><div class="v">'+v+'</div></div>').join('');
  rows('decisions',['When','Proposal','Cage'],s.decisions.map(({proposal:p,verdict:v})=>{
    const c=s.candidates.spot.concat(s.candidates.stock,s.candidates.perp).find(x=>x.id===p.candidateId);
    return '<tr><td class="mute">'+ago(p.createdAt)+'</td><td><b>'+esc(p.action.toUpperCase())+' '+esc(p.side)+'</b> '+usd(p.sizeUsd)+' · '+
    (c?coin(c.symbol,c.name,c.mint,c.perpMarket):esc(p.candidateId))+'<div class="reason">'+esc(p.reason)+'</div></td><td>'+
    (v?(v.allowed?'<span class="ok">ALLOWED</span>':'<span class="no">REFUSED</span>')+'<div class="reason">'+esc(v.code)+': '+esc(v.detail)+'</div>':'<span class="mute">pending</span>')+'</td></tr>'}));
  const r=s.rails;
  rows('rails',['Rail','Value'],[['Max position',usd(r.maxPositionUsd,0)],['Max open positions',r.maxOpenPositions],['Daily loss halt',usd(r.dailyLossLimitUsd,0)],['Min liquidity',usd(r.minLiquidityUsd,0)],['Min GT score',r.minGtScore],['Max price gap vs CoinGecko',r.maxPriceGapBps+' bps'],['Stop / take profit',r.stopLossPct+'% / '+r.takeProfitPct+'%'],['Time stop',r.maxHoldMin+' min']].map(([k,v])=>'<tr><td>'+k+'</td><td class="n">'+v+'</td></tr>'));
  rows('open',['Asset','Kind','Side','Mode','Size','Entry','Opened'],s.open.map(p=>'<tr><td>'+coin(p.symbol,'',p.mint,p.perpMarket)+'</td><td>'+KIND[p.kind]+'</td><td>'+esc(p.side)+'</td><td>'+esc(p.mode)+(p.entryTx?' <a target="_blank" rel="noopener" href="https://solscan.io/tx/'+encodeURIComponent(p.entryTx)+'">tx</a>':'')+'</td><td class="n">'+usd(p.sizeUsd)+'</td><td class="n">'+px(p.entryPrice)+'</td><td class="mute">'+ago(p.openedAt)+'</td></tr>'));
  rows('closed',['Asset','Side','P&L','Exit'],s.closed.map(p=>'<tr><td>'+coin(p.symbol,'',p.mint,p.perpMarket)+'</td><td>'+esc(p.side)+'</td><td class="n '+cls(p.pnlUsd)+'">'+usd(p.pnlUsd)+'</td><td class="mute">'+esc(p.exitReason)+'</td></tr>'));
  rows('events',['When','Unit','Event'],s.events.slice(0,25).map(e=>'<tr><td class="mute">'+ago(e.at)+'</td><td>'+esc(e.unit)+'</td><td>'+esc(e.kind)+'<div class="reason">'+esc(JSON.stringify(e.body).slice(0,160))+'</div></td></tr>'));
  rows('calls',['Endpoint','Calls'],s.coingeckoCallsToday.map(c=>'<tr><td class="mint">'+esc(c.endpoint)+'</td><td class="n">'+c.calls+'</td></tr>'));
  document.getElementById('tabs').innerHTML=['spot','stock','perp'].map(k=>'<button class="'+(k===tab?'on':'')+'" data-k="'+k+'">'+KIND[k]+' ('+s.candidates[k].length+')</button>').join('');
  rows('cands',['Asset','Status','Score','Price','Liquidity','Vol 24h','Scout','Seen'],s.candidates[tab].map(c=>'<tr><td>'+coin(c.symbol,c.name,c.mint,c.perpMarket)+'</td><td>'+
    (c.status==='rejected'?'<span class="no">rejected</span><div class="reason">'+esc(c.rejectReason)+'</div>':esc(c.status))+'</td><td class="n">'+Math.round(c.score)+'</td><td class="n">'+px(c.priceUsd)+'</td><td class="n">'+usd(c.liquidityUsd,0)+'</td><td class="n">'+usd(c.volume24hUsd,0)+'</td><td class="mute">'+esc(c.source)+'</td><td class="mute">'+ago(c.updatedAt)+'</td></tr>'));
}
document.addEventListener('click',e=>{const k=e.target?.dataset?.k;if(k){tab=k;if(last)render(last)}});
async function tick(){try{render(await (await fetch('/api/state')).json())}catch(e){}}
tick();setInterval(tick,5000);
</script></body></html>`;
