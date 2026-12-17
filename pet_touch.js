// Loaded before the mode controller so the original drag listeners receive
// only the owning finger's events. Leave menus, other modes and toys alone.
(() => {
  const canvas = document.getElementById('canvas');
  let drag = null;
  const reset = () => { drag = null; };
  const normal = () => window._modeName === 'normal';

  function heart(x, y) {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const mark = document.createElement('span');
    mark.textContent = '♥';
    mark.setAttribute('aria-hidden', 'true');
    mark.style.cssText = 'position:fixed;pointer-events:none;user-select:none;z-index:99;color:#fa4777;font: bold 25px system-ui;text-shadow:0 1px 3px white';
    mark.style.left = (x - 10) + 'px';
    mark.style.top = Math.max(36, y - 38) + 'px';
    document.body.append(mark);
    const animation = mark.animate([
      {transform:'scale(.6)', opacity:0},
      {transform:'translateY(-9px) scale(1.12)', opacity:1, offset:.3},
      {transform:'translateY(-36px)', opacity:0}
    ], {duration:580, easing:'ease-out'});
    animation.onfinish = animation.oncancel = () => mark.remove();
  }

  canvas.addEventListener('touchstart', e => {
    if (normal() && (drag || e.touches.length > 1)) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, {capture:true, passive:false});

  function begin(e) {
    // The base game prevents default on a successful hit only.
    if (!normal() || e.target !== canvas || !e.defaultPrevented) return;
    const p = e.changedTouches ? e.changedTouches[0] : e;
    drag = {id:p.identifier, x:p.clientX, y:p.clientY, time:performance.now(), moved:false};
  }
  window.addEventListener('touchstart', begin);
  window.addEventListener('mousedown', begin);

  function update(e) {
    if (!drag) return;
    if (!normal()) return reset();
    if (!!e.changedTouches !== (drag.id !== undefined)) return;
    const p = e.changedTouches
      ? Array.from(e.changedTouches).find(t => t.identifier === drag.id)
      : e;
    if (!p) {
      // The shared engine listens on window and releases on any touchend.
      // Other controls already handled the event at their target.
      e.stopImmediatePropagation();
      return;
    }
    if (Math.hypot(p.clientX - drag.x, p.clientY - drag.y) > 9) drag.moved = true;
    if (e.type.endsWith('move')) return;
    const tap = !drag.moved && performance.now() - drag.time < 350;
    reset();
    if (tap && e.type !== 'touchcancel') heart(p.clientX, p.clientY);
  }
  for (const type of ['touchmove','touchend','touchcancel','mousemove','mouseup'])
    window.addEventListener(type, update);
  window.addEventListener('blur', reset);
  document.getElementById('mode-menu').addEventListener('click', reset, true);
})();
