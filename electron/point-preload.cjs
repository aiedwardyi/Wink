const { contextBridge, ipcRenderer } = require("electron");

let placed = false;
contextBridge.exposeInMainWorld("point", {
  ready(init) {
    const root = document.documentElement;
    const room = shift => root.style.setProperty("--point-shift", shift + "px");
    ipcRenderer.once("point:init", (_event, target) => init(target));
    ipcRenderer.on("point:shift", (_event, shift) => room(shift));
    ipcRenderer.once("point:place", (_event, { above, right, x, shift, height: tall }) => {
      const box = document.querySelector("main");
      const aim = () => box.style.setProperty("--point-x", Math.min(Math.max(x - box.offsetLeft, 0), box.offsetWidth) + "px");
      root.toggleAttribute("data-above", above);
      root.toggleAttribute("data-right", right);
      room(shift);
      root.style.setProperty("--point-window", tall + "px");
      aim();
      root.toggleAttribute("data-placed", true);
      placed = true;
      const { offsetWidth: width, offsetHeight: height } = box;
      ipcRenderer.send("point:size", { width, height });
      ipcRenderer.once("point:leave", () => {
        const left = () => ipcRenderer.send("point:left");
        aim();
        box.inert = true;
        box.toggleAttribute("data-closing", true);
        const motion = box.getAnimations().find(({ animationName }) => animationName === "point-out");
        // Reduced motion leaves nothing to wait for.
        if (motion) motion.finished.then(left, left);
        else left();
      });
    });
    ipcRenderer.send("point:ready");
  },
  watch(listen) {
    const receive = (_event, update) => listen(update);
    ipcRenderer.on("point:update", receive);
    return () => ipcRenderer.removeListener("point:update", receive);
  },
  size: box => { if (placed) ipcRenderer.send("point:size", box); },
  grow: height => ipcRenderer.invoke("point:grow", height),
  submit: text => ipcRenderer.send("point:submit", text),
  close: () => ipcRenderer.send("point:close"),
  open: () => ipcRenderer.send("point:open"),
});
