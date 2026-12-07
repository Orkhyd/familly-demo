export const BANNER_TEXT = "Demo · runs entirely in your browser · data stays on this device";

export interface BannerOptions {
  onReset: () => void;
  doc?: Document;
}

const ROOT_STYLE = [
  "display:flex",
  "align-items:center",
  "justify-content:center",
  "gap:12px",
  "box-sizing:border-box",
  "min-height:32px",
  "padding:4px 12px",
  "background:#111827",
  "color:#f9fafb",
  "font:12px/1.4 system-ui,sans-serif",
  "text-align:center",
].join(";");

const BUTTON_STYLE = [
  "background:transparent",
  "color:inherit",
  "border:1px solid currentColor",
  "border-radius:4px",
  "padding:2px 10px",
  "font:inherit",
  "cursor:pointer",
].join(";");

export function mountDemoBanner({ onReset, doc = document }: BannerOptions): HTMLElement {
  const root = doc.createElement("div");
  root.setAttribute("data-demo-banner", "");
  root.setAttribute("role", "region");
  root.setAttribute("aria-label", "Demo notice");
  root.setAttribute("style", ROOT_STYLE);

  const text = doc.createElement("span");
  text.textContent = BANNER_TEXT;

  const button = doc.createElement("button");
  button.setAttribute("type", "button");
  button.setAttribute("data-demo-reset", "");
  button.setAttribute("style", BUTTON_STYLE);
  button.textContent = "Reset";
  button.addEventListener("click", () => onReset());

  root.append(text, button);
  doc.body.prepend(root);
  return root;
}
