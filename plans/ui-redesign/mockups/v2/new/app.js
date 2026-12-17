'use strict';
const $=(s,r=document)=>r.querySelector(s),$$=(s,r=document)=>[...r.querySelectorAll(s)];
const ICON_FOLDER='<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>';
const STAR='<svg viewBox="0 0 24 24" width="18" height="18" stroke-linejoin="round" stroke-width="2"><path d="M12 3.2l2.6 5.6 6.1.7-4.5 4.2 1.2 6-5.4-3-5.4 3 1.2-6-4.5-4.2 6.1-.7z"></path></svg>';
const PER_PAGE=24;
const S={mode:'games',layout:'shelf',screen:'home',tab:'games',page:0,sel:0,shelf:0,hover:false,
  favs:new Set(['Mario Kart Wii','Super Mario Galaxy','Hades']),
  folders:[{p:'/mnt/storage/Downloads',at:'12/15/2026, 2:41:07 PM'},{p:'/home/user/Videos/To sort',at:'12/15/2026, 2:41:07 PM'}],
  browse:''};
const FS={'':['/home/user','/mnt/storage'],'/home/user':['Downloads','Games','Movies','Videos'],'/home/user/Videos':['To sort','Shows'],'/mnt/storage':['Downloads','Wii','Switch','Movies','Series']};

function toast(m){const t=$('#toast');t.textContent=m;t.classList.add('show');clearTimeout(toast.t);toast.t=setTimeout(()=>t.classList.remove('show'),1900)}
function clock(){const d=new Date(),p=n=>String(n).padStart(2,'0');$('#clock').textContent=p(d.getHours())+':'+p(d.getMinutes());$('#date').textContent=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][d.getDay()]+' '+(d.getMonth()+1)+'/'+d.getDate()}
clock();setInterval(clock,20000);
const esc=s=>String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const chip=(k,label,act)=>`<button class="chip" data-act="${act}"><kbd class="kc">${k}</kbd>${label}</button>`;
function report(){try{parent.postMessage({t:'state',mode:S.mode,layout:S.layout,screen:S.screen,tab:S.tab},'*')}catch(e){}}

