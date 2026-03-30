const { app, BrowserWindow } = require('electron');
const path = require('path');
require('./server.js'); // Start the server

function createWindow() {
    const win = new BrowserWindow({
        width: 1200,
        height: 800,
        title: "AFK Bot Client",
        icon: path.join(__dirname, 'public', 'favicon.ico'), // Add if exists
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: false,
            webSecurity: false,
            allowRunningInsecureContent: true
        }
    });

    // Pop-up ve sayfa dışı yönlendirmeleri devredışı bırakarak Oltalama/Zararlı site açılışlarını (RCE) önle
    win.webContents.setWindowOpenHandler(() => {
        return { action: 'deny' };
    });

    win.webContents.on('will-navigate', (event, url) => {
        if (!url.startsWith('file://') && !url.startsWith('http://localhost') && !url.startsWith('http://127.0.0.1')) {
            event.preventDefault();
        }
    });

    // Menü çubuğunu gizle
    win.setMenuBarVisibility(false);

    // Load the file directly from disk (Native local approach)
    win.loadFile(path.join(__dirname, 'public', 'index.html'));
}

app.whenReady().then(() => {
    createWindow();

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            createWindow();
        }
    });
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});
