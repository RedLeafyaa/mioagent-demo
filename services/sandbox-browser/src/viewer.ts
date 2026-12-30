export function renderViewerExpiredHtml(sessionId: string, langRaw = 'zh-CN', themeRaw = 'day'): string {
  const low = String(langRaw || 'zh-CN').toLowerCase();
  const lang = low.startsWith('en') ? 'en' : (low.includes('tw') || low.includes('hk') || low.includes('hant') ? 'zh-TW' : 'zh-CN');
  const night = String(themeRaw || '').toLowerCase() === 'night' || String(themeRaw || '').toLowerCase() === 'dark';
  const copy = {
    en: {
      title: 'Browser session ended',
      desc: 'This cloud browser session was closed or reclaimed after idling. Launch a new browser session anytime.',
    },
    'zh-CN': {
      title: '浏览器会话已结束',
      desc: '该云端浏览器会话已关闭或因闲置自动回收。需要时可随时重新启动。',
    },
    'zh-TW': {
      title: '瀏覽器工作階段已結束',
      desc: '此雲端瀏覽器工作階段已關閉或因閒置自動回收。需要時可隨時重新啟動。',
    },
  }[lang];
  return `<!doctype html><html lang="${lang}"${night ? ' data-theme="night"' : ''}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${copy.title} · MioAgent</title>
<style>
:root{--bg:#faf7f2;--surface:#ffffff;--border:#e6dfd3;--text:#1f1d1a;--muted:#6e685f;--accent:#c4572d}
html[data-theme="night"]{--bg:#1b1a18;--surface:#23211e;--border:#34312c;--text:#ece8e0;--muted:#a59e92;--accent:#d9754f}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Noto Sans SC",sans-serif}
.card{max-width:360px;width:100%;padding:24px 22px;border-radius:14px;border:1px solid var(--border);background:var(--surface);text-align:center;box-shadow:0 6px 24px rgba(44,36,24,.06)}
.icon{width:40px;height:40px;margin:0 auto 12px;border-radius:10px;border:1px solid var(--border);background:var(--bg);display:flex;align-items:center;justify-content:center;color:var(--accent)}
h1{margin:0 0 6px;font-size:15px;font-weight:600}
p{margin:0;font-size:12.5px;line-height:1.6;color:var(--muted)}
</style></head><body>
<div class="card">
  <div class="icon"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg></div>
  <h1>${copy.title}</h1>
  <p>${copy.desc}</p>
</div>
<script>try{window.parent&&window.parent!==window&&window.parent.postMessage({type:'mio-browser-session-expired',sessionId:${JSON.stringify(sessionId)}},'*');}catch{}</script>
</body></html>`;
}

