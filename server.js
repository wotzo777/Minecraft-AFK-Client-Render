const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const mineflayer = require('mineflayer');
const mineflayerViewer = require('prismarine-viewer').mineflayer;
const path = require('path');
const authManager = require('./auth_manager');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    },
    maxHttpBufferSize: 1e5 // Maximum 100KB per socket packet to prevent DoS attacks
});

const PORT = process.env.PORT || 3000;
let NEXT_VIEWER_PORT = 3001; // Not used on Render (external proxy handles it)

app.disable('x-powered-by'); // Hide Express fingerprint
// Static serving enabled for remote access
app.use(express.static(path.join(__dirname, 'public')));

// Simple Dashboard Password (Change 'afk123' if you'd like)
const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASS || 'afk123';

// Auth Middleware for Socket.io
io.use((socket, next) => {
    const password = socket.handshake.auth.token || socket.handshake.query.token;
    if (password === DASHBOARD_PASSWORD) {
        return next();
    }
    return next(new Error('Unauthorized'));
});

// Bot Database (In-Memory)
const bots = new Map();

class AFKBot {
    constructor(id, settings) {
        this.id = id;
        this.settings = settings;
        this.bot = null;
        this.isSpawned = false;
        this.viewerPort = null;
        this.viewerStarted = false;
        this.antiAfkTimer = null;
        this.currentDimension = null;
        this.intentionalDisconnect = false;
        this.reconnectTimer = null;
        this.serverSwitching = false;
        this.antiAfkEnabled = true; // Default to enabled
    }

