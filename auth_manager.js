const http = require('http');
const { shell } = require('electron');
const axios = require('axios');
const path = require('path');
const fs = require('fs');

class AuthManager {
    constructor() {
        this.clientId = 'a332a5f6-c4dc-45b6-9fe3-d881490252b2'; // Official Minecraft Launcher Client ID
        this.redirectUri = 'http://localhost:46521';
        this.port = 46521;
        this.profilesFolder = path.join(process.cwd(), 'msa_profiles');
        
        if (!fs.existsSync(this.profilesFolder)) {
            fs.mkdirSync(this.profilesFolder, { recursive: true });
        }
    }

    async login() {
        return new Promise((resolve, reject) => {
            // "Expert" level security: unique state to prevent CSRF
            const loginState = Math.random().toString(36).substring(7);
            
            const server = http.createServer(async (req, res) => {
                const url = new URL(req.url, this.redirectUri);
                const code = url.searchParams.get('code');
                const state = url.searchParams.get('state');

                if (code) {
                    // Check state for security
                    if (state !== loginState) {
                        res.writeHead(403);
                        res.end('Security Error: State mismatch.');
                        return;
                    }

                    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                    res.end(`
                        <html>
                            <body style="font-family: sans-serif; display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100vh; background: #121212; color: white; margin: 0;">
                                <div style="background: #1e1e1e; padding: 40px; border-radius: 12px; box-shadow: 0 10px 30px rgba(0,0,0,0.5); text-align: center;">
                                    <div style="font-size: 50px; margin-bottom: 20px;">✅</div>
                                    <h1 style="color: #2ecc71; margin-top: 0;">Login Successful!</h1>
                                    <p style="color: #aaa;">You have successfully connected to the AFK Bot Client.</p>
                                    <div style="margin-top: 25px; height: 4px; background: #2ecc71; width: 100%; border-radius: 2px; animation: progress 3s linear forwards;"></div>
                                    <p style="font-size: 14px; margin-top: 15px; color: #666;">This tab will close in 3 seconds...</p>
                                </div>
                                <style>@keyframes progress { from { width: 0; } to { width: 100%; } }</style>
                                <script>setTimeout(() => window.close(), 3000);</script>
                            </body>
                        </html>
                    `);
                    
                    server.close();
                    
                    try {
                        const mcData = await this.exchangeCodeForMcToken(code);
                        resolve(mcData);
                    } catch (err) {
                        reject(err);
                    }
                } else {
                    res.writeHead(400);
                    res.end('Error: Code not found.');
                }
            });

            server.on('error', (err) => {
                if (err.code === 'EADDRINUSE') {
                    reject(new Error(`Port ${this.port} is already in use. Please ensure no other application is using it.`));
                } else {
                    reject(err);
                }
            });

            server.listen(this.port, () => {
                const scope = 'Xboxlive.signin offline_access';
                // prompt=select_account kaldırıldı: Oturumu olanlar direkt geçer, olmayanlara giriş ekranı çıkar
                const authUrl = `https://login.live.com/oauth20_authorize.srf?client_id=${this.clientId}&response_type=code&redirect_uri=${encodeURIComponent(this.redirectUri)}&scope=${encodeURIComponent(scope)}&state=${loginState}`;
                shell.openExternal(authUrl);
            });
        });
    }

    async exchangeCodeForMcToken(code) {
        // 1. Exchange Auth Code for Access Token
        const tokenRes = await axios.post('https://login.live.com/oauth20_token.srf', new URLSearchParams({
            client_id: this.clientId,
            code: code,
            grant_type: 'authorization_code',
            redirect_uri: this.redirectUri,
            scope: 'Xboxlive.signin offline_access'
        }).toString(), {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
        });

        const accessToken = tokenRes.data.access_token;
        const refreshToken = tokenRes.data.refresh_token;

        // 2. Authenticate with Xbox Live
        const xblRes = await axios.post('https://user.auth.xboxlive.com/user/authenticate', {
            Properties: {
                AuthMethod: 'RPS',
                SiteName: 'user.auth.xboxlive.com',
                RpsTicket: `d=${accessToken}`
            },
            RelyingParty: 'http://auth.xboxlive.com',
            TokenType: 'JWT'
        });

        const xblToken = xblRes.data.Token;
        const userHash = xblRes.data.DisplayClaims.xui[0].uhs;

        // 3. Authenticate with XSTS
        const xstsRes = await axios.post('https://xsts.auth.xboxlive.com/xsts/authorize', {
            Properties: {
                SandboxId: 'RETAIL',
                UserTokens: [xblToken]
            },
            RelyingParty: 'rp://api.minecraftservices.com/',
            TokenType: 'JWT'
        });

        const xstsToken = xstsRes.data.Token;

        // 4. Login with Minecraft
        const mcRes = await axios.post('https://api.minecraftservices.com/authentication/login_with_xbox', {
            identityToken: `XBL3.0 x=${userHash};${xstsToken}`
        });

        const mcToken = mcRes.data.access_token;

        // 5. Get Profile (to find real username)
        const profileRes = await axios.get('https://api.minecraftservices.com/minecraft/profile', {
            headers: { Authorization: `Bearer ${mcToken}` }
        });

        const profile = profileRes.data;

        // Save session locally if needed (though Prismarine-Auth handles its own)
        // Here we just return the data so AFKBot can use it
        return {
            username: profile.name,
            uuid: profile.id,
            accessToken: mcToken,
            refreshToken: refreshToken // Support for future refresh if needed
        };
    }
}

module.exports = new AuthManager();