/* ---------------- home: games ---------------- */
function gamesPageCount(){return Math.ceil(GAMES.length/PER_PAGE)}
function tile(g,i){
  const fav=S.favs.has(g.t);
  return `<div class="wii-channel ${g.a?'has-art':''}" data-i="${i}"><button type="button" class="fav-star ${fav?'on':''}" title="Star or add to Backlog (X or Y)" aria-label="Star">${STAR}</button>${g.a?`<img class="channel-art" src="${g.a}" alt="" draggable="false">`:''}<span class="channel-badge badge-${g.c}">${g.c}</span><div class="channel-title">${esc(g.t)}</div></div>`;
}
function renderGames(){
  const main=$('#main');document.body.classList.remove('on-pads');
  if(S.page<0){const t=document.createElement('div');t.innerHTML=PADS;main.innerHTML=t.firstChild.innerHTML;document.body.classList.add('on-pads');
    $('#pad-hints').innerHTML=`<button class="chip" data-act="y"><kbd class="kc">Y</kbd>Connect controller</button><span class="chip dim"><kbd class="kc dim">LB / RB</kbd>Page</span>`;
    $('.page-arrow.left',main).onclick=()=>act('lb');$('.page-arrow.right',main).onclick=()=>act('rb');return}
  const items=GAMES.slice(S.page*PER_PAGE,S.page*PER_PAGE+PER_PAGE);
  main.innerHTML=`<div class="page-arrow left" data-act="lb" title="Previous page (LB)"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg></div>
  <div class="wii-grid g6">${items.map((g,i)=>tile(g,S.page*PER_PAGE+i)).join('')}</div>
  <div class="page-arrow right ${S.page>=gamesPageCount()-1?'hidden':''}" data-act="rb" title="Next page (RB)"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5l7 7-7 7"/></svg></div>`;
  S.sel=Math.min(Math.max(S.sel,S.page*PER_PAGE),S.page*PER_PAGE+items.length-1);paintSel();
}
/* ---------------- home: media, rows layout ---------------- */
const MEDIA=()=>MOVIES.concat(SERIES).sort((a,b)=>a.t.localeCompare(b.t));
function mtile(m,i,cw){
  return `<div class="wii-channel mediacard has-art" data-st="${m.st}" data-i="${i}">${cw&&m.ep?`<span class="ep-tag">${m.ep}</span>`:''}<img class="channel-art" src="${m.art}" alt="" draggable="false"><span class="channel-badge badge-${m.k==='movie'?'movies':'series'}">${m.k==='movie'?'movies':'series'}</span><div class="channel-title">${esc(m.t)}</div>${cw?`<div class="prog"><i style="width:${Math.round(m.p*100)}%"></i></div>`:''}</div>`;
}
function rowsData(){const all=MEDIA();const cw=all.filter(m=>m.p).sort((a,b)=>b.p-a.p).slice(0,6);return{cw,rest:all.filter(m=>!cw.includes(m))}}
function renderRows(){
  const {cw,rest}=rowsData();const per=18;const pages=Math.ceil(rest.length/per);S.page=Math.min(Math.max(S.page,0),pages-1);
  const items=rest.slice(S.page*per,S.page*per+per);
  $('#main').innerHTML=`<div class="page-arrow left ${S.page<=0?'hidden':''}" data-act="lb"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg></div>
  <div class="rows-wrap"><div class="row-label">Continue watching</div><div class="wii-grid cw">${cw.map((m,i)=>mtile(m,'c'+i,true)).join('')}</div>
  <div class="row-label">${S.page===0?'Movies &amp; series':'Movies &amp; series · page '+(S.page+1)}</div><div class="wii-grid main">${items.map((m,i)=>mtile(m,'m'+i,false)).join('')}</div></div>
  <div class="page-arrow right ${S.page>=pages-1?'hidden':''}" data-act="rb"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5l7 7-7 7"/></svg></div>`;
  S.rowItems=cw.map((m,i)=>m).concat(items);S.cwN=cw.length;S.sel=Math.min(S.sel,S.rowItems.length-1);paintSel();
}
/* ---------------- home: media, shelf layout ---------------- */
function tone(st,t){const h=hsh(t),a=(h%100)/100,b=((h>>7)%100)/100;
  if(st==='fav')return `hsl(${43+a*9},${86+b*9}%,${43+a*7}%)`;
  if(st==='done')return `hsl(${118+a*40},${42+b*14}%,${31+b*9}%)`;
  return `hsl(${12+a*14},${84+b*8}%,${46+a*7}%)`}