    start() {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        this.intentionalDisconnect = false;

        if (this.bot) {
            console.log(`[BotManager] ${this.settings.username} is already running.`);
            return;
        }
        console.log(`[BotManager] Starting ${this.settings.username}...`);

        const botOptions = {
            host: this.settings.host,
            port: parseInt(this.settings.port),
            username: this.settings.username,
            version: (this.settings.version === 'false' || !this.settings.version) ? false : this.settings.version,
            auth: this.settings.auth || 'offline',
            profilesFolder: path.join(__dirname, 'msa_profiles'), // Session persistence
            checkTimeoutInterval: 90000,
            brand: 'vanilla', // Identify as vanilla client instead of mineflayer
            hideErrors: false,
        };

        // Eğer önceden alınmış bir session varsa onu kullan (Auth Code akışından gelen)
        if (this.settings.msaData) {
            botOptions.session = {
                accessToken: this.settings.msaData.accessToken,
                clientToken: this.settings.msaData.uuid, // Placeholder
                selectedProfile: {
                    id: this.settings.msaData.uuid,
                    name: this.settings.msaData.username
                }
            };
        }

        // Microsoft Premium hesap girişi - Sadece session yoksa Device Code fallback çalıştır
        if (botOptions.auth === 'microsoft' && !botOptions.session) {
            botOptions.onMsaCode = (data) => {
                const code = data.user_code || data.userCode || '???';
                const loginUrl = `https://www.microsoft.com/link?otc=${code}`;
                io.to(this.id).emit('log', `§b[Microsoft Auth] Browser opened. Please log in with your Microsoft account.`);

                // Open default browser with the code pre-filled
                try {
                    const { shell } = require('electron');
                    shell.openExternal(loginUrl);
                } catch (e) {
                    const { exec } = require('child_process');
                    try { exec(`start "" "${loginUrl}"`); } catch (ex) {}
                }
            };
        }

        this.bot = mineflayer.createBot(botOptions);

        this.bot.on('message', (jsonMsg) => {
            const ansi = jsonMsg.toAnsi();
            io.to(this.id).emit('log', ansi);

            // Başarılı giriş mesajlarını yakala ve botu hareket ettir
            const text = jsonMsg.toString().toLowerCase();
            /* // HAREKET GEÇİCİ OLARAK DEVRE DIŞI (Hata tespiti için)
            if (text.includes('ugurla daxil oldunuz') || text.includes('başarıyla giriş yapıldı') || text.includes('successfully logged in')) {
                io.to(this.id).emit('log', '§a[Sistem] Başarılı giriş algılandı. Hareket ediliyor (5sn sonra)...');
                setTimeout(() => {
                    if (this.bot && this.isSpawned && this.bot.entity) {
                        try {
                            this.bot.setControlState('forward', true);
                            setTimeout(() => {
                                if (this.bot) this.bot.setControlState('forward', false);
                            }, 500);
                            // Login sonrası Anti-AFK başlat
                            this.startAntiAfk();
                        } catch (err) {
                            console.error('[Movement Error]', err);
                        }
                    }
                }, 5000); // Gecikmeyi 5 saniyeye çıkardık
            }
            */
        });

        this.bot.on('login', () => {
            console.log(`[BotManager] ${this.settings.username} için Login (Join Game) paketi alındı.`);
            this.emitStatus('Login başarılı, doğuluyor...');
            const wasSpawned = this.isSpawned;
            this.isSpawned = false; // Her geçişte spawn'ı sıfırla
            this.currentDimension = null; // Boyutu sıfırla ki game event'i tetiklensin
            if (wasSpawned && this.viewerStarted) {
                this.refreshViewer();
            }
        });

        this.bot.on('game', () => {
            if (!this.bot || !this.bot.game) return;
            const newDim = this.bot.game.dimension;
            if (this.currentDimension && newDim !== this.currentDimension) {
                console.log(`[BotManager] ${this.settings.username} boyut/dünya değiştirdi: ${this.currentDimension} -> ${newDim}`);
                this.isSpawned = false;
                
                // SUNUCU GEÇİŞ (BUNGEE) YAMASI:
                // Sunucu değiştirirken fizik motorunu durdur, prismarine-viewer fare hareketlerinden gelen 
                // gereksiz look/hareket paketlerini 5 saniyeliğine tamamen bloke et. (ViaVersion çökmesini önler)
                this.serverSwitching = true;
                setTimeout(() => { this.serverSwitching = false; }, 5000);
                
                this.bot.clearControlStates();
                this.bot.physicsEnabled = false;
                // REALISM: Fizik motoru kısa bir beklemeden sonra gerçekçi bir şekilde devreye girsin
                setTimeout(() => { 
                    if (this.bot) {
                        this.bot.physicsEnabled = true;
                        console.log(`[BotManager] ${this.settings.username} fizik motoru yeniden aktif.`);
                    }
                }, 4500);

                if (this.viewerStarted) {
                    this.refreshViewer();
                }
            }
            this.currentDimension = newDim;
        });

        this.bot.on('respawn', () => {
            console.log(`[BotManager] ${this.settings.username} yeniden doğuyor (respawn)...`);
            this.isSpawned = false;
            if (this.viewerStarted) {
                this.refreshViewer();
            }
        });

        this.bot.on('spawn', () => {
            if (this.isSpawned) return;
            this.isSpawned = true;
            this.emitStatus('Active');

            // REALISM: Bot dünyada doğduğunda hemen hareket etmez, etrafına bakar gibi bekler
            // Fizik motorunun doğru çalıştığından emin olalım
            if (this.bot) this.bot.physicsEnabled = true;

            // REALISM: Login sonrası sunucuya "hazırım" paketlerini insansı bir gecikmeyle gönder
            const initialDelay = 1500 + Math.floor(Math.random() * 2500);
            setTimeout(() => {
                if (this.bot && this.bot._client) {
                    // Ayarlar paketini tekrarla (Bazı sunucular bunu bekler)
                    // Gerçekçi client özellikleri gönderelim
                    this.bot._client.write('settings', {
                        locale: 'tr_TR',
                        viewDistance: 10,
                        chatFlags: 0,
                        chatColors: true,
                        displayedSkinParts: 127,
                        mainHand: 1
                    });
                    
                    // Anti-AFK otomatik başlat (Eğer açıksa)
                    if (this.antiAfkEnabled) this.startAntiAfk();

                    // REALISM: Başarı mesajı loglayalım
                    io.to(this.id).emit('log', `§a[System] Bot fully initialized and ready.`);
                }
            }, initialDelay);

            // REALISM: HASAR / TEPKİ SİSTEMİ
            // Bot darbe aldığında veya canı azaldığında "insansı" tepkiler verir
            this.bot.on('health', () => {
                if (!this.bot || !this.isSpawned) return;
                const currentHealth = this.bot.health;
                if (this.lastHealth && currentHealth < this.lastHealth) {
                    // Bot canı azaldı! Rastgele bir tepki ver
                    const reactionSeed = Math.random();
                    if (reactionSeed > 0.6) {
                        // Zıpla ve etrafa bak (panik tepkisi)
                        this.bot.setControlState('jump', true);
                        const randYaw = this.bot.entity.yaw + (Math.random() - 0.5) * 2;
                        this.bot.look(randYaw, this.bot.entity.pitch);
                        setTimeout(() => { if (this.bot) this.bot.setControlState('jump', false); }, 400);
                        io.to(this.id).emit('log', `§6[Realism] Bot took damage and reacted (Jump).`);
                    } else if (reactionSeed > 0.3) {
                        // Sadece hızlıca arkana bak
                        const backYaw = this.bot.entity.yaw + Math.PI;
                        this.bot.look(backYaw, 0);
                        io.to(this.id).emit('log', `§6[Realism] Bot took damage and reacted (Look back).`);
                    }
                }
                this.lastHealth = currentHealth;
            });
        });

        this.bot.on('windowOpen', (window) => {
            console.log(`[BotManager] ${this.settings.username} için menü (window) açıldı: ${window.title}`);
            const mapSlots = () => window.slots.map(item => item ? { type: item.type, name: item.name, count: item.count, displayName: item.displayName } : null);
            
            io.to(this.id).emit('bot-window-open', { 
                id: this.id, 
                title: window.title, 
                slots: mapSlots(), 
                inventoryStart: window.inventoryStart 
            });

            window.on('updateSlot', (slot, oldItem, newItem) => {
                io.to(this.id).emit('bot-window-update', {
                    id: this.id,
                    slot: slot,
                    item: newItem ? { type: newItem.type, name: newItem.name, count: newItem.count, displayName: newItem.displayName } : null
                });
            });
        });

        this.bot.on('windowClose', () => {
            io.to(this.id).emit('bot-window-close', { id: this.id });
        });

        // Fallback: Eğer spawn event'i gecikirse veya gelmezse hareket/mesaj ile aktif et
        this.bot.on('move', () => {
            if (!this.bot) return;
            if (!this.isSpawned && this.bot.entity) {
                this.isSpawned = true;
                this.emitStatus('Active');
                console.log(`[BotManager] ${this.settings.username} activated by motion/pos.`);
            }
        });

        this.bot.on('error', (err) => {
            console.error(`[Bot Error - ${this.settings.username}]`, err);
            
            let friendlyMsg = err.message;
            let shouldFastReconnect = false;

            if (err.code === 'ECONNREFUSED') {
                friendlyMsg = `Bağlantı reddedildi (${err.address}:${err.port}). Sunucu kapalı olabilir veya IP/Port yanlış.`;
            } else if (err.code === 'ENOTFOUND') {
                friendlyMsg = `Sunucu adresi bulunamadı (${err.hostname}). Lütfen IP/Domain adresini kontrol edin.`;
            } else if (err.code === 'ETIMEDOUT') {
                friendlyMsg = `Bağlantı zaman aşımına uğradı. Sunucu çok meşgul veya internetinizde sorun var.`;
            } else if (err.message.includes('ECONNRESET')) {
                friendlyMsg = `Sunucu bağlantıyı kesti (ECONNRESET). Muhtemelen anti-bot veya yüksek ping nedeniyle atıldınız.`;
                shouldFastReconnect = true; // ECONNRESET durumunda daha hızlı deneme yapalım
            } else if (err.message.includes('socketClosed')) {
                friendlyMsg = `Soket bağlantısı kapandı. Sunucu girişi reddetmiş olabilir.`;
                shouldFastReconnect = true;
            }
            
            io.to(this.id).emit('log', `§c[Hata] ${friendlyMsg}`);
            
            // Eğer soket/bağlantı hatasıysa otomatik olarak recon'u kısaltabiliriz
            if (shouldFastReconnect && !this.intentionalDisconnect) {
                console.log(`[BotManager] ${this.settings.username} socket error detected. Requeueing...`);
            }
        });

        // Alçak seviye soket hatalarını yakala
        this.bot.once('login', () => {
            // Microsoft hesabı ile giriş yapıldıysa, gerçek Minecraft kullanıcı adını al
            if (this.settings.auth === 'microsoft' && this.bot && this.bot.username) {
                const realUsername = this.bot.username;
                this.settings.username = realUsername;
                io.emit('msa-username-resolved', { id: this.id, username: realUsername });
                io.to(this.id).emit('log', `§a[Microsoft Auth] Login success! Username: §e${realUsername}`);
            }

            if (this.bot._client) {
                // ViaVersion / BungeeCord Çökme Yaması (DecoderException Fix)
                const originalWrite = this.bot._client.write.bind(this.bot._client);
                this.bot._client.write = (name, data) => {
                    // Sunucu değiştirirken (portallarda, lobi geçişlerinde) Prismarine-Viewer arkada 
                    // fare hareketlerini algılayıp "bakış/hareket" paketleri spamlar. Bu spam, BungeeCord'u anında çökertir!
                    if (this.serverSwitching) {
                        const safePackets = ['keep_alive', 'teleport_confirm', 'custom_payload', 'settings', 'client_command'];
                        if (!safePackets.includes(name)) {
                            return; // Sunucu geçişi tamamlanana kadar (5sn) tehlikeli paketleri SİL
                        }
                    }

                    // Sunucu değiştirirken gelen kaynak paketi veya ayar paketlerini çok hızlı yollamak Bungee'yi çökertiyor
                    if (name === 'resource_pack_receive') {
                        setTimeout(() => {
                            try { originalWrite(name, data); } catch(e){}
                        }, 3000);
                        return;
                    }
                    if (name === 'settings') {
                        // Eğer viewDistance hatalı giderse Sunucu patlıyor, varsayılan 8 atayalım
                        data.viewDistance = 8;
                        data.chatColors = true;
                        data.displayedSkinParts = 127; // Tüm skin parçalarını göster (insan gibi)
                        data.mainHand = 1; // Sağ el
                    }
                    try { originalWrite(name, data); } catch (e) {}
                };

                this.bot._client.on('packet', (data, meta) => {
                    // Sadece kritik paket geçişlerini loglayalım
                    if (meta.name === 'kick_disconnect' || meta.name === 'disconnect') {
                        console.log(`[Packet] Bağlantı kesme paketi alındı (${meta.name}):`, data);
                        io.to(this.id).emit('log', `§6[Packet Log] ${meta.name}: ${JSON.stringify(data)}`);
                    }
                });
                this.bot._client.socket.on('error', (err) => {
                    console.error('[Socket Error]', err);
                    io.to(this.id).emit('log', `§c[Socket Error] ${err.message}`);
                });
            }
        });

        this.bot.on('kicked', (reason) => {
            let message = reason;
            console.log(`[Kicked] Raw Reason:`, reason);
            try {
                if (typeof reason === 'object') {
                    // JSON formatındaki karmaşık hata mesajlarını (extra/text) düzelt
                    if (reason.extra) {
                        message = reason.extra.map(e => e.text || e).join('');
                    } else {
                        message = reason.text || JSON.stringify(reason);
                    }
                } else {
                    const parsed = JSON.parse(reason);
                    message = parsed.text || reason;
                }
            } catch (e) {}
            io.to(this.id).emit('log', `§c[Kicked] §f${message}`);
            this.emitStatus('Kicked');
        });

        this.bot.on('end', (reason) => {
            this.isSpawned = false;
            this.stopViewer();
            this.stopAntiAfk();
            
            if (this.intentionalDisconnect) {
                this.emitStatus('Stopped');
                console.warn(`[BotManager] ${this.settings.username} manually stopped.`);
                io.to(this.id).emit('log', `§7[System] Bot stopped successfully.`);
            } else {
                this.emitStatus('Disconnected');
                const cleanReason = (reason && typeof reason === 'string') ? reason : (reason?.text || 'Socket Closed');
                console.warn(`[BotManager] ${this.settings.username} connection lost. Reason: ${cleanReason}`);
                io.to(this.id).emit('log', `§7[System] Connection ended. Reason: ${cleanReason}`);
                
                // RECONNECT LOGIC: Sunucuya ilk girişteki "socketClosed" hatalarını aşmak için değişken gecikme
                // Eğer hata çok erken (spawn olmadan) gelirse, muhtemelen ban/anti-bot vardır, süreyi artıralım.
                const delay = this.isSpawned ? 8000 : (12000 + Math.random() * 5000); 
                
                io.to(this.id).emit('log', `§e[System] Automatically reconnecting in ${Math.round(delay / 1000)} seconds...`);
                this.emitStatus(`Reconnecting (${Math.round(delay / 1000)}s)`);
                this.bot = null; 
                this.reconnectTimer = setTimeout(() => {
                    this.start();
                }, delay);
            }
        });
    }

