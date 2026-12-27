const { app, BrowserWindow } = require("electron");

app.disableHardwareAcceleration();
for (const flag of ["disable-gpu", "disable-gpu-compositing", "disable-gpu-sandbox", "in-process-gpu"]) {
  app.commandLine.appendSwitch(flag);
}

const timeout = setTimeout(() => {
  console.log(JSON.stringify({ webgl2: false, error: "timeout" }));
  app.exit(1);
}, 15000);

app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false });
  try {
    await window.loadURL("data:text/html,<canvas id='probe'></canvas>");
    const result = await window.webContents.executeJavaScript(`(() => {
      const strict = document.getElementById("probe");
      const gl = strict.getContext("webgl2", { failIfMajorPerformanceCaveat: true });
      const relaxedCanvas = document.createElement("canvas");
      const relaxed = relaxedCanvas.getContext("webgl2");
      return {
        strict: Boolean(gl),
        relaxed: Boolean(relaxed),
        renderer: relaxed?.getParameter(relaxed.RENDERER) || null
      };
    })()`);
    clearTimeout(timeout);
    console.log(JSON.stringify(result));
    app.exit(result.relaxed ? 0 : 2);
  } catch (error) {
    clearTimeout(timeout);
    console.log(JSON.stringify({ webgl2: false, error: error.message }));
    app.exit(1);
  }
});