export function renderViewerHtml(sessionId: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cloud Browser · MioAgent</title>
<style>
:root{--bg:#faf7f2;--bar:#f4efe6;--surface:#ffffff;--border:#e6dfd3;--text:#1f1d1a;--muted:#6e685f;--ok-bg:#e7f3ec;--ok-fg:#256a4b;--off-bg:#f8e8e2;--off-fg:#b43c2a;--accent:#c4572d;--accent-hover:#ad4a24;--accent-fg:#fff;--take-bg:#256a4b;--shadow:0 2px 12px rgba(44,36,24,.06)}
html[data-theme="night"]{--bg:#1b1a18;--bar:#211f1c;--surface:#272420;--border:#37332d;--text:#ece8e0;--muted:#a59e92;--ok-bg:#1c3127;--ok-fg:#6ee7b7;--off-bg:#38221e;--off-fg:#fca5a5;--accent:#d9754f;--accent-hover:#e2825d;--accent-fg:#fff;--take-bg:#227050;--shadow:0 2px 14px rgba(0,0,0,.35)}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Noto Sans SC",sans-serif;display:flex;flex-direction:column;height:100vh;user-select:none;overflow:hidden}
.bar{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 12px;background:var(--bar);border-bottom:1px solid var(--border);white-space:nowrap;flex-shrink:0}
.left{display:flex;align-items:center;gap:8px;min-width:0;flex-shrink:0;overflow:visible}
.brand{font-size:13px;font-weight:600;color:var(--text);overflow:hidden;text-overflow:ellipsis;max-width:140px}
body.embed .brand{display:none}
.conn{display:inline-flex;align-items:center;gap:5px;font-size:11.5px;font-weight:500;padding:3px 9px;border-radius:999px;background:var(--ok-bg);color:var(--ok-fg);flex-shrink:0;white-space:nowrap}
.conn .dot{width:6px;height:6px;border-radius:50%;background:currentColor}
.conn.off{background:var(--off-bg);color:var(--off-fg)}
.ctrl{display:flex;gap:8px;align-items:center;flex-shrink:0}
.seg{display:inline-flex;align-items:center;padding:2px;border-radius:10px;border:1px solid var(--border);background:var(--bg);gap:2px}
.seg-btn{height:24px;padding:0 9px;border:0;border-radius:8px;background:transparent;color:var(--muted);cursor:pointer;font-size:11.5px;font-weight:500;white-space:nowrap;transition:background .15s,color .15s,box-shadow .15s}
.mode-tip{display:none;align-items:center;gap:6px;padding:5px 12px;font-size:11.5px;line-height:1.4;color:var(--muted);background:var(--surface);border-bottom:1px solid var(--border);flex-shrink:0}
.mode-tip.show{display:flex}
.seg-btn:hover{color:var(--text)}
.seg-btn.active{background:var(--surface);color:var(--text);box-shadow:0 1px 2px rgba(44,36,24,.08)}
.seg-btn:disabled{opacity:.5;cursor:not-allowed}
button.act{height:28px;padding:0 12px;border:1px solid var(--border);border-radius:10px;background:var(--surface);color:var(--text);cursor:pointer;font-size:12px;font-weight:500;white-space:nowrap;transition:background .15s,border-color .15s}
@media (max-width: 440px){
  .bar{flex-wrap:wrap;gap:6px;padding:6px 8px}
  .conn{font-size:11px;padding:2px 7px}
  .ctrl{gap:6px;flex-wrap:wrap}
  .seg-btn{height:22px;padding:0 7px;font-size:11px}
  button.act{height:26px;padding:0 9px;font-size:11.5px}
}
button.act:hover{border-color:var(--muted)}
button.act.primary{background:var(--accent);color:var(--accent-fg);border-color:var(--accent)}
button.act.primary:hover{background:var(--accent-hover);border-color:var(--accent-hover)}
button.act.takeover{background:var(--take-bg);color:#fff;border-color:var(--take-bg)}
button.act:disabled{opacity:.5;cursor:not-allowed}
.stage{flex:1;position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:12px;background:var(--bg);overflow:hidden}
body.embed .stage{padding:10px}
.vp{position:relative;width:100%;max-height:100%;aspect-ratio:16/10;border-radius:12px;overflow:hidden;border:1px solid var(--border);background:var(--surface);box-shadow:var(--shadow);display:flex;align-items:center;justify-content:center}
canvas{width:100%;height:100%;display:block;object-fit:contain;cursor:pointer;outline:none;opacity:0;transition:opacity .2s ease;touch-action:none}
canvas.ready{opacity:1}
.ph{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;background:var(--surface);color:var(--muted);font-size:13px;transition:opacity .2s ease;pointer-events:none}
.ph.hide{opacity:0}
.ph.done .pulse{display:none}
.closed-overlay{position:absolute;inset:0;display:none;align-items:center;justify-content:center;padding:20px;background:rgba(250,247,242,.92);z-index:5}
html[data-theme="night"] .closed-overlay{background:rgba(27,26,24,.92)}
.closed-overlay.show{display:flex}
.closed-card{max-width:300px;width:100%;padding:20px 18px;border-radius:14px;border:1px solid var(--border);background:var(--surface);text-align:center;box-shadow:var(--shadow)}
.closed-card h2{margin:0 0 6px;font-size:14px;font-weight:600;color:var(--text)}
.closed-card p{margin:0 0 14px;font-size:12px;line-height:1.55;color:var(--muted)}
.closed-actions{display:flex;align-items:center;justify-content:center;gap:8px;flex-wrap:wrap}
.pulse{width:26px;height:26px;border-radius:50%;border:2px solid var(--border);border-top-color:var(--accent);animation:spin .9s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
#ime{position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none}
</style></head><body>
<div class="bar">
  <div class="left"><span id="brand" class="brand">Cloud Browser</span><span id="conn" class="conn off"><span class="dot"></span><span id="connTxt">Connecting…</span></span></div>
  <div class="ctrl">
    <div id="qualitySeg" class="seg" role="radiogroup" aria-label="Quality">
      <button type="button" class="seg-btn" data-q="smooth" role="radio" aria-checked="false">Smooth</button>
      <button type="button" class="seg-btn active" data-q="clear" role="radio" aria-checked="true">Standard</button>
      <button type="button" class="seg-btn" data-q="hd" role="radio" aria-checked="false">HD</button>
    </div>
    <button id="takeover" class="act primary" type="button">Take Over</button>
  </div>
</div>
<div id="modeTip" class="mode-tip"></div>
<div class="stage">
  <div class="vp">
    <canvas id="cv" width="1280" height="800" tabindex="0"></canvas>
    <div id="ph" class="ph"><div class="pulse"></div><div id="phTxt">Connecting to browser…</div></div>
    <div id="closedOverlay" class="closed-overlay">
      <div class="closed-card">
        <h2 id="closedTitle">Browser window closed</h2>
        <p id="closedDesc">Reopen a fresh window here, or release this window.</p>
        <div class="closed-actions">
          <button id="reopenBtn" class="act primary" type="button">Reopen Window</button>
          <button id="releaseWinBtn" class="act" type="button">Release Window</button>
        </div>
      </div>
    </div>
  </div>
  <input id="ime" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false">
</div>
<script>
const sid=${JSON.stringify(sessionId)};
const qs=new URLSearchParams(location.search);
const rawLang=(qs.get('lang')||navigator.language||'zh-CN').toLowerCase();
const lang=rawLang.startsWith('en')?'en':(rawLang.includes('tw')||rawLang.includes('hk')||rawLang.includes('hant')?'zh-TW':'zh-CN');
const slot=Math.max(0,Number(qs.get('slot')||0)||0);
const viewMode=qs.get('mode')==='isolated'?'isolated':'shared';
const theme=(qs.get('theme')||'day').toLowerCase();
if(theme==='night'||theme==='dark')document.documentElement.setAttribute('data-theme','night');
if(qs.get('embed')==='1')document.body.classList.add('embed');
const T={
  en:{brand:'Cloud Browser',connecting:'Connecting…',live:'Live',liveHttp:'Live · Compat',reconnecting:'Reconnecting…',ended:'Session Ended',smooth:'Smooth',clear:'Standard',hd:'HD',take:'Take Over',back:'Hand Back',phConn:'Connecting to browser…',phReconn:'Reconnecting to browser…',phEnded:'Browser session has ended.',winShared:'Window #'+(slot+1)+' · Stay Signed In',winIsolated:'Window #'+(slot+1)+' · Independent',preempted:'Another window took control; this view returned to watch mode.',closedTitle:'Browser window closed',closedDesc:'Reopen a fresh window here, or release this window.',reopen:'Reopen Window',reopening:'Opening…',releaseWin:'Release Window'},
  'zh-CN':{brand:'云端浏览器',connecting:'连接中…',live:'已连接',liveHttp:'已连接 · 兼容模式',reconnecting:'重连中…',ended:'已结束',smooth:'流畅',clear:'标准',hd:'高清',take:'接管操作',back:'交回助手',phConn:'正在连接浏览器画面…',phReconn:'正在重新连接画面…',phEnded:'浏览器会话已结束',winShared:'窗口 #'+(slot+1)+' · 保持登录',winIsolated:'窗口 #'+(slot+1)+' · 独立资料',preempted:'其他窗口已接管操作，当前窗口已切回观察模式。',closedTitle:'当前浏览器窗口已关闭',closedDesc:'你可以一键重新打开窗口，或释放此窗口。',reopen:'重新打开窗口',reopening:'正在打开…',releaseWin:'释放此窗口'},
  'zh-TW':{brand:'雲端瀏覽器',connecting:'連線中…',live:'已連線',liveHttp:'已連線 · 相容模式',reconnecting:'重連中…',ended:'已結束',smooth:'流暢',clear:'標準',hd:'高清',take:'接管操作',back:'交回助手',phConn:'正在連線瀏覽器畫面…',phReconn:'正在重新連線畫面…',phEnded:'瀏覽器工作階段已結束',winShared:'視窗 #'+(slot+1)+' · 保持登入',winIsolated:'視窗 #'+(slot+1)+' · 獨立資料',preempted:'其他視窗已接管操作，目前視窗已切回觀察模式。',closedTitle:'目前瀏覽器視窗已關閉',closedDesc:'你可以一鍵重新開啟視窗，或釋放此視窗。',reopen:'重新開啟視窗',reopening:'正在開啟…',releaseWin:'釋放此視窗'}
}[lang];
document.title=T.brand+' · MioAgent';
document.getElementById('brand').textContent=T.brand;
const modeTipEl=document.getElementById('modeTip');
let preemptTimer=null;
function restoreModeTip(){if(!modeTipEl)return;modeTipEl.textContent=viewMode==='isolated'?T.winIsolated:T.winShared;modeTipEl.classList.add('show');}
restoreModeTip();
const closedOverlay=document.getElementById('closedOverlay'),reopenBtn=document.getElementById('reopenBtn'),releaseWinBtn=document.getElementById('releaseWinBtn');
document.getElementById('closedTitle').textContent=T.closedTitle;
document.getElementById('closedDesc').textContent=T.closedDesc;
reopenBtn.textContent=T.reopen;releaseWinBtn.textContent=T.releaseWin;
function setWindowClosedUi(isClosed){
  if(!closedOverlay)return;
  closedOverlay.classList.toggle('show',Boolean(isClosed));
  if(!isClosed){reopenBtn.disabled=false;reopenBtn.textContent=T.reopen;}
}
const cv=document.getElementById('cv'),ctx=cv.getContext('2d'),ph=document.getElementById('ph'),phTxt=document.getElementById('phTxt');
const qSeg=document.getElementById('qualitySeg'),qBtns=Array.from(qSeg.querySelectorAll('.seg-btn'));
const tkEl=document.getElementById('takeover'),connEl=document.getElementById('conn'),connTxt=document.getElementById('connTxt'),ime=document.getElementById('ime');
qBtns.forEach(b=>{const k=b.dataset.q;if(k&&T[k])b.textContent=T[k];});
tkEl.textContent=T.take;phTxt.textContent=T.phConn;
function setQualityUi(q){qBtns.forEach(b=>{const on=b.dataset.q===q;b.classList.toggle('active',on);b.setAttribute('aria-checked',on?'true':'false');});}
function notifyExpired(){try{window.parent&&window.parent!==window&&window.parent.postMessage({type:'mio-browser-session-expired',sessionId:sid},'*');}catch{}}
let owner='agent',ws=null,ended=false,hasFrame=false,retryMs=1000,pendingBlob=null,decoding=false,pendingOwnerAction=null;
let wsFailCount=0,httpFallback=false,httpPollTimer=null,wsProbeTimer=null,wsRetryTimer=null;
let dragging=false,activePointerId=null,activeBtn='left',lastPt={x:0,y:0},composing=false,lastMoveTs=0;
let wheelX=0,wheelY=0,wheelPt={x:0,y:0},wheelTimer=null;
function notifyOwnerChange(nextOwner){try{window.parent&&window.parent!==window&&window.parent.postMessage({type:'mio-browser-owner-change',sessionId:sid,owner:nextOwner},location.origin);}catch{}}
function send(obj){
  const payload={...obj,slot};
  if(ws&&ws.readyState===1){ws.send(JSON.stringify(payload));return;}
  if(ended)return;
  const base='/api/v4/browser/sessions/'+encodeURIComponent(sid);
  if(obj.type==='input'){
    if(!httpFallback)return;
    fetch(base+'/input',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({...payload,type:obj.eventType})}).catch(()=>{});
  }else if(obj.type==='owner'){
    fetch(base+'/takeover',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({owner:obj.owner,slot})})
      .then((r)=>{if(!r.ok)return;owner=obj.owner;tkEl.textContent=owner==='human'?T.back:T.take;tkEl.className=owner==='human'?'act takeover':'act primary';tkEl.disabled=false;if(owner!=='human')releaseDrag();pendingOwnerAction=null;notifyOwnerChange(owner);})
      .catch(()=>{tkEl.disabled=false;pendingOwnerAction=null;});
  }else if(obj.type==='quality'){
    fetch(base+'/quality',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({quality:obj.quality,slot})}).catch(()=>{});
  }else if(obj.type==='slot.reopen'){
    fetch(base+'/reopen',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({slot})})
      .then((r)=>{if(r.ok)setWindowClosedUi(false);else{reopenBtn.disabled=false;reopenBtn.textContent=T.reopen;}})
      .catch(()=>{reopenBtn.disabled=false;reopenBtn.textContent=T.reopen;});
  }
}
function stopHttpFallback(){
  httpFallback=false;
  if(httpPollTimer){clearTimeout(httpPollTimer);httpPollTimer=null;}
  if(wsProbeTimer){clearTimeout(wsProbeTimer);wsProbeTimer=null;}
}
function scheduleWsProbe(){
  if(ended||!httpFallback||wsProbeTimer)return;
  wsProbeTimer=setTimeout(()=>{
    wsProbeTimer=null;
    if(!ended&&httpFallback&&(!ws||ws.readyState===3))connect(true);
  },15000);
}
function startHttpFallback(){
  if(ended||httpFallback)return;
  httpFallback=true;
  if(wsRetryTimer){clearTimeout(wsRetryTimer);wsRetryTimer=null;}
  const pollOnce=async()=>{
    httpPollTimer=null;
    if(ended||!httpFallback)return;
    try{
      const r=await fetch('/api/v4/browser/sessions/'+encodeURIComponent(sid)+'/screenshot?format=jpeg&slot='+slot+'&t='+Date.now(),{credentials:'same-origin',cache:'no-store'});
      if(r.status===404||r.status===410){
        ended=true;stopHttpFallback();hasFrame=false;cv.classList.remove('ready');ph.classList.remove('hide');ph.classList.add('done');setConn(T.ended,false,T.phEnded);notifyWsStatus('ended');tkEl.disabled=true;qBtns.forEach(b=>b.disabled=true);notifyExpired();return;
      }
      if(r.ok){
        const blob=await r.blob();
        if(blob&&blob.size>0){pendingBlob=blob;pumpFrame();setConn(T.liveHttp,true);notifyWsStatus('connected');}
      }
    }catch{}
    if(!ended&&httpFallback)httpPollTimer=setTimeout(pollOnce,document.hidden?1500:450);
  };
  void pollOnce();
  scheduleWsProbe();
}
function notifyWsStatus(st){try{window.parent&&window.parent!==window&&window.parent.postMessage({type:'mio-browser-ws-status',sessionId:sid,state:st},location.origin);}catch{}}
function setConn(txt,ok,phMsg){connTxt.textContent=txt;connEl.className=ok?'conn':'conn off';if(!hasFrame&&phMsg)phTxt.textContent=phMsg;}
async function pumpFrame(){
  if(decoding||!pendingBlob)return;
  decoding=true;
  while(pendingBlob){
    const blob=pendingBlob;pendingBlob=null;
    try{
      const bmp=await createImageBitmap(blob);
      if(cv.width!==bmp.width||cv.height!==bmp.height){cv.width=bmp.width;cv.height=bmp.height;}
      ctx.drawImage(bmp,0,0);bmp.close();
      if(!hasFrame){hasFrame=true;cv.classList.add('ready');ph.classList.add('hide');}
    }catch{}
  }
  decoding=false;
}
function connect(isProbe){
  if(ended)return;
  if(!httpFallback)setConn(T.connecting,false,T.phConn);
  try{if(ws&&(ws.readyState===0||ws.readyState===1))ws.close();}catch{}
  ws=new WebSocket((location.protocol==='https:'?'wss:':'ws:')+'//'+location.host+'/ws/browser/sessions/'+sid+'?slot='+slot);
  ws.binaryType='blob';
  ws.onopen=()=>{wsFailCount=0;stopHttpFallback();if(wsRetryTimer){clearTimeout(wsRetryTimer);wsRetryTimer=null;}retryMs=1000;setConn(T.live,true);notifyWsStatus('connected');};
  ws.onclose=(ev)=>{
    if(ended)return;
    wsFailCount+=1;
    if(httpFallback){scheduleWsProbe();return;}
    const codeTag=ev&&ev.code?' ('+ev.code+')':'';
    setConn(T.reconnecting+codeTag,false,T.phReconn+codeTag);
    notifyWsStatus('reconnecting');
    if(wsFailCount>=2){startHttpFallback();return;}
    if(wsRetryTimer)clearTimeout(wsRetryTimer);
    wsRetryTimer=setTimeout(()=>{wsRetryTimer=null;if(!ended&&!httpFallback){retryMs=Math.min(5000,retryMs*1.6);connect(false);}},retryMs);
  };
  ws.onerror=()=>{try{ws.close();}catch{}};
  ws.onmessage=(ev)=>{
    if(typeof ev.data==='string'){
      try{
        const m=JSON.parse(ev.data);
        if(m.type==='ended'){ended=true;stopHttpFallback();if(wsRetryTimer){clearTimeout(wsRetryTimer);wsRetryTimer=null;}hasFrame=false;cv.classList.remove('ready');ph.classList.remove('hide');ph.classList.add('done');setConn(T.ended,false,T.phEnded);notifyWsStatus('ended');tkEl.disabled=true;qBtns.forEach(b=>b.disabled=true);notifyExpired();try{ws.close();}catch{}return;}
        if(m.type==='status'){
          owner=m.data.owner;setQualityUi(m.data.quality||'clear');
          setWindowClosedUi(Boolean(m.data.windowClosed));
          tkEl.textContent=owner==='human'?T.back:T.take;
          tkEl.className=owner==='human'?'act takeover':'act primary';
          tkEl.disabled=false;
          if(owner!=='human')releaseDrag();
          if(m.data.takeoverPreempted&&modeTipEl){
            modeTipEl.textContent=T.preempted;modeTipEl.classList.add('show');
            if(preemptTimer)clearTimeout(preemptTimer);
            preemptTimer=setTimeout(()=>{preemptTimer=null;restoreModeTip();},4000);
          }
          if(pendingOwnerAction&&owner===pendingOwnerAction){pendingOwnerAction=null;notifyOwnerChange(owner);}
        }
      }catch{}
    }else{pendingBlob=ev.data;pumpFrame();}
  };
}
connect(false);
window.addEventListener('beforeunload',()=>{ended=true;stopHttpFallback();if(wsRetryTimer){clearTimeout(wsRetryTimer);wsRetryTimer=null;}try{if(ws)ws.close();}catch{}});
qBtns.forEach(b=>{b.onclick=()=>{const q=b.dataset.q;if(!q)return;setQualityUi(q);send({type:'quality',quality:q});b.blur();if(owner==='human')try{ime.focus({preventScroll:true});}catch{}};});
let tkResetTimer=null;
tkEl.onclick=()=>{
  const next=owner==='human'?'agent':'human';
  pendingOwnerAction=next;
  tkEl.disabled=true;
  if(tkResetTimer)clearTimeout(tkResetTimer);
  tkResetTimer=setTimeout(()=>{tkEl.disabled=false;tkResetTimer=null;},1500);
  if(next==='agent')releaseDrag();
  send({type:'owner',owner:next});
  if(next==='human')try{ime.focus({preventScroll:true});}catch{}
};
reopenBtn.onclick=()=>{
  reopenBtn.disabled=true;
  reopenBtn.textContent=T.reopening;
  send({type:'slot.reopen'});
  setTimeout(()=>{if(closedOverlay.classList.contains('show')){reopenBtn.disabled=false;reopenBtn.textContent=T.reopen;}},6000);
};
releaseWinBtn.onclick=()=>{
  try{window.parent&&window.parent!==window&&window.parent.postMessage({type:'mio-browser-release-slot',sessionId:sid,slot},location.origin);}catch{}
};
function xy(e){
  const r=cv.getBoundingClientRect();
  if(!r.width||!r.height)return lastPt;
  const x=Math.max(0,Math.min(cv.width-1,Math.round((e.clientX-r.left)*cv.width/r.width)));
  const y=Math.max(0,Math.min(cv.height-1,Math.round((e.clientY-r.top)*cv.height/r.height)));
  return{x,y};
}
function btnName(e){return e.button===2?'right':e.button===1?'middle':'left';}
function releaseDrag(e){
  if(!dragging)return;
  const pid=activePointerId;
  const btn=activeBtn||'left';
  dragging=false;
  activePointerId=null;
  if(pid!==null){try{if(cv.hasPointerCapture(pid))cv.releasePointerCapture(pid);}catch{}}
  const pt=(e&&typeof e.clientX==='number')?xy(e):lastPt;
  lastPt=pt;
  if(owner==='human')send({type:'input',kind:'mouse',eventType:'mouseReleased',button:btn,...pt});
}
cv.oncontextmenu=(e)=>{if(owner==='human')e.preventDefault();};
cv.addEventListener('pointerdown',(e)=>{
  if(owner!=='human')return;
  e.preventDefault();
  dragging=true;
  activePointerId=e.pointerId;
  activeBtn=btnName(e);
  try{cv.setPointerCapture(e.pointerId);}catch{}
  lastPt=xy(e);
  send({type:'input',kind:'mouse',eventType:'mousePressed',button:activeBtn,...lastPt});
});
cv.addEventListener('pointermove',(e)=>{
  if(owner!=='human')return;
  const now=performance.now();
  if(now-lastMoveTs<(dragging?45:80))return;
  lastMoveTs=now;
  lastPt=xy(e);
  send({type:'input',kind:'mouse',eventType:'mouseMoved',...lastPt});
});
cv.addEventListener('pointerup',(e)=>{
  if(owner!=='human')return;
  releaseDrag(e);
  try{ime.focus({preventScroll:true});}catch{}
});
cv.addEventListener('pointercancel',(e)=>releaseDrag(e));
cv.addEventListener('lostpointercapture',(e)=>releaseDrag(e));
window.addEventListener('mouseup',(e)=>releaseDrag(e));
window.addEventListener('blur',()=>releaseDrag());
document.addEventListener('visibilitychange',()=>{if(document.hidden)releaseDrag();});
cv.addEventListener('wheel',(e)=>{
  if(owner!=='human')return;
  e.preventDefault();
  wheelX+=e.deltaX;wheelY+=e.deltaY;wheelPt=xy(e);
  if(!wheelTimer){wheelTimer=setTimeout(()=>{send({type:'input',kind:'wheel',...wheelPt,deltaX:wheelX,deltaY:wheelY});wheelX=0;wheelY=0;wheelTimer=null;},60);}
},{passive:false});
ime.addEventListener('compositionstart',()=>{composing=true;});
ime.addEventListener('compositionend',(e)=>{composing=false;if(owner==='human'&&e.data){send({type:'input',kind:'key',eventType:'insertText',text:e.data});}ime.value='';});
ime.addEventListener('paste',(e)=>{if(owner!=='human')return;const t=e.clipboardData?.getData('text')||'';if(t){e.preventDefault();send({type:'input',kind:'key',eventType:'insertText',text:t});}});
function onKeyDown(e){
  if(owner!=='human'||composing||e.isComposing||e.key==='Process')return;
  if(['Control','Shift','Alt','Meta'].includes(e.key))return;
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='v')return;
  e.preventDefault();
  const hasMod=e.ctrlKey||e.altKey||e.metaKey;
  if(!hasMod&&e.key.length===1){send({type:'input',kind:'key',eventType:'insertText',key:e.key,text:e.key});}
  else{send({type:'input',kind:'key',eventType:'keyDown',key:e.key,ctrlKey:e.ctrlKey,altKey:e.altKey,shiftKey:e.shiftKey,metaKey:e.metaKey});}
}
ime.addEventListener('keydown',onKeyDown);
cv.addEventListener('keydown',onKeyDown);
</script></body></html>`;
}
