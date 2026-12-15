import { ATTRIBUTION, ATTRIBUTION_URL } from '../coingecko/client.js';
import { CREST_MARK_PNG, FAVICON_PNG } from './brand-assets.js';
import { REPO_URL } from './view.js';

// Single-file dashboard, no external assets. All dynamic text goes through esc(): token names, symbols and trader
// reasons come from chain data or model output and are untrusted. Every number renders from api/state; no copy hardcodes one.
// Every URL the page uses for its own routes is relative to where it is mounted (/, /lite, /lite/ behind a proxy).

/** The one brand lockup (header and footer): mark, HYDRA-LITE wordmark, subtitle. */
const LOCKUP =
  '<span class="brand"><span class="mark" aria-hidden="true"></span>' +
  '<span class="lock"><span class="word">HYDRA-LITE</span><span class="sub"><span aria-hidden="true">// </span>by HYDRA · Solana Autonomous Swarm</span></span></span>';

const TITLE = 'HYDRA-Lite · Solana Autonomous Swarm (paper) · 1h delayed';
const DESCRIPTION =
  'Open-source autonomous swarm trading Solana long-tail tokens on CoinGecko API data. Scouts propose, an LLM trader decides, a deterministic cage gates every entry. Paper money, every trade and verdict shown 1 hour delayed.';

const ext = (href: string, cls: string, body: string) => `<a class="${cls}" href="${href}" target="_blank" rel="noopener noreferrer">${body}</a>`;

// Founder live (0m delay) markup and script. Only a private, password-gated dashboard is ever sent these; the public
// page carries no live control, no live link and no live request at all.
const FOUNDER_CONTROLS = `
  <span class="pill flive" id="livebadge" hidden title="Founder-only view: real time, no delay. Never shown on the public dashboard."><span class="dot live" aria-hidden="true"></span>Founder live · 0m delay</span>
  <div class="seg" id="seg" role="group" aria-label="Data delay" hidden><button type="button" data-live="0" aria-pressed="true">1h Delayed (Public)</button><button type="button" data-live="1" aria-pressed="false">Live (Founder)</button></div>`;
const FOUNDER_SCRIPT = `
// Founder live is a request, never a client decision: the server serves it only on a private, authenticated dashboard.
let LIVE=new URLSearchParams(location.search).get('live')==='1';
const liveQ=()=>LIVE?'?live=1':'';
function setLive(v){if(v===LIVE)return;LIVE=v;history.replaceState(null,'',v?'?live=1':location.pathname);load()}
function liveView(s){if(LIVE&&!s.live){LIVE=false;history.replaceState(null,'',location.pathname)}
  $('seg').hidden=!s.founder;$('livebadge').hidden=!s.live;
  document.querySelectorAll('#seg button').forEach(b=>b.setAttribute('aria-pressed',String((b.dataset.live==='1')===s.live)))}
document.addEventListener('click',e=>{const lv=e.target.closest('[data-live]');if(lv)setLive(lv.dataset.live==='1')});`;
const PUBLIC_SCRIPT = `
// Public dashboard: always delayed. There is no live control here, and the server refuses live for everyone anyway.
const LIVE=false,liveQ=()=>'',liveView=()=>{};`;

const FOUNDER_CSS = `
.seg{display:inline-flex;padding:2px;border-radius:999px;border:1px solid var(--line2);background:rgba(255,255,255,.025);gap:2px}
.seg[hidden]{display:none}
.seg button{all:unset;cursor:pointer;padding:1px 11px;border-radius:999px;font:600 10.5px/20px var(--mono);letter-spacing:.1em;text-transform:uppercase;color:var(--mute);white-space:nowrap;transition:background .14s,color .14s}
.seg button:hover{color:var(--text)}
.seg button:focus-visible{outline:2px solid var(--acc);outline-offset:1px}
.seg button[aria-pressed="true"]{color:var(--bg);background:var(--acc);box-shadow:0 0 18px -4px rgba(75,161,228,.7)}
.seg button[data-live="1"][aria-pressed="true"]{background:var(--warn);box-shadow:0 0 18px -4px rgba(255,170,0,.7)}
.pill.flive{color:#ffd28a;background:var(--warnbg);border-color:var(--warnln);box-shadow:0 0 18px -6px rgba(255,170,0,.8)}
.pill.flive .dot{background:var(--warn)}
body.islive .herocard{--tint:rgba(255,170,0,.18)}
`;