    startAntiAfk() {
        if (this.antiAfkTimer || !this.antiAfkEnabled) return;
        
        // REALISM: Daha değişken ve doğal hareketler için interval'i biraz düşürelim ama içerdeki mantığı karmaşıklaştıralım
        const interval = 3500; 
        console.log(`[AntiAFK] ${this.settings.username} için ${interval}ms aralıkla (Gelişmiş) başlatıldı.`);
        
        this.antiAfkTimer = setInterval(() => {
            if (this.bot && this.isSpawned && this.bot.entity) {
                const randomDelay = Math.floor(Math.random() * 2000);
                setTimeout(() => {
                    if (!this.bot || !this.bot.entity) return;
                    
                    const rand = Math.random();
                    if (rand > 0.85) {
                        // Nadiren kol salla (sanki bir şeye vuruyor gibi)
                        this.bot.swingArm();
                    } else if (rand > 0.75) {
                        // Nadiren eğil (Shift bas-çek)
                        this.bot.setControlState('sneak', true);
                        setTimeout(() => { if (this.bot) this.bot.setControlState('sneak', false); }, 400 + Math.random() * 400);
                    } else if (rand > 0.65) {
                        // Zıpla (sadece yerdeyse ve fizik açıksa)
                        if (this.bot.entity.onGround) {
                            this.bot.setControlState('jump', true);
                            setTimeout(() => { if (this.bot) this.bot.setControlState('jump', false); }, 500);
                        }
                    } else {
                        // Çoğunlukla: Doğal bakış geçişleri (Yumuşak HEAD MOVEMENT)
                        const currentYaw = this.bot.entity.yaw;
                        const currentPitch = this.bot.entity.pitch;
                        
                        // Çok büyük olmayan, kafa çevirme gibi hissettiren küçük açılar
                        const targetYaw = currentYaw + (Math.random() - 0.5) * 0.8; 
                        const targetPitch = (Math.random() - 0.5) * 0.4; // Pitch çok değişmez genelde
                        
                        // Look direkt ışınlanma gibi olsa da mineflayer bunu paketlere böler.
                        this.bot.look(targetYaw, targetPitch);
                    }
                }, randomDelay);
            }
        }, interval);
    }

