// Construction du DOM sans jamais interpréter de HTML.
// Règle du projet : aucune donnée n'est insérée via innerHTML / outerHTML / insertAdjacentHTML / document.write.
// Tout texte passe par des nœuds texte ; les attributs sont filtrés par liste blanche.

const SVG_NS = "http://www.w3.org/2000/svg";
const SVG_TAGS = new Set(["svg", "path", "rect", "circle", "line", "polyline", "g", "text"]);

const ATTRS = new Set([
  "id", "class", "type", "name", "value", "placeholder", "autocomplete", "inputmode", "enterkeyhint", "for",
  "role", "tabindex", "title", "min", "max", "step", "minlength", "maxlength", "spellcheck", "autocapitalize",
  "aria-label", "aria-live", "aria-expanded", "aria-controls", "aria-hidden", "aria-current", "aria-describedby",
  "aria-invalid", "aria-busy", "aria-selected", "data-tab", "data-k", "rows", "accept",
  // SVG
  "viewBox", "d", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "width", "height", "points",
  "fill", "stroke", "stroke-width", "stroke-linecap", "preserveAspectRatio", "text-anchor", "focusable",
]);
const BOOL = new Set(["disabled", "checked", "required", "open", "hidden", "autofocus", "selected", "readonly", "multiple"]);

function safeHref(v) {
  const s = String(v);
  return /^(\/(?!\/)|#)/.test(s) ? s : null; // liens internes uniquement
}

/**
 * el("div", { class: "x", on: { click: fn }, text: "…" }, enfant, "texte", …)
 * Les chaînes deviennent des nœuds texte. `style` est un objet de variables CSS (--x) appliqué via CSSOM.
 */
export function el(tag, props = {}, ...children) {
  const svg = SVG_TAGS.has(tag);
  const node = svg ? document.createElementNS(SVG_NS, tag) : document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === "on") {
      for (const [ev, fn] of Object.entries(v)) node.addEventListener(ev, fn);
    } else if (k === "text") {
      node.textContent = String(v);
    } else if (k === "vars") {
      for (const [name, val] of Object.entries(v)) {
        if (/^--[a-z0-9-]+$/.test(name) && val != null) node.style.setProperty(name, String(val));
      }
    } else if (k === "href") {
      const h = safeHref(v);
      if (h) node.setAttribute("href", h);
    } else if (BOOL.has(k)) {
      if (v) node.setAttribute(k, "");
      if (k === "checked" || k === "selected") node[k] = !!v;
    } else if (ATTRS.has(k)) {
      node.setAttribute(k, String(v));
    } else {
      throw new Error("Attribut non autorisé : " + k);
    }
  }
  append(node, children);
  return node;
}

export function append(node, children) {
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    node.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

export function mount(node, ...children) {
  clear(node);
  return append(node, children);
}

/** Couleur CSS sûre (hex uniquement) ou valeur par défaut. */
export const safeColor = (c, def) => (typeof c === "string" && /^#[0-9a-fA-F]{3,8}$/.test(c) ? c : def);
