// Runs in the isolated world. Only this code makes markup; the guest door masks all the words.
export async function drawPage(fonts) {
  await document.fonts.ready;
  if (!document.body || document.querySelector("vite-error-overlay, nextjs-portal [data-nextjs-dialog]") || /^Directory listing for /i.test(document.title)) return;
  const parts = [];
  const css = [];
  const families = new Map();
  const classes = new Map();
  const menus = new Set();
  const attr = (value) => value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const name = (value) => value.replace(/["']/g, "").trim().toLowerCase();
  const tag = (element) => {
    if (!classes.has(element)) classes.set(element, "p" + classes.size);
    return classes.get(element);
  };
  for (const sheet of document.styleSheets) {
    if (sheet.disabled) continue;
    let rules;
    try { rules = sheet.cssRules; } catch { continue; }
    for (const rule of rules) {
      if (rule instanceof CSSFontFaceRule) {
        const url = /url\(["']?([^"')]+)/.exec(rule.style.getPropertyValue("src"))?.[1];
        const data = url && fonts[new URL(url, sheet.href || document.baseURI).href];
        if (!data) continue;
        const family = name(rule.style.fontFamily);
        if (!families.has(family)) families.set(family, "f" + families.size);
        css.push("@font-face{font-family:" + families.get(family) + ";src:url(" + data + ");font-weight:" + (rule.style.fontWeight || "normal") + ";font-style:" + (rule.style.fontStyle || "normal") + "}");
      } else if (rule instanceof CSSStyleRule && rule.selectorText.includes(":hover")) {
        for (const selector of rule.selectorText.split(",")) {
          const [parent, child] = selector.trim().split(":hover");
          if (!parent || !child || !/^\s/.test(child)) continue;
          try {
            for (const menu of document.querySelectorAll(parent)) {
              for (const item of menu.querySelectorAll(":scope" + child)) {
                const show = ["display", "opacity", "visibility", "pointer-events", "transform"].flatMap((prop) => {
                  const value = rule.style.getPropertyValue(prop);
                  return value && !/[<>{};\\]|url\(|var\(/i.test(value) ? [prop + ":" + value + "!important"] : [];
                });
                if (!show.length) continue;
                menus.add(item);
                css.push("." + tag(menu) + ":hover ." + tag(item) + "{" + show.join(";") + "}");
              }
            }
          } catch {}
        }
      }
    }
  }

  const allowed = new Set("body article aside section main header nav footer div span p h1 h2 h3 h4 h5 h6 ul ol li dl dt dd figure figcaption address pre code strong i b em small mark sub sup s u time blockquote hr br table thead tbody tfoot tr td th details summary img".split(" "));
  const ignore = new Set("script style noscript link meta template head iframe object embed canvas video audio source option input textarea select datalist".split(" "));
  const properties = ("display position box-sizing flex flex-flow align-items align-self align-content justify-content justify-self justify-items order gap grid-column grid-row grid-template-columns grid-template-rows " +
    "border-top border-bottom border-left border-right border-radius border-collapse box-shadow color background-color background-position background-size background-repeat " +
    "font-size font-style font-weight line-height text-align text-transform text-decoration letter-spacing white-space overflow-wrap overflow-x overflow-y vertical-align object-fit object-position " +
    "opacity visibility z-index list-style-type transform").split(" ");
  const sizes = "width height min-width min-height max-width max-height margin-top margin-right margin-bottom margin-left padding-top padding-right padding-bottom padding-left top bottom left right".split(" ");
  const generic = /^(?:arial|helvetica|georgia|segoe ui|system-ui|monospace|serif|sans-serif|verdana|times new roman|apple sd gothic neo|malgun gothic)$/;
  const picture = (image) => {
    if (!image.naturalWidth || !image.naturalHeight) return;
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    try {
      canvas.getContext("2d").drawImage(image, 0, 0);
      return canvas.toDataURL();
    } catch {}
  };
  const styleOf = async (el, style) => {
    const result = [];
    for (const prop of properties) {
      const value = style.getPropertyValue(prop);
      if (value && !/[<>{};\\]|url\(|var\(/i.test(value)) result.push(prop + ":" + value);
    }
    const map = el.computedStyleMap();
    for (const prop of sizes) {
      const value = map.get(prop)?.toString();
      if (value && !/[<>{};\\]/.test(value)) result.push(prop + ":" + value);
    }
    const names = style.fontFamily.split(",").map(name).map((family) => families.get(family) || (generic.test(family) && family)).filter(Boolean);
    if (names.length) result.push("font-family:" + names.join(","));
    const background = style.backgroundImage;
    const src = /^url\("([^"]+)"\)$/.exec(background)?.[1];
    if (src && (src.startsWith("data:image/") || new URL(src).origin === location.origin)) {
      const image = new Image();
      image.src = src;
      await image.decode().catch(() => {});
      const data = picture(image);
      if (data) result.push("background-image:url(" + data + ")");
    } else if (/^(?:linear|radial|conic)-gradient\(/.test(background) && !/[<>{};\\]|url\(/i.test(background)) result.push("background-image:" + background);
    return attr(result.join(";"));
  };

  function vector(el) {
    const type = el.localName;
    if (!/^(?:svg|g|rect|circle|path|line|ellipse|polygon|polyline|text|tspan)$/.test(type)) return;
    const fields = [];
    for (const { name, value } of el.attributes) {
      if (/^(?:viewBox|width|height|d|points|x|y|x[12]|y[12]|cx|cy|r|rx|ry|opacity|transform|stroke-width|stroke-linecap|stroke-linejoin|fill-rule)$/.test(name) && /^[a-z0-9.,+%() -]+$/i.test(value)) fields.push(name + '="' + attr(value) + '"');
    }
    const style = getComputedStyle(el);
    for (const prop of ["fill", "stroke"]) if (/^(?:none|rgba?\([\d.,% ]+\))$/.test(style[prop])) fields.push(prop + '="' + style[prop] + '"');
    parts.push("<" + type + " " + fields.join(" ") + ">");
    for (const child of el.childNodes) {
      if (child instanceof SVGElement) vector(child);
      else if (child.nodeType === Node.TEXT_NODE && (type === "text" || type === "tspan")) parts.push({ text: child.data });
    }
    parts.push("</" + type + ">");
  }

  async function visit(el, inMenu = false) {
    if (el.nodeType === Node.TEXT_NODE) {
      parts.push({ text: el.data });
      return;
    }
    if (!(el instanceof Element) || el.hasAttribute("hidden") || ignore.has(el.localName)) return;
    const style = getComputedStyle(el);
    const menu = inMenu || menus.has(el);
    if (!menu && (style.display === "none" || style.visibility !== "visible" || style.opacity === "0")) return;
    if (el instanceof SVGElement) return vector(el);
    if (!(el instanceof HTMLElement)) return;
    const type = allowed.has(el.localName) ? el.localName : style.display.startsWith("inline") ? "span" : "div";
    const block = !style.display.startsWith("inline");
    if (block) parts.push(null);
    let fields = classes.has(el) ? ' class="' + tag(el) + '"' : "";
    if (type === "details" && el.open) fields += " open";
    if (type === "img") {
      const data = picture(el);
      if (!data) return;
      fields += ' src="' + data + '"';
    }
    parts.push("<" + type + fields + ' style="' + await styleOf(el, style) + '">');
    if (!["img", "br", "hr"].includes(type)) {
      for (const child of el.childNodes) await visit(child, menu);
      parts.push("</" + type + ">");
    }
    if (block) parts.push(null);
  }
  await visit(document.body);
  if (!parts.some((part) => typeof part === "string" ? /^<(?:img|svg) /.test(part) : part?.text.trim())) return;
  return ['<!doctype html><meta charset="utf-8"><style>' + css.join("") + "</style>", ...parts];
}
