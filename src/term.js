/* FlowTerm: an xterm.js view of one tmux session, driven through window.flow.term (BRIEF 2.2). */
(() => {
  'use strict';

  const FONT_FAMILY = '"SF Mono", ui-monospace, Menlo, Monaco, Consolas, monospace';
  const FONT_SIZE = 11.4;
  /* css px per row: the mockup's .cc line-height of 1.55 */
  const ROW_PITCH = FONT_SIZE * 1.55;
  const PANE_POLL_MS = 1500;
  const FIT_DELAY_MS = 40;
  const PARK_MS = 1000;
  const RECHECK_MS = 3000;
  const MIN_FONT_SIZE = 1;
  const ATTACH_MIN_COLS = 80, ATTACH_MIN_ROWS = 24;
  /* A two-finger pinch sizes a terminal's font (MAC_NOTES 60, line 5), on the board's curve: ZOOM_MIN..ZOOM_MAX of
     FONT_SIZE, resting at 100% until the fingers go ZOOM_HOLD further, the way back. */
  const ZOOM_MIN = 0.5, ZOOM_MAX = 3;
  const ZOOM_HOLD = Math.log(1.12);
  const PINCH_GAP_MS = 220;   // a pinch ends after this long without an event (nav.js GAP_MS)
  /* A terminal title names its window only when it names the conversation (owner, Nov 2 14:54: six agents all "Free
     Code", one "❯"). Claude Code's working glyph stays on it for app.js; the CLI's own name or a prompt line is passed
     on as no title. */
  const SPIN = /^[\u2800-\u28ff✳✻✽✶✢·]\s*/;
  const NOT_A_NAME = /^(?:[❯›>$%#➜λ]|(?:claude|claude code|free code)(?:\s+v?\d[\d.]*)?$)/i;
  function nameFrom(title) {
    const t = String(title || '').trim().replace(SPIN, '').trim();
    return t && !NOT_A_NAME.test(t) ? t : '';
  }
  const ENDED = '[session ended, press return to start again]';
  const SLEEPING = 'hibernated, double-click to wake';
  const WAKING = 'waking';
  const DIM = '\x1b[0;38;2;138;138;138m';
  const SGR = /\x1b\[[0-9;:]*m/g;
  /* A client that dies without cleaning up leaves xterm in tmux's alternate screen with mouse and paste modes on. */
  const RESTORE = '\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?2004l\x1b[?25l\x1b[0m';
  /* User0 in flow-tmux.conf: tmux drops a bracketed paste while a pane is in copy mode (scrolled back), so this key goes
     first and leaves copy mode; otherwise tmux consumes it. A VM pane leaves it through pty instead (send). */
  const LEAVE_COPY_MODE = '\x1b[59999~';
  const PASTE_START = '\x1b[200~';
  /* A place in Flow the workspace agent names (src/space/agents.js go): flow://window/<id>, flow://note/<id>/<line>, ... */
  const FLOW_LINK = /flow:\/\/[a-z]+\/[^\s"'<>`]*[^\s"'<>`.,;:!?)\]]/i;
  const FLOW_FILES = 'application/x-flow-files';
  const PASTED_ON_VM = '~/.flow/pasted-images';

  const THEME = {
    background: '#0c0c0c',
    foreground: '#e8e8e8',
    cursor: '#d0d0d0',
    cursorAccent: '#0c0c0c',
    selectionBackground: '#3d3d42',
    selectionInactiveBackground: '#2c2c30',
    black: '#1c1c1e',
    red: '#ff453a',
    green: '#30d158',
    yellow: '#ffd60a',
    blue: '#0a84ff',
    magenta: '#bf5af2',
    cyan: '#64d2ff',
    white: '#c7c7cc',
    brightBlack: '#8e8e93',
    brightRed: '#ff6961',
    brightGreen: '#5de37b',
    brightYellow: '#ffe066',
    brightBlue: '#409cff',
    brightMagenta: '#da8fff',
    brightCyan: '#8ee3ff',
    brightWhite: '#ffffff',
  };
  const FIND_DECORATIONS = {
    matchBackground: '#4a3128',
    matchBorder: '#7a4a3a',
    matchOverviewRuler: '#7a4a3a',
    activeMatchBackground: '#d77757',
    activeMatchBorder: '#ffd9c9',
    activeMatchColorOverviewRuler: '#d77757',
  };
  const FIND_UP = -1;
  const FIND_DOWN = 1;

  const live = new Map();
  /* hold(true) while a window is resized by hand: fits wait (the box crops meanwhile) and hold(false) runs each waiting
     fit once, so a drag gives each pty one resize, not one per pause (classic-renderer Claude redraws on every one). */
  let held = false;
  const heldFits = new Set();
  function hold(on) {
    held = !!on;
    if (held) return;
    const fits = [...heldFits];
    heldFits.clear();
    fits.forEach((fit) => fit());
  }
  /* Ids whose tmux client kill() ended. Its exit can arrive after a new mount of the same id has registered, so the
     first exit is dropped. If main dropped that client quietly instead, the new mount's open reply comes first and
     clears the id. */
  const killed = new Set();
  let routed = false;

  function route() {
    if (routed) return;
    routed = true;
    window.flow.term.onData((id, data) => { const t = live.get(id); if (t) t.data(data); });
    window.flow.term.onExit((id, code) => {
      if (killed.delete(id)) return;
      const t = live.get(id);
      if (t) t.exit(code);
    });
    /* main says when a terminal hibernated or woke, whichever Flow window asked (batch 29) */
    if (window.flow.term.onSlept) window.flow.term.onSlept((id, at, saved) => { const t = live.get(id); if (t) t.slept(saved); });
    if (window.flow.term.onWoke) window.flow.term.onWoke((id) => { const t = live.get(id); if (t) t.woke(); });
  }

  /* xterm makes a row floor(ceil(charHeight * dpr) * lineHeight) device px tall, with charHeight measured by
     canvas TextMetrics exactly like this; solve for the lineHeight that gives the mockup's row pitch. */
  function lineHeight(size = FONT_SIZE) {
    const ctx = new OffscreenCanvas(1, 1).getContext('2d');
    ctx.font = `${size}px ${FONT_FAMILY}`;
    const m = ctx.measureText('W');
    const dpr = window.devicePixelRatio;
    return Math.max(1, (((ROW_PITCH * size) / FONT_SIZE) * dpr) / Math.ceil((m.fontBoundingBoxAscent + m.fontBoundingBoxDescent) * dpr));
  }

  /* Dropped paths are escaped with backslashes, the way macOS terminals type them: Claude Code turns those into
     [Image #N] attachments but leaves POSIX '...'\''...' quoting as plain text. A path with control characters keeps
     single quotes (a backslash before a newline would be a line continuation). */
  const shellQuote = (p) => (/[\x00-\x1f\x7f]/.test(p)
    ? `'${p.replace(/'/g, `'\\''`)}'`
    : p.replace(/[^\w@%+=:,./\-\u0080-￿]/g, '\\$&'));

  function mount(container, opts) {
    if (!container) throw new Error('FlowTerm.mount needs a container element');
    const o = opts || {};
    if (!o.id) throw new Error('FlowTerm.mount needs an id');
    const id = String(o.id);
    if (live.has(id)) throw new Error(`FlowTerm: terminal ${id} is already mounted in this window`);
    route();

    const el = document.createElement('div');
    el.className = 'fterm';
    el.innerHTML = '<div class="fterm-box"></div><div class="fterm-mates"></div><div class="fterm-copy" hidden></div>'
      + '<div class="fterm-find" hidden><input type="text" spellcheck="false" autocomplete="off" placeholder="find" aria-label="find in this terminal">'
      + '<span class="fterm-n"></span>'
      + '<button type="button" data-find="up" title="next match up (↩)">↑</button>'
      + '<button type="button" data-find="down" title="next match down (⇧↩)">↓</button>'
      + '<button type="button" data-find="close" title="close (esc)">×</button></div>';
    container.appendChild(el);
    const box = el.querySelector('.fterm-box');
    const layer = el.querySelector('.fterm-mates');
    const copyLabel = el.querySelector('.fterm-copy');
    const findBar = el.querySelector('.fterm-find');
    const findInput = findBar.querySelector('input');
    const findCount = findBar.querySelector('.fterm-n');

    let term = null, finder = null;
    /* asleep: hibernated (batch 29), with no tmux client and nothing started until it wakes */
    let state = o.asleep ? 'asleep' : 'idle';
    let visible = false, wantFocus = false, restarting = false;
    let sent = { cols: 0, rows: 0 };
    let openSeq = 0, fitTimer = 0, parkTimer = 0, waitTimer = 0, paneTimer = 0, paneBusy = false, paneErr = '';
    let copyTimer = 0, selectionTimer = 0;
    let natural = null, attachAlone = null, statusRows = 0, fitted = '';
    let zoom = o.zoom > 0 ? Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, o.zoom)) : 1;
    /* Until its client draws, a window's pty is a plain terminal that echoes what it is sent, and tmux hands all of it
       to the program once it attaches: on a loaded Mac a slow attach showed every wheel step as ^[[A or ^[[B and later
       pulled old prompts into Claude's input (MAC_NOTES 73). So input waits for the first output of each open. */
    let drawn = false, early = [];
    /* nap: the hibernated window's saved screen ({ screen, cols, rows } from main, null with none, undefined until read),
       napNote the line under it, napUp whether the terminal shows it with no client output since */
    let nap, napNote = SLEEPING, napSeq = 0, napUp = false, waking = null, lastOpen = null;
    const fontSize = () => Math.round(FONT_SIZE * zoom * 10) / 10;
    let panes = [];
    let unwatchDpr = null;
    const mates = new Map();

    const sized = () => box.isConnected && box.clientWidth >= 24 && box.clientHeight >= 16;
    const focused = () => { if (o.onFocus) o.onFocus(); };
    /* ⌘-click opens a link at once. A plain click opens it once it has turned out to be a single click: it did not
       move, and no other press came within 300 ms (the lead's choice, under macOS's 500 ms double-click default: a
       slower double-click may also open the link). A drag or a double-click on a link selects it. */
    const LINK_WAIT_MS = 300;
    let linkWait = 0, downAt = null;
    function openLink(e, uri) {
      clearTimeout(linkWait);
      if (!o.onLink) return;
      if (e.metaKey) {
        o.onLink(uri);
        return;
      }
      const still = downAt && downAt.plain && Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) <= 2;
      if (!still || e.detail > 1) return;
      linkWait = setTimeout(() => { if (term) o.onLink(uri); }, LINK_WAIT_MS);
    }

    function create() {
      term = new window.Terminal({
        allowProposedApi: true,
        scrollback: 0,
        fontFamily: FONT_FAMILY,
        fontSize: fontSize(),
        lineHeight: lineHeight(fontSize()),
        cursorBlink: false,
        cursorStyle: 'block',
        macOptionClickForcesSelection: true,
        macOptionIsMeta: false,
        minimumContrastRatio: 1,
        theme: THEME,
        /* xterm's own, and tmux's pane border, so a double-click by a border selects a word in that pane only */
        wordSeparator: ' ()[]{}\',"`│',
        linkHandler: { activate: openLink },
      });
      finder = new window.SearchAddon.SearchAddon();
      term.loadAddon(finder);
      term.loadAddon(new window.WebLinksAddon.WebLinksAddon(openLink));
      if (o.flowLinks) term.loadAddon(new window.WebLinksAddon.WebLinksAddon(openLink, { urlRegex: FLOW_LINK }));
      term.open(box);
      term.onData(send);
      term.onTitleChange((title) => { if (o.onTitle) o.onTitle(nameFrom(title) ? title : ''); });
      /* tmux hands every copy to the outer terminal as OSC 52, Flow's tmux on the Mac or the VM and the VM's own alike;
         this is what puts it on the Mac's clipboard. Writes only: a "?" query, which would read the clipboard, is ignored. */
      term.parser.registerOscHandler(52, (data) => {
        const b64 = data.slice(data.indexOf(';') + 1);
        if (!b64 || b64 === '?') return true;
        let text;
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
        } catch (err) {
          console.error(`FlowTerm: ${id} sent an OSC 52 copy that is not base64 UTF-8`, err);
          return true;
        }
        writeClipboard(text, true);
        return true;
      });
      term.attachCustomKeyEventHandler(keys);
      /* With no mouse mode on (scrollback 0) xterm turns the wheel into arrow keys. Before the first output that is
         always so, and the arrows would be echoed and then sent on, so the wheel is cancelled as tmux's mouse mode would. */
      term.attachCustomWheelEventHandler((e) => {
        if (drawn) return true;
        e.preventDefault();
        e.stopPropagation();
        return false;
      });
      term.textarea.addEventListener('focus', focused);
      box.addEventListener('mousedown', press, true);
      el.addEventListener('mousedown', edgePress, true);
      box.addEventListener('pointermove', askSplit);
      document.addEventListener('mousemove', deferredMove, true);
      document.addEventListener('mouseup', release, true);
      finder.onDidChangeResults(({ resultIndex, resultCount }) => {
        if (!findInput.value) { findCount.textContent = ''; return; }
        findCount.textContent = resultCount === 0 ? 'no matches' : resultIndex >= 0 ? `${resultIndex + 1} of ${resultCount}` : `${resultCount} matches`;
        findCount.classList.toggle('none', resultCount === 0);
      });
      watchDpr();
      if (wantFocus) { wantFocus = false; term.focus(); }
    }

    function activate() {
      if (term || state === 'disposed' || !visible || !sized()) return;
      create();
      fitNow();
      if (state === 'asleep' || state === 'waking') napped(napNote);
      else open();
    }

    /* keep: the keys typed while it woke stay held for this open */
    function open(keep) {
      state = 'opening';
      drawn = false;
      if (!keep) early = [];
      const seq = ++openSeq;
      const size = { cols: term.cols, rows: term.rows };
      const req = {
        id, cmd: o.cmd, cwd: o.cwd, host: o.host, attach: o.attach, sessionId: o.sessionId, forkFrom: o.forkFrom,
        resume: restarting ? true : !!o.resume, cols: size.cols, rows: size.rows, space: o.space,
      };
      return window.flow.term.open(req).then((r) => r, (err) => {
        console.error(`FlowTerm: flow.term.open failed for ${id}`, err);
        return { ok: false, error: String((err && err.message) || err) };
      }).then((r) => {
        lastOpen = r;
        if (state === 'disposed') {
          if (r.ok && !live.has(id)) window.flow.term.detach(id);
          return;
        }
        killed.delete(id);
        if (seq !== openSeq) return;
        if (state === 'opening') {
          if (r.ok) {
            state = 'open';
            sent = size;
            attachAlone = o.attach && r.size ? !!r.size.alone : null;
            statusRows = o.attach && r.size ? r.size.status || 0 : 0;
            natural = o.attach && r.size && !attachAlone ? { cols: r.size.cols, rows: r.size.rows } : null;
            if (o.attach && r.size) fitNow();
            pushSize();
            startPanes();
            if (!paneTimer && o.panesFrom !== 'app') askSplit(true);
          } else if (r.retry) {
            /* its conversation is open in another Claude, or that could not be checked: the open goes on once it is
               free, so no onOpened yet */
            state = 'waiting';
            waitNotice(`[${r.error}]`);
            waitTimer = setTimeout(open, RECHECK_MS);
            return;
          } else {
            state = 'failed';
            notice(`[could not start: ${r.error || 'no reason given'}, press return to try again]`);
          }
        }
        if (o.onOpened) o.onOpened(r);
      });
    }

    function restart() {
      restarting = true;
      term.reset();
      open();
    }

    /* A hidden local terminal gives up its tmux client, whose output would keep the renderer busy, and gets a new one
       when shown again. A remote one stays attached until rest(), which the app calls once its workspace has been away
       for the hibernate delay (app.js restVmWindows), so a quick look elsewhere does not cost a reconnect. */
    function schedulePark() {
      clearTimeout(parkTimer);
      if (!o.host) parkTimer = setTimeout(park, PARK_MS);
    }

    function park() {
      if (visible) return;
      if (state === 'opening' || state === 'waiting') { schedulePark(); return; }
      if (state !== 'open') return;
      state = 'parked';
      window.flow.term.detach(id);
    }

    /* A session that ended while parked shows the ended line instead of starting again unasked. */
    function unpark() {
      state = 'unparking';
      const seq = ++openSeq;
      window.flow.term.exists(id).then((alive) => alive, (err) => {
        console.error(`FlowTerm: flow.term.exists failed for ${id}, attaching anyway`, err);
        return true;
      }).then((alive) => {
        if (state === 'disposed' || seq !== openSeq) return;
        if (!visible) { state = 'parked'; return; }
        if (!alive) {
          state = 'ended';
          notice(ENDED);
          if (o.onExit) o.onExit(null);
          return;
        }
        restarting = true;
        open();
        scheduleFit();
      });
    }

    /* In the alternate screen, which tmux clears as its client starts, so none of it is left once that claude ends. */
    function waitNotice(text) {
      term.write(`${RESTORE}\x1b[?1049h\x1b[H\r\n${DIM}${text}\x1b[0m`);
    }

    function notice(text) {
      term.write(`${RESTORE}\r\n${DIM}${text}\x1b[0m`);
    }

    /* Hibernated (batch 29): no tmux client and no Claude. The window shows the screen it had, faint, its lines cut at the
       right edge, and under it what to do; a Claude woken later draws over all of it. Read once each time it sleeps.
       xterm empties all its rows at once on a reset or a switch of screen and draws them again on the next frame. So the
       nap is drawn in the alternate screen, and redrawn in place in one write, with a reset first only over what a client
       drew (for the modes it left on): neither a new line under it nor the woken Claude's tmux client starting, whose own
       switch to the alternate screen then changes nothing, shows the window blank. shown() runs after the frame that
       draws it (xterm asks for that frame while it parses a write, before the write's callback), or at once when there
       is nothing to draw yet. */
    function napped(text, shown) {
      napNote = text;
      if (!term || nap === undefined) {
        if (term) readNap();
        if (shown) shown();
        return;
      }
      const lines = nap && nap.screen ? nap.screen.split('\n') : [];
      while (lines.length && !lines[lines.length - 1].replace(SGR, '').trim()) lines.pop();
      const screen = lines.map((l) => `\x1b[2m${l.replace(SGR, '$&\x1b[2m')}`).join('\r\n');
      if (!napUp) term.reset();
      napUp = true;
      term.write(`\x1b[?1049h\x1b[H\x1b[2J\x1b[?25l\x1b[?7l${screen}\x1b[0m${screen ? '\r\n' : ''}\x1b[?7h${DIM}${text}\x1b[0m`,
        shown && (() => requestAnimationFrame(shown)));
    }

    function readNap() {
      const seq = ++napSeq;
      window.flow.term.slept(id).then((r) => r, (err) => {
        console.error(`FlowTerm: could not read the saved screen of ${id}`, err);
        return null;
      }).then((r) => {
        if (seq !== napSeq || (state !== 'asleep' && state !== 'waking')) return;
        nap = r && typeof r.screen === 'string' ? r : null;
        napped(napNote);
      });
    }

    /* A click in the terminal, Return, the window's menu or the app: main starts its Claude and types its draft back, keys
       typed meanwhile are held for it as before any first output, and the window attaches once it shows. { ok }, or
       { ok: false, error } with the window still hibernated and saying why. Its state is 'waking' from the frame that
       shows waking, or from the answer if that comes first (a hidden window draws no frames). */
    function wake() {
      if (waking) return waking;
      if (state !== 'asleep') return Promise.resolve({ ok: state !== 'disposed' });
      early = [];
      const asked = o.onWake ? Promise.resolve().then(o.onWake) : window.flow.term.wake(id);
      const begun = () => { if (state === 'asleep' && waking === mine) state = 'waking'; };
      const mine = asked.then((r) => r || { ok: false, error: 'no answer' }, (err) => ({ ok: false, error: String((err && err.message) || err) })).then((r) => {
        begun();
        if (state !== 'waking') return r.ok ? { ok: true } : r;
        if (r.ok) return awaken();
        state = 'asleep';
        early = [];
        if (r.retry) {
          /* its conversation is live elsewhere and its launcher cannot open it beside that: it wakes by itself once it
             is free (the app frames the window meanwhile) */
          napped(`${r.error || 'waiting'}`);
          clearTimeout(waitTimer);
          waitTimer = setTimeout(() => { if (state === 'asleep' && !waking) wake(); }, RECHECK_MS);
          return { ok: false, error: r.error || 'waiting', retry: true };
        }
        napped(`could not wake: ${r.error || 'no reason given'}, double-click to try again`);
        return { ok: false, error: r.error || 'no reason given' };
      });
      waking = mine;
      mine.then(() => { if (waking === mine) waking = null; });
      napped(WAKING, begun);
      return mine;
    }

    /* Its Claude is up: it attaches now if it shows, else when it does, as any window does. Its saved screen stays until
       the client draws over it. */
    function awaken() {
      nap = undefined;
      napSeq += 1;
      if (!term || !visible || !sized()) {
        state = term ? 'parked' : 'idle';
        early = [];
        return { ok: true };
      }
      restarting = true;
      return open(true).then(() => (state === 'open' ? { ok: true } : { ok: false, error: (lastOpen && lastOpen.error) || `it woke, but its window is ${state}` }));
    }

    /* A VM pane's tmux is not this Mac's, so the User0 key cannot take it out of the scrollback: pty leaves copy mode
       there first, and input typed meanwhile waits behind the paste so nothing is reordered. */
    let sendAfter = null;
    function write(data) {
      if (state === 'open' || state === 'opening') window.flow.term.write(id, data);
    }
    function send(data) {
      if (state === 'open' || state === 'opening') {
        if (!drawn) { early.push(data); return; }
        const paste = data.startsWith(PASTE_START);
        if (!o.host) { write(paste ? LEAVE_COPY_MODE + data : data); return; }
        if (!paste && !sendAfter) { write(data); return; }
        const before = paste
          ? (sendAfter || Promise.resolve()).then(() => window.flow.term.find(id, { leave: true }, { host: o.host, attach: o.attach }))
            .then((r) => { if (r && !r.ok) console.error(`FlowTerm: ${id} could not leave the scrollback before a paste: ${r.error}`); },
              (err) => console.error(`FlowTerm: ${id} could not leave the scrollback before a paste`, err))
          : sendAfter;
        const next = before.then(() => write(data));
        sendAfter = next;
        next.then(() => { if (sendAfter === next) sendAfter = null; });
      } else if (state === 'waking' || (state === 'asleep' && waking)) early.push(data);
      else if ((state === 'ended' || state === 'failed') && data.includes('\r')) restart();
    }

    function keys(e) {
      if (e.isComposing) return true;
      if (e.key === 'Enter' && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (e.type === 'keydown') { e.preventDefault(); send('\x1b\r'); }
        return false;
      }
      /* Claude Code's own image key is Control-V, which on a VM reads the VM's clipboard, where a Mac image never is
         ("No image found in clipboard. You're SSH'd"). So on a VM terminal Control-V pastes as ⌘V does when this Mac's
         clipboard holds files or an image, and stays the program's Control-V otherwise (the paste listener below). */
      if (o.host && e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'v') {
        if (e.type === 'keydown' && !ctrlV) {
          e.preventDefault();
          ctrlV = setTimeout(() => { ctrlV = 0; send('\x16'); }, 1000);
          window.flow.nativeEdit('paste');
        }
        return false;
      }
      if (!e.metaKey || e.ctrlKey || e.altKey) return true;
      const k = e.key.toLowerCase();
      /* ⌘K is the app's search: never consumed here, so the menu gets it */
      if (k === 'k') return false;
      if (k === 'f' && !e.shiftKey) {
        if (e.type === 'keydown') { e.preventDefault(); openFind(); }
        return false;
      }
      if (k === 'g' && !findBar.hidden) {
        if (e.type === 'keydown') { e.preventDefault(); search(e.shiftKey ? FIND_DOWN : FIND_UP, false); }
        return false;
      }
      if (k === 'a' && !e.shiftKey) {
        if (e.type === 'keydown') { e.preventDefault(); selectShown(); }
        return false;
      }
      if (k === 'c' && !e.shiftKey && term.hasSelection()) {
        if (e.type === 'keydown') { e.preventDefault(); copy(); }
        return false;
      }
      return true;
    }

    function showCopy(text, failed = false) {
      if (state === 'disposed') return;
      clearTimeout(copyTimer);
      copyLabel.textContent = text;
      copyLabel.classList.toggle('failed', failed);
      copyLabel.hidden = false;
      copyTimer = setTimeout(() => { copyLabel.hidden = true; }, 1200);
    }

    /* Chromium refuses navigator.clipboard while the page is not focused, and a program's copy comes after the release,
       from a VM after a round trip: by then the owner may be in another app, a page or a pop-out. Main writes those. */
    function writeClipboard(text, fromProgram = false) {
      if (!text) return;
      (document.hasFocus() ? navigator.clipboard.writeText(text) : window.flow.writeClipboardText(text)).catch((err) => {
        const reason = String((err && err.message) || err);
        console.error(`FlowTerm: ${fromProgram ? `OSC 52 copy from ${id}` : 'clipboard write'} failed`, err);
        showCopy(`could not copy: ${reason}`, true);
      });
    }

    function copy() {
      clearTimeout(selectionTimer);
      selectionTimer = 0;
      writeClipboard(selected());
    }

    function copySelection() {
      clearTimeout(selectionTimer);
      selectionTimer = setTimeout(() => {
        selectionTimer = 0;
        if (term && term.hasSelection()) copy();
      }, 0);
    }

    /* Claude Code owns plain mouse input while it has mouse tracking on. Every other pane uses Flow's selection, also
       while its program tracks the mouse. Option always selects in Flow. A click that made no selection is replayed to
       tmux, and a pane border keeps tmux's original event. */
    const ours = new WeakSet();
    let pressed = null, deferred = null, presses = 0, force, inPane = null;
    function forceKey() {
      if (force === undefined) {
        const svc = term._core._selectionService;
        force = ['altKey', 'shiftKey'].find((k) => svc.shouldForceSelection({ [k]: true }) && !svc.shouldColumnSelect({ [k]: true })) || null;
        if (!force) console.error(`FlowTerm: xterm has no force-selection key for ${id}`);
      }
      return force;
    }
    let split = [], splitAsk = null, splitQueued = null, splitAsked = 0, splitErr = '';
    function requestSplit() {
      splitAsked = Date.now();
      const request = window.flow.term.panes(id, o.host ? { host: o.host, attach: o.attach } : undefined).then((list) => {
        split = Array.isArray(list) ? list : [];
        splitErr = '';
      }, (err) => {
        const msg = String((err && err.message) || err);
        if (msg !== splitErr) console.error(`FlowTerm: flow.term.panes failed for ${id}`, err);
        splitErr = msg;
      }).finally(() => {
        if (splitAsk === request) splitAsk = null;
      });
      splitAsk = request;
      return request;
    }
    function askSplit(now) {
      if (paneTimer || o.panesFrom === 'app' || state !== 'open') return null;
      if (splitAsk) {
        if (now === true && !splitQueued) {
          splitQueued = splitAsk.then(requestSplit).finally(() => { splitQueued = null; });
        }
        return splitQueued || splitAsk;
      }
      if (now !== true && Date.now() - splitAsked < 2000) return null;
      return requestSplit();
    }
    const paneList = () => (paneTimer || o.panesFrom === 'app' ? panes : split);
    const mouseEv = (type, p, init) => new MouseEvent(type, { bubbles: true, cancelable: true, view: window, button: 0,
      detail: p.detail, clientX: p.x, clientY: p.y, screenX: p.sx, screenY: p.sy, ...init });
    function cellAt(x, y) {
      const r = term.element.querySelector('.xterm-screen').getBoundingClientRect();
      const col = Math.min(term.cols - 1, Math.max(0, Math.floor(((x - r.left) * term.cols) / r.width)));
      const row = Math.min(term.rows - 1, Math.max(0, Math.floor(((y - r.top) * term.rows) / r.height)));
      return (row + term.buffer.active.viewportY) * term.cols + col;
    }
    const selectCells = (from, to) => term.select(from % term.cols, Math.floor(from / term.cols), to - from);
    function paneAt(cell) {
      const list = paneList();
      if (!list.length) return null;
      const x = cell % term.cols, y = Math.floor(cell / term.cols) - term.buffer.active.viewportY;
      return list.find((p) => x >= p.left && x < p.left + p.width && y >= p.top && y < p.top + p.height);
    }
    const programOwnsMouse = (pane) => !!(pane && pane.claude && (pane.mouseAny || pane.mouseButton || pane.mouseStandard));
    function clampTo(p, cell) {
      const top = p.top + term.buffer.active.viewportY;
      const x = Math.min(p.left + p.width - 1, Math.max(p.left, cell % term.cols));
      const y = Math.min(top + p.height - 1, Math.max(top, Math.floor(cell / term.cols)));
      return y * term.cols + x;
    }
    function clip() {
      const selectionLayer = term.element.querySelector('.xterm-selection');
      if (!selectionLayer) return;
      if (!inPane) {
        selectionLayer.style.clipPath = '';
        return;
      }
      const { width: w, height: h } = term._core._renderService.dimensions.css.cell;
      const l = inPane.left * w, t = inPane.top * h, r = (inPane.left + inPane.width) * w, b = (inPane.top + inPane.height) * h;
      selectionLayer.style.clipPath = `polygon(${l}px ${t}px, ${r}px ${t}px, ${r}px ${b}px, ${l}px ${b}px)`;
    }
    const cleanSelection = (text) => String(text || '').split('\n').map((line) => line.replace(/[ \t\u00a0]+$/, '')).join('\n');
    function selected() {
      if (!inPane) return cleanSelection(term.getSelection());
      const pos = term.getSelectionPosition();
      if (!pos) return '';
      const buf = term.buffer.active, left = inPane.left, right = inPane.left + inPane.width;
      const top = inPane.top + buf.viewportY, bottom = top + inPane.height - 1, lines = [];
      let previousTo = -1;
      for (let y = Math.max(pos.start.y, top); y <= Math.min(pos.end.y, bottom); y++) {
        if (y === pos.end.y && pos.end.x === 0 && y > pos.start.y) break;
        const from = y === pos.start.y ? Math.max(pos.start.x, left) : left;
        const to = y === pos.end.y ? Math.min(pos.end.x, right) : right;
        const line = buf.getLine(y);
        if (!line || to <= from) continue;
        const text = line.translateToString(false, from, to);
        if (lines.length && from === left && previousTo === right && line.isWrapped) lines[lines.length - 1] += text;
        else lines.push(text);
        previousTo = to;
      }
      return cleanSelection(lines.join('\n'));
    }
    function selectShown() {
      if (!term) return;
      const pick = () => {
        const list = paneList();
        inPane = list.length > 1 ? list.find((p) => p.active) || null : null;
        const y = term.buffer.active.viewportY;
        if (inPane) selectCells((y + inPane.top) * term.cols + inPane.left, (y + inPane.top + inPane.height - 1) * term.cols + inPane.left + inPane.width);
        else selectCells(y * term.cols, (y + term.rows) * term.cols);
        clip();
        return JSON.stringify(inPane && [inPane.left, inPane.top, inPane.width, inPane.height]);
      };
      const was = pick(), n = presses;
      Promise.resolve(askSplit(true)).then(() => {
        if (!term || n !== presses || !term.hasSelection()) return;
        if (!(paneTimer || o.panesFrom === 'app')) {
          const list = split;
          const now = list.length > 1 ? list.find((p) => p.active) || null : null;
          if (JSON.stringify(now && [now.left, now.top, now.width, now.height]) !== was) pick();
        }
        copySelection();
      });
    }
    function extendTo(e) {
      const { start, end } = term.getSelectionPosition();
      const at = inPane ? clampTo(inPane, cellAt(e.clientX, e.clientY)) : cellAt(e.clientX, e.clientY);
      const s = start.y * term.cols + start.x, en = end.y * term.cols + end.x;
      if (at < (s + en) / 2) selectCells(at, en);
      else selectCells(s, at + 1);
      copySelection();
    }
    const mousePoint = (e) => ({ target: e.target, detail: e.detail, x: e.clientX, y: e.clientY, sx: e.screenX, sy: e.screenY,
      altKey: e.altKey, shiftKey: e.shiftKey, metaKey: e.metaKey, ctrlKey: e.ctrlKey });
    function deferredMove(e) {
      if (!deferred || e.buttons !== 1) return;
      deferred.move = mousePoint(e);
      e.stopImmediatePropagation();
      e.preventDefault();
    }
    function reportMouse(p, action) {
      const r = term.element.querySelector('.xterm-screen').getBoundingClientRect();
      const col = Math.min(term.cols, Math.max(1, Math.floor(((p.x - r.left) * term.cols) / r.width) + 1));
      const row = Math.min(term.rows, Math.max(1, Math.floor(((p.y - r.top) * term.rows) / r.height) + 1));
      term._core.coreMouseService.triggerMouseEvent({ col, row, x: Math.round(p.x - r.left) + 1, y: Math.round(p.y - r.top) + 1,
        button: 0, action, ctrl: p.ctrlKey, alt: p.altKey, shift: p.shiftKey });
    }
    function selectDeferred(held, pane, moved) {
      const list = paneList(), at = cellAt(held.down.x, held.down.y), end = cellAt(held.up.x, held.up.y);
      inPane = list.length > 1 ? pane : null;
      if (held.down.shiftKey && term.hasSelection()) {
        extendTo(held.up);
        return;
      }
      if (moved) selectCells(Math.min(at, inPane ? clampTo(inPane, end) : end), Math.max(at, inPane ? clampTo(inPane, end) : end) + 1);
      else if (held.down.detail >= 3) {
        const left = inPane ? inPane.left : 0, right = inPane ? inPane.left + inPane.width : term.cols;
        const y = Math.floor(at / term.cols);
        selectCells(y * term.cols + left, y * term.cols + right);
      } else if (held.down.detail === 2) {
        const y = Math.floor(at / term.cols), x = at % term.cols, line = term.buffer.active.getLine(y);
        const text = line ? line.translateToString(false) : '', separators = term.options.wordSeparator;
        let from = x, to = x + 1;
        while (from > 0 && !separators.includes(text[from - 1] || ' ')) from -= 1;
        while (to < term.cols && !separators.includes(text[to] || ' ')) to += 1;
        selectCells(y * term.cols + from, y * term.cols + to);
      } else {
        reportMouse(held.down, 1);
        reportMouse(held.up, 0);
        return;
      }
      clip();
      copySelection();
    }
    function finishDeferred(held) {
      if (deferred !== held || !held.ready || !held.up || !term || state !== 'open') return;
      deferred = null;
      const at = cellAt(held.down.x, held.down.y), pane = paneAt(at);
      const moved = Math.hypot(held.up.x - held.down.x, held.up.y - held.down.y) > 2;
      const owns = programOwnsMouse(pane) && !(held.down.altKey || held.down.shiftKey);
      if (pane === undefined || owns) {
        reportMouse(held.down, 1);
        if (held.move || moved) reportMouse(held.move || held.up, 32);
        reportMouse(held.up, 0);
      } else selectDeferred(held, pane, moved);
    }
    function deferPress(e) {
      const held = deferred = { down: mousePoint(e), move: null, up: null, ready: false };
      e.stopImmediatePropagation();
      e.preventDefault();
      Promise.resolve(askSplit(true)).then(() => { held.ready = true; finishDeferred(held); });
    }
    function edgePress(e) {
      if (!term || e.button !== 0 || term.element.contains(e.target) || !(e.target === el || box.contains(e.target))) return;
      const screen = term.element.querySelector('.xterm-screen'), r = screen.getBoundingClientRect();
      const p = { detail: e.detail, x: Math.max(r.left + 1, Math.min(r.right - 1, e.clientX)),
        y: Math.max(r.top + 1, Math.min(r.bottom - 1, e.clientY)), sx: e.screenX, sy: e.screenY };
      e.stopImmediatePropagation();
      e.preventDefault();
      screen.dispatchEvent(mouseEv('mousedown', p, { buttons: 1, altKey: e.altKey, shiftKey: e.shiftKey,
        metaKey: e.metaKey, ctrlKey: e.ctrlKey }));
    }
    function press(e) {
      if (e.button === 2 && term && !ours.has(e) && term.hasSelection() && term.element.contains(e.target) && window.flow.menu && window.flow.menu.popup) {
        e.stopImmediatePropagation();
        return;
      }
      if (ours.has(e) || !term || e.button !== 0 || !term.element.contains(e.target)) return;
      if (!paneTimer && o.panesFrom !== 'app' && (!split.length || splitAsk)) {
        deferPress(e);
        return;
      }
      presses += 1;
      clearTimeout(linkWait);
      downAt = { x: e.clientX, y: e.clientY, plain: !(e.altKey || e.shiftKey || e.metaKey || e.ctrlKey) };
      if (e.metaKey || e.ctrlKey) return;
      askSplit(false);
      const at = cellAt(e.clientX, e.clientY), pane = paneAt(at), list = paneList();
      if (pane === undefined) {
        term.clearSelection();
        return;
      }
      const ownsMouse = programOwnsMouse(pane) || (!list.length && o.cmd === 'claude' && term.modes.mouseTrackingMode !== 'none');
      if (!e.altKey && !e.shiftKey && ownsMouse) {
        pressed = null;
        return;
      }
      const clippedPane = list.length > 1 ? pane : null;
      const samePane = (!clippedPane && !inPane) || ((clippedPane && clippedPane.paneId) === (inPane && inPane.paneId));
      if (e.shiftKey && term.hasSelection() && samePane) {
        e.stopImmediatePropagation();
        e.preventDefault();
        term.focus();
        extendTo(e);
        return;
      }
      inPane = clippedPane;
      pressed = { target: e.target, x: e.clientX, y: e.clientY, sx: e.screenX, sy: e.screenY, detail: e.detail, at,
        forced: term.modes.mouseTrackingMode !== 'none' };
      clip();
      if (!pressed.forced) return;
      const key = forceKey();
      if (!key) { pressed = null; return; }
      e.stopImmediatePropagation();
      e.preventDefault();
      const f = mouseEv('mousedown', pressed, { buttons: 1, altKey: false, shiftKey: false, [key]: true });
      ours.add(f);
      e.target.dispatchEvent(f);
      clip();
    }
    function release(e) {
      if (deferred && e.button === 0) {
        deferred.up = mousePoint(e);
        e.stopImmediatePropagation();
        e.preventDefault();
        finishDeferred(deferred);
        return;
      }
      if (!pressed || ours.has(e) || e.button !== 0) return;
      const p = pressed, moved = Math.hypot(e.clientX - p.x, e.clientY - p.y) > 2, ask = splitAsk, n = presses;
      pressed = null;
      setTimeout(() => {
        if (!term) return;
        if (term.hasSelection() && (moved || p.detail > 1)) {
          Promise.resolve(ask).then(() => {
            if (!term || n !== presses || !term.hasSelection()) return;
            const pane = paneAt(p.at), list = paneList();
            if (pane === undefined) {
              term.clearSelection();
              return;
            }
            inPane = list.length > 1 ? pane : null;
            if (moved && p.detail === 1) {
              const b = inPane ? clampTo(inPane, cellAt(e.clientX, e.clientY)) : cellAt(e.clientX, e.clientY);
              selectCells(Math.min(p.at, b), Math.max(p.at, b) + 1);
            }
            clip();
            copySelection();
          });
          return;
        }
        if (moved || p.detail > 1 || !p.forced) return;
        const screen = term.element.querySelector('.xterm-screen');
        const down = mouseEv('mousedown', p, { buttons: 1 });
        ours.add(down);
        screen.dispatchEvent(down);
        const up = mouseEv('mouseup', p, { buttons: 0 });
        ours.add(up);
        document.dispatchEvent(up);
      }, 0);
    }

    /* addon-fit divides by xterm's css cell width, which xterm derives as round(cols * charWidth) / cols, so its answer
       depends on the current column count and can land one column short until a second fit. The device cell size
       does not depend on cols. */
    function propose() {
      const cell = term._core._renderService.dimensions.device.cell;
      const dpr = window.devicePixelRatio;
      if (!(cell.width > 0) || !(cell.height > 0)) return null;
      const cs = getComputedStyle(box);
      return {
        cols: Math.max(2, Math.floor((parseFloat(cs.width) * dpr) / cell.width)),
        rows: Math.max(1, Math.floor((parseFloat(cs.height) * dpr) / cell.height)),
      };
    }

    function fitNow() {
      if (!term || !sized()) return;
      let d;
      if (attachAlone) {
        if (term.options.fontSize !== FONT_SIZE) { setFont(FONT_SIZE); fitted = ''; }
        d = propose();
        if (!d) return;
        const floor = { cols: Math.max(ATTACH_MIN_COLS, d.cols), rows: Math.max(ATTACH_MIN_ROWS + statusRows, d.rows) };
        if (floor.cols !== d.cols || floor.rows !== d.rows) {
          d = fitFont(floor);
          // the smaller font fits more of the other side: the VM window takes all of it
          const more = propose();
          natural = more ? { cols: Math.max(floor.cols, more.cols), rows: Math.max(floor.rows, more.rows) } : floor;
          if (natural.cols !== floor.cols || natural.rows !== floor.rows) {
            const cs = getComputedStyle(box);
            fitted = `${natural.cols}x${natural.rows} in ${parseFloat(cs.width)}x${parseFloat(cs.height)}`;
            d = natural;
          }
        } else {
          natural = null;
          fitted = '';
        }
      } else {
        if (!natural && term.options.fontSize !== fontSize()) { setFont(fontSize()); fitted = ''; }
        d = natural ? fitFont(natural) : propose();
      }
      if (!d) return;
      if (d.cols !== term.cols || d.rows !== term.rows) {
        term.resize(d.cols, d.rows);
        mendRows();
        if (state === 'asleep' || state === 'waking') napped(napNote);
      }
      pushSize();
      layoutMates();
    }

    /* xterm with no scrollback can leave a screen it resized scrolled past its own last line (ybase above 0 with no
       lines behind it); each new line then went to a slot another row already used, so rows became one row and one line
       showed dozens of times (owner's team window, Nov 25 23:1x: 41 rows, 40 of them one row). After every resize each
       screen is put back on its lines, every row its own; the program's next redraw (tmux redraws on a resize) fills
       them. */
    function mendRows() {
      const bs = term._core._bufferService.buffers;
      for (const b of [bs.normal, bs.alt]) {
        const over = b.ybase + term.rows - b.lines.length;
        if (over > 0) {
          b.ybase = Math.max(0, b.ybase - over);
          b.ydisp = Math.min(b.ydisp, b.ybase);
        }
        const seen = new Set();
        for (let i = 0; i < b.lines.length; i++) {
          const line = b.lines.get(i);
          if (seen.has(line)) b.lines.set(i, line.clone());
          else seen.add(line);
        }
      }
    }

    /* A shared VM window is shown at that window's own size. When Flow is its only client, it uses the box at 11.4px,
       except that the VM window stays at least 80x24 cells and the font shrinks to fit a smaller box. */
    function fitFont(n) {
      const cs = getComputedStyle(box);
      const w = parseFloat(cs.width), h = parseFloat(cs.height);
      const key = `${n.cols}x${n.rows} in ${w}x${h}`;
      if (key === fitted) return n;
      const dpr = window.devicePixelRatio;
      const need = () => {
        const cell = term._core._renderService.dimensions.device.cell;
        return Math.max((n.cols * cell.width) / dpr / w, (n.rows * cell.height) / dpr / h);
      };
      setFont(FONT_SIZE);
      let size = FONT_SIZE;
      const over = need();
      if (over > 1) {
        size = Math.max(MIN_FONT_SIZE, Math.floor((FONT_SIZE / over) * 10) / 10);
        setFont(size);
        while (need() > 1 && size > MIN_FONT_SIZE) {
          size = Math.round((size - 0.1) * 10) / 10;
          setFont(size);
        }
      }
      fitted = key;
      return n;
    }

    function setFont(size) {
      if (term.options.fontSize === size) return;
      term.options.fontSize = size;
      term.options.lineHeight = lineHeight(size);
    }

    /* nav.js hands a pinch over this window to what is under the fingers as 'flow-pinch' { factor, x, y, t }. The font
       follows the fingers; once they rest, cols and rows follow the new font with one resize, as at the end of a window
       drag, since every resize redraws the program. VM attach windows keep their session's normal font or fitted font. */
    let pinch = null;
    el.addEventListener('flow-pinch', (e) => {
      e.stopPropagation();
      const d = e.detail || {}, f = +d.factor;
      if (!term || o.attach || natural || !(f > 0) || !Number.isFinite(f)) return;
      const t = Number.isFinite(+d.t) ? +d.t : Date.now();
      if (!pinch || t - pinch.last > PINCH_GAP_MS) pinch = { last: t, hold: null, timer: 0 };
      pinch.last = Math.max(pinch.last, t);
      const was = Math.log(zoom), step = Math.log(f);
      let lz = was + step;
      if (pinch.hold !== null) pinch.hold += step;
      else if (was !== 0 && Math.sign(lz) !== Math.sign(was)) pinch.hold = 0;   // the step that crosses 100% stops there
      if (pinch.hold !== null) {
        lz = Math.abs(pinch.hold) < ZOOM_HOLD ? 0 : pinch.hold - Math.sign(pinch.hold) * ZOOM_HOLD;
        if (lz !== 0) pinch.hold = null;
      }
      zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.exp(lz)));
      setFont(fontSize());
      const p = pinch;
      clearTimeout(p.timer);
      p.timer = setTimeout(() => {
        if (pinch === p) pinch = null;
        if (state === 'disposed') return;
        if (held) heldFits.add(fitNow);
        else fitNow();
      }, PINCH_GAP_MS);
    });

    function pushSize() {
      if (state !== 'open' || (sent.cols === term.cols && sent.rows === term.rows)) return;
      sent = { cols: term.cols, rows: term.rows };
      window.flow.term.resize(id, term.cols, term.rows);
    }

    function scheduleFit() {
      if (state === 'disposed') return;
      if (!term) { activate(); return; }
      clearTimeout(fitTimer);
      if (held) heldFits.add(fitNow);
      else fitTimer = setTimeout(fitNow, FIT_DELAY_MS);
    }

    function watchDpr() {
      const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      const changed = () => {
        unwatchDpr();
        if (!term) return;
        term.options.lineHeight = lineHeight(term.options.fontSize);
        fitted = '';
        scheduleFit();
        watchDpr();
      };
      mq.addEventListener('change', changed);
      unwatchDpr = () => mq.removeEventListener('change', changed);
    }

    /* ---------- team: a grab handle on each pane's title row ---------- */
    /* With panesFrom: 'app' the app's single poller (teams.js, only what is on screen) hands the list to setPanes. */
    function startPanes() {
      if (!(o.team || o.attach || natural) || o.panesFrom === 'app' || paneTimer || !visible || state !== 'open') return;
      pollPanes();
      paneTimer = setInterval(pollPanes, PANE_POLL_MS);
    }

    function stopPanes() {
      clearInterval(paneTimer);
      paneTimer = 0;
    }

    function pollPanes() {
      if (paneBusy) return;
      paneBusy = true;
      window.flow.term.panes(id, o.host ? { host: o.host, attach: o.attach } : undefined).then((list) => {
        paneBusy = false;
        paneErr = '';
        if (state === 'open') takePanes(list);
      }, (err) => {
        paneBusy = false;
        const msg = String((err && err.message) || err);
        if (msg !== paneErr) console.error(`FlowTerm: flow.term.panes failed for ${id}`, err);
        paneErr = msg;
      });
    }

    function takePanes(list) {
      panes = Array.isArray(list) ? list : [];
      /* a selection in a pane that moved, changed size or went no longer covers what it did */
      if (inPane) {
        const now = panes.find((p) => p.paneId === inPane.paneId);
        if (!now || ['left', 'top', 'width', 'height'].some((k) => now[k] !== inPane[k])) {
          inPane = null;
          if (term) {
            term.clearSelection();
            clip();
          }
        }
      }
      if (o.attach && panes.length) {
        const first = panes[0];
        const oldStatusRows = statusRows;
        if (Number.isFinite(first.statusRows)) statusRows = first.statusRows;
        const cols = first.windowWidth;
        const rows = first.windowHeight + statusRows;
        const alone = first.sessionAttached === 1;
        if (alone) {
          const changed = attachAlone !== true || statusRows !== oldStatusRows || cols !== term.cols || rows !== term.rows;
          attachAlone = true;
          natural = null;
          if (changed) {
            if (cols !== term.cols || rows !== term.rows) sent = { cols: 0, rows: 0 };
            fitted = '';
            fitNow();
            return;
          }
        } else {
          const changed = attachAlone !== false || !natural || cols !== natural.cols || rows !== natural.rows;
          attachAlone = false;
          if (changed) {
            natural = { cols, rows };
            fitted = '';
            fitNow();
            return;
          }
        }
      }
      layoutMates();
    }

    function mateEl(entry) {
      const m = document.createElement('div');
      m.className = 'fterm-mate';
      m.title = 'drag this teammate out to make it its own window';
      m.innerHTML = '<i></i>';
      m.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        if (o.onMateDragStart) o.onMateDragStart(entry.pane, e);
      });
      return m;
    }

    function layoutMates() {
      if (!o.team) return;
      const keep = new Set();
      if (term && state === 'open' && panes.length > 1) {
        /* the same cell size addon-fit reads */
        const cell = term._core._renderService.dimensions.css.cell;
        const x0 = box.offsetLeft, y0 = box.offsetTop;
        for (const p of panes) {
          keep.add(p.paneId);
          let entry = mates.get(p.paneId);
          if (!entry) {
            entry = { pane: p, el: null };
            entry.el = mateEl(entry);
            mates.set(p.paneId, entry);
            layer.appendChild(entry.el);
          }
          entry.pane = p;
          /* pane-border-status top draws the pane title on the row just above the pane */
          const titled = p.top > 0;
          const cols = titled ? Math.max(2, Math.min(p.width, String(p.title || '').length + 5)) : 2;
          const left = titled ? p.left : p.left + Math.max(0, p.width - 2);
          const s = entry.el.style;
          s.left = `${x0 + left * cell.width}px`;
          s.top = `${y0 + (titled ? p.top - 1 : p.top) * cell.height}px`;
          s.width = `${cols * cell.width}px`;
          s.height = `${cell.height}px`;
          s.setProperty('--cw', `${cell.width}px`);
          entry.el.classList.toggle('active', !!p.active);
        }
      }
      for (const [paneId, entry] of mates) {
        if (keep.has(paneId)) continue;
        entry.el.remove();
        mates.delete(paneId);
      }
    }

    /* ---------- find bar ---------- */
    /* ⌘F finds in the whole history, which tmux keeps (scrollback 0 here): flow.term.find runs tmux's copy mode on the
       active pane, which shows each match where it is. Typing finds the nearest match up from where the view was, ↩ the
       next one up, ⇧↩ the next one down. Closing the bar keeps the view there; a key, or scrolling down to the end, goes
       back to the end, as after the wheel. tmux has no count, so the bar says only "no matches". Finds run one at a
       time, in order, and a newer text replaces one not sent yet. An attach window, whose tmux is not Flow's, finds on
       its screen with xterm's search. */
    let finds = [], finding = false, foundInTmux = false;
    const viaTmux = () => !o.attach && state === 'open' && !!window.flow.term.find;

    function openFind() {
      if (!term) return;
      findBar.hidden = false;
      findInput.focus();
      findInput.select();
    }

    function closeFind() {
      findBar.hidden = true;
      findCount.textContent = '';
      if (!term) return;
      if (foundInTmux) tmuxFind({ done: true });
      foundInTmux = false;
      finder.clearDecorations();
      term.focus();
    }

    /* dir: FIND_UP or FIND_DOWN; incremental: the text changed, so the nearest match up from where this find started */
    function search(dir, incremental) {
      if (!term) return;
      /* find selects or shows its match wherever it is, so a pane's clip from an earlier drag must not hide or cut it */
      inPane = null;
      clip();
      const text = findInput.value;
      if (viaTmux()) {
        /* the rows under an xterm selection are about to show other lines */
        term.clearSelection();
        foundInTmux = true;
        /* tmux matches any case for lowercase text, as this bar always has */
        tmuxFind({ text: text.toLowerCase(), step: incremental ? 0 : dir === FIND_UP ? 1 : -1 });
        return;
      }
      if (!text) {
        finder.clearDecorations();
        term.clearSelection();
        findCount.textContent = '';
        findCount.classList.remove('none');
        return;
      }
      const options = { caseSensitive: false, incremental, decorations: FIND_DECORATIONS };
      if (dir === FIND_UP) finder.findPrevious(text, options);
      else finder.findNext(text, options);
    }

    function tmuxFind(op) {
      const last = finds[finds.length - 1];
      if (op.step === 0 && last && last.step === 0) finds[finds.length - 1] = op;
      else finds.push(op);
      if (!finding) nextFind();
    }

    function nextFind() {
      const op = finds.shift();
      finding = !!op;
      if (!op) return;
      window.flow.term.find(id, op, o.host ? { host: o.host } : undefined).then((r) => r, (err) => ({ ok: false, error: String((err && err.message) || err) })).then((r) => {
        if (!r.ok) console.error(`FlowTerm: find in ${id} failed: ${r.error}`);
        if (state !== 'disposed' && !op.done && !findBar.hidden) {
          const none = r.ok && !!op.text && !r.found;
          findCount.textContent = !r.ok ? 'could not search' : none ? 'no matches' : '';
          findCount.classList.toggle('none', !r.ok || none);
        }
        nextFind();
      });
    }

    findInput.addEventListener('input', () => search(FIND_UP, true));
    findInput.addEventListener('focus', focused);
    findInput.addEventListener('keydown', (e) => {
      const k = e.key.toLowerCase();
      if (e.key === 'Enter') { e.preventDefault(); search(e.shiftKey ? FIND_DOWN : FIND_UP, false); }
      else if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
      else if (e.metaKey && k === 'f') { e.preventDefault(); findInput.select(); }
      else if (e.metaKey && k === 'g') { e.preventDefault(); search(e.shiftKey ? FIND_DOWN : FIND_UP, false); }
    });
    findBar.addEventListener('click', (e) => {
      const b = e.target.closest('[data-find]');
      if (!b) return;
      if (b.dataset.find === 'close') { closeFind(); return; }
      search(b.dataset.find === 'up' ? FIND_UP : FIND_DOWN, false);
      findInput.focus();
    });

    /* ---------- events on the whole view ---------- */
    /* Typing in a terminal never triggers the app's single-key shortcuts; ⌘ combos still reach the app and menu. */
    el.addEventListener('keydown', (e) => { if (!e.metaKey) e.stopPropagation(); });

    /* In tmux mouse mode xterm cancels every wheel event, so sideways swipes are handed to the app from above. */
    el.addEventListener('wheel', (e) => {
      if (Math.abs(e.deltaX) <= Math.abs(e.deltaY) || !el.parentElement) return;
      e.stopPropagation();
      if (!el.parentElement.dispatchEvent(new WheelEvent('wheel', e))) e.preventDefault();
    }, { capture: true, passive: false });

    /* ⌘V of files copied in Finder (the paste carries them as Files) types their paths the way a drop does. ⌘V with no
       text on the clipboard: main saves a clipboard image as a PNG and its path is pasted the same way as a dropped
       file, so Claude Code attaches it as [Image #N]; on a VM terminal it is put there first. Text pastes stay with
       xterm. Capture on the root runs before xterm's own paste handler. */
    /* The Edit menu's Copy and execCommand('copy') use the same clean text. */
    el.addEventListener('copy', (e) => {
      if (!term || !term.hasSelection()) return;
      const text = selected();
      e.preventDefault();
      e.stopImmediatePropagation();
      e.clipboardData.setData('text/plain', text);
    }, true);
    /* A right-click on the terminal's screen is the terminal's own menu, as in Terminal.app: Copy, Paste, Select All, the
       same as ⌘C, ⌘V and ⌘A, and no Cut (owner's right-click Cut/Copy/Paste, batch 10). The window's menu (fork, move)
       is on its title bar. A program that takes the mouse still gets the right-click itself. */
    el.addEventListener('contextmenu', (e) => {
      /* hibernated, the right-click is the window's menu (wake, keep awake): there is nothing to copy or paste into */
      if (state === 'asleep' || state === 'waking') return;
      if (!term || !term.element.contains(e.target) || !(window.flow.menu && window.flow.menu.popup)) return;
      e.preventDefault();
      e.stopPropagation();
      const items = [
        { id: 'copy', label: 'Copy', enabled: term.hasSelection() },
        { id: 'paste', label: 'Paste', enabled: true },
        { type: 'separator' },
        { id: 'all', label: 'Select All', enabled: true },
      ];
      window.flow.menu.popup(items, { x: e.clientX, y: e.clientY }).then((chosen) => {
        if (!term) return;
        if (chosen === 'copy') copy();
        else if (chosen === 'all') selectShown();
        else if (chosen === 'paste') {
          /* main pastes into xterm's input as the Edit menu's Paste does, so it is the page's own paste, as ⌘V: files and
             images as well as text, and out of the scrollback first */
          term.focus();
          window.flow.nativeEdit('paste');
        }
      }, (err) => console.error(`FlowTerm: the terminal menu of ${id} could not open`, err));
    });
    el.addEventListener('paste', (e) => {
      if (!term || e.target !== term.textarea) return;
      const viaCtrlV = !!ctrlV;
      clearTimeout(ctrlV);
      ctrlV = 0;
      const dt = e.clipboardData;
      if (!dt) { if (viaCtrlV) send('\x16'); return; }
      const rows = Array.from(dt.files, (f) => ({ host: null, path: window.flow.pathForFile(f) })).filter((r) => r.path);
      if (rows.length) {
        e.preventDefault();
        e.stopPropagation();
        bring(rows).then((paths) => { if (paths) typePaths(paths); });
        return;
      }
      if (viaCtrlV) {
        e.preventDefault();
        e.stopPropagation();
        pasteImage().then((done) => { if (!done) send('\x16'); });
        return;
      }
      /* xterm takes the text but lets Chromium put it in its hidden input too, where Select All would find it */
      if (dt.getData('text/plain')) {
        setTimeout(() => { if (term) term.textarea.value = ''; }, 0);
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      pasteImage();
    }, true);
    /* A clipboard image: main saves it as a PNG on this Mac, and on a VM terminal it is put into ~/.flow/pasted-images
       there first; its path is typed as a dropped file's is, so Claude Code attaches it. Resolves false when the
       clipboard holds no image. */
    let ctrlV = 0;   // the timer that sends Control-V itself if the paste a VM terminal's Control-V asked for never comes
    function pasteImage() {
      return window.flow.saveClipboardImage().then((file) => {
        if (!file) return false;
        if (!o.host) { typePaths([file]); return true; }
        return bring([{ host: null, path: file }], PASTED_ON_VM).then((paths) => { if (paths) typePaths(paths); return true; });
      }, (err) => {
        console.error(`FlowTerm: could not save the clipboard image for ${id}`, err);
        cannot(`the image on the clipboard could not be saved: ${(err && err.message) || err}`);
        return true;
      });
    }

    /* Files come from Finder ('Files') or from Flow's files group: FLOW_FILES is JSON [{ host, path }], host null on
       this Mac, path absolute on that machine. */
    const dragTypes = (e) => (e.dataTransfer ? Array.from(e.dataTransfer.types) : []);
    const hasFiles = (e) => dragTypes(e).some((t) => t === 'Files' || t === FLOW_FILES);
    function flowRows(raw) {
      let rows;
      try {
        rows = JSON.parse(raw);
      } catch (err) {
        console.error(`FlowTerm: ${id} got a ${FLOW_FILES} drop that is not JSON`, err);
        return [];
      }
      return Array.isArray(rows) ? rows.filter((r) => r && typeof r.path === 'string' && r.path) : [];
    }
    /* Why a drop typed nothing, for the app to say (the one kind of notice the owner keeps). */
    function cannot(text) {
      if (o.onCannot) o.onCannot(text);
      else console.error(`FlowTerm: ${id}: ${text}`);
    }
    function typePaths(paths) {
      if (term && (state === 'open' || state === 'opening')) term.paste(`${paths.map(shellQuote).join(' ')} `);
    }
    /* Files on the other machine are carried first (vmfiles through flow.files): a Mac file to a VM terminal is put
       into the workspace's VM folder (vmFolder, or dir), a VM file to a Mac terminal is copied into the Mac's downloads
       and the app hears of it (onDownload). Resolves the paths to type in order, or null after saying why. */
    function bring(rows, dir) {
      const here = o.host || null;
      return Promise.all(rows.map(async (r) => {
        const from = r.host || null;
        const name = r.path.split('/').pop();
        if (from === here) return { path: r.path };
        if (from && here) return { error: `${name} is on ${from}, and this terminal runs on ${here}` };
        try {
          const res = here
            ? await window.flow.files.put(r.path, here, dir || o.vmFolder || '~', { make: !!dir })
            : await window.flow.files.copy(from, r.path);
          if (!res || !res.ok) return { error: `${name}: ${(res && res.error) || 'no answer'}` };
          if (!here && o.onDownload) o.onDownload(res.file);
          return { path: here ? res.path : res.file };
        } catch (err) {
          console.error(`FlowTerm: could not carry ${r.path} for ${id}`, err);
          return { error: `${name}: ${(err && err.message) || err}` };
        }
      })).then((landed) => {
        const failed = landed.find((x) => x.error);
        if (failed) { cannot(failed.error); return null; }
        return landed.map((x) => x.path);
      });
    }
    el.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'copy';
      el.classList.add('fterm-drop');
    });
    el.addEventListener('dragleave', (e) => { if (!el.contains(e.relatedTarget)) el.classList.remove('fterm-drop'); });
    el.addEventListener('drop', (e) => {
      el.classList.remove('fterm-drop');
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (!term) return;
      const rows = dragTypes(e).includes(FLOW_FILES)
        ? flowRows(e.dataTransfer.getData(FLOW_FILES))
        : Array.from(e.dataTransfer.files, (f) => ({ host: null, path: window.flow.pathForFile(f) })).filter((r) => r.path);
      if (!rows.length) return;
      term.focus();
      bring(rows).then((paths) => { if (paths) typePaths(paths); });
    });

    /* A double-click in a hibernated terminal wakes it, and nothing else does there: one click (to focus it, or by the way)
       and keys never wake it (owner, Nov 28). The second press is the one macOS counts as a second click (mousedown detail
       2, at the owner's own double-click speed), and the wake comes at that press's release if the pointer has not moved
       (a drag selects instead). Its own press and release, not click or dblclick: xterm draws every row again on the frame
       after a press, and Chromium sends neither when the node pressed on is gone by the release. The word the double-click
       selected in the saved screen is let go. */
    box.addEventListener('mousedown', (e) => {
      if (state !== 'asleep' || e.button !== 0 || e.detail < 2 || !term || !term.element.contains(e.target)) return;
      const x = e.clientX, y = e.clientY;
      window.addEventListener('mouseup', (u) => {
        if (u.button !== 0 || state !== 'asleep' || !term || Math.hypot(u.clientX - x, u.clientY - y) > 4) return;
        term.clearSelection();
        wake();
      }, { capture: true, once: true });
    });

    const ro = new ResizeObserver(scheduleFit);
    ro.observe(box);

    const internal = {
      data(data) {
        if (!term) return;
        napUp = false;
        term.write(data);
        if (!paneTimer && o.panesFrom !== 'app' && /\x1b\[\?(?:9|100[0-6]|1015|1016)[hl]/.test(data)) askSplit(true);
        if (drawn || (state !== 'open' && state !== 'opening')) return;
        drawn = true;
        early.splice(0).forEach(send);
      },
      exit(code) {
        if (state !== 'open' && state !== 'opening') return;
        state = 'ended';
        stopPanes();
        panes = [];
        layoutMates();
        notice(ENDED);
        if (o.onExit) o.onExit(code);
      },
      /* its session ended for a hibernation: main dropped its client without a word and sent the screen it saves */
      slept(saved) {
        if (state === 'disposed' || state === 'asleep' || state === 'waking') return;
        /* an open on its way is answered for a session that is gone */
        openSeq += 1;
        clearTimeout(waitTimer);
        stopPanes();
        panes = [];
        layoutMates();
        drawn = false;
        early = [];
        state = 'asleep';
        napSeq += 1;
        nap = saved && typeof saved.screen === 'string' ? saved : undefined;
        napped(SLEEPING);
      },
      /* woken from another window, or by the app with no window of its own asking: the window that asked attaches on its
         own answer */
      woke() {
        if (state === 'asleep' && !waking) awaken();
      },
    };
    live.set(id, internal);

    /* returns whether this window still had (or was getting) a tmux client */
    function teardown() {
      if (state === 'disposed') return false;
      const attached = state === 'open' || state === 'opening';
      state = 'disposed';
      deferred = null;
      if (live.get(id) === internal) live.delete(id);
      clearTimeout(fitTimer);
      clearTimeout(parkTimer);
      clearTimeout(waitTimer);
      clearTimeout(copyTimer);
      clearTimeout(selectionTimer);
      heldFits.delete(fitNow);
      stopPanes();
      ro.disconnect();
      if (unwatchDpr) unwatchDpr();
      document.removeEventListener('mousemove', deferredMove, true);
      document.removeEventListener('mouseup', release, true);
      clearTimeout(linkWait);
      finds = [];
      if (term) term.dispose();
      term = null;
      finder = null;
      mates.clear();
      el.remove();
      return attached;
    }

    return {
      el,
      focus() { if (term) term.focus(); else wantFocus = true; },
      fit() {
        if (!term) { activate(); return; }
        clearTimeout(fitTimer);
        if (held) heldFits.add(fitNow);
        else fitNow();
      },
      setVisible(v) {
        if (state === 'disposed') return;
        visible = !!v;
        if (!visible) { stopPanes(); schedulePark(); return; }
        clearTimeout(parkTimer);
        if (!term) { activate(); return; }
        if (state === 'parked') { unpark(); return; }
        scheduleFit();
        startPanes();
      },
      setPanes(list) { if (state === 'open') takePanes(list); },
      wake() { return wake(); },
      /* the font's size as a share of the usual (the agent panel's own zoom); cols and rows follow with one fit */
      setZoom(z) {
        if (!(z > 0)) return;
        zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
        if (term && !o.attach && !natural) scheduleFit();
      },
      rest() { park(); },
      find() { openFind(); },
      /* text typed elsewhere for this terminal (the left sidebar hands it the first key typed after its row was clicked) */
      type(text) { send(String(text)); },
      selectAll() { selectShown(); },
      detach() { if (teardown()) window.flow.term.detach(id); },
      kill() {
        if (teardown()) killed.add(id);
        return window.flow.term.kill(id, o.host ? { host: o.host, attach: o.attach } : undefined);
      },
      dispose() { if (teardown()) window.flow.term.detach(id); },
      getText(maxLines) {
        if (!term) return '';
        const buf = term.buffer.active;
        const lines = [];
        for (let y = buf.viewportY; y < buf.viewportY + term.rows; y++) {
          const line = buf.getLine(y);
          /* to cols: after the terminal narrows, the alternate buffer (tmux's) keeps the cells past the right edge */
          lines.push(line ? line.translateToString(true, 0, term.cols) : '');
        }
        while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
        const n = maxLines > 0 ? Math.min(maxLines, lines.length) : lines.length;
        return lines.slice(lines.length - n).join('\n');
      },
      get state() { return state; },
      get cols() { return term ? term.cols : 0; },
      get rows() { return term ? term.rows : 0; },
      get fontSize() { return term ? term.options.fontSize : 0; },
    };
  }

  window.FlowTerm = { mount, hold, nameFrom };
})();

