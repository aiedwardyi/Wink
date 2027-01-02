import { createRoot } from "react-dom/client";
import { startFocusRing } from "@/lib/focus-ring";
import { startIdleMotion } from "@/lib/idle-motion";
import { Guest } from "./Guest";
import { followTheme } from "./seat";
import { locale } from "./words";
import "./guest.css";

document.documentElement.lang = locale;
followTheme();
startFocusRing();
startIdleMotion();
// A second link opened in the same tab only changes the part after #.
window.addEventListener("hashchange", () => location.reload());
createRoot(document.getElementById("root")!).render(<Guest />);
