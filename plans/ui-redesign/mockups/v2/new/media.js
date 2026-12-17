// Sample media for the mockups. Posters are generated placeholders (the real app fetches posters from TMDB).
function hsh(s){let h=7;for(const c of s)h=(h*31+c.charCodeAt(0))>>>0;return h}
function posterUri(title){
  const h=hsh(title),hue=h%360,h2=(hue+35+(h>>3)%40)%360;
  const words=title.replace(/\(.*\)/,'').trim().toUpperCase().split(/\s+/);const lines=[];let cur='';
  for(const w of words){if((cur+' '+w).trim().length>11&&cur){lines.push(cur);cur=w}else cur=(cur+' '+w).trim()}
  if(cur)lines.push(cur);const ls=lines.slice(0,4);
  const kind=h%3;
  const shape=kind===0?`<circle cx="150" cy="150" r="82" fill="hsl(${h2},85%,64%)" opacity=".95"/>`:kind===1?`<rect x="70" y="70" width="160" height="160" rx="28" fill="hsl(${h2},85%,62%)" transform="rotate(18 150 150)" opacity=".95"/>`:`<polygon points="150,60 238,230 62,230" fill="hsl(${h2},85%,62%)" opacity=".95"/>`;
  const t=ls.map((l,i)=>`<text x="150" y="${368+i*40-(ls.length-1)*14}" text-anchor="middle" font-family="Arial Black,Arial,sans-serif" font-weight="900" font-size="34" fill="#fff" stroke="rgba(0,0,0,.35)" stroke-width="1">${l.replace(/&/g,'&amp;')}</text>`).join('');
  const svg=`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 450"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="hsl(${hue},60%,34%)"/><stop offset="1" stop-color="hsl(${hue},65%,12%)"/></linearGradient></defs><rect width="300" height="450" fill="url(#g)"/>${shape}<rect y="305" width="300" height="145" fill="rgba(0,0,0,.35)"/>${t}</svg>`;
  return 'data:image/svg+xml;utf8,'+encodeURIComponent(svg);
}
// st: fav = starred, done = watched, new = not watched yet.  p = continue-watching progress (0-1), ep = episode tag
const MOVIES=[
 ['Inception','done'],['The Matrix','fav'],['Spirited Away','fav'],['Parasite','done'],['Interstellar','new',.42],['Whiplash','done'],['Arrival','new'],
 ['Blade Runner 2049','new',.71],['The Dark Knight','done'],['Pulp Fiction','done'],['Mad Max: Fury Road','new'],['Everything Everywhere All at Once','fav'],
 ['Princess Mononoke','new'],['Back to the Future','done'],['Dune: Part Two','new',.18]
].map(([t,st,p])=>({t,k:'movie',st,p}));
const SERIES=[
 ['Severance','new',.55,'S2 · E4'],['The Bear','new',.3,'S3 · E1'],['Breaking Bad','done'],['Arcane','fav'],['Succession','done'],['Andor','new',.82,'S1 · E9'],
 ['Fargo','new'],['Chernobyl','done'],['Better Call Saul','done'],['Ted Lasso','fav'],['Shōgun','new',.12,'S1 · E2'],['Silo','new'],['The Last of Us','done']
].map(([t,st,p,ep])=>({t,k:'series',st,p,ep}));
MOVIES.concat(SERIES).forEach(m=>m.art=posterUri(m.t));
