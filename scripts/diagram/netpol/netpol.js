// Hover or focus a box to highlight its connections and dim the rest.
// Nodes carry data-node="key". Connections carry data-from and data-to
// (space-separated keys). A connection with data-shared (a bus trunk)
// lights up, but does not make its other ends neighbours.
(() => {
  const keys = v => (v || '').split(' ').filter(Boolean);
  for (const svg of document.querySelectorAll('svg')) {
    const nodes = [...svg.querySelectorAll('[data-node]')];
    const edges = [...svg.querySelectorAll('[data-from]')].map(el => ({
      el, from: keys(el.dataset.from), to: keys(el.dataset.to), shared: el.hasAttribute('data-shared'),
    }));
    const show = key => {
      const near = new Set([key]);
      for (const e of edges) {
        const inFrom = e.from.includes(key);
        const on = inFrom || e.to.includes(key);
        e.el.classList.toggle('hl', on);
        e.el.classList.toggle('dim', !on);
        if (on && !e.shared) (inFrom ? e.to : e.from).forEach(k => near.add(k));
      }
      for (const n of nodes) {
        const k = n.dataset.node;
        n.classList.toggle('hl', near.has(k));
        n.classList.toggle('dim', !near.has(k));
        n.classList.toggle('src', k === key);
      }
    };
    const clear = () => {
      for (const el of [...nodes, ...edges.map(e => e.el)]) el.classList.remove('hl', 'dim', 'src');
    };
    for (const n of nodes) {
      n.addEventListener('pointerenter', () => show(n.dataset.node));
      n.addEventListener('pointerleave', clear);
      n.addEventListener('focus', () => show(n.dataset.node));
      n.addEventListener('blur', clear);
    }
  }
})();