function renderShelf(){
  const lists=[['Movies',MOVIES],['Series',SERIES]];
  $('#main').innerHTML=`<div class="shelves">${lists.map(([n,l],si)=>`<div class="shelf"><div class="shelf-label">${n}</div><div class="books" data-s="${si}">${l.map((m,i)=>{const h=hsh(m.t);const ht=342+(h%5)*4;
    return `<div class="book" data-s="${si}" data-i="${i}" style="height:${ht}px;background:${tone(m.st,m.t)}"><img class="b-art" src="${m.art}" alt=""><div class="b-title"><span>${esc(m.t)}</span></div><div class="b-cover" style="background-image:url('${m.art}')"></div><div class="b-pill">${esc(m.t)}</div></div>`}).join('')}</div><div class="shelf-board"></div></div>`).join('')}</div>`;
  S.sel=Math.min(S.sel,lists[S.shelf][1].length-1);paintSel();
}
function paintSel(){
  if(S.screen!=='home')return;
  if(S.mode==='games'){$$('#main .wii-channel').forEach(e=>e.classList.toggle('selected',+e.dataset.i===S.sel))}
  else if(S.layout==='rows'){$$('#main .wii-channel').forEach(e=>{const id=e.dataset.i;const idx=id[0]==='c'?+id.slice(1):S.cwN+ +id.slice(1);e.classList.toggle('selected',idx===S.sel)})}
  else{$$('#main .book').forEach(e=>{const on=+e.dataset.s===S.shelf&&+e.dataset.i===S.sel;e.classList.toggle('focus',on);if(on)e.scrollIntoView({inline:'nearest',block:'nearest'})})}
}
/* ---------------- settings ---------------- */
function renderSettings(keepFocus){
  const scr=$('#screen');scr.hidden=false;
  const tabs=PANES.tabs;
  scr.innerHTML=`<div class="scr-head"><div><h1>Settings</h1></div>
   <div class="tabbar"><kbd class="kc" data-act="lb" title="Previous section (LB)">LB</kbd>${tabs.map(([id,n])=>`<button class="tab ${id===S.tab?'active':''}" data-tab="${id}">${esc(n)}</button>`).join('')}<kbd class="kc" data-act="rb" title="Next section (RB)">RB</kbd></div></div>
   <div class="scr-body" id="sbody"><div class="cols ${S.tab==='mappings'?'single':''}">${PANES[S.tab]}</div></div>
   <div class="hintbar">${chip('A','Select','a')}${chip('B','Back','b')}${chip('LB / RB','Section','rb')}<span class="meta">${esc(PANES.foot.split('\n')[1])}</span></div>`;
  $$('#sbody [style*="display:none"],#sbody [style*="display: none"]').forEach(e=>e.remove());$$('#sbody [disabled]').forEach(e=>e.removeAttribute('disabled'));
  $$('#sbody input[type=text]').forEach(i=>i.setAttribute('spellcheck','false'));
  const rd=$('#roms-dir'),md=$('#media-dir');if(rd)rd.value='/home/user/roms';if(md)md.value='/home/user/media';const ph=$('#pause-hold');if(ph){ph.oninput=()=>{const v=+ph.value;ph.style.setProperty('--fill',(v/2*100)+'%');const o=$('#pause-hold-value');if(o)o.textContent=v+' s'}}
  const first=focusables()[0];setPf(S.tabFocus&&keepFocus?$(`.tab.active`):($$('#sbody button,#sbody input,#sbody select')[0]||first));
}
const VOL=['0%','10%','20%','35%','50%','70%','100%'];
function paneClick(btn){
  const t=btn.textContent.trim();
  if(/^(On|Off)$/.test(t))btn.textContent=t==='On'?'Off':'On';
  else if(/^(Yes|No)$/.test(t))btn.textContent=t==='Yes'?'No':'Yes';
  else if(/%$/.test(t))btn.textContent=VOL[(VOL.indexOf(t)+1)%VOL.length];
  else if(btn.id==='theme-button'){const o=['System','Light','Dark'];btn.textContent=o[(o.indexOf(t)+1)%3]}
  else toast('“'+t+'” — works in the real app; not wired in this mockup');
}
/* ---------------- import ---------------- */
function renderImport(){
  const scr=$('#screen');scr.hidden=false;
  scr.innerHTML=`<div class="scr-head"><div><div class="eyebrow">Library</div><h1>Import</h1></div></div>
  <div class="imp-wrap"><div class="imp-panel2"><div class="imp-inner">
   <button class="add-folder" data-act="a" data-go="browse">+ Watch another folder…</button>
   ${S.folders.length?`<div class="imp-head2">Watched folders</div>`+S.folders.map((f,i)=>`<div class="frow" data-fi="${i}">${ICON_FOLDER}<div class="main"><div class="t">${esc(f.p)}</div><div class="s">Scanned ${f.at}</div></div><button class="btn" data-rm="${i}"><kbd class="kc">X</kbd>Stop watching</button></div>`).join(''):`<div class="empty2">No watched folders yet</div>`}
  </div></div></div>
  <div class="hintbar">${chip('A','Choose','a')}${chip('X','Stop watching','x')}${chip('B','Close','b')}</div>`;
  setPf($('.add-folder'));
}
function renderBrowse(){
  const scr=$('#screen');scr.hidden=false;const p=S.browse,list=FS[p]||[];
  scr.innerHTML=`<div class="scr-head"><div><div class="eyebrow">Import</div><h1>Pick a place</h1></div><div class="tabbar"><span class="crumb">${esc(p||'Pick a place')}</span></div></div>
  <div class="imp-wrap"><div class="imp-panel2"><div class="imp-inner">
   ${p?`<button class="add-folder" data-act="x"><kbd class="kc" style="background:#fff;color:#2c9fe0">X</kbd>Use this folder</button><div class="imp-head2">Folders</div>`:''}
   ${list.length?list.map(n=>{const full=p?(p+'/'+n):n;return `<div class="frow nav" data-open="${esc(full)}">${ICON_FOLDER}<div class="main"><div class="t">${esc(p?n:full)}</div></div></div>`}).join(''):`<div class="empty2">No folders here</div>`}
  </div></div></div>
  <div class="hintbar">${chip('A','Open','a')}${chip('B','Up','b')}${p?chip('X','Use this folder','x'):''}</div>`;
  setPf($('.add-folder')||$('.frow'));
}
/* ---------------- focus ---------------- */
function focusables(){const root=S.screen==='home'?document:$('#screen');
  return $$(S.screen==='home'?'#mode':'.tab,.add-folder,.frow.nav,[data-rm],.set-card button,.set-card input,.set-card select,.mp-item',root).filter(e=>e.offsetParent!==null||e.closest('.set-card'))}