    stopAntiAfk() {
        if (this.antiAfkTimer) {
            clearInterval(this.antiAfkTimer);
            this.antiAfkTimer = null;
            console.log(`[AntiAFK] ${this.settings.username} için durduruldu.`);
        }
    }

    stop() {
        this.intentionalDisconnect = true;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.bot) {
            try { this.bot.quit(); } catch(e) {}
            this.bot = null;
        }
        this.isSpawned = false;
        this.stopViewer();
        this.stopAntiAfk();
        this.emitStatus('Durduruldu');
    }

    toggleViewer(enabled) {
        if (enabled) {
            if (!this.bot) {
                io.to(this.id).emit('log', '§c[Önizleme] Bot başlatılmamış.');
                return;
            }
            if (!this.isSpawned) {
                io.to(this.id).emit('log', '§6[Önizleme] Bot henüz dünyada doğmadı (spawn olmadı). Lütfen bekleyin.');
                return;
            }
            if (this.viewerStarted) return;

            try {
                this.viewerPort = NEXT_VIEWER_PORT++;
                mineflayerViewer(this.bot, { port: this.viewerPort, host: '127.0.0.1', firstPerson: true, viewDistance: 6 });
                this.viewerStarted = true;
                io.emit('viewer-started', { id: this.id, port: this.viewerPort });
                io.to(this.id).emit('log', `§a[Önizleme] Başlatıldı! (Port: ${this.viewerPort})`);
                console.log(`[Viewer] ${this.settings.username} için önizleme başlatıldı (Port: ${this.viewerPort})`);
            } catch (err) {
                console.error('[Viewer Error]', err);
                io.to(this.id).emit('log', `§c[Önizleme Hata] ${err.message}`);
                this.viewerStarted = false;
            }
        } else {
            this.stopViewer();
        }
    }

    refreshViewer() {
        if (!this.bot || !this.viewerStarted) return;
        console.log(`[Viewer] ${this.settings.username} için yenileme (refresh) başlatıldı...`);
        if (this.bot.viewer) {
            try { this.bot.viewer.close(); } catch (e) {}
        }
        // Dünya verilerinin yüklenmesi için 3sn bekleyelim
        setTimeout(() => {
            if (this.bot && this.viewerStarted && this.bot.entity) {
                try {
                    mineflayerViewer(this.bot, { port: this.viewerPort, host: '127.0.0.1', firstPerson: true, viewDistance: 6 });
                    console.log(`[Viewer] ${this.settings.username} başarıyla yeniden bağlandı.`);
                } catch (err) {
                    console.error('[Viewer Refresh Error]', err);
                }
            }
        }, 3000);
    }

    stopViewer() {
        if (this.viewerStarted && this.bot && this.bot.viewer) {
            this.bot.viewer.close();
            this.viewerStarted = false;
            io.emit('viewer-stopped', this.id);
            console.log(`[Viewer] ${this.settings.username} için önizleme durduruldu.`);
        }
    }

    chat(msg) {
        if (this.bot) this.bot.chat(msg);
    }

    setQuickBarSlot(slot) {
        if (this.bot && this.isSpawned) {
            try { this.bot.setQuickBarSlot(slot); } catch (e) { console.error('Set slot error:', e); }
        }
    }

    async dropItem() {
        if (this.bot && this.isSpawned && this.bot.heldItem) {
            try { await this.bot.tossStack(this.bot.heldItem); } catch (e) { console.error('Drop error:', e); }
        }
    }

    action(type) {
        if (!this.bot || !this.isSpawned) return;
        if (type === 'left') {
            const entity = this.bot.nearestEntity();
            if (entity) this.bot.attack(entity);
            else this.bot.swingArm();
        } else if (type === 'right') {
            this.bot.activateItem();
        } else if (type === 'jump') {
            this.bot.setControlState('jump', true);
            setTimeout(() => { if (this.bot) this.bot.setControlState('jump', false); }, 500);
        }
    }

    setControlState(control, state) {
        if (this.bot && this.isSpawned) {
            this.bot.setControlState(control, state);
        }
    }

    look(yaw, pitch) {
        if (this.bot && this.isSpawned) {
            this.bot.look(yaw, pitch);
        }
    }

    emitStatus(status) {
        io.emit('bot-status', { id: this.id, status });
    }
}

