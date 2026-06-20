'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('islandAPI', {

  // Receive state updates from main app (via main process)
  onStateUpdate: (cb) => ipcRenderer.on('state-update', (_e, state) => cb(state)),

  // Send actions to main process (open app, quit, pause/resume)
  sendAction: (action) => ipcRenderer.send('island:action', action),

  // Toggle mouse passthrough for transparent areas
  setMouseEvents: (ignore) => ipcRenderer.send('island:mouse-events', ignore),
});