function setPf(el){$$('.pf').forEach(e=>e.classList.remove('pf'));if(!el)return;el.classList.add('pf');el.scrollIntoView({block:'nearest'});S.tabFocus=el.classList.contains('tab')}
function geoMove(dir){
  const els=focusables();let cur=$('.pf');if(!cur||!els.includes(cur)){setPf(els[0]);return}
  const r=cur.getBoundingClientRect(),cx=r.left+r.width/2,cy=r.top+r.height/2;let best=null,bd=1e9;
  for(const e of els){if(e===cur)continue;const q=e.getBoundingClientRect(),dx=q.left+q.width/2-cx,dy=q.top+q.height/2-cy;let ok,d;
    if(dir==='down'){ok=dy>8;d=dy+Math.abs(dx)*2.2}else if(dir==='up'){ok=dy<-8;d=-dy+Math.abs(dx)*2.2}
    else if(dir==='right'){ok=dx>8&&Math.abs(dy)<Math.max(r.height,q.height)*.8;d=dx+Math.abs(dy)*3}else{ok=dx<-8&&Math.abs(dy)<Math.max(r.height,q.height)*.8;d=-dx+Math.abs(dy)*3}
    if(ok&&d<bd){bd=d;best=e}}
  if(best)setPf(best)
}
/* ---------------- navigation / actions ---------------- */
function render(){
  const home=S.screen==='home'||S.screen==='controllers';
  $('#screen').hidden=home;$('#mode-name').textContent=S.mode==='games'?'Games':'Media';
  if(S.screen==='settings')Settings.render();else if(S.screen==='import')renderImport();else if(S.screen==='browse')renderBrowse();
  else{S.screen='home';if(S.mode==='games')renderGames();else{document.body.classList.remove('on-pads');if(S.layout==='rows')renderRows();else renderShelf()}}
  report();
}
function go(o){Object.assign(S,o);if(o.mode&&!o.screen)S.screen='home';if(o.screen==='settings'){Settings.open(o.tab||'home');return}render()}
function setMode(m){S.mode=m;S.screen='home';S.sel=0;S.shelf=0;S.page=0;render()}
function step(dx,dy){
  if(S.mode==='games'){if(S.page<0)return;const first=S.page*PER_PAGE,n=Math.min(PER_PAGE,GAMES.length-first),r=S.sel-first;let c=r%6,row=Math.floor(r/6);
    c+=dx;row+=dy;if(c<0||c>5||row<0||row>3){ if(dx&&c>5)return act('rb');if(dx&&c<0)return act('lb');if(dy<0){setPf($('#mode'));return}return}
    const ni=row*6+c;if(ni<n){S.sel=first+ni;paintSel()}}
  else if(S.layout==='rows'){let i=S.sel;const cn=S.cwN;
    if(i<cn){let c=i;c+=dx;if(dy>0){i=cn+Math.min(c,5)}else if(dy<0){setPf($('#mode'));return}else if(c>=0&&c<cn)i=c}
    else{let r=i-cn,c=r%6,row=Math.floor(r/6);c+=dx;row+=dy;if(row<0){i=Math.min(c<0?0:c,cn-1)}else if(c>=0&&c<6&&row<3&&cn+row*6+c<S.rowItems.length)i=cn+row*6+c;else if(dx>0&&c>5)return act('rb');else if(dx<0&&c<0)return act('lb')}
    S.sel=i;paintSel()}
  else{const lists=[MOVIES,SERIES];if(dx){S.sel=Math.min(Math.max(S.sel+dx,0),lists[S.shelf].length-1)}
    else if(dy>0&&S.shelf===0){S.shelf=1;S.sel=Math.min(S.sel,SERIES.length-1)}else if(dy<0&&S.shelf===1){S.shelf=0;S.sel=Math.min(S.sel,MOVIES.length-1)}else if(dy<0){setPf($('#mode'));return}
    paintSel()}
  $$('.pf').forEach(e=>e.classList.remove('pf'));
}
function act(a){
  const sc=S.screen;
  if(sc==='settings')return Settings.act(a);
  if(sc==='import'){
    if(a==='b')return go({screen:'home'});
    if(a==='a'){const f=$('.pf');if(f&&f.classList.contains('add-folder')){S.browse='';return go({screen:'browse'})}}
    if(a==='x'){const f=$('.pf');const row=f&&(f.closest('.frow')||null);const i=row?+row.dataset.fi:(f&&f.dataset.rm!=null?+f.dataset.rm:-1);if(i>=0){const p=S.folders[i].p;S.folders.splice(i,1);toast('Stopped watching '+p);renderImport()}else toast('Move to a folder, then press X to stop watching it')}return}
  if(sc==='browse'){
    if(a==='b'){const p=S.browse;if(!p)return go({screen:'import'});S.browse=p.includes('/')&&p.lastIndexOf('/')>0&&(FS[p.slice(0,p.lastIndexOf('/'))])?p.slice(0,p.lastIndexOf('/')):'';return renderBrowse()}
    if(a==='a'){const f=$('.pf');if(f&&f.dataset.open!=null){S.browse=f.dataset.open;return renderBrowse()}if(f&&f.classList.contains('add-folder'))return act('x')}
    if(a==='x'&&S.browse){if(!S.folders.some(f=>f.p===S.browse))S.folders.push({p:S.browse,at:'Not scanned yet'.replace(/^/,'')});const last=S.folders[S.folders.length-1];if(last.at==='Not scanned yet')last.at='just now';toast('Now watching '+S.browse);return go({screen:'import'})}return}
  if(sc==='controllers'||S.page<0){if(a==='rb'){S.page=0;S.screen='home';return render()}if(a==='y')toast('Pairing a controller is not wired in this mockup');if(a==='lt'||a==='rt')return setMode(S.mode==='games'?'media':'games');return}
  // home
  if(a==='lt'||a==='rt')return setMode(S.mode==='games'?'media':'games');
  if(a==='lb'||a==='rb'){const d=a==='rb'?1:-1;
    if(S.mode==='games'){const np=S.page+d;if(np<-1||np>=gamesPageCount())return;S.page=np;S.sel=Math.max(np,0)*PER_PAGE;S.screen=np<0?'controllers':'home';render()}
    else if(S.layout==='rows'){S.page+=d;S.sel=S.cwN;render()}
    return}
  if(a==='a'){const f=$('.pf');if(f&&f.id==='mode')return setMode(S.mode==='games'?'media':'games');
    if(S.mode==='games')toast('Starting '+GAMES[S.sel].t+'…');
    else if(S.layout==='rows')toast('Opening '+S.rowItems[S.sel].t+'…');else toast('Opening '+(S.shelf?SERIES:MOVIES)[S.sel].t+'…');return}
  if((a==='x'||a==='y')&&S.mode==='games'){const g=GAMES[S.sel];S.favs.has(g.t)?S.favs.delete(g.t):S.favs.add(g.t);renderGames()}
}
/* ---------------- events ---------------- */
document.addEventListener('click',e=>{
  const t=e.target;
  if(S.screen==='settings'&&Settings.click(e))return;
  const go_=t.closest('[data-go]');
  if(go_){const g=go_.dataset.go;if(g==='settings'){return go({screen:'settings',tab:'home'})}if(g==='import')return go({screen:'import'});if(g==='refresh')return toast('Refreshing the list…');if(g==='browse'){S.browse='';return go({screen:'browse'})}}
  if(t.closest('#mode'))return setMode(S.mode==='games'?'media':'games');
  const star=t.closest('.fav-star');if(star){const i=+star.closest('.wii-channel').dataset.i;const g=GAMES[i];S.favs.has(g.t)?S.favs.delete(g.t):S.favs.add(g.t);star.classList.toggle('on');e.stopPropagation();return}
  const ch=t.closest('[data-act]');if(ch)return act(ch.dataset.act);
  const rm=t.closest('[data-rm]');if(rm){S.folders.splice(+rm.dataset.rm,1);renderImport();toast('Stopped watching that folder');return}
  const op=t.closest('[data-open]');if(op){S.browse=op.dataset.open;return renderBrowse()}
  const tb=t.closest('.tab[data-tab]');if(tb){S.tab=tb.dataset.tab;renderSettings();report();return}
  const bk=t.closest('.book');if(bk){S.shelf=+bk.dataset.s;S.sel=+bk.dataset.i;paintSel();return toast('Opening '+(S.shelf?SERIES:MOVIES)[S.sel].t+'…')}
  const tl=t.closest('#main .wii-channel');if(tl&&S.screen==='home'){const id=tl.dataset.i;if(S.mode==='games'){S.sel=+id;return act('a')}S.sel=S.layout==='rows'?(id[0]==='c'?+id.slice(1):S.cwN+ +id.slice(1)):0;paintSel();return act('a')}
  const mp=t.closest('.mp-item');if(mp)return toast('Opens this mapping in the real app; not wired in this mockup');
  const sb=t.closest('.set-card button.btn');if(sb)return paneClick(sb);
});
document.addEventListener('mouseover',e=>{
  const t=e.target;
  if(S.screen==='settings'){Settings.hover(e);return}
  if(S.screen==='home'){
    const tl=t.closest('#main .wii-channel');if(tl){const id=tl.dataset.i;const idx=S.mode==='games'?+id:(S.layout==='rows'?(id[0]==='c'?+id.slice(1):S.cwN+ +id.slice(1)):S.sel);if(idx!==S.sel){S.sel=idx;paintSel()}$$('.pf').forEach(x=>x.classList.remove('pf'))}
    const bk=t.closest('.book');if(bk){S.shelf=+bk.dataset.s;S.sel=+bk.dataset.i;$$('.book.focus').forEach(x=>x.classList.remove('focus'));bk.classList.add('focus')}
  }else{const f=t.closest('.tab,.add-folder,.frow.nav,[data-rm],.set-card button,.set-card input,.set-card select,.mp-item');if(f)setPf(f)}
});
document.addEventListener('keydown',e=>{
  if(S.screen==='settings'&&Settings.key(e))return;
  if(/INPUT|SELECT/.test(document.activeElement.tagName)&&!['Escape','Tab'].includes(e.key)&&S.screen==='settings'&&document.activeElement.type!=='range')return;
  const k=e.key;const m={ArrowRight:[1,0,'right'],ArrowLeft:[-1,0,'left'],ArrowDown:[0,1,'down'],ArrowUp:[0,-1,'up']}[k];
  if(m&&S.screen==='settings'){e.preventDefault();return Settings.act(m[2])}
  if(m){e.preventDefault();if(S.screen==='home'&&!$('.pf'))step(m[0],m[1]);else if(S.screen==='home'&&$('.pf')){if(m[2]==='down'){$$('.pf').forEach(x=>x.classList.remove('pf'));paintSel()}}else geoMove(m[2]);return}
  if(k==='Enter'||k===' '){e.preventDefault();return act('a')}
  if(k==='Escape'||k==='Backspace'){e.preventDefault();return act('b')}
  const km={q:'lb',e:'rb','1':'lt','2':'rt',x:'x',y:'y'}[k.toLowerCase()];if(km)act(km);
});
window.addEventListener('message',e=>{const d=e.data;if(d&&d.t==='go'){const o={...d};delete o.t;if(o.mode&&o.mode!==S.mode){S.sel=0;S.shelf=0;S.page=0}if(o.screen==='home'||o.screen==='controllers'){S.page=o.screen==='controllers'?-1:Math.max(S.page,0)}Object.assign(S,o);S.tabFocus=false;if(o.screen==='settings'){Settings.open(o.tab||'home');return}render()}});
// standalone use: new.html#shelf  #rows  #games  #settings  #import
(function(){const h=location.hash.slice(1);if(h==='shelf'||h==='rows'){S.mode='media';S.layout=h}else if(h==='settings'){S.screen='settings'}else if(h==='import')S.screen='import'})();
render();