io.on('connection', (socket) => {
    // Mevcut botları gönder
    socket.emit('init-bots', Array.from(bots.values()).map(b => ({
        id: b.id,
        settings: b.settings,
        status: b.status,
        viewerStarted: b.viewerStarted,
        viewerPort: b.viewerPort,
        antiAfkEnabled: b.antiAfkEnabled
    })));

    socket.on('add-bot', async (settings) => {
        if (!settings || typeof settings.host !== 'string') return;
        
        // Microsoft hesabı ise önce giriş yap ve kullanıcı adını çek
        if (settings.auth === 'microsoft' && !settings.skipAutoStart) {
            try {
                const mcData = await authManager.login();
                settings.username = mcData.username;
                settings.msaData = mcData; // Token ve UUID'yi sakla
            } catch (err) {
                socket.emit('log', `§c[Hata] Microsoft girişi başarısız: ${err.message}`);
                return;
            }
        }

        // Input sanitization
        if (settings.auth !== 'microsoft') {
            if (typeof settings.username !== 'string' || !settings.username) return;
            settings.username = settings.username.slice(0, 16).replace(/[^a-zA-Z0-9_]/g, '');
        } else {
            // Microsoft hesapları için username artık authManager'dan geldi
            settings.username = settings.username || 'MSA_User';
        }
        settings.host = settings.host.replace(/[^a-zA-Z0-9.\-]/g, '').slice(0, 255);
        settings.port = parseInt(settings.port) || 25565;
        settings.version = typeof settings.version === 'string' ? settings.version : false;
        
        const id = Date.now().toString();
        const newBot = new AFKBot(id, settings);
        bots.set(id, newBot);
        io.emit('bot-added', { id, settings });

        // Microsoft hesabı ise login bittiği için otomatik başlatmayı tetikleme (kullanıcı başlatsın)
    });

    socket.on('remove-bot', (id) => {
        if (typeof id !== 'string') return;
        const b = bots.get(id);
        if (b) {
            b.stop();
            bots.delete(id);
        }
        io.emit('bot-removed', id);
    });

    socket.on('start-bot', (id) => {
        if (typeof id !== 'string') return;
        const b = bots.get(id);
        if (b) b.start();
    });

    socket.on('stop-bot', (id) => {
        if (typeof id !== 'string') return;
        const b = bots.get(id);
        if (b) b.stop();
    });

    socket.on('toggle-viewer', ({ id, enabled }) => {
        if (typeof id !== 'string' || typeof enabled !== 'boolean') return;
        const b = bots.get(id);
        if (b) {
            b.toggleViewer(enabled);
        }
    });

    socket.on('toggle-antiafk', ({ id, enabled }) => {
        if (typeof id !== 'string' || typeof enabled !== 'boolean') return;
        const b = bots.get(id);
        if (b) {
            b.antiAfkEnabled = enabled;
            if (enabled) b.startAntiAfk();
            else b.stopAntiAfk();
            io.emit('antiafk-status', { id, enabled });
        }
    });

    socket.on('bot-chat', ({ id, msg }) => {
        if (typeof id !== 'string' || typeof msg !== 'string') return;
        const b = bots.get(id);
        if (b && b.bot && b.isSpawned && msg.length > 0) {
            try { b.bot.chat(msg.slice(0, 256)); } catch(e){}
        }
    });

    socket.on('bot-action', ({ id, type }) => {
        if (typeof id !== 'string' || typeof type !== 'string') return;
        const b = bots.get(id);
        if (b) b.action(type);
    });

    socket.on('bot-set-slot', ({ id, slot }) => {
        if (typeof id !== 'string' || typeof slot !== 'number') return;
        const b = bots.get(id);
        if (b) b.setQuickBarSlot(slot);
    });

    socket.on('bot-drop-item', ({ id }) => {
        if (typeof id !== 'string') return;
        const b = bots.get(id);
        if (b) b.dropItem();
    });

    socket.on('bot-get-inventory', (id) => {
        if (typeof id !== 'string') return;
        const b = bots.get(id);
        if (b && b.bot && b.isSpawned && b.bot.inventory) {
            try {
                const inv = b.bot.inventory.slots.map((item, index) => {
                    if (!item) return null;
                    return { slot: index, name: item.name, count: item.count, displayName: item.displayName };
                });
                socket.emit('bot-inventory-data', { id, inventory: inv });
            } catch(e) { console.error('Inv error:', e); }
        }
    });

    socket.on('bot-click-window', async ({ id, slot }) => {
        if (typeof id !== 'string' || typeof slot !== 'number') return;
        const b = bots.get(id);
        if (b && b.bot && b.bot.currentWindow) {
            try { await b.bot.clickWindow(slot, 0, 0); } catch (e) { console.error('Click window error:', e); }
        }
    });

    socket.on('bot-close-window', (id) => {
        if (typeof id !== 'string') return;
        const b = bots.get(id);
        if (b && b.bot && b.bot.currentWindow) {
            try { b.bot.closeWindow(b.bot.currentWindow); } catch(e){}
        }
    });

    socket.on('bot-control-state', ({ id, control, state }) => {
        if (typeof id !== 'string' || typeof control !== 'string' || typeof state !== 'boolean') return;
        const b = bots.get(id);
        if (b) b.setControlState(control, state);
    });

    socket.on('bot-look', ({ id, yaw, pitch }) => {
        if (typeof id !== 'string' || typeof yaw !== 'number' || typeof pitch !== 'number') return;
        const b = bots.get(id);
        if (b) b.look(yaw, pitch);
    });

    socket.on('join-bot-logs', (id) => {
        if (typeof id !== 'string') return;
        socket.rooms.forEach(room => { if (room !== socket.id) socket.leave(room); });
        socket.join(id);
    });
});

server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
        console.error(`[Error] Port ${PORT} already in use! Please close existing app instances.`);
        process.exit(1);
    }
});

app.get('/ping', (req, res) => {
    res.send('pong');
});

server.listen(PORT, () => {
    console.log(`[Server] Dashboard çalışıyor: http://localhost:${PORT}`);
    
    // RENDER 7/24 UYKU ENGELLEYİCİ (Self-Ping)
    const RENDER_EXTERNAL_URL = process.env.RENDER_EXTERNAL_URL;
    if (RENDER_EXTERNAL_URL) {
        console.log(`[System] Render Self-Ping aktifleştirildi: ${RENDER_EXTERNAL_URL}`);
        setInterval(() => {
            const https = require('https');
            https.get(`${RENDER_EXTERNAL_URL}/ping`, (res) => {
                // Sadece bağlantı koptuğunu kontrol etsek yeterli
            }).on('error', (err) => {
                console.error('[System] Self-ping error:', err.message);
            });
        }, 840000); // 14 dakikada bir (15dk sınırı var)
    }
});
