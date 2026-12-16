const { contextBridge, ipcRenderer } = require("electron");

let placed = false;
contextBridge.exposeInMainWorld("point", {
  ready(init) {
    ipcRenderer.once("point:init", (_event, target) => init(target));
    ipcRenderer.once("point:place", (_event, { above, right }) => {
      const root = document.documentElement;
      root.toggleAttribute("data-above", above);
      root.toggleAttribute("data-right", right);
      placed = true;
      const { x, y, width, height } = document.querySelector("main").getBoundingClientRect();
      ipcRenderer.send("point:size", { x, y, width, height });
    });
    ipcRenderer.send("point:ready");
  },
  watch(listen) {
    const receive = (_event, update) => listen(update);
    ipcRenderer.on("point:update", receive);
    return () => ipcRenderer.removeListener("point:update", receive);
  },
  size: rect => { if (placed) ipcRenderer.send("point:size", rect); },
  submit: text => ipcRenderer.send("point:submit", text),
  close: () => ipcRenderer.send("point:close"),
  open: () => ipcRenderer.send("point:open"),
});
