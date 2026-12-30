/* ==========================================================================
   MioAgent — Safe DOM Element Builder (Zero innerHTML)
   Extracted so editorial-app.js can lazy-load editorial-pages.js on demand.
   ========================================================================== */

export function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  if (props) {
    for (const [key, val] of Object.entries(props)) {
      if (val === undefined || val === null || val === false) continue;
      if (key === 'class' || key === 'className') node.className = String(val);
      else if (key === 'text') node.textContent = String(val);
      else if (key === 'value') node.value = String(val);
      else if (key === 'checked') node.checked = Boolean(val);
      else if (key === 'disabled') node.disabled = Boolean(val);
      else if (key === 'style' && typeof val === 'object') Object.assign(node.style, val);
      else if (key.startsWith('on') && typeof val === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), val);
      } else {
        node.setAttribute(key, String(val));
      }
    }
  }
  const append = (item) => {
    if (item === undefined || item === null || item === false) return;
    if (Array.isArray(item)) item.forEach(append);
    else if (item instanceof Node) node.appendChild(item);
    else node.appendChild(document.createTextNode(String(item)));
  };
  children.forEach(append);
  return node;
}
