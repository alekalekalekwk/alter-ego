const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("duo", {
  menu: (labels) => ipcRenderer.invoke("menu", labels),
  folder: (from) => ipcRenderer.invoke("folder", from),
});
