/* Shared Settings and Import screens for the mockups (the S-settings-redesign / S-import-simplify information
   architecture). Each mockup wraps these in its own chrome/theme. */
(function () {
  const I = Mock.I;
  const SECTIONS = [
    { id: 'library', name: 'Library', icon: I.folder, groups: [
      ['Folders', [['Games folder', '/home/me/Games', '›', 'Where your games live. Change to pick another folder.'], ['Movies & TV folder', '/home/me/Videos', '›', 'Movies and shows are sorted in here.'], ['Watched folders', '2 folders', '›', 'Import: new files found here are sorted in automatically.']]],
      ['Library', [['Refresh library', '', '›', 'Looks for new or removed files now.'], ['Tile size', 'Normal', '›', 'Normal 5×3 · Dense 6×4 · Large 4×3'], ['Fix movie and show matches', '', '›', 'Pick the right poster when one is wrong.']]]] },
    { id: 'controllers', name: 'Controllers', icon: I.pad, groups: [
      ['Players', [['Players and slots', '2 connected', '›', 'Who is player 1, 2, 3, 4.'], ['Connect a controller', '', '›', 'Pair a Wii Remote or Switch controller.'], ['Button mappings', '', '›', 'Change what each button does in the emulators.']]],
      ['While playing', [['Set up controllers before a game starts', 'toggle:on', '', 'Writes connected controllers into the emulator.'], ['Pause hold', 'slider:1.5 s', '', 'Hold Back + Start to pause a game.']]]] },
    { id: 'display', name: 'Display & sound', icon: I.sound, groups: [
      ['Display', [['Theme', 'System', '›', 'Light, dark, or follow the computer.'], ['Start in full screen', 'toggle:on', '', 'F11 switches any time.']]],
      ['Sound', [['Menu sounds', 'toggle:on', '', 'Clicks and moves in the menu.'], ['Effects volume', 'steps:6', '', ''], ['Music volume', 'steps:3', '', '']]]] },
    { id: 'media', name: 'Movies & TV', icon: I.film, groups: [
      ['Watching', [['Play the next episode', 'toggle:on', '', 'Starts after 10 seconds. B cancels.'], ['Mark as Done automatically', 'toggle:on', '', 'When the credits are close (see S-auto-done).']]],
      ['Posters and names', [['TMDB key', 'Added', '›', 'Your own free key from themoviedb.org.'], ['Fetch posters now', '', '›', ''], ['Video checks', 'All good', '›', 'Can this computer play and convert movies.']]]] },
    { id: 'emulators', name: 'Emulators', icon: I.download, groups: [
      ['Installed', [['Dolphin (Wii, GameCube)', 'Installed', '›', ''], ['Ryujinx (Switch)', 'Installed', '›', '']]],
      ['Switch', [['Keys and firmware', 'Missing firmware', '›', 'Switch games need your own console\'s files.'], ['Smoother Switch games', 'toggle:on', '', 'Keeps built shaders; stutter fades as you play.']]]] },
    { id: 'network', name: 'Network & devices', icon: I.wifi, groups: [
      ['My devices', [['My devices', '3 devices', '›', 'Link your own computers and phone.'], ['Downloads', '1 waiting', '›', '']]],
      ['Network', [['Wi-Fi', 'Connected', '›', 'Check, repair, keep working after sleep.'], ['Network checks', 'All good', '›', '']]]] },
    { id: 'system', name: 'System', icon: I.info, groups: [
      ['Software', [['Update', 'Up to date · 1.7.1', '›', 'Build #93, 2026-12-10'], ['First-run setup', '', '›', 'Folders, controllers, emulators step by step.']]],
      ['Power', [['When idle', 'Sleep after 30 min', '›', ''], ['Kiosk mode', 'Off', '›', 'Start straight into this menu.'], ['Restart · Sleep · Shut down', '', '›', '']]],
      ['Help', [['Troubleshooting', '', '›', 'Logs, checks, old sharing settings.']]]] }
  ];
  const value = v => v.startsWith('toggle:') ? `<span class="c-toggle ${v.endsWith('on') ? 'is-on' : ''}"><span>${v.endsWith('on') ? 'On' : 'Off'}</span><span class="c-toggle__track"></span></span>`
    : v.startsWith('slider:') ? `<span class="c-slider"><span class="c-slider__track"><span class="c-slider__fill" style="width:75%"></span><span class="c-slider__thumb" style="left:75%"></span></span></span>${v.slice(7)}`
    : v.startsWith('steps:') ? `<span class="c-slider__steps">${Array.from({ length: 8 }, (_, i) => `<i class="${i < +v.slice(6) ? 'on' : ''}"></i>`).join('')}</span>${v.slice(6)}` : v;

  function settings(el, { section = 'controllers', railIcons = true, title = true } = {}) {
    const sec = SECTIONS.find(s => s.id === section) || SECTIONS[0];
    el.innerHTML = `<div class="c-settings" style="height:100%">
      <div class="c-rail">${SECTIONS.map(s => `<div class="c-rail__item c-focusable ${s.id === sec.id ? 'is-on' : ''}" data-sec="${s.id}">${railIcons ? s.icon : ''}${s.name}</div>`).join('')}</div>
      <div class="c-pane">${title ? `<h2 class="c-section-title" style="margin-top:0">${sec.name}</h2>` : ''}${sec.groups.map(([g, rows]) => `<div class="c-eyebrow c-group-label">${g}</div><div class="c-list">${rows.map(([l, v, chev, help]) =>
        `<div class="c-row c-focusable"><span class="c-row__icon"></span><div><div class="c-row__label">${l}</div>${help ? `<div class="c-row__help">${help}</div>` : ''}</div><div class="c-row__value">${value(v)}${chev ? `<span class="chev">${chev}</span>` : ''}</div></div>`).join('')}</div>`).join('')}</div></div>`;
    el.querySelectorAll('[data-sec]').forEach(r => r.addEventListener('click', () => { settings(el, { section: r.dataset.sec, railIcons, title }); Mock.scope(el); Mock.setFocus(el.querySelector(`[data-sec="${r.dataset.sec}"]`)); }));
    return SECTIONS.map(s => s.id);
  }

  const FOLDERS = [['Downloads', '/home/me/Downloads', '3 games · 2 movies · 1 show', 'Sorted 2 min ago'], ['USB drive', '/media/me/USB-128/Movies', '14 movies', 'Sorted yesterday'], ['Old ROMs', '/home/me/old-pc/roms', '9 games', 'Sorted 3 days ago']];
  function importer(el) {
    el.innerHTML = `<div style="display:grid;grid-template-columns:1fr 28rem;gap:var(--sp-6);height:100%;min-height:0">
      <div style="min-height:0;overflow:auto;padding:var(--sp-2)"><p class="c-help" style="margin:0 0 var(--sp-5)">Put new games, movies and shows in any of these folders. The menu sorts them into your library by itself: games by console, movies by title, shows by season.</p>
        <div class="c-list">${FOLDERS.map(([n, p, c, w]) => `<div class="c-folder c-focusable"><span class="c-row__icon">${I.folder}</span><div><div class="c-row__label">${n}</div><div class="c-folder__path">${p}</div></div><div class="c-folder__counts"><span>${c}</span><span>·</span><span>${w}</span></div></div>`).join('')}
        <div class="c-folder c-focusable" data-add><span class="c-row__icon">${I.plus}</span><div><div class="c-row__label">Add a folder…</div><div class="c-row__help">Pick it with the controller or the mouse</div></div><span></span></div></div>
        <div class="c-eyebrow c-group-label" style="margin-top:var(--sp-6)">Needs you (1)</div>
        <div class="c-list"><div class="c-folder c-focusable"><span class="c-row__icon" style="color:var(--c-fav)">${I.info}</span><div><div class="c-row__label">mystery_disc.iso</div><div class="c-row__help">Could not tell which console. A to choose.</div></div><span class="c-meta">Downloads</span></div></div></div>
      <div class="c-panel" style="align-self:start"><div class="c-eyebrow">Library</div><div style="font-size:var(--fs-title);font-weight:800;margin:var(--sp-2) 0">60 titles</div>
        <div class="c-list" style="gap:var(--sp-3);font-size:var(--fs-label)"><div style="display:flex;gap:var(--sp-3);align-items:center"><span class="c-row__icon">${I.pad}</span>20 games</div><div style="display:flex;gap:var(--sp-3);align-items:center"><span class="c-row__icon">${I.film}</span>20 movies</div><div style="display:flex;gap:var(--sp-3);align-items:center"><span class="c-row__icon">${I.tv}</span>20 shows</div></div>
        <p class="c-help" style="margin:var(--sp-5) 0 0">Watching 3 folders. Checked every few minutes and when the menu opens.</p></div></div>`;
  }
  // Folder picker (full screen). "Use this folder" is a real button, also Y on a pad.
  function picker(el) {
    const dirs = ['..', 'Desktop', 'Documents', 'Downloads', 'Games', 'Music', 'Pictures', 'Videos'];
    el.innerHTML = `<div class="c-panel" style="height:100%;display:flex;flex-direction:column;gap:var(--sp-4)"><div class="c-folder__path" style="font-size:var(--fs-label)">/home/me</div>
      <div class="c-list" style="overflow:auto">${dirs.map(d => `<div class="c-folder c-focusable"><span class="c-row__icon">${d === '..' ? I.left : I.folder}</span><div class="c-row__label">${d === '..' ? 'Up one level' : d}</div><span class="chev">›</span></div>`).join('')}</div>
      <div style="display:flex;gap:var(--sp-4);justify-content:flex-end"><button class="c-btn c-focusable">Cancel</button><button class="c-btn c-btn--primary c-focusable">Use this folder</button></div></div>`;
  }
  window.Screens = { settings, importer, picker, SECTIONS };
})();
