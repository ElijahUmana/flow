/* The window's frame. There is no title bar and no top bar: the board fills the window. The window's own controls sit
   at the top left of the left sidebar and show only while it does, as in Arc: on macOS the traffic lights (main.js
   places them and hides them with the sidebar), elsewhere, a frameless window, Flow's own close, minimize and maximize
   in the same place, with a button for the app menu, which has no bar of its own there. Whatever shows or hides the
   sidebar says so with the window event 'shell:left' { shown }. */
(() => {
  const mac = flow.platform === 'darwin';
  document.body.classList.add(mac ? 'mac' : 'frameless');

  let lit = null;
  window.addEventListener('shell:left', (e) => {
    const shown = !!(e.detail && e.detail.shown);
    if (shown === lit) return;
    lit = shown;
    flow.win.lights(shown);
  });

  if (mac) return;
  const top = document.querySelector('.sb-top');
  const ctl = document.getElementById('wctl');
  if (!top || !ctl) return;
  // a press on a control leaves the keys where they were (a terminal keeps them)
  top.addEventListener('mousedown', (e) => { if (e.target.closest('button[data-w]')) e.preventDefault(); });
  top.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-w]');
    if (!b) return;
    const r = b.getBoundingClientRect();
    flow.win.control(b.dataset.w, r.left, r.bottom + 4);
  });
  const show = (s) => ctl.classList.toggle('max', !!(s && s.maximized));
  flow.win.onState(show);
  flow.win.state().then(show, (err) => console.error('could not read whether the window is maximized', err));
})();
