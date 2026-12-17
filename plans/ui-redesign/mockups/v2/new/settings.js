'use strict';
/* Settings, redesigned for a controller: a menu of big tiles -> short pages of big rows -> a few sub-pages.
   Every setting from the old six tabs is still here (see the map in the page notes). */
const Settings=(()=>{
const ST={sound:true,sfx:70,music:35,theme:0,full:true,auto:true,hold:1.5,smooth:true,autoplay:true,wifiKeep:false,share:false,idle:0,tmdb:'',host:'',key:''};
const ICON={
 sound:'<path d="M11 5L6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/>',
 display:'<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
 controllers:'<rect x="2" y="7" width="20" height="11" rx="5"/><path d="M7 11v4M5 13h4"/><circle cx="16" cy="12" r="1"/><circle cx="18.5" cy="14.5" r="1"/>',
 games:'<path d="M4 4h16v16H4z"/><path d="M8 4v8l4-2 4 2V4"/>',
 movies:'<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M8 4v5M16 4v5M10 13l5 3-5 3z"/>',
 network:'<path d="M5 12.5a10 10 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0"/><circle cx="12" cy="19.5" r="1"/><path d="M2 9a15 15 0 0 1 20 0"/>',
 system:'<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3h0a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5h0a1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8v0a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
 power:'<path d="M18.4 6.6a9 9 0 1 1-12.8 0M12 2v10"/>'};
const CATS=['sound','display','controllers','games','movies','network','system','power'];
const NAME={sound:'Sound',display:'Display',controllers:'Controllers',games:'Games',movies:'Movies & shows',network:'Network',system:'System',power:'Power'};
const PARENT={mappings:'controllers',keys:'games',emulators:'games',videochecks:'movies',about:'movies',netchecks:'network',share:'network'};
const SUBNAME={mappings:'Mappings',keys:'Switch keys and firmware',emulators:'Emulators',videochecks:'Video checks',about:'About movie data',netchecks:'Network checks',share:'Share games between computers'};
const pathFor={roms:'/home/user/roms',media:'/home/user/media'};
const mapRow=(n,d)=>({k:'link',label:n,desc:d,act:'map'});
const THEMES=['System','Light','Dark'];
const PAGES={
 sound:()=>[
  {k:'toggle',id:'sound',label:'Menu sounds',desc:'Built-in Wii-inspired audio'},
  {k:'slider',id:'sfx',label:'Effects volume',desc:'Click, navigation, and launch sounds',min:0,max:100,step:10,fmt:v=>v+'%'},
  {k:'slider',id:'music',label:'Music volume',desc:'Background menu ambiance',min:0,max:100,step:5,fmt:v=>v+'%'}],
 display:()=>[
  {k:'choice',id:'theme',label:'Theme',desc:ST.theme===0?"Follows this computer's setting (now light).":ST.theme===1?'Always light.':'Always dark.',opts:THEMES},
  {k:'toggle',id:'full',label:'Launch in full screen',desc:'Start full screen when the menu opens (press F11 anytime to toggle)',on:'Yes',off:'No'}],
 controllers:()=>[
  {k:'toggle',id:'auto',label:'Auto-configure before launch',desc:'Write connected controllers into emulator configs automatically'},
  {k:'slider',id:'hold',label:'Pause hold',desc:'Hold Back + Start while playing to pause',min:0,max:2,step:.5,fmt:v=>v+' s'},
  {k:'link',label:'Mappings',desc:'Wii, GameCube and Switch controller layouts',to:'mappings'}],
 mappings:()=>[
  {k:'btns',label:'New mapping',desc:'Make your own layout',btns:['New mapping']},
  {k:'head',label:'Wii'},mapRow('Official Wii Remote','Built in · Official Wii Remote'),mapRow('Wii Classic Controller (Xbox / generic)','Built in · Xbox / generic controller'),mapRow('Wii Classic Controller (Nintendo)','Built in · Nintendo controller (Switch Pro, Joy-Con)'),mapRow('Wii Remote + Nunchuk (Xbox / generic)','Built in · Xbox / generic controller'),mapRow('Wii Remote + Nunchuk + motion (Nintendo)','Built in · Nintendo controller (Switch Pro, Joy-Con)'),
  {k:'note',text:'A real Wii Remote is used as it is: Dolphin talks to it directly (press 1 + 2 when a game starts), so there is nothing to map.'},
  {k:'head',label:'GameCube'},mapRow('GameCube (Xbox / generic)','Built in · Xbox / generic controller'),mapRow('GameCube (Nintendo)','Built in · Nintendo controller (Switch Pro, Joy-Con)'),
  {k:'head',label:'Switch'},mapRow('Switch (Xbox / generic)','Built in · Xbox / generic controller'),mapRow('Switch (Nintendo)','Built in · Nintendo controller (Switch Pro, Joy-Con)')],
 games:()=>[
  {k:'link',label:'Switch keys and firmware',desc:"Switch games need your console's keys and firmware.",value:'Not set up',to:'keys',warn:true},
  {k:'btns',label:'ROMs folder',desc:pathFor.roms+'   ·   Console folders: wii · gamecube · switch',btns:['Open folder','Change folder…']},
  {k:'link',label:'Emulators',desc:'Dolphin and Ryujinx (Ryubing)',value:'Not installed',to:'emulators',warn:true},
  {k:'link',label:'Import…',desc:'Watched folders, what is waiting to be imported, and recent imports',act:'import'}],
 keys:()=>[
  {k:'note',text:"Switch games need your console's keys and firmware. Add your own files, or get them from another of your devices."},
  {k:'btns',label:'Open',desc:'Switch keys and firmware setup',btns:['Open']},
  {k:'btns',label:'Switch keys',desc:'No keys yet. Switch games will not start without them.',mark:'no',btns:['Add keys']},
  {k:'btns',label:'Switch firmware',desc:'No firmware yet. Some Switch games will not start.',mark:'no',btns:['Install firmware']},
  {k:'btns',label:'Keys checks',desc:'',btns:['Check again']}],
 emulators:()=>[
  {k:'btns',label:'Dolphin',desc:'Not installed · wii, gamecube',btns:['Install']},
  {k:'btns',label:'Ryujinx (Ryubing)',desc:'Not installed · switch',btns:['Install']},
  {k:'toggle',id:'smooth',label:'Smoother Switch games',desc:'Ryujinx keeps built shaders and uses spare memory to avoid pauses. Stutter in a new area fades as you play.'}],
 movies:()=>[
  {k:'btns',label:'Movies and shows folder',desc:pathFor.media,btns:['Open folder','Change folder…']},
  {k:'link',label:'Import…',desc:'Watched folders, what is waiting to be imported, and recent imports',act:'import'},
  {k:'text',id:'tmdb',label:'TMDB key',desc:'No key: tiles show the folder name on a plain card. Get a free key at themoviedb.org (Settings, API) and enter it here. The v3 key is the simplest.',ph:'Not set',btn:'Enter key'},
  {k:'btns',label:'Posters and episode names',desc:'Looks up each movie and show once and keeps the answer on this computer.',btns:['Fetch posters now','Fix matches']},
  {k:'toggle',id:'autoplay',label:'Autoplay next episode',desc:'After an episode ends, the next one starts after 10 seconds. B cancels.'},
  {k:'link',label:'Video checks',desc:'Whether movies can play and convert on this computer.',value:'2 notes',to:'videochecks'},
  {k:'link',label:'About movie data',desc:'TMDB',to:'about'}],
 videochecks:()=>[
  {k:'btns',label:'Video checks',desc:'Whether movies can play and convert on this computer.',btns:['Check again']},
  {k:'info',mark:'ok',label:'ffmpeg',desc:'ffmpeg 6.1.1-3ubuntu5 (path)'},
  {k:'info',mark:'warn',label:'Video converter',desc:'Only software encoding (libx264): 4K files may stutter when converted'},
  {k:'info',mark:'warn',label:'Direct playback',desc:'Plays directly: H264, VP9, AV1. HEVC files are converted live (needs a good CPU or GPU encoder)'},
  {k:'info',mark:'ok',label:'HDR movies',desc:'HDR is converted to normal colours when a file has to be converted'}],
 about:()=>[
  {k:'note',text:'This product uses the TMDB API but is not endorsed or certified by TMDB.'},
  {k:'btns',label:'themoviedb.org',desc:'',btns:['Open']}],
 network:()=>[
  {k:'btns',label:'My devices',desc:'Link your own computers and phone so they can share what you own. Nothing leaves your devices.',btns:['Open My devices','Downloads']},
  {k:'link',label:'Network checks',desc:'Is this computer ready to talk to your other devices?',value:'Not set up',to:'netchecks'},
  {k:'link',label:'Share games between computers',desc:'Stream your game library over your home network or Tailscale so another PC can browse and download games.',to:'share'},
  {k:'btns',label:'Wi-Fi',desc:'Connected.',btns:['Details','Check','Repair']},
  {k:'toggle',id:'wifiKeep',label:'Keep Wi-Fi working after sleep',desc:'',on:'On',off:'Off'}],
 netchecks:()=>[
  {k:'btns',label:'Network checks',desc:'',btns:['Check again']},
  ...['Device network helper','Device keys storage','Away from home','Other devices','Clock'].map(n=>({k:'info',mark:'unk',label:n,desc:'Not set up yet. Open My devices to start.'}))],
 share:()=>[
  {k:'note',text:'Legacy sharing (old). Replaced by My devices. Still works until a later update removes it.'},
  {k:'head',label:'Host · Share this computer'},
  {k:'toggle',id:'share',label:"Share this computer's games",desc:'Off. Use My devices to share between your computers.',on:'On',off:'Off'},
  {k:'info',label:'Address',desc:'192.0.2.2:8765'},
  {k:'btns',label:'Access key',desc:'Enter both on the other computer.',btns:['New key']},
  {k:'head',label:'Client · Get games from another PC'},
  {k:'text',id:'host',label:'Host address',desc:'',ph:'e.g. 192.168.1.20:8765',btn:'Edit',extra:['Test']},
  {k:'text',id:'key',label:'Access key',desc:'',ph:'Access key',secret:true,btn:'Edit',extra:['Save']}],
 system:()=>[
  {k:'note',text:'Version v1.7.1 · Build #95 (bef3e09) · Dev (unpackaged)'},
  {k:'btns',label:'Updates',desc:'GitHub · 2026.12.15 — Up to date',btns:['Check']},
  {k:'btns',label:'First-run setup',desc:'Games folder, controllers, emulators and install, step by step.',btns:['Open']},
  {k:'btns',label:'Kiosk mode',desc:'Off. Start the menu as the app to use this.',btns:['Turn on']}],
 power:()=>[
  {k:'btns',label:'Restart',desc:'',btns:['Restart'],power:'Restart the computer?'},
  {k:'btns',label:'Sleep',desc:'',btns:['Sleep'],power:'Put the computer to sleep?'},
  {k:'btns',label:'Shut down',desc:'',btns:['Shut down'],power:'Shut the computer down?'},
  {k:'btns',label:'Close menu',desc:'',btns:['Close menu'],power:'Close the menu?'},
  {k:'choice',id:'idle',label:'When idle',desc:'What the computer does when nobody is playing',opts:['Off','Sleep','Shut down']}]
};
const summary={sound:()=>`Menu sounds ${ST.sound?'on':'off'} · effects ${ST.sfx}%`,display:()=>`Theme: ${THEMES[ST.theme]} · full screen ${ST.full?'yes':'no'}`,controllers:()=>`Auto-configure ${ST.auto?'on':'off'} · pause hold ${ST.hold} s`,games:()=>'Switch keys missing',movies:()=>ST.tmdb?'TMDB key set':'TMDB key not set',network:()=>'Wi-Fi connected',system:()=>'v1.7.1 · Up to date',power:()=>'Restart · Sleep · Shut down'};
let stack=['home'],F={i:0,c:0},kb=null,dlg=null;
const $=(s,r=document)=>r.querySelector(s);
const top=()=>stack[stack.length-1];
const rows=()=>PAGES[top()]?PAGES[top()]():[];
const focusable=r=>!['head','note','info'].includes(r.k);
function items(){ if(top()==='home')return CATS.map(c=>({k:'tile',id:c})); return rows().map((r,i)=>({r,i})).filter(x=>focusable(x.r)) }
function setPage(id){ stack=id==='home'?['home']:PARENT[id]?['home',PARENT[id],id]:['home',id]; F={i:0,c:0} }
function render(){
  const scr=$('#screen');scr.hidden=false;const t=top();
  const cat=PARENT[t]||t;const ci=CATS.indexOf(cat);
  let crumb=`<span>Settings</span>`+(t==='home'?'':` <span class="cr-sep">›</span> <span>${NAME[cat]}</span>`)+(PARENT[t]?` <span class="cr-sep">›</span> <span>${SUBNAME[t]}</span>`:'');
  const side=(t!=='home'&&!PARENT[t])?`<div class="s2-side"><button class="chip" data-act="lb"><kbd class="kc">LB</kbd>${NAME[CATS[(ci+7)%8]]}</button><button class="chip" data-act="rb">${NAME[CATS[(ci+1)%8]]}<kbd class="kc">RB</kbd></button></div>`:'';
  let body;
  if(t==='home'){
    body=`<div class="s2-tiles">${CATS.map((c,i)=>`<div class="s2-tile ${F.i===i?'foc':''}" data-i="${i}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${ICON[c]}</svg><div class="s2-tn">${NAME[c]}</div><div class="s2-ts">${esc(summary[c]())}</div></div>`).join('')}</div>`;
  }else{
    body=`<div class="s2-col"><h1 class="s2-title">${PARENT[t]?SUBNAME[t]:NAME[t]}</h1>${rows().map((r,i)=>row(r,i)).join('')}</div>`;
  }
  scr.innerHTML=`<div class="set2"><div class="s2-top"><div class="mode-bubble s2-crumb">${crumb}</div>${side}</div><div class="s2-body" id="s2b">${body}</div><div class="hintbar" id="s2h"></div>${kb?kbHtml():''}${dlg?dlgHtml():''}</div>`;
  hints();focusScroll();report();
}
function row(r,i){
  const cur=items().find(x=>x.i===i);const foc=cur&&items()[F.i]&&items()[F.i].i===i;const cls='r2 '+(foc?'foc':'');
  if(r.k==='head')return `<div class="s2-head">${esc(r.label)}</div>`;
  if(r.k==='note')return `<div class="s2-note">${esc(r.text)}</div>`;
  const mk=r.mark?`<span class="mk ${r.mark}">${{ok:'✓',warn:'!',no:'✗',unk:'?'}[r.mark]}</span>`:'';
  const main=`<div class="r2-main"><div class="r2-l">${mk}${esc(r.label)}</div>${r.desc?`<div class="r2-d">${esc(r.desc)}</div>`:''}</div>`;
  let ctl='';
  if(r.k==='info')return `<div class="r2 info" >${main}</div>`;
  if(r.k==='toggle'){const on=ST[r.id];ctl=`<span class="sw ${on?'on':''}"><i></i></span><span class="vv">${on?(r.on||'On'):(r.off||'Off')}</span>`}
  else if(r.k==='slider'){const v=ST[r.id],p=(v-r.min)/(r.max-r.min)*100;ctl=`<button class="ar" data-act="left">‹</button><div class="trk" data-trk><i style="width:${p}%"></i><b style="left:${p}%"></b></div><button class="ar" data-act="right">›</button><span class="vv w">${r.fmt(v)}</span>`}
  else if(r.k==='choice'){ctl=`<button class="ar" data-act="left">‹</button><span class="vv ch">${r.opts[ST[r.id]]}</span><button class="ar" data-act="right">›</button>`}
  else if(r.k==='link'){ctl=`${r.value?`<span class="vv ${r.warn?'warn':''}">${esc(r.value)}</span>`:''}<span class="chev">›</span>`}
  else if(r.k==='btns'){ctl=r.btns.map((b,ci)=>`<button class="b2 ${foc&&F.c===ci?'cf':''}" data-c="${ci}">${esc(b)}</button>`).join('')}
  else if(r.k==='text'){const v=ST[r.id];const shown=v?(r.secret?'••••••••':v):r.ph;ctl=`<button class="b2 field ${v?'':'ph'} ${foc&&F.c===0?'cf':''}" data-c="0">${esc(shown)}</button>`+(r.extra||[]).map((b,ci)=>`<button class="b2 ${foc&&F.c===ci+1?'cf':''}" data-c="${ci+1}">${esc(b)}</button>`).join('')}
  return `<div class="${cls}" data-i="${i}">${main}<div class="r2-c">${ctl}</div></div>`;
}
function hints(){
  const t=top(),it=items()[F.i];let h='';const C=(k,l,a)=>`<button class="chip" data-act="${a}"><kbd class="kc">${k}</kbd>${l}</button>`;
  const LR=`<span class="chip"><button class="kc-b" data-act="left">◀</button><button class="kc-b" data-act="right">▶</button></span>`;
  if(kb){h=C('A','Type','a')+C('X','Delete','x')+C('Y','Shift','y')+C('Start','Done','start')+C('B','Cancel','b')}
  else if(dlg){h=C('A','Choose','a')+C('B','Cancel','b')}
  else if(t==='home'){h=C('A','Open','a')+C('B','Close','b')}
  else{const r=it&&it.r;let a='Open';
    if(r){if(r.k==='toggle')a='Switch';else if(r.k==='choice')a='Change';else if(r.k==='slider')a='Adjust';else if(r.k==='btns')a=r.btns[F.c]||'Select';else if(r.k==='text')a=F.c===0?'Edit':r.extra[F.c-1];}
    h=C('A',esc(a),'a')+((r&&(r.k==='slider'||r.k==='choice'||(r.k==='btns'&&r.btns.length>1)||(r.k==='text')))?LR:'')+C('B','Back','b')+(!PARENT[t]?C('LB / RB','Section','rb'):'')}
  $('#s2h').innerHTML=h;
}
function focusScroll(){const f=$('.foc');if(f)f.scrollIntoView({block:'nearest'})}
const esc=s=>String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
/* ---- keyboard overlay ---- */
const KROWS=['1234567890','qwertyuiop','asdfghjkl-','zxcvbnm._:'];
function openKb(r){kb={r,text:ST[r.id]||'',shift:false,row:1,col:0};render()}
function kbHtml(){return `<div class="kbov"><div class="kb-box"><div class="kb-t">${esc(kb.r.label)}</div><div class="kb-f">${kb.r.secret?'•'.repeat(kb.text.length):esc(kb.text)}<span class="kb-c">▏</span></div>${KROWS.map((row,ri)=>`<div class="kb-r">${[...row].map((ch,ci)=>`<button class="kk ${kb.row===ri&&kb.col===ci?'sel':''}" data-kk="${ri},${ci}">${kb.shift?ch.toUpperCase():ch}</button>`).join('')}</div>`).join('')}<div class="kb-r">${['Shift','Space','Delete','Clear','Cancel','Done'].map((n,ci)=>`<button class="kk wide ${kb.row===4&&kb.col===ci?'sel':''} ${n==='Done'?'ok':''}" data-kk="4,${ci}">${n}</button>`).join('')}</div></div></div>`}
function kbPress(n){const w=['Shift','Space','Delete','Clear','Cancel','Done'][n];
  if(w==='Shift')kb.shift=!kb.shift;else if(w==='Space')kb.text+=' ';else if(w==='Delete')kb.text=kb.text.slice(0,-1);else if(w==='Clear')kb.text='';else if(w==='Cancel'){kb=null;return render()}else{ST[kb.r.id]=kb.text;kb=null;return render()}render()}
function kbKey(ri,ci){if(ri===4)return kbPress(ci);let ch=KROWS[ri][ci];kb.text+=kb.shift?ch.toUpperCase():ch;render()}
/* ---- confirm dialog ---- */
function dlgHtml(){return `<div class="kbov"><div class="dlg"><div class="dlg-t">${esc(dlg.msg)}</div><div class="dlg-b"><button class="b2 big ${dlg.c===0?'cf':''}" data-dc="0">Yes</button><button class="b2 big ${dlg.c===1?'cf':''}" data-dc="1">No</button></div></div></div>`}
/* ---- actions ---- */
function adjust(r,d){
  if(r.k==='toggle'){ST[r.id]=!ST[r.id]}
  else if(r.k==='slider'){const v=Math.round((ST[r.id]+d*r.step)*100)/100;ST[r.id]=Math.min(r.max,Math.max(r.min,v))}
  else if(r.k==='choice'){ST[r.id]=(ST[r.id]+d+r.opts.length)%r.opts.length}
  else if(r.k==='btns'||r.k==='text'){const n=r.k==='btns'?r.btns.length:1+r.extra.length;if(n>1||r.k==='text'){const nn=Math.min(n-1,Math.max(0,F.c+d));F.c=nn}}
}
function activate(it){
  if(!it)return;const t=top();
  if(it.k==='tile'){stack=['home',it.id];F={i:0,c:0};S.tab=it.id;return render()}
  const r=it.r;
  if(r.k==='toggle'||r.k==='choice'){adjust(r,1)}
  else if(r.k==='slider'){adjust(r,1)}
  else if(r.k==='link'){if(r.to){stack.push(r.to);F={i:0,c:0};S.tab=r.to;return render()}if(r.act==='import'){return go({screen:'import'})}if(r.act==='map'){toast('Opens the mapping editor in the real app; not wired in this mockup');return}}
  else if(r.k==='text'){if(F.c===0)return openKb(r);toast('“'+r.extra[F.c-1]+'” works in the real app; not wired in this mockup')}
  else if(r.k==='btns'){if(r.power){dlg={msg:r.power,c:1,yes:()=>toast('(mockup) '+r.btns[0]+' would run now')};return render()}toast('“'+r.btns[F.c]+'” works in the real app; not wired in this mockup')}
  render();report();
}
function back(){if(stack.length>1){stack.pop();F={i:0,c:0};S.tab=top();render();report()}else go({screen:'home'})}
function act(a){
  if(kb){
    if(a==='b')return kbPress(4);if(a==='x')return kbPress(2);if(a==='y')return kbPress(0);if(a==='start')return kbPress(5);
    if(a==='a')return kbKey(kb.row,kb.col);
    const rl=kb.row===4?6:10;if(a==='left')kb.col=(kb.col+rl-1)%rl;if(a==='right')kb.col=(kb.col+1)%rl;
    if(a==='up'){kb.row=(kb.row+4)%5;kb.col=Math.min(kb.col,(kb.row===4?6:10)-1)}if(a==='down'){kb.row=(kb.row+1)%5;kb.col=Math.min(kb.col,(kb.row===4?6:10)-1)}
    return render()}
  if(dlg){
    if(a==='b'){dlg=null;return render()}if(a==='left'||a==='right'||a==='up'||a==='down'){dlg.c=dlg.c?0:1;return render()}
    if(a==='a'){const y=dlg.c===0,f=dlg.yes;dlg=null;render();if(y)f()}return}
  const its=items(),t=top();
  if(a==='b')return back();
  if(a==='lb'||a==='rb'){if(t==='home'||PARENT[t])return;const ci=CATS.indexOf(t);const nx=CATS[(ci+(a==='rb'?1:7))%8];stack=['home',nx];F={i:0,c:0};S.tab=nx;render();report();return}
  if(t==='home'){
    if(a==='a')return activate(its[F.i]);
    const d={left:-1,right:1,up:-4,down:4}[a];if(d){const n=F.i+d;if(n>=0&&n<8)F.i=n;render()}return}
  const it=its[F.i];
  if(a==='up'||a==='down'){F.i=Math.min(its.length-1,Math.max(0,F.i+(a==='down'?1:-1)));F.c=0;return render()}
  if(a==='left'||a==='right'){if(it&&it.r)adjust(it.r,a==='right'?1:-1);return render()}
  if(a==='a')return activate(it);
}
function click(e){
  const t=e.target;if(kb){const k=t.closest('[data-kk]');if(k){const[r,c]=k.dataset.kk.split(',').map(Number);kb.row=r;kb.col=c;kbKey(r,c);return true}return !!t.closest('.kb-box')}
  if(dlg){const d=t.closest('[data-dc]');if(d){dlg.c=+d.dataset.dc;act('a');return true}return false}
  if(t.closest('[data-act]'))return false;
  const tile=t.closest('.s2-tile');if(tile){F.i=+tile.dataset.i;activate(items()[F.i]);return true}
  const rw=t.closest('.r2[data-i]');if(!rw)return false;
  const its=items();const idx=its.findIndex(x=>x.i===+rw.dataset.i);if(idx<0)return false;F.i=idx;const r=its[idx].r;
  const b=t.closest('[data-c]');F.c=b?+b.dataset.c:0;
  const trk=t.closest('[data-trk]');
  if(trk){const rc=trk.getBoundingClientRect();const p=Math.min(1,Math.max(0,(e.clientX-rc.left)/rc.width));let v=r.min+p*(r.max-r.min);v=Math.round(v/r.step)*r.step;ST[r.id]=Math.round(v*100)/100;render();return true}
  if(r.k==='slider'||r.k==='choice'){return true}
  activate(its[idx]);return true}
function hover(e){
  if(kb||dlg)return;const t=e.target;const tile=t.closest('.s2-tile');
  if(tile&&+tile.dataset.i!==F.i){F.i=+tile.dataset.i;$$('.s2-tile').forEach(x=>x.classList.toggle('foc',x===tile));hints();return}
  const rw=t.closest('.r2[data-i]');if(!rw)return;const its=items();const idx=its.findIndex(x=>x.i===+rw.dataset.i);
  const b=t.closest('[data-c]');const c=b?+b.dataset.c:F.c;
  if(idx>=0&&(idx!==F.i||c!==F.c)){F.i=idx;F.c=b?c:0;render()}
}
function key(e){ // physical keyboard typing while the on-screen keyboard is open
  if(!kb)return false;const k=e.key;
  if(k.length===1&&!e.ctrlKey&&!e.metaKey){kb.text+=k;render();e.preventDefault();return true}
  if(k==='Backspace'){kb.text=kb.text.slice(0,-1);render();e.preventDefault();return true}
  if(k==='Enter'){kbPress(5);e.preventDefault();return true}
  if(k==='Escape'){kbPress(4);e.preventDefault();return true}
  return false}
function open(id){kb=null;dlg=null;setPage(id||'home');S.tab=id||'home';render()}
return {render,act,click,hover,key,open,state:()=>top()};
})();
