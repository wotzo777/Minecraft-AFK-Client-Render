# 🚀 Advanced Minecraft AFK Bot Client

A professional, multi-account Minecraft AFK bot client built with **Electron**, **Mineflayer**, and **Prismarine-Viewer**. Designed for stability, security, and a premium user experience.


## ✨ Features

- **Multi-Account Management**: Add and control multiple bots simultaneously.
- **Session Caching**: Persistent session storage prevents redundant Microsoft logins.
- **Live 3D Preview**: Real-world rendering for each bot using `prismarine-viewer`.
- **Global Multi-Language**: Built-in support for **English**, **Turkish**, **Spanish**, and **Russian**.
- **Interactive Controls**: 
  - WASD + Space movement
  - Mouse-controlled looking (Pointer Lock)
  - Hotbar & Inventory management
  - Sneak (Shift) toggle
- **Advanced Networking**: Built-in HTTP/Socket.io server locked to localhost for maximum security.
- **Safety Nets**: Automatic BungeeCord detection and reconnection logic.

## 🛠️ Installation

### Prerequisites
- [Node.js](https://nodejs.org/) (LTS recommended)
- [Git](https://git-scm.com/)

### Setup
1. Clone the repository:
   ```bash
   git clone https://github.com/your-repo/afk-client.git
   cd afk-client
   ```
2. Install dependencies:
   ```bash
   npm install
   ```
3. Run the application:
   ```bash
   npm start
   ```

## 📜 Dependencies

This project uses the following major libraries:
- `mineflayer`: Core Minecraft bot engine.
- `electron`: Cross-platform desktop framework.
- `prismarine-viewer`: 3D world rendering.
- `express` & `socket.io`: Frontend-Backend communication.
- `msal-node`: Microsoft Authentication.

## 🔒 Security

- **Localhost Bound**: All internal servers are restricted to `127.0.0.1`.
- **State Validation**: OAuth2 flows use unique `state` parameters to prevent CSRF.
- **XSS Protection**: Log and inventory data are sanitized before rendering.
- **Input Sanitization**: Usernames and IPs are filtered with regex.

## 🌍 Languages
You can switch languages instantly from the sidebar.
- 🇺🇸 English
- 🇹🇷 Türkçe
- 🇪🇸 Español
- 🇷🇺 Русский

## 📄 License
MIT License - Developed for the community.
