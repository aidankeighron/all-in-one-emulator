// Footer hints that can be clicked. An overlay writes its hint as plain text ("A: choose · B: close") and calls
// Hints.bind(element, press); every "A: ..." / "B: ..." / "X: ..." / "Y: ..." / "Start: ..." part becomes a button that does
// exactly what that controller button does (press('a'), press('b') ...), so a mouse or touchscreen can use the menu too.
// Parts that are not buttons ("D-pad: move") stay as text.
(function () {
    const css = `
    .hint-chips{display:flex;flex-wrap:wrap;align-items:center;gap:6px 16px;font-size:13px}
    .hint-chips .hint-chip{display:inline-flex;align-items:center;gap:7px;font:inherit;color:inherit;background:none;border:0;padding:4px 8px;border-radius:999px;cursor:pointer;opacity:.95}
    .hint-chips .hint-chip:hover{background:rgba(58,180,242,.18)}
    .hint-chips .hint-chip kbd{display:inline-flex;align-items:center;justify-content:center;min-width:24px;height:24px;padding:0 8px;box-sizing:border-box;border-radius:12px;font:inherit;font-size:12px;font-weight:800;background:linear-gradient(to bottom,#f4f7fa,#c9d2da);color:#3b434a;box-shadow:0 1px 2px rgba(0,0,0,.25)}
    .hint-chips .hint-text{opacity:.8}`;
    const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
    const BTN = { a: 'a', b: 'b', x: 'x', y: 'y', start: 'start' };

    function fill(el, press) {
        const text = el.textContent;
        el.textContent = '';
        const wrap = document.createElement('div'); wrap.className = 'hint-chips';
        for (const part of text.split(' · ')) {
            const m = /^([A-Za-z-]+):\s*(.*)$/.exec(part.trim());
            const key = m && BTN[m[1].toLowerCase()];
            if (!key) { const t = document.createElement('span'); t.className = 'hint-text'; t.textContent = part; wrap.appendChild(t); continue; }
            const b = document.createElement('button');
            b.type = 'button'; b.className = 'hint-chip'; b.tabIndex = -1;
            const k = document.createElement('kbd'); k.textContent = m[1].length === 1 ? m[1].toUpperCase() : m[1];
            b.appendChild(k); b.appendChild(document.createTextNode(m[2]));
            b.addEventListener('click', ev => { ev.stopPropagation(); press(key); });
            wrap.appendChild(b);
        }
        el.appendChild(wrap);
    }
    window.Hints = {
        /** Keep `el` (whose text the overlay sets) turned into buttons; `press(button)` is the overlay's controller handler. */
        bind(el, press) {
            const plain = () => el.childNodes.length > 0 && [...el.childNodes].every(n => n.nodeType === 3) && el.textContent.trim() !== '';
            const mo = new MutationObserver(() => { if (plain()) fill(el, press); });
            mo.observe(el, { childList: true, characterData: true });
            if (plain()) fill(el, press);
        }
    };
})();
