import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { PointCard } from "./components/PointCard";
import { stampSkin } from "./lib/skins";
import { applyLocale } from "./lib/i18n";
import "./styles.css";
import "./point.css";

window.point.ready(target => {
  applyLocale(target.locale);
  stampSkin(target.skin);
  document.documentElement.setAttribute("data-shape", target.geometry);
  document.body.style.fontFamily = target.font;
  document.title = target.title;
  const root = createRoot(document.getElementById("root")!);
  flushSync(() => root.render(<PointCard target={target} />));
});
