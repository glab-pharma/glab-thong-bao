const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("glab", {
  open: (url) => ipcRenderer.send("popup-open", url),
  close: () => ipcRenderer.send("popup-close"),
  login: (email, password) => ipcRenderer.invoke("login", email, password),
});