const build = (founder: boolean) => /* html */ `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${TITLE}</title>
<meta name="description" content="${DESCRIPTION}">
<meta name="theme-color" content="#020205"><meta name="color-scheme" content="dark">
<link rel="icon" type="image/png" sizes="32x32" href="${FAVICON_PNG}">
<meta property="og:type" content="website"><meta property="og:site_name" content="HYDRA">
<meta property="og:title" content="${TITLE}">
<meta property="og:description" content="${DESCRIPTION}">
<meta name="twitter:card" content="summary"><meta name="twitter:title" content="${TITLE}">
<meta name="twitter:description" content="${DESCRIPTION}">
<style>
:root{--bg:#020205;--bg2:#030409;--s1:#0a0c14;--s2:#11141f;--s3:#171b28;--well:#04050b;
--line:rgba(150,170,255,.09);--line2:rgba(150,170,255,.17);--line-soft:rgba(255,255,255,.05);--glow:rgba(75,161,228,.35);
--text:#f6f7fa;--mute:rgba(246,247,250,.62);--faint:rgba(246,247,250,.5);
--gain:#00ff9d;--gainbg:rgba(0,255,157,.08);--gainln:rgba(0,255,157,.32);--loss:#ff2a5f;--lossbg:rgba(255,42,95,.09);--lossln:rgba(255,42,95,.36);
--warn:#ffaa00;--warnbg:rgba(255,170,0,.09);--warnln:rgba(255,170,0,.42);
--acc:#4BA1E4;--acchi:#A6D2F9;--accdeep:#19579D;--accbg:rgba(75,161,228,.12);--accln:rgba(75,161,228,.45);
--trader:#A6D2F9;--traderbg:rgba(166,210,249,.08);--zero:#c9ccd3;--cg:#8DC63F;
--ui:'Archivo',-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
--mono:'IBM Plex Mono',ui-monospace,"SF Mono",SFMono-Regular,"Cascadia Mono",Menlo,Consolas,"Liberation Mono",monospace;
--r:14px;--r-lg:18px;--max:1440px;--gut:28px;--ease:cubic-bezier(.16,1,.3,1);
--shadow:0 8px 24px rgba(0,0,0,.35),0 1px 0 rgba(255,255,255,.03) inset;--shadow-hi:0 12px 32px rgba(0,0,0,.45),0 1px 0 rgba(255,255,255,.05) inset}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%;background:var(--bg)}
body{margin:0;min-height:100vh;color:var(--text);font:15px/22px var(--ui);-webkit-font-smoothing:antialiased;
background:radial-gradient(1100px 520px at 50% -14%,rgba(75,161,228,.12),transparent 62%),radial-gradient(900px 620px at 100% -6%,rgba(25,87,157,.12),transparent 60%),linear-gradient(180deg,var(--bg2),var(--bg) 40%);background-attachment:fixed}
body::before{content:"";position:fixed;inset:0;pointer-events:none;z-index:0;opacity:.5;background-image:linear-gradient(rgba(150,170,255,.03) 1px,transparent 1px),linear-gradient(90deg,rgba(150,170,255,.03) 1px,transparent 1px);background-size:56px 56px;mask-image:radial-gradient(ellipse at 50% 0%,#000 25%,transparent 70%);-webkit-mask-image:radial-gradient(ellipse at 50% 0%,#000 25%,transparent 70%)}
a{color:var(--acc);text-decoration:none;transition:color .14s var(--ease)}a:hover{color:var(--acchi)}
::selection{background:rgba(75,161,228,.28);color:var(--text)}
:focus-visible{outline:2px solid rgba(75,161,228,.7);outline-offset:2px;border-radius:4px}
.num,td.n,.kpi .v,.mono{font-family:var(--mono);font-variant-numeric:tabular-nums slashed-zero}
.mute{color:var(--mute)}.faint{color:var(--faint)}.up{color:var(--gain)}.down{color:var(--loss)}.flat{color:var(--zero)}
.grow{flex:1}
/* brand lockup: mark + mono wide-tracked wordmark + subtitle (header and footer) */
.brand{display:inline-flex;align-items:center;gap:11px;color:var(--text);min-width:0}
.mark{width:32px;height:32px;flex:none;background:url(${CREST_MARK_PNG}) center/contain no-repeat;filter:drop-shadow(0 0 12px rgba(75,161,228,.35))}
.lock{display:flex;flex-direction:column;min-width:0}
.word{font:700 15px/18px var(--mono);letter-spacing:.24em;font-stretch:112%;color:var(--text);white-space:nowrap}
.sub{font:500 10px/14px var(--mono);letter-spacing:.16em;text-transform:uppercase;color:var(--mute);white-space:nowrap;margin-top:3px}
.eyebrow{display:inline-flex;align-items:center;flex-wrap:wrap;gap:8px;margin:0;font:600 11px/16px var(--mono);letter-spacing:.24em;text-transform:uppercase;color:var(--mute)}
.eyebrow .idx{color:var(--acc);border-right:1px solid var(--line2);padding-right:8px}
/* header: brand row + status row */
.bar{position:sticky;top:0;z-index:20;background:rgba(2,2,5,.86);backdrop-filter:blur(18px) saturate(140%);-webkit-backdrop-filter:blur(18px) saturate(140%);border-bottom:1px solid var(--line)}
.bar::after{content:"";position:absolute;left:0;right:0;bottom:-1px;height:1px;background:linear-gradient(90deg,transparent,rgba(25,87,157,.6) 20%,rgba(75,161,228,.6) 55%,rgba(166,210,249,.5) 80%,transparent)}
.bar .in{position:relative;max-width:var(--max);margin:0 auto;padding:0 var(--gut)}
.top{display:flex;flex-wrap:wrap;align-items:center;gap:10px 16px;min-height:62px;padding:8px 0}
.status{display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px;padding:8px 0 10px;border-top:1px solid var(--line-soft)}
.pill{display:inline-flex;align-items:center;gap:6px;border-radius:999px;padding:1px 10px;font:600 10.5px/20px var(--mono);letter-spacing:.12em;text-transform:uppercase;white-space:nowrap;border:1px solid transparent}
.paper{color:#ffc860;background:var(--warnbg);border-color:var(--warnln)}.real{background:var(--loss);color:#1a0505}
.delay{color:var(--acchi);background:var(--accbg);border-color:var(--accln)}
.asof{font:12px/18px var(--mono);color:var(--mute)}
${founder ? FOUNDER_CSS : ''}.pill[hidden]{display:none}
.livebox{display:inline-flex;align-items:center;gap:7px;padding:1px 10px;border-radius:999px;border:1px solid var(--line2);background:rgba(255,255,255,.02)}
.dot{position:relative;width:8px;height:8px;border-radius:50%;display:inline-block;background:var(--faint)}
.dot.live{background:var(--gain);box-shadow:0 0 10px var(--gain)}.dot.live::after{content:"";position:absolute;inset:-4px;border-radius:50%;border:1.5px solid var(--gain);animation:ping 1.8s cubic-bezier(0,0,.2,1) infinite}
.dot.quiet{background:var(--warn);box-shadow:0 0 8px var(--warn)}.dot.err{background:var(--loss);box-shadow:0 0 8px var(--loss)}
@keyframes ping{0%{transform:scale(.6);opacity:.9}80%,100%{transform:scale(1.8);opacity:0}}
/* CoinGecko credit: the partner's own green as its signifier, never a P&L colour */
.credit{display:inline-flex;align-items:center;gap:8px;font:600 12px/18px var(--mono);letter-spacing:.04em;color:var(--text);padding:6px 13px;border-radius:999px;border:1px solid var(--line2);background:rgba(255,255,255,.03);white-space:nowrap;transition:border-color .14s,box-shadow .14s}
.credit:hover{color:#fff;border-color:rgba(141,198,63,.6);box-shadow:0 0 0 3px rgba(141,198,63,.1)}
.cgdot{width:8px;height:8px;flex:none;border-radius:50%;background:var(--cg);box-shadow:0 0 10px rgba(141,198,63,.55)}
.run{display:flex;align-items:center;gap:10px;font:12px/18px var(--mono);color:var(--mute)}
.prog{width:180px;height:4px;background:rgba(150,170,255,.12);border-radius:2px;overflow:hidden;flex:none}.prog i{display:block;height:100%;background:linear-gradient(90deg,var(--accdeep),var(--acc) 55%,var(--acchi));box-shadow:0 0 10px var(--glow)}
.banner{display:none;position:relative;z-index:1;max-width:var(--max);margin:10px auto 0;padding:8px var(--gut);font-size:13px}.banner.on{display:block}
.banner.warn{color:var(--warn)}.banner.err{color:var(--loss)}
/* layout */
main{position:relative;z-index:1;max-width:var(--max);margin:0 auto;padding:8px var(--gut) 40px;display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:18px}
.card{position:relative;background:linear-gradient(180deg,rgba(23,27,40,.72),rgba(10,12,20,.88));border:1px solid var(--line);border-radius:var(--r);padding:20px;min-width:0;box-shadow:var(--shadow);transition:border-color .26s var(--ease),box-shadow .26s var(--ease)}
.card::before{content:"";position:absolute;inset:0;border-radius:inherit;padding:1px;pointer-events:none;background:linear-gradient(180deg,rgba(170,190,255,.08),transparent 40%);-webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;mask-composite:exclude}
.card:hover{border-color:var(--line2);box-shadow:var(--shadow-hi)}
.c12{grid-column:span 12}.c7{grid-column:span 7}.c5{grid-column:span 5}.c4{grid-column:span 4}.c8{grid-column:span 8}
/* card header: one rhythm everywhere — mono eyebrow label, accent tick, value on the right, hairline below */
h2{position:relative;font:600 11px/16px var(--mono);letter-spacing:.2em;text-transform:uppercase;color:var(--mute);margin:0 0 16px;padding-bottom:12px;border-bottom:1px solid var(--line-soft);display:flex;gap:6px 10px;align-items:center;flex-wrap:wrap}
h2::before{content:"";width:3px;height:12px;border-radius:2px;background:var(--acc);box-shadow:0 0 8px rgba(75,161,228,.6);flex:none}
h2 b{color:var(--text);font:500 12.5px/16px var(--mono);letter-spacing:.01em;text-transform:none}
/* pitch strip */
.pitch{display:grid;grid-template-columns:minmax(0,7fr) minmax(0,5fr);gap:20px 40px;align-items:end;padding:22px 0 8px}
.pitch h1{font:700 clamp(26px,2.7vw,42px)/1.08 var(--ui);font-stretch:118%;letter-spacing:-.022em;margin:12px 0 12px;max-width:30ch;text-wrap:balance}
.pitch .lead{margin:0;font-size:16px;line-height:25px;color:var(--mute);max-width:62ch}
.kpis.statrow{gap:1px;margin:0;background:var(--line);border:1px solid var(--line);border-radius:var(--r);overflow:hidden;box-shadow:var(--shadow)}
.statrow .kpi{border:0;border-radius:0;background:var(--well);padding:14px 16px}.statrow .kpi:hover{background:#070912}
.statrow .kpi .v{font-size:22px;line-height:30px}
/* hero */
.herocard{overflow:hidden;padding:24px;border-radius:var(--r-lg)}
.herocard .glow{position:absolute;inset:-40% -10% auto -10%;height:120%;pointer-events:none;background:radial-gradient(600px 300px at 18% 30%,var(--tint,rgba(75,161,228,.16)),transparent 70%);transition:background .4s}
.herocard.tint-up{--tint:rgba(0,255,157,.12)}.herocard.tint-down{--tint:rgba(255,42,95,.13)}
.wm{position:absolute;right:24px;top:20px;font:600 10.5px/14px var(--mono);letter-spacing:.32em;color:rgba(246,247,250,.16);text-transform:uppercase;pointer-events:none;white-space:nowrap}
.hero{position:relative;display:grid;grid-template-columns:minmax(0,5fr) minmax(0,7fr);gap:28px}
.eq{font:600 56px/60px var(--mono);font-variant-numeric:tabular-nums;letter-spacing:-.04em}
.eq.up{color:#eafff6;text-shadow:0 0 28px rgba(0,255,157,.35)}.eq.down{color:#fff0f3;text-shadow:0 0 28px rgba(255,42,95,.4)}.eq.flat{color:var(--text)}
.delta{display:inline-block;font:600 15px/24px var(--mono);margin-left:10px;padding:2px 10px;border-radius:999px;vertical-align:14px;border:1px solid var(--line2)}
.delta .up{color:var(--gain)}.delta .down{color:var(--loss)}
.delta.up{background:var(--gainbg);border-color:var(--gainln)}.delta.down{background:var(--lossbg);border-color:var(--lossln)}
.cap{font-size:13px;color:var(--mute);margin-top:6px}
.kpis{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin-top:18px}
.kpi{padding:10px 12px;border-radius:10px;background:rgba(255,255,255,.022);border:1px solid var(--line);min-width:0;transition:border-color .2s,background .2s}
.kpi:hover{border-color:var(--line2);background:rgba(255,255,255,.035)}
.kpi .k{font:600 10px/14px var(--mono);letter-spacing:.18em;text-transform:uppercase;color:var(--mute)}
.kpi .v{font-size:18px;line-height:26px;font-weight:600;margin-top:4px}.kpi .s{font-size:12px;color:var(--mute);line-height:16px}
.kpis>.empty{grid-column:1/-1}
.wl,.meter{height:5px;border-radius:3px;background:var(--lossbg);overflow:hidden;margin-top:6px}.wl i,.meter i{display:block;height:100%;border-radius:3px;background:linear-gradient(90deg,#00b872,var(--gain));box-shadow:0 0 8px rgba(0,255,157,.4)}
.meter.acc{background:rgba(150,170,255,.12)}.meter.acc i{background:linear-gradient(90deg,var(--accdeep),var(--acc));box-shadow:0 0 8px var(--glow)}
.cardfoot{position:relative;display:flex;flex-wrap:wrap;align-items:center;gap:6px 16px;margin-top:20px;padding-top:14px;border-top:1px solid var(--line-soft);font-size:12px;color:var(--mute)}
.btn{display:inline-flex;align-items:center;gap:6px;background:rgba(255,255,255,.03);border:1px solid var(--line2);color:var(--text);border-radius:8px;padding:4px 12px;font:600 12px/18px var(--mono);letter-spacing:.02em;cursor:pointer;min-height:32px;transition:border-color .14s,box-shadow .14s,color .14s}
.btn:hover{border-color:var(--accln);box-shadow:0 0 0 3px rgba(75,161,228,.1)}
.btn.done{border-color:var(--gainln);color:var(--gain);box-shadow:0 0 0 3px rgba(0,255,157,.08)}
/* chart */
.chart{position:relative}.chart>svg{width:100%;height:auto;display:block;overflow:visible}.legend{display:flex;gap:6px 16px;font:12px/18px var(--mono);color:var(--mute);margin-top:8px;flex-wrap:wrap}.legend>span{display:inline-flex;align-items:center;gap:6px}
.chart .empty{margin-top:10px}
.tip{position:absolute;z-index:3;pointer-events:none;min-width:168px;background:rgba(10,12,20,.94);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);border:1px solid var(--line2);border-radius:10px;padding:8px 10px;font:12px/18px var(--mono);white-space:nowrap;display:none;transform:translate(-50%,calc(-100% - 14px));box-shadow:0 12px 30px -10px rgba(0,0,0,.8)}
.tip .tt{color:var(--mute);font-size:11px}.tip .tv{font-size:15px;font-weight:600;color:var(--text)}.tip .tk{color:var(--faint);font-size:10.5px;text-transform:uppercase;letter-spacing:.12em}
/* the one empty state: a dashed well, the same in every card */
.empty{display:flex;align-items:center;gap:10px;color:var(--mute);font-size:13px;line-height:19px;padding:14px 16px;border:1px dashed var(--line2);border-radius:10px;background:rgba(255,255,255,.015)}
.empty::before{content:"";width:6px;height:6px;border-radius:50%;background:var(--faint);flex:none}
.empty+.empty{margin-top:8px}
/* rows */
.rows{display:flex;flex-direction:column;gap:2px}.row{position:relative;padding:12px;margin:0 -12px;border-radius:10px;transition:background .15s}
.row+.row::before{content:"";position:absolute;top:-1px;left:12px;right:12px;height:1px;background:var(--line-soft)}
.row:hover{background:rgba(255,255,255,.025)}
.r1{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.r1 .sym{font-weight:700;font-size:15px;letter-spacing:-.005em}.r1 .right{margin-left:auto;text-align:right}
.r2{font-size:13px;color:var(--mute);margin-top:4px;display:flex;flex-wrap:wrap;gap:4px 14px;align-items:center}
.av{width:28px;height:28px;flex:none;border-radius:50%;display:grid;place-items:center;font:700 11px/1 var(--mono);color:#020205;box-shadow:0 0 0 1px rgba(255,255,255,.08),0 0 14px -2px var(--avg,rgba(75,161,228,.5))}
.chip{display:inline-flex;align-items:center;gap:4px;border-radius:6px;padding:0 7px;font:600 10.5px/20px var(--mono);letter-spacing:.08em;background:rgba(255,255,255,.04);color:var(--mute);border:1px solid var(--line2);white-space:nowrap}
.chip.k{font-weight:500;letter-spacing:0}
.chip.ok{background:var(--gainbg);color:var(--gain);border-color:var(--gainln)}.chip.no{background:var(--lossbg);color:var(--loss);border-color:var(--lossln)}
.chip.tp{color:var(--gain);border-color:var(--gainln);background:var(--gainbg)}.chip.sl{color:var(--loss);border-color:var(--lossln);background:var(--lossbg)}.chip.tr{color:var(--trader);border-color:rgba(166,210,249,.4);background:var(--traderbg)}
.chip.open{color:var(--acc);border-color:var(--accln);background:var(--accbg)}
.chip.enter{color:var(--acc);border-color:var(--accln)}.chip.exit{color:var(--trader);border-color:rgba(166,210,249,.4)}
/* cage refusal badges: one family per rail kind */
.cage{display:inline-flex;align-items:center;gap:6px;border-radius:8px;padding:2px 9px 2px 7px;font:600 12.5px/20px var(--ui);border:1px solid;white-space:normal}
.cage::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor;box-shadow:0 0 8px currentColor;flex:none}
.cage.chart{color:#ff9f5a;background:rgba(255,159,90,.09);border-color:rgba(255,159,90,.38)}
.cage.risk{color:var(--loss);background:var(--lossbg);border-color:var(--lossln)}
.cage.learn{color:var(--warn);background:var(--warnbg);border-color:var(--warnln)}
.cage.ok{color:var(--gain);background:var(--gainbg);border-color:var(--gainln)}
.pos.open{box-shadow:inset 3px 0 0 var(--acc)}
.refused{background:linear-gradient(90deg,rgba(255,42,95,.07),transparent 70%)}.refused:hover{background:linear-gradient(90deg,rgba(255,42,95,.11),rgba(255,255,255,.02) 70%)}
.why{font-size:13px;color:var(--mute);margin-top:6px}.why summary{cursor:pointer;color:var(--acc);list-style:none;display:inline;font-weight:600}.why summary::-webkit-details-marker{display:none}
.quote{font-size:14px;line-height:21px;color:var(--text);border-left:2px solid rgba(75,161,228,.55);padding:2px 0 2px 12px;margin:10px 0;background:linear-gradient(90deg,rgba(75,161,228,.06),transparent 60%)}
.ev{font:12px/18px var(--mono);color:var(--mute);margin-top:6px}.ev div{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
/* Bounded panels: long lists scroll inside their card, so the page stays short. */
.scroll{max-height:360px;overflow-y:auto;overscroll-behavior:contain}
.rows.scroll{margin:0 -12px;padding:0 12px}
/* Compact pair (open positions, latest decisions): sized to content, short scroll box, tighter rows and controls. */
.tight{align-self:start;padding:16px 20px}.tight h2{margin-bottom:8px;padding-bottom:10px}
.tight .scroll{max-height:270px}.tight .row{padding:8px 12px}.tight .r1 .sym{font-size:14px}
.tight .r2{font-size:12px;margin-top:2px;gap:2px 12px}.tight .tok{margin-top:6px;gap:4px 6px}
.tight .tok .btn{min-height:26px;padding:2px 9px;font-size:11.5px}.tight .ca{padding:2px 7px;font-size:11.5px}.tight .why{margin-top:4px}
.scroll thead th{position:sticky;top:0;z-index:1;padding-top:8px;background:#0c0f19;box-shadow:inset 0 -1px 0 var(--line)}
/* Scrollbars in the HYDRA theme: obsidian track, muted thumb, emerald glow on hover.
   Blink drops ::-webkit-scrollbar once scrollbar-color is set, so the standard pair is only for browsers without it. */
::-webkit-scrollbar{width:8px;height:8px}
::-webkit-scrollbar-track,::-webkit-scrollbar-corner{background:transparent}
html::-webkit-scrollbar-track{background:var(--bg)}
::-webkit-scrollbar-thumb{background:rgba(150,170,255,.16);border:2px solid transparent;border-radius:8px;background-clip:padding-box}
::-webkit-scrollbar-thumb:hover{background-color:rgba(0,255,157,.55);border-width:1px;box-shadow:0 0 10px rgba(0,255,157,.45)}
::-webkit-scrollbar-thumb:active{background-color:var(--gain)}
@supports not selector(::-webkit-scrollbar){*{scrollbar-width:thin;scrollbar-color:rgba(150,170,255,.22) transparent}html{scrollbar-color:rgba(150,170,255,.22) var(--bg)}}
/* token identity: full CA, copy, DexScreener, Solscan */
.tok{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;margin-top:8px}
.ca{font:12px/18px var(--mono);color:#d5dbe6;background:var(--well);border:1px solid var(--line2);border-radius:7px;padding:3px 8px;user-select:all;-webkit-user-select:all;word-break:break-all;cursor:text}
.ca::before{content:"CA";font:600 9.5px/1 var(--mono);letter-spacing:.14em;color:var(--faint);margin-right:7px;user-select:none;-webkit-user-select:none}
.lk{display:inline-flex;align-items:center;gap:5px;min-height:26px;padding:2px 9px;border-radius:7px;font:600 11.5px/18px var(--mono);border:1px solid var(--line2);background:rgba(255,255,255,.03);color:var(--text);cursor:pointer;transition:border-color .14s,color .14s,box-shadow .14s}
.lk:hover{color:#fff;border-color:var(--accln);box-shadow:0 0 0 3px rgba(75,161,228,.1)}
.lk.dx{border-color:rgba(75,161,228,.32)}
.lk.done{color:var(--gain);border-color:var(--gainln)}
.lk svg{width:12px;height:12px}
/* lanes */
.lane{overflow:hidden}.lane::after{content:"";position:absolute;left:0;right:0;top:0;height:2px;background:linear-gradient(90deg,transparent,var(--lc,var(--acc)),transparent);opacity:.9}
.lane.spot{--lc:#4BA1E4}.lane.stock{--lc:#A6D2F9}.lane.perp{--lc:#8b9cf0}
.lane h2::before{background:var(--lc);box-shadow:0 0 8px var(--lc)}
.lane .big{font:600 20px/26px var(--mono);letter-spacing:-.01em;text-transform:none}.funnel{display:flex;flex-direction:column;gap:8px;margin:14px 0}
.fr{display:grid;grid-template-columns:120px 1fr 64px;gap:10px;align-items:center;font-size:13px}.fr .b{height:6px;background:rgba(150,170,255,.1);border-radius:3px;overflow:hidden}.fr .b i{display:block;height:100%;background:linear-gradient(90deg,color-mix(in srgb,var(--lc,var(--acc)) 45%,transparent),var(--lc,var(--acc)));border-radius:3px;box-shadow:0 0 8px color-mix(in srgb,var(--lc,var(--acc)) 45%,transparent)}
.fr .n{text-align:right;font-family:var(--mono)}
/* api bars */
.api .fr{grid-template-columns:minmax(0,1fr) 72px}.api .lbl{font:12px/16px var(--mono);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.api .b{grid-column:1/3}
/* how it works */
.steps{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px}.step{padding:16px;border-radius:12px;border:1px solid var(--line);background:rgba(255,255,255,.02)}
.step b{display:flex;align-items:baseline;gap:10px;margin-bottom:6px;font-size:16px}.step b i{font:600 11px/1 var(--mono);font-style:normal;letter-spacing:.24em;color:var(--acc)}
.step p{margin:0;font-size:14px;color:var(--mute)}
table{width:100%;border-collapse:collapse;font-size:13px}td{padding:8px 0;border-top:1px solid var(--line-soft)}td.n{text-align:right}
/* missed runners: the shared table look, with headers and column gaps */
.mrwrap{overflow-x:auto}.mrh{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:18px 0 8px;font-size:13px;font-weight:500}.mr th{font:600 10px/14px var(--mono);letter-spacing:.16em;text-transform:uppercase;color:var(--mute);text-align:left;padding:0 14px 8px 0;white-space:nowrap}.mr th.n{text-align:right}
.mr td{padding:8px 14px 8px 0;vertical-align:top}.mr td:last-child,.mr th:last-child{padding-right:0}.mr .tok{margin-top:0}.mr td.mrtok{min-width:300px}.mr .ev{max-width:300px}.mr .r1{flex-wrap:nowrap}
details.sec>summary{cursor:pointer;list-style:none}details.sec>summary::-webkit-details-marker{display:none}
details.sec>summary h2::after{content:"+";margin-left:auto;font-size:16px;letter-spacing:0;color:var(--acc)}details.sec[open]>summary h2::after{content:"−"}
details.sec:not([open])>summary h2{margin:0;padding-bottom:0;border-bottom:0}
/* footer: lockup, disclaimer, CoinGecko credit, project links */
.foot{position:relative;z-index:1;border-top:1px solid var(--line);background:rgba(255,255,255,.012)}
.foot .in{max-width:var(--max);margin:0 auto;padding:40px var(--gut) 48px;display:grid;grid-template-columns:minmax(0,7fr) minmax(0,5fr);gap:28px 48px;align-items:start}
.foot .fmain{display:flex;flex-direction:column;gap:16px}
.foot p{margin:0;font-size:13.5px;line-height:1.6;color:var(--mute);max-width:68ch}
.foot .disc{color:var(--text);font-weight:600}
.flinks{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;font:12px/18px var(--mono);letter-spacing:.06em;color:var(--mute)}
.flinks a{color:var(--mute);border-bottom:1px solid transparent}.flinks a:hover{color:var(--acc);border-bottom-color:rgba(75,161,228,.5)}
.foot .fine{font-size:12px;color:var(--faint)}
.cgcard{display:flex;flex-direction:column;gap:8px;padding:20px;border-radius:var(--r);border:1px solid transparent;color:var(--text);
background:linear-gradient(180deg,var(--s3),var(--s1)) padding-box,linear-gradient(150deg,rgba(141,198,63,.55),rgba(75,161,228,.22) 45%,rgba(255,255,255,.04)) border-box;box-shadow:var(--shadow);transition:box-shadow .26s var(--ease),transform .26s var(--ease)}
.cgcard:hover{color:var(--text);transform:translateY(-2px);box-shadow:var(--shadow-hi),0 0 0 1px rgba(141,198,63,.2)}
.cgcard .cgname{display:inline-flex;align-items:center;gap:10px;font:700 20px/26px var(--ui);font-stretch:112%;letter-spacing:-.01em}
.cgcard .cgsub{font-size:13px;line-height:19px;color:var(--mute)}
.skel{color:transparent;background:var(--s2);border-radius:4px}
@media (min-width:1680px){:root{--max:1560px}}
@media (max-width:1023px){.c7,.c5,.c4,.c8{grid-column:span 12}.hero,.pitch,.foot .in{grid-template-columns:1fr}.pitch{align-items:start}}
@media (min-width:640px) and (max-width:1023px){.lanes3{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px}}
@media (max-width:599px){:root{--gut:14px}.bar{position:relative}.top{min-height:56px}.mark{width:28px;height:28px}.sub{font-size:9.5px;letter-spacing:.08em}
.credit{order:3}.run{width:100%}.prog{flex:1;width:auto}main{gap:12px}.card{padding:16px}.scroll{max-height:320px}.rows.scroll{margin:0 -8px;padding:0 8px}.tight{padding:14px 16px}.tight .scroll{max-height:260px}.tight .row{padding:8px}.herocard{padding:16px}.pitch{padding-top:16px}.pitch .lead{font-size:15px;line-height:23px}
.eq{font-size:40px;line-height:46px}.delta{vertical-align:8px}.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.steps{grid-template-columns:1fr}.row{margin:0 -8px;padding:10px 8px}
.fr{grid-template-columns:96px 1fr 52px}.wm{display:none}.hide-s{display:none}.foot .in{padding-top:32px}.cgcard .cgname{font-size:18px}}
@media (min-width:600px){.kpis.statrow{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (min-width:600px) and (max-width:1023px){.kpis.statrow{grid-template-columns:repeat(4,minmax(0,1fr))}}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
</style></head><body>
<header class="bar" role="banner"><div class="in">
  <div class="top">
    ${LOCKUP}
    <span class="grow"></span>
    ${ext(ATTRIBUTION_URL, 'credit', `<span class="cgdot" aria-hidden="true"></span>${ATTRIBUTION} ↗`)}
  </div>
  <div class="status">
  <span id="mode" class="pill paper" title="Simulated trades. No real money. REAL_TRADING=false">Paper · no real money</span>
  <span class="pill delay" id="delaypill" title="Everything on this page is at least 60 minutes old. Live trades are not shown."><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="5" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M6 3v3l2 1.4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg><span class="hide-s">Public preview ·</span><span id="delaytxt">1h delayed</span></span>${founder ? FOUNDER_CONTROLS : ''}
  <span class="asof" id="asof">As of … UTC</span>
  <span class="asof livebox" aria-live="polite"><span class="dot" id="dot"></span><span id="fresh"></span></span>
  <span class="grow"></span>
  <div class="run"><span id="runtxt">24h paper run</span><span class="prog" aria-hidden="true"><i id="runbar" style="width:0"></i></span></div>
  </div>
</div></header>
<div class="banner" id="banner" role="status"></div>
<main>
  <section class="c12 pitch" aria-labelledby="h-pitch">
    <div>
      <p class="eyebrow"><span class="idx">Paper run</span>Open source · CoinGecko API</p>
      <h1 id="h-pitch">A small autonomous Solana trading swarm on CoinGecko data.</h1>
      <p class="lead">Scouts propose, an LLM trader decides, a deterministic cage gates every entry. Every trade, reason and verdict is shown here, <span class="delaylong">1 hour</span> delayed.</p>
    </div>
    <div class="kpis statrow" id="stats"></div>
  </section>

  <section class="card c12 herocard" id="herocard" aria-labelledby="h-hero"><div class="glow" aria-hidden="true"></div><div class="wm" aria-hidden="true">Paper · <span id="wmdelay">1h delayed</span></div>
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
      <span class="grow"></span><button class="btn" id="copy" type="button" data-label="Copy summary">Copy summary</button>
    </div>
    <p class="mute" style="position:relative;font-size:12px;margin:10px 0 0">24-hour paper run. Small sample: not evidence of future performance. Paper fills use CoinGecko prices; real slippage and fees would differ. Break-even trades count as losses.</p>
  </section>

  <section class="card c12" id="doh" aria-labelledby="h-doh"></section>

  <section class="card c7 tight" aria-labelledby="h-open"><h2 id="h-open">Open positions <b id="opencount"></b></h2><div class="rows scroll" id="open" tabindex="0" aria-label="Open positions"></div></section>
  <section class="card c5 tight" aria-labelledby="h-dec"><h2 id="h-dec">Latest decisions <b id="deccount"></b></h2><div class="rows scroll" id="decisions" tabindex="0" aria-label="Latest decisions"></div></section>

  <section class="c12 lanes3" id="lanes" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px"></section>

  <section class="card c7" aria-labelledby="h-closed"><h2 id="h-closed">Closed trades <b id="closedcount"></b></h2><div class="rows scroll" id="closed" tabindex="0" aria-label="Closed trades"></div></section>
  <section class="card c5 api" aria-labelledby="h-api"><h2 id="h-api">CoinGecko API calls <b id="apitotal"></b></h2><div class="scroll" id="api" tabindex="0" aria-label="CoinGecko API calls by endpoint"></div></section>

  <section class="card c12" id="missedsec" aria-labelledby="h-missed"><h2 id="h-missed">Missed Runners &amp; Dodged Dumps <b id="missedline"></b></h2><div id="missed"></div></section>

  <section class="card c12" id="learn" aria-labelledby="h-learn"><h2 id="h-learn">Self-learning <b id="learnline"></b></h2>
    <div class="hero"><div><div class="kpis" id="learnkpis"></div><p class="mute" style="font-size:13px;margin:12px 0 0">After every closed trade the agent compares winners with losers and writes evidence-cited lessons. Lessons can only make it more selective: they hide or refuse entries, never raise size, positions or loss limits.</p></div>
    <div class="chart" id="learnchart"></div></div>
    <div class="rows scroll" id="lessons" style="margin-top:12px" tabindex="0" aria-label="Active lessons"></div>
  </section>

  <section class="card c12" aria-labelledby="h-how">
    <h2 id="h-how">How it works</h2>
    <div class="steps">
      <div class="step"><b><i>01</i>Scout</b><p>Three scouts read CoinGecko API data: new and trending Solana pools (GeckoTerminal onchain), tokenized stocks on Solana, and /derivatives. Every number keeps its source endpoint.</p></div>
      <div class="step"><b><i>02</i>Trader</b><p>An LLM (<span id="model">—</span>) reads the evidence, checks each coin's 5-minute pool candles (CoinGecko OHLCV) for chased tops, wick rejection and falling knives, and proposes enter or exit, in writing, with reasons. It proposes; it does not decide.</p></div>
      <div class="step"><b><i>03</i>Cage</b><p>Deterministic risk rails approve or refuse every proposal with a code: <span id="railsline">—</span>. Spot buys also need a chart the cage has read, and are refused on farm (bot-made), spike-and-dump, bleeding or wick-distribution candles.</p></div>
    </div>
    <p class="mute" style="font-size:13px;margin:12px 0 0" id="funnelline"></p>
  </section>

  <details class="card c12 sec" id="railsec"><summary><h2>Rails &amp; pipeline counts <b>code-enforced; the trader cannot change them</b></h2></summary><div id="rails"></div></details>
</main>
<footer class="foot" role="contentinfo"><div class="in">
  <div class="fmain">
    ${LOCKUP}
    <p class="disc">Paper trading only. No real funds. Not financial advice. Shown <span class="delaylong">1 hour</span> delayed.</p>
    <p>Nothing here is a recommendation to buy any token. Long-tail Solana tokens are extremely risky; many go to zero.</p>
    <nav class="flinks" aria-label="Project"><span>HYDRA-Lite</span><span aria-hidden="true">·</span>${ext(REPO_URL, 'repo', 'Open source (MIT)')}<span aria-hidden="true">·</span><span>Built for the CoinGecko Long Tail Hackathon</span><span aria-hidden="true">·</span><span>Model <span id="model2">—</span></span><span aria-hidden="true">·</span><span>CoinGecko <span id="tier">—</span></span></nav>
  </div>
  ${ext(ATTRIBUTION_URL, 'cgcard', `<span class="eyebrow"><span class="idx">Data</span>Market data partner</span><span class="cgname"><span class="cgdot" aria-hidden="true"></span>${ATTRIBUTION} ↗</span><span class="cgsub">Every candidate carries its CoinGecko evidence (endpoint · field · value). Not affiliated with or endorsed by CoinGecko.</span>`)}
</div></footer>
<script>
"use strict";
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
// Relative to wherever the page is mounted (/, /lite, /lite/): the page never names a root-absolute route.
const API=location.pathname.replace(/\\/?$/,'/')+'api/state';
const MINUS='\\u2212';
// Chart ink: the same palette as the CSS custom properties above.
const C={gain:'#00ff9d',loss:'#ff2a5f',acc:'#4BA1E4',hi:'#A6D2F9',axis:'rgba(246,247,250,.5)',label:'rgba(246,247,250,.62)',grid:'rgba(150,170,255,.08)',ref:'rgba(246,247,250,.35)',real:'rgba(246,247,250,.55)',bg:'#020205'};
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
const delayShort=m=>m?(m%60===0?m/60+'h':m+'m')+' delayed':'live';
const delayLong=m=>m%60===0&&m?(m===60?'1 hour':m/60+' hours'):m+' minutes';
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
const ICO_COPY='<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5" y="5" width="9" height="9" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>';
const ICO_EXT='<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3H3v10h10v-3M9 2h5v5M14 2 7 9" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
// The one token-identity component: full mint (selectable), 1-click copy, DexScreener chart, Solscan. Perps have no mint: nothing.
const tok=(mint,sym)=>mint?'<div class="tok"><code class="ca" title="Contract address (mint)">'+esc(mint)+'</code>'+
  '<button type="button" class="lk" data-copy="'+esc(mint)+'" data-label="Copy CA" aria-label="Copy '+esc(sym)+' contract address">'+ICO_COPY+'<span>Copy CA</span></button>'+
  '<a class="lk dx" href="https://dexscreener.com/solana/'+encodeURIComponent(mint)+'" target="_blank" rel="noopener noreferrer" aria-label="'+esc(sym)+' chart on DexScreener (opens new tab)">DexScreener'+ICO_EXT+'</a>'+
  '<a class="lk" href="https://solscan.io/token/'+encodeURIComponent(mint)+'" target="_blank" rel="noopener noreferrer" aria-label="'+esc(sym)+' on Solscan (opens new tab)">Solscan'+ICO_EXT+'</a></div>':'';
const hue=v=>{let h=7;for(const ch of String(v||''))h=(h*31+ch.charCodeAt(0))>>>0;return h%360};
const av=(sym,key)=>{const h=hue(key||sym),h2=(h+48)%360;return'<span class="av" aria-hidden="true" style="background:linear-gradient(135deg,hsl('+h+' 80% 70%),hsl('+h2+' 75% 54%));--avg:hsl('+h+' 80% 60% / .45)">'+esc(String(sym||'?').replace(/[^A-Za-z0-9]/g,'').slice(0,2).toUpperCase()||'?')+'</span>'};
// The one stat tile (pitch strip, performance and self-learning): label, value, caption, optional meter. Callers escape.
const kpi=(k,v,sub,bar,m)=>'<div class="kpi"><div class="k">'+k+'</div><div class="v num">'+v+'</div><div class="s">'+sub+'</div>'+(bar!=null?'<div class="meter '+(m||'')+'"><i style="width:'+Math.round(bar*100)+'%"></i></div>':'')+'</div>';
const empty=t=>'<div class="empty">'+t+'</div>';
// The one copy action (CA buttons and the summary button): clipboard API, textarea fallback, then "Copied" feedback.
async function copyText(txt){try{await navigator.clipboard.writeText(txt);return true}catch{const t=document.createElement('textarea');t.value=txt;t.setAttribute('readonly','');t.style.cssText='position:fixed;opacity:0;top:0';document.body.appendChild(t);t.select();let ok=false;try{ok=document.execCommand('copy')}catch{}t.remove();return ok}}
function flash(btn,ok){const lab=btn.querySelector('span')||btn;lab.textContent=ok?'Copied':'Copy failed';btn.classList.toggle('done',ok);clearTimeout(btn._t);btn._t=setTimeout(()=>{lab.textContent=btn.dataset.label;btn.classList.remove('done')},1400)}
const openKeys=new Set();
document.addEventListener('toggle',e=>{const k=e.target.dataset&&e.target.dataset.k;if(k){e.target.open?openKeys.add(k):openKeys.delete(k)}},true);
const det=(k,summary,body)=>'<details class="why" data-k="'+esc(k)+'"'+(openKeys.has(k)?' open':'')+'><summary>'+summary+'</summary>'+body+'</details>';
const evidence=ev=>ev&&ev.length?'<div class="ev">'+ev.map(e=>'<div title="'+esc(e.endpoint)+'">'+esc(e.endpoint.replace('/onchain/networks/solana',''))+' · '+esc(e.field)+' · '+esc(typeof e.value==='number'?e.value.toLocaleString('en-US',{maximumFractionDigits:6}):e.value)+'</div>').join('')+'</div>':'';
let S=null,lastOk=0,fails=0;
${founder ? FOUNDER_SCRIPT : PUBLIC_SCRIPT}

const family=c=>c==='ok'||c==='exit_ok'?'ok':c.startsWith('chart_')?'chart':c==='cooldown'||c==='learned_block'?'learn':'risk';
const cageBadge=v=>'<span class="cage '+family(v.code)+'" title="code '+esc(v.code)+'">'+esc(codeLabel(v.code)||v.code)+'</span>';
function verdictChip(v){if(!v)return'<span class="chip">Pending</span>';
  return v.allowed?'<span class="chip ok">✓ Allowed</span>':'<span class="chip no">✕ Refused</span>'}
function decisionRow(d,i,full){const p=d.proposal,v=d.verdict,refused=v&&!v.allowed;const sym=d.symbol||p.candidateId.split(':')[1].slice(0,6);
  const reason=p.reason||'';const k='d'+p.id;
  return'<div class="row'+(refused?' refused':'')+'"><div class="r1">'+av(sym,d.mint||p.candidateId)+'<span class="sym">'+esc(sym)+'</span><span class="chip '+(p.action==='exit'?'exit':'enter')+'">'+esc(p.action.toUpperCase())+'</span>'+
  '<span class="num mute">'+money(p.sizeUsd)+'</span><span class="right">'+verdictChip(v)+'</span></div>'+
  (refused?'<div style="margin-top:8px;display:flex;flex-wrap:wrap;gap:6px 8px;align-items:center">'+cageBadge(v)+(v.detail?'<span class="mute" style="font-size:13px">'+esc(v.detail)+'</span>':'')+'</div>':'')+tok(d.mint,sym)+
  '<div class="r2"><span>'+time(p.createdAt,S.asOf)+' ('+ago(p.createdAt)+')</span><span>'+(LANE[d.kind]||'')+'</span>'+(v?'<span class="mono">code '+esc(v.code)+'</span>':'')+'</div>'+
  (reason?det(k,'Why ▸','<div class="quote">“'+esc(reason)+'”</div>'+evidence(d.evidence)+'<div class="faint" style="font-size:12px">Trader reasoning is model output, shown unedited. The Cage decides.</div>'):'')+'</div>'}

function posRow(p,isOpen){const mk=p.mark;const pnl=isOpen?(mk?mk.pnlUsd:null):p.pnlUsd;const pp=isOpen?(mk?mk.pnlPct:null):(p.pnlUsd!=null?p.pnlUsd*100/p.sizeUsd:null);
  const k='p'+p.id;const held=isOpen?S.asOf-p.openedAt:(p.closedAt-p.openedAt);
  return'<div class="row pos'+(isOpen?' open':'')+'"><div class="r1">'+av(p.symbol,p.mint||p.candidateId)+'<span class="sym">'+esc(p.symbol)+'</span><span class="chip">'+(LANE[p.kind]||esc(p.kind)).toUpperCase()+'</span>'+
  (isOpen?'<span class="chip open">Open</span>':'')+'<span class="right num '+cls(pnl)+'">'+(pnl==null?'<span class="mute" title="no price mark at the watermark yet">unmarked</span>':signed(pnl)+arrow(pnl)+' <span class="mute">('+pct(pp)+')</span>')+'</span></div>'+
  '<div class="r2"><span class="num">'+money(p.sizeUsd)+' · '+price(p.entryPrice)+' → '+(isOpen?(mk?price(mk.price):'—'):price(p.exitPrice))+'</span>'+
  (isOpen?(mk?'<span>marked '+hm(S.account.markedAt)+' UTC</span>':''):exitChip(p.exitReason))+'<span>held '+dur(held)+'</span>'+
  '<span>'+(isOpen?'opened ':'closed ')+time(isOpen?p.openedAt:p.closedAt,S.asOf)+'</span></div>'+tok(p.mint,p.symbol)+
  (traderText(p.exitReason)?det(k,'Trader’s exit reason ▸','<div class="quote">“'+esc(traderText(p.exitReason))+'”</div>'):'')+'</div>'}

function chart(){const s=S,c=s.curve,start=s.account.startUsd;const W=640,H=240,L=56,R=14,T=16,B=26;
  const x0=s.run.startedAt??(c.realized[0]?.t??s.asOf-3600e3),x1=Math.max(s.run.endsAt??s.asOf,s.asOf);
  const pts=c.realized.concat(c.marked);const now={t:s.asOf,v:s.account.equityUsd};
  let lo=Math.min(start,...pts.map(p=>p.v),now.v),hi=Math.max(start,...pts.map(p=>p.v),now.v);
  if(hi-lo<20){const m=(hi+lo)/2;lo=m-10;hi=m+10}const padv=(hi-lo)*.12;lo-=padv;hi+=padv;
  const X=t=>L+(W-L-R)*(t-x0)/Math.max(1,x1-x0),Y=v=>T+(H-T-B)*(hi-v)/(hi-lo);
  const up=now.v>=start,col=up?C.gain:C.loss,MONO="'IBM Plex Mono',ui-monospace,SFMono-Regular,Menlo,monospace";
  let g='<defs><linearGradient id="eqfill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="'+col+'" stop-opacity=".26"/><stop offset=".7" stop-color="'+col+'" stop-opacity=".05"/><stop offset="1" stop-color="'+col+'" stop-opacity="0"/></linearGradient>'+
    '<linearGradient id="eqline" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="'+C.acc+'"/><stop offset="1" stop-color="'+col+'"/></linearGradient>'+
    '<filter id="eqglow" x="-10%" y="-30%" width="120%" height="160%"><feGaussianBlur stdDeviation="3.5" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>'+
    '<pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="6" stroke="'+C.grid+'" stroke-width="3"/></pattern></defs>';
  for(let i=0;i<=4;i++){const v=lo+(hi-lo)*i/4;g+='<line x1="'+L+'" x2="'+(W-R)+'" y1="'+Y(v)+'" y2="'+Y(v)+'" stroke="'+C.grid+'"/><text x="'+(L-8)+'" y="'+(Y(v)+4)+'" fill="'+C.axis+'" font-size="10" text-anchor="end" font-family="'+MONO+'">$'+v.toLocaleString('en-US',{maximumFractionDigits:0})+'</text>'}
  if(s.delayMin>0&&x1>s.asOf+60e3){g+='<rect x="'+X(s.asOf)+'" y="'+T+'" width="'+(X(x1)-X(s.asOf))+'" height="'+(H-T-B)+'" fill="url(#hatch)"/>'+
    '<text x="'+((X(s.asOf)+X(x1))/2)+'" y="'+(T+14)+'" fill="'+C.axis+'" font-size="10" text-anchor="middle" font-family="'+MONO+'">'+(s.run.ended?'':'not yet visible ('+s.delayMin+'m delay)')+'</text>'}
  for(let t=x0;t<=x1+1;t+=6*3600e3){g+='<text x="'+X(t)+'" y="'+(H-8)+'" fill="'+C.axis+'" font-size="10" text-anchor="middle" font-family="'+MONO+'">'+hm(t)+'</text>'}
  g+='<line x1="'+L+'" x2="'+(W-R)+'" y1="'+Y(start)+'" y2="'+Y(start)+'" stroke="'+C.ref+'" stroke-dasharray="3 5"/><text x="'+(W-R)+'" y="'+(Y(start)-5)+'" fill="'+C.label+'" font-size="10" text-anchor="end" font-family="'+MONO+'">'+money(start,0)+' start</text>';
  // The primary series (marked equity when snapshots exist, else realized steps) gets the gradient area and glow.
  let rd='';if(c.realized.length){rd='M'+X(c.realized[0].t)+' '+Y(c.realized[0].v);for(const p of c.realized.slice(1))rd+=' H'+X(p.t)+' V'+Y(p.v);rd+=' H'+X(s.asOf)}
  const md=c.marked.length?'M'+c.marked.map(p=>X(p.t)+' '+Y(p.v)).join(' L'):'';
  const prim=c.marked.length?{d:md,a:X(c.marked[0].t),b:X(c.marked.at(-1).t)}:rd?{d:rd,a:X(c.realized[0].t),b:X(s.asOf)}:null;
  if(prim)g+='<path d="'+prim.d+' L'+prim.b+' '+(H-B)+' L'+prim.a+' '+(H-B)+' Z" fill="url(#eqfill)"/>';
  if(rd){g+='<path d="'+rd+'" fill="none" stroke="'+(c.marked.length?C.real:'url(#eqline)')+'" stroke-width="'+(c.marked.length?1.5:2.25)+'"'+(c.marked.length?'':' filter="url(#eqglow)"')+'/>';
    let prev=start;for(const p of c.realized.slice(1)){g+='<line x1="'+X(p.t)+'" x2="'+X(p.t)+'" y1="'+(H-B)+'" y2="'+(H-B-6)+'" stroke="'+(p.v>prev?C.gain:C.loss)+'" stroke-width="1.5"/>';prev=p.v}}
  if(md)g+='<path d="'+md+'" fill="none" stroke="url(#eqline)" stroke-width="2.25" stroke-linejoin="round" filter="url(#eqglow)"/>';
  const endV=c.marked.length?c.marked.at(-1):c.realized.length?{t:s.asOf,v:c.realized.at(-1).v}:null;
  if(endV)g+='<circle cx="'+X(endV.t)+'" cy="'+Y(endV.v)+'" r="7" fill="'+col+'" opacity=".18"><animate attributeName="r" values="4;10;4" dur="2.4s" repeatCount="indefinite"/></circle><circle cx="'+X(endV.t)+'" cy="'+Y(endV.v)+'" r="3.5" fill="'+col+'"/>';
  g+='<line id="xh" y1="'+T+'" y2="'+(H-B)+'" stroke="'+C.ref+'" stroke-dasharray="2 3" visibility="hidden"/><line id="yh" x1="'+L+'" x2="'+(W-R)+'" stroke="'+C.grid+'" stroke-dasharray="2 3" visibility="hidden"/>'+
    '<circle id="hp" r="5" fill="'+C.bg+'" stroke="'+col+'" stroke-width="2" visibility="hidden"/><rect id="hit" x="'+L+'" y="0" width="'+(W-L-R)+'" height="'+H+'" fill="transparent"/>';
  const desc='Equity '+money(s.account.equityUsd)+' at '+utc(s.asOf)+'; start '+money(start)+'; '+c.realized.length+' realized points, '+c.marked.length+' marked snapshots.';
  const note=!c.realized.length||c.realized.length<2?empty('No trades closed before the watermark yet.'):'';
  const mnote=!c.marked.length?empty(c.firstSnapshotAt?'Marked snapshots appear from '+utc(c.firstSnapshotAt+s.delayMin*60e3)+' (recorded '+hm(c.firstSnapshotAt)+' UTC, shown after the delay). Realized steps only until then.':'No marked snapshot recorded yet.'):'';
  $('chart').innerHTML='<svg viewBox="0 0 '+W+' '+H+'" role="img" tabindex="0" aria-label="Equity curve. Hover, or focus and use the arrow keys, to read each point."><title>Equity curve</title><desc>'+esc(desc)+'</desc>'+g+'</svg><div class="tip" id="tip"></div>'+
    '<div class="legend"><span><svg width="18" height="8"><line x1="0" x2="18" y1="4" y2="4" stroke="'+col+'" stroke-width="2.25"/></svg> '+(c.marked.length?'Marked equity (open positions at price)':'Realized equity (closed trades)')+'</span>'+(c.marked.length&&rd?'<span><svg width="18" height="8"><line x1="0" x2="18" y1="4" y2="4" stroke="'+C.real+'" stroke-width="1.5"/></svg> Realized (closed trades)</span>':'')+'<span><svg width="18" height="8"><line x1="0" x2="18" y1="4" y2="4" stroke="'+C.ref+'" stroke-dasharray="3 3"/></svg> Start</span></div>'+note+mnote;
  const all=c.realized.map(p=>({...p,k:'Realized'})).concat(c.marked.map(p=>({...p,k:'Marked'}))).concat([{...now,k:'At watermark'}]).sort((a,b)=>a.t-b.t);
  const svg=$('chart').querySelector('svg'),hit=$('hit'),xh=$('xh'),yh=$('yh'),hp=$('hp'),tip=$('tip');let cur=-1;
  const show=i=>{cur=i;const p=all[i],r=svg.getBoundingClientRect(),d=p.v-start;
    xh.setAttribute('x1',X(p.t));xh.setAttribute('x2',X(p.t));yh.setAttribute('y1',Y(p.v));yh.setAttribute('y2',Y(p.v));hp.setAttribute('cx',X(p.t));hp.setAttribute('cy',Y(p.v));
    for(const e of[xh,yh,hp])e.setAttribute('visibility','visible');
    const px=X(p.t)*r.width/W;tip.style.display='block';tip.style.left=Math.max(92,Math.min(r.width-92,px))+'px';tip.style.top=(Y(p.v)*r.height/H)+'px';
    tip.innerHTML='<div class="tt">'+esc(iso(p.t).slice(0,16).replace('T',' '))+' UTC</div><div class="tv">'+money(p.v)+'</div><div class="num '+cls(d)+'">'+signed(d)+' ('+pct(start?100*d/start:0)+')</div><div class="tk">'+esc(p.k)+' · delayed '+esc($('delaytxt').textContent)+'</div>'};
  const hide=()=>{tip.style.display='none';for(const e of[xh,yh,hp])e.setAttribute('visibility','hidden')};
  const move=e=>{const r=svg.getBoundingClientRect();const sx=(e.clientX-r.left)*W/r.width;const t=x0+(sx-L)*(x1-x0)/(W-L-R);
    let bi=0;all.forEach((p,i)=>{if(Math.abs(p.t-t)<Math.abs(all[bi].t-t))bi=i});show(bi)};
  hit.addEventListener('pointermove',move);hit.addEventListener('pointerdown',move);hit.addEventListener('pointerleave',hide);
  svg.addEventListener('keydown',e=>{if(e.key!=='ArrowLeft'&&e.key!=='ArrowRight')return;e.preventDefault();show(Math.max(0,Math.min(all.length-1,(cur<0?all.length:cur)+(e.key==='ArrowLeft'?-1:1))))});
  svg.addEventListener('blur',hide)}

function render(){const s=S,a=s.account,L=s.lanes;const tot=k=>L.spot[k]+L.stock[k]+L.perp[k];
  $('mode').className='pill '+(s.mode==='real'?'real':'paper');$('mode').textContent=s.mode==='real'?'Real money (capped)':'Paper · no real money';
  liveView(s);$('delaypill').hidden=s.live;document.body.classList.toggle('islive',s.live);
  $('delaytxt').textContent=delayShort(s.delayMin);
  document.querySelectorAll('.delaylong').forEach(e=>e.textContent=delayLong(s.delayMin));
  $('asof').textContent='As of '+utc(s.asOf)+(s.delayMin?' ('+($('delaytxt').textContent)+')':'');
  $('foot-asof').textContent='As of '+iso(s.asOf).slice(0,16).replace('T',' ')+' UTC'+(s.delayMin?' ('+$('delaytxt').textContent+')':'');
  const r=s.run;if(r.startedAt){const h=Math.min(r.hours,Math.max(1,Math.floor((s.asOf-r.startedAt)/3600e3)+1));
    $('runtxt').textContent=r.ended?'Run complete · '+r.hours+' of '+r.hours+' hours · ended '+utc(r.endsAt):r.hours+'h paper run · hour '+h+' of '+r.hours+' · '+dur(s.asOf-r.startedAt)+' shown · ends '+utc(r.endsAt);
    $('runbar').style.width=Math.min(100,100*(s.asOf-r.startedAt)/(r.endsAt-r.startedAt))+'%';
    $('runline').textContent=r.ended?'run complete':'hour '+h+' of '+r.hours}
  // pitch strip: the run's headline numbers, from the same payload as every card below
  $('stats').innerHTML=kpi('Candidates found',int(tot('found')),'spot · stocks · perps')+kpi('Trader proposals',int(tot('proposals')),'cage refused '+int(tot('refused')))+
    kpi('Paper entries',int(tot('entered')),int(tot('closed'))+' closed · '+a.wins+'W / '+a.losses+'L')+
    kpi('CoinGecko API calls',s.calls?int(s.calls.total):'—',s.calls?'on '+esc(s.calls.day)+' (UTC)':'first reading after the delay');
  const eqd=a.equityUsd-a.startUsd;$('equity').textContent=money(a.equityUsd);$('equity').className='eq '+cls(eqd);
  $('herocard').className='card c12 herocard tint-'+cls(eqd);$('delta').className='delta '+cls(eqd);$('wmdelay').textContent=s.live?'founder live · 0m delay':$('delaytxt').textContent;
  $('delta').innerHTML='<span class="'+cls(eqd)+'">'+pct(eqd*100/a.startUsd)+arrow(eqd)+'</span>';$('startcap').textContent=money(a.startUsd,0);
  $('basis').textContent=a.unrealizedUsd==null?'open positions at cost (no mark yet)':'open positions marked '+hm(a.markedAt)+' UTC'+(a.unmarked?' · '+a.unmarked+' at cost':'');
  const n=a.wins+a.losses,openN=s.open.length;
  $('kpis').innerHTML=[
    ['Realized P&L','<span class="'+cls(a.realizedUsd)+'">'+signed(a.realizedUsd)+arrow(a.realizedUsd)+'</span>',n+' closed trades'],
    ['Unrealized P&L',a.unrealizedUsd==null?'<span class="mute">—</span>':'<span class="'+cls(a.unrealizedUsd)+'">'+signed(a.unrealizedUsd)+arrow(a.unrealizedUsd)+'</span>',a.unrealizedUsd==null?'awaiting first delayed mark':'marked '+hm(a.markedAt)+' UTC'],
    ['Wins / losses',a.wins+' / '+a.losses,'<div class="wl"><i style="width:'+(n?100*a.wins/n:0)+'%"></i></div>'],
    ['Open',openN+' / '+s.rails.maxOpenPositions,money(a.openCostUsd)+' at cost'],
    ['Cash',money(a.cashUsd),'paper'],
    ['Cage refused',int(tot('refused')),'of '+int(tot('proposals'))+' proposals']
  ].map(([k,v,sub])=>kpi(k,v,sub)).join('');
  chart();
  // decision of the hour: a refusal in the last hour of the window if any (it shows the rails working), else the newest decision
  const hr=s.decisions.filter(d=>d.proposal.createdAt>=s.asOf-3600e3);const dh=hr.find(d=>d.verdict&&!d.verdict.allowed)||s.decisions[0];
  if(!dh){$('doh').innerHTML='<h2 id="h-doh">Decision of the hour</h2>'+empty('No trader decisions before the watermark yet.')}else{
    const p=dh.proposal,v=dh.verdict,sym=dh.symbol||'';const pos=s.open.concat(s.closed).find(x=>x.candidateId===p.candidateId&&x.openedAt>=p.createdAt-5e3&&x.openedAt<=p.createdAt+120e3);
    const out=p.action==='enter'&&v&&v.allowed&&pos?(pos.status==='open'?'Still open at the watermark':'Closed · '+(exitChip(pos.exitReason))+' · <span class="num '+cls(pos.pnlUsd)+'">'+signed(pos.pnlUsd)+'</span>'):'';
    $('doh').innerHTML='<h2 id="h-doh">'+(hr.includes(dh)?'Decision of the hour':'Latest decision')+' <b>'+time(p.createdAt,s.asOf)+' · '+esc(p.action.toUpperCase())+' '+esc(sym)+' · '+money(p.sizeUsd)+'</b></h2>'+
      '<div class="r1">'+av(sym,dh.mint||p.candidateId)+'<span class="sym" style="font-size:20px">'+esc(sym)+'</span><span class="chip">'+esc(LANE[dh.kind]||'')+'</span></div>'+
      '<div class="quote" style="font-size:15px;line-height:23px">“'+esc((p.reason||'').length>280&&!openKeys.has('doh')?(p.reason.slice(0,280)+'…'):p.reason)+'”</div>'+
      tok(dh.mint,sym)+'<div class="r1" style="margin-top:10px">'+verdictChip(v)+(v?cageBadge(v)+'<span class="mono mute" style="font-size:12px">code '+esc(v.code)+(v.detail?' · '+esc(v.detail):'')+'</span>':'')+'<span class="right">'+out+'</span></div>'+
      evidence(dh.evidence)+'<div class="faint" style="font-size:12px;margin-top:6px">Trader reasoning is model output, shown unedited. The Cage decides.</div>'}
  // open positions
  $('opencount').textContent=openN+' of '+s.rails.maxOpenPositions;
  $('open').innerHTML=openN?s.open.map(p=>posRow(p,true)).join(''):empty('No open positions at the watermark.');
  // decisions
  const refusedN=s.decisions.filter(d=>d.verdict&&!d.verdict.allowed).length;
  $('deccount').textContent='Cage refused '+refusedN+' of the last '+s.decisions.length;
  $('decisions').innerHTML=(s.decisions.length?s.decisions.map(decisionRow).join(''):empty('No proposals before the watermark yet.'));
  // lanes
  const lanes=[['spot','Spot',[['Found',L.spot.found],['Passed scout checks',L.spot.verified],['Entered',L.spot.entered],['Closed',L.spot.closed]],'Scout rejections: '+int(L.spot.rejected)],
    ['stock','Stocks',[['Found',L.stock.found],['Proposals',L.stock.proposals],['Entered',L.stock.entered],['Closed',L.stock.closed]],'Price-gap rejections: '+int(L.stock.priceGapRejects)],
    ['perp','Perps',[['Found',L.perp.found],['Proposals',L.perp.proposals],['Entered',L.perp.entered],['Closed',L.perp.closed]],L.perp.entered?'':'Scanning: most CoinGecko derivatives venues aren’t on Solana, so the trader skips them.']];
  $('lanes').innerHTML=lanes.map(([k,name,rows,note])=>{const l=L[k];const mx=Math.log10(Math.max(10,...rows.map(r=>r[1]))+1);
    return'<div class="card lane '+k+'"><h2>'+name+' <b class="mute" style="font-weight:400">'+l.open+' open</b><span class="grow"></span><span class="big '+cls(l.realizedUsd)+'" title="realized P&L">'+signed(l.realizedUsd)+'</span></h2>'+
    '<div class="funnel">'+rows.map(([lab,v])=>'<div class="fr"><span class="mute">'+lab+'</span><span class="b"><i style="width:'+(v?Math.max(2,100*Math.log10(v+1)/mx):0)+'%"></i></span><span class="n">'+int(v)+'</span></div>').join('')+'</div>'+
    '<div class="r2"><span>Cage '+int(l.allowed)+' allowed · '+int(l.refused)+' refused</span><span>'+esc(note)+'</span><span class="faint">bars: log scale</span></div></div>'}).join('');
  // closed
  $('closedcount').textContent=a.wins+'W / '+a.losses+'L';
  $('closed').innerHTML=(s.closed.length?s.closed.map(p=>posRow(p,false)).join(''):empty('No closed trades before the watermark yet.'));
  // api usage
  const c=s.calls;if(!c){$('apitotal').textContent='';$('api').innerHTML=empty('First delayed reading appears '+(s.curve.firstSnapshotAt?'at '+utc(s.curve.firstSnapshotAt+s.delayMin*60e3):'one delay after the recorder starts')+'.')}else{
    $('apitotal').textContent=int(c.total)+' calls on '+c.day+' (UTC) · '+s.coingeckoTier;const top=c.rows,mx=c.rows[0]?.calls||1;
    $('api').innerHTML='<div class="funnel">'+top.map(r=>'<div class="fr"><span class="lbl" title="'+esc(r.endpoint)+'">'+esc(r.endpoint.replace('/onchain/networks/solana','…/solana').replace('/onchain/simple/networks/solana','…/simple/solana'))+'</span><span class="n">'+int(r.calls)+'</span><span class="b"><i style="width:'+(100*r.calls/mx)+'%"></i></span></div>').join('')+'</div>'+
    '<div class="r2"><span>snapshot '+utc(c.at)+'</span><span>'+c.rows.length+' endpoints</span></div>'}
  learning(s.learning);
  missed(s.missedRunners);
  // how it works + rails
  const R=s.rails;$('model').textContent=s.model;$('model2').textContent=s.model;$('tier').textContent=s.coingeckoTier==='pro'?'Pro API':'Demo API';
  $('railsline').textContent='max '+money(R.maxPositionUsd,0)+' per position, max '+R.maxOpenPositions+' open, daily loss limit '+money(R.dailyLossLimitUsd,0)+', stop-loss '+R.stopLossPct+'%, take-profit '+R.takeProfitPct+'%, max hold '+R.maxHoldMin+'m';
  $('funnelline').textContent='So far: '+int(tot('found'))+' candidates found → '+int(L.spot.verified)+' spot tokens passed scout checks → '+int(tot('proposals'))+' trader proposals → '+int(tot('entered'))+' paper entries → '+int(tot('closed'))+' closed.';
  $('rails').innerHTML='<table>'+[['Max position',money(R.maxPositionUsd,0)],['Max open positions',R.maxOpenPositions],['Daily loss limit',money(R.dailyLossLimitUsd,0)],['Min pool liquidity',money(R.minLiquidityUsd,0)],
    ['Min GeckoTerminal score',R.minGtScore],['Max price gap',R.maxPriceGapBps+' bps'],['Stop-loss',R.stopLossPct+'%'],['Take-profit',R.takeProfitPct+'%'],['Max hold',R.maxHoldMin+' min'],['Kill switch',R.killSwitch?'ON':'off'],
    ['Scout rejections (spot)',int(L.spot.rejected)],['Trader skips',int(s.trader.skips)],['Malformed LLM outputs blocked',int(s.trader.invalidOutputs)],['Cage refusals',int(tot('refused'))]]
    .map(([k,v])=>'<tr><td>'+k+'</td><td class="n num">'+v+'</td></tr>').join('')+'</table>';
  if(openKeys.has('rails'))$('railsec').open=true}

// Missed runners: hindsight on the spot coins the swarm said no to. Every number comes from the payload (cut at the watermark).
const offs=m=>m%60===0?'+'+m/60+'h':'+'+m+'m';
const moveCell=c=>!c||c.at==null?'<span class="faint" title="not taken by the watermark">–</span>':c.price==null?'<span class="mute" title="check taken, CoinGecko had no price">missed</span>':'<span class="num '+cls(c.movePct)+'">'+pct(c.movePct)+'</span>';
const usdK=v=>v==null?'—':'$'+(v>=1e6?(v/1e6).toFixed(1)+'M':v>=1e3?(v/1e3).toFixed(1)+'k':v.toFixed(0));
const BAD={implausible_move:'implausible jump',stale_price:'frozen price',thin_liquidity:'drained / thin pool',liquidity_unknown:'no liquidity read'};
function missed(m){const o=m.offsetsMin,last=o[o.length-1],P=m.runnerPct,L=offs(last);
  $('missedline').textContent=m.checked?int(m.checked)+' checked skips · last '+m.windowHours+'h':'';
  const note='<p class="faint" style="font-size:12px;margin:12px 0 0">Hindsight only: never loosens a cage rail. Moves are sampled at '+o.map(offs).join('/')+' from CoinGecko onchain prices. A missed runner must still be up '+P+'%+ at '+L+', never down '+P+'% on the way, with a pool of at least '+usdK(m.minLiquidityUsd)+' at '+L+'; any jump over +'+int(m.maxPlausiblePct)+'% or a frozen price is bad data, not a runner.</p>';
  if(!m.checked){$('missed').innerHTML=empty(m.tracked?'Skips are being tracked; no '+offs(o[0])+' check before the watermark yet.':'Tracking starts after the next swarm restart; no checks yet.')+note;return}
  const bd=Object.entries(m.badDataBy||{}).filter(([,n])=>n).map(([k,n])=>int(n)+' '+esc(BAD[k]||k)).join(', ');
  const head='<p style="margin:0 0 12px;font-size:14px">Of <b class="num">'+int(m.checked)+'</b> checked skips: <b class="num up">'+int(m.runners)+'</b> missed runner'+(m.runners===1?'':'s')+' (held ≥ +'+P+'% at '+L+') · <b class="num down">'+int(m.dodged)+'</b> dodged dump'+(m.dodged===1?'':'s')+' (fell ≥ '+P+'%: good skips) · <b class="num">'+int(m.badData)+'</b> bad data excluded'+(bd?' <span class="mute">('+bd+')</span>':'')+' · <b class="num">'+int(m.neutral)+'</b> flat or faded'+(m.pending?' · <b class="num">'+int(m.pending)+'</b> awaiting '+L:'')+'</p>';
  const reasons='<div class="mrwrap scroll" tabindex="0" aria-label="Skips by reason"><table class="mr"><thead><tr><th>Stage</th><th>Code</th><th class="n">Checked</th><th class="n">Runners</th><th class="n">Dodged</th><th class="n">Bad data</th></tr></thead><tbody>'+
    m.byReason.map(g=>'<tr><td>'+esc(g.stage)+'</td><td><span class="mono">'+esc(g.code)+'</span>'+(codeLabel(g.code)?' <span class="mute">'+esc(codeLabel(g.code))+'</span>':'')+'</td><td class="n num">'+int(g.checked)+'</td><td class="n num">'+int(g.runners)+'</td><td class="n num">'+int(g.dodged)+'</td><td class="n num">'+int(g.badData)+'</td></tr>').join('')+'</tbody></table></div>';
  const lastOf=r=>r.checks.find(c=>c.offsetMin===last);
  const table=(rows,label,extraHead,extra)=>'<div class="mrwrap scroll" tabindex="0" aria-label="'+label+'"><table class="mr"><thead><tr><th>Token</th><th>Contract</th><th>Why skipped</th><th>Skipped</th>'+o.map(x=>'<th class="n">'+offs(x)+'</th>').join('')+'<th class="n">'+extraHead+'</th></tr></thead><tbody>'+
    rows.map(r=>'<tr><td><div class="r1">'+av(r.symbol,r.mint)+'<span class="sym">'+esc(r.symbol)+'</span></div></td><td class="mrtok">'+tok(r.mint,r.symbol)+'</td>'+
      '<td><span class="chip">'+esc(String(r.stage).toUpperCase())+'</span> <span class="chip k">'+esc(r.code)+'</span>'+(r.detail?'<div class="ev"><div title="'+esc(r.detail)+'">'+esc(r.detail)+'</div></div>':'')+'</td>'+
      '<td class="mono" style="white-space:nowrap">'+time(r.skipAt,S.asOf)+'</td>'+o.map(x=>'<td class="n">'+moveCell(r.checks.find(c=>c.offsetMin===x))+'</td>').join('')+'<td class="n">'+extra(r)+'</td></tr>').join('')+'</tbody></table></div>';
  const runners='<h3 class="mrh" id="h-runners"><span class="chip ok">Missed Runners</span> <span class="mute">sustained winners we skipped</span></h3>'+(m.runnerRows.length?table(m.runnerRows,'Missed runners: sustained winners',L+' pool',r=>'<span class="num">'+usdK(lastOf(r)?.reserveUsd)+'</span>'):empty('No sustained runner in this window: every skipped coin that spiked either dumped, faded by '+L+', or traded on a pool too thin to trust.'));
  const dodged='<h3 class="mrh" id="h-dodged"><span class="chip no">Dodged Dumps · Good Skips</span> <span class="mute">fell '+P+'%+ after we said no</span></h3>'+(m.dodgedRows.length?table(m.dodgedRows,'Dodged dumps: good skips','Worst',r=>'<span class="num down">'+pct(r.minMovePct)+'</span>'):empty('No skipped coin fell '+P+'%+ in this window.'));
  const box=$('missed'),at=[...box.querySelectorAll('.scroll')].map(e=>e.scrollTop);
  box.innerHTML=head+reasons+runners+dodged+note;box.querySelectorAll('.scroll').forEach((e,i)=>{e.scrollTop=at[i]||0})}

const SEV={block:['no','BLOCK'],avoid:['sl','AVOID'],prefer:['ok','PREFER']};
function learning(g){const sc=g.scorecard,P=g.progression,last=P.at(-1);
  $('learnline').textContent=g.reflectedAt?g.lessons.length+' active lessons · '+int(g.reflections)+' reflections · last '+utc(g.reflectedAt,S.asOf):'';
  if(!g.reflectedAt&&!P.length){$('learnkpis').innerHTML=empty('No reflections before the watermark yet.');$('learnchart').innerHTML='';$('lessons').innerHTML='';return}
  const r10=last?last.last10WinRate:null,wr=last?last.winRate:null;
  const k=[['Win rate',wr==null?'—':Math.round(wr*100)+'%',last?last.trades+' closed trades':'',wr,'acc'],
    ['Last 10 win rate',r10==null?'—':Math.round(r10*100)+'%',r10!=null&&wr!=null?(r10>wr?'improving':r10<wr?'below average':'flat'):'',r10,''],
    ['Expectancy',last?signed(last.expectancyUsd):'—','per trade'],
    ['Avg win / loss',sc?signed(sc.avgWinUsd)+' / '+signed(sc.avgLossUsd):'—',sc&&sc.profitFactor!=null?'profit factor '+sc.profitFactor:''],
    ['Active lessons',int(g.lessons.length),g.lessons.filter(l=>l.severity==='block').length+' block · '+g.lessons.filter(l=>l.severity==='avoid').length+' avoid'],
    ['Cooldown replay',g.cooldownReplay?int(g.cooldownReplay.blocked)+' re-entries':'—',g.cooldownReplay?'would have saved '+signed(-g.cooldownReplay.blockedPnlUsd):'']];
  $('learnkpis').innerHTML=k.map(([a,b,c,bar,m])=>kpi(a,esc(b),esc(c),bar,m)).join('');
  if(P.length>1){const W=480,H=160,L=36,R=8,T=8,B=20,t0=P[0].t,t1=P.at(-1).t||t0+1,x=t=>L+(W-L-R)*(t-t0)/Math.max(1,t1-t0),y=v=>T+(H-T-B)*(1-v);
    const line=(f,col,dash)=>'<polyline fill="none" stroke="'+col+'" stroke-width="2"'+(dash?' stroke-dasharray="4 3"':'')+' points="'+P.map(p=>x(p.t).toFixed(1)+','+y(f(p)).toFixed(1)).join(' ')+'"/>';
    let g2=[0,.5,1].map(v=>'<line x1="'+L+'" x2="'+(W-R)+'" y1="'+y(v)+'" y2="'+y(v)+'" stroke="'+C.grid+'"/><text x="'+(L-6)+'" y="'+(y(v)+4)+'" text-anchor="end" font-size="11" fill="'+C.axis+'">'+v*100+'%</text>').join('');
    g2+=line(p=>p.winRate,C.acc)+line(p=>p.last10WinRate,C.hi,true);
    g2+='<text x="'+L+'" y="'+(H-4)+'" font-size="11" fill="'+C.label+'">'+esc(utc(t0,S.asOf))+'</text><text x="'+(W-R)+'" y="'+(H-4)+'" text-anchor="end" font-size="11" fill="'+C.label+'">'+esc(utc(t1,S.asOf))+'</text>';
    $('learnchart').innerHTML='<svg viewBox="0 0 '+W+' '+H+'" role="img" aria-label="Win rate over closed trades"><title>Win rate progression</title>'+g2+'</svg><div class="legend"><span><span style="color:'+C.acc+'">━</span> cumulative win rate</span><span><span style="color:'+C.hi+'">┅</span> last 10 trades</span></div>'}
  else $('learnchart').innerHTML='';
  $('lessons').innerHTML=g.lessons.length?g.lessons.map(l=>{const c=SEV[l.severity]||['','?'];
    return'<div class="row"><div class="r1"><span class="chip '+c[0]+'">'+c[1]+'</span> <span class="chip k">'+esc(l.id)+'</span> <span class="chip">'+esc(l.market)+'</span></div><div class="r2"><span>'+esc(l.text)+'</span></div><div class="r2 faint"><span>evidence: '+l.trades+' trades · '+l.wins+'W/'+l.losses+'L · '+signed(l.pnlUsd)+'</span><span>since '+utc(l.createdAt,S.asOf)+'</span></div></div>'}).join('')
    :empty('No lessons yet: the agent learns after 6 closed trades with a repeated pattern.')}

document.addEventListener('click',e=>{const c=e.target.closest('[data-copy]');if(c){copyText(c.dataset.copy).then(ok=>flash(c,ok));return}});
$('railsec').dataset.k='rails';
$('copy').addEventListener('click',async()=>{if(!S)return;const a=S.account,r=S.run,h=r.startedAt?Math.min(r.hours,Math.floor((S.asOf-r.startedAt)/3600e3)+1):null;
  const txt='HYDRA-Lite paper run'+(h?', hour '+h+'/'+r.hours:'')+': equity '+money(a.equityUsd)+' ('+pct((a.equityUsd-a.startUsd)*100/a.startUsd)+'), '+(S.lanes.spot.entered+S.lanes.stock.entered+S.lanes.perp.entered)+' trades, '+a.wins+'W/'+a.losses+'L, Cage refused '+(S.lanes.spot.refused+S.lanes.stock.refused+S.lanes.perp.refused)+'. Autonomous Solana long-tail swarm on CoinGecko API data. '+(S.live?'FOUNDER LIVE (0m delay, not public)':delayShort(S.delayMin))+'. github.com/needsmorergb/HYDRA-Lite';
  flash($('copy'),await copyText(txt))});

function freshness(){const b=$('banner'),dot=$('dot'),f=$('fresh');if(!S){f.textContent='loading…';return}
  if(S.run.ended){dot.className='dot';f.textContent='run finished'}
  else{const lag=(Date.now()-S.asOf)/60000,quiet=S.decisions[0]?(S.asOf-S.decisions[0].proposal.createdAt)/60000:null;
    dot.className='dot '+(fails?'err':quiet!=null&&quiet>15?'quiet':'live');f.textContent=fails?'offline':quiet!=null&&quiet>15?'quiet '+Math.round(quiet)+'m':'running';
    if(lag>S.delayMin+15&&!fails){b.className='banner on warn';b.textContent='Delayed more than usual ('+Math.round(lag)+' min).'}}
  if(fails){b.className='banner on err';b.textContent='Couldn’t refresh. Showing data as of '+utc(S.asOf)+'. Retrying in 30s.'}else if(!(Date.now()-S.asOf>(S.delayMin+15)*60e3))b.className='banner'}
async function load(){if(document.hidden)return;const want=LIVE;try{const r=await fetch(API+liveQ(),{cache:'no-store',credentials:'same-origin'});if(!r.ok)throw new Error(r.status);
  const j=await r.json();if(want!==LIVE)return;S=j;fails=0;lastOk=Date.now();render()}catch(e){fails++}freshness()}
load();setInterval(load,30000);document.addEventListener('visibilitychange',()=>{if(!document.hidden)load()});
</script></body></html>`;

const PAGES = { founder: build(true), public: build(false) };

/**
 * The dashboard page. `founder` is the server's founder-live gate (private, password-gated dashboard): only then does
 * the page carry the live toggle. The public page has no live control, link or request in it at all.
 */
export function page(founder: boolean): string {
  return founder ? PAGES.founder : PAGES.public;
}
