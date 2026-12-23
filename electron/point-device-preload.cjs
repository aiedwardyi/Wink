const { contextBridge, ipcRenderer } = require("electron");

const allowed = () => process.isMainFrame && location.protocol === "https:" &&
  process.argv.includes("--point-device=" + location.href);

if (allowed()) {
  contextBridge.exposeInMainWorld("pointDevice", {
    pointTarget(target) {
      if (allowed()) ipcRenderer.send("point-device:target", target);
    },
    pointReply(session, update) {
      if (allowed()) ipcRenderer.send("point-device:reply", session, update);
    },
    onPointAsk(listen) {
      const receive = (_event, request) => { if (allowed()) listen(request); };
      ipcRenderer.on("point-device:ask", receive);
      return () => {
        ipcRenderer.off("point-device:ask", receive);
        ipcRenderer.send("point-device:target", null);
      };
    },
  });
}
