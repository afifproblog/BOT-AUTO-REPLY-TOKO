require('dotenv').config();
const {
    default: makeWASocket,
    useMultiFileAuthState,
    makeCacheableSignalKeyStore,
    fetchLatestWaWebVersion,
    DisconnectReason,
    Browsers
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const fs = require('fs');
const readline = require('readline');

// ================= KONFIGURASI BOT =================
const COOLDOWN_DAYS = 3;
const MAX_MSG_AGE_SECONDS = 120;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const DASHBOARD_API_URL = 'http://127.0.0.1:8000';
// ===================================================

const logger = pino({ level: 'error' });

function askQuestion(text) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return new Promise((resolve) => {
        rl.question(text, (ans) => {
            rl.close();
            resolve(ans);
        });
    });
}

const dbFile = './db_autoreply.json';
let db = {};
if (fs.existsSync(dbFile)) {
    try { db = JSON.parse(fs.readFileSync(dbFile, 'utf-8')); } catch (e) { db = {}; }
}

function saveDB() {
    fs.writeFileSync(dbFile, JSON.stringify(db));
}

const processingUsers = new Set();

function shouldReply(keys) {
    const now = Date.now();
    const cooldownMs = COOLDOWN_DAYS * 24 * 60 * 60 * 1000;
    for (const k of keys) {
        if (!k) continue;
        if (processingUsers.has(k)) return false;
        const lastReplied = db[k] || 0;
        if ((now - lastReplied) < cooldownMs) return false;
    }
    return true;
}

async function sendTelegramLog(pesanLog) {
    if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
        console.error('[TELEGRAM ERROR] TELEGRAM_BOT_TOKEN atau TELEGRAM_CHAT_ID belum terbaca dari .env!');
        return;
    }
    try {
        const response = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text: pesanLog })
        });
        const result = await response.json();
        if (!result.ok) {
            console.error('[TELEGRAM ERROR]', result.description);
        } else {
            console.log('[TELEGRAM SUCCESS] Pesan berhasil masuk ke Telegram.');
        }
    } catch (err) {
        console.error('[TELEGRAM NETWORK ERROR]', err.message);
    }
}

async function setorKeDashboard(namaPelanggan, nomorPelanggan, statusPesan) {
    try {
        await fetch(`${DASHBOARD_API_URL}/api/setor-wa`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                nama_pelanggan: namaPelanggan,
                nomor_wa: nomorPelanggan,
                status_pesan: statusPesan
            })
        });
        console.log(`[MYSQL SUCCESS] Data ${nomorPelanggan} tercatat di Dashboard.`);
    } catch (err) {
        console.error('[MYSQL WARNING] Gagal setor ke Dashboard:', err.message);
    }
}

async function syncExistingJsonToDashboard() {
    try {
        const items = Object.entries(db).map(([id, ts]) => ({
            nomor_wa: id.split('@')[0],
            timestamp_ms: Number(ts) || Date.now()
        }));
        if (items.length === 0) return;

        const res = await fetch(`${DASHBOARD_API_URL}/api/sync-wa-json`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(items)
        });
        const hasil = await res.json();
        console.log(`[MYSQL SYNC] Sinkronisasi db_autoreply.json selesai (${hasil.inserted || 0} histori lama ditambahkan).`);
    } catch (err) {
        console.error('[MYSQL SYNC WARNING] Gagal sinkronisasi awal:', err.message);
    }
}

function findImage(baseName) {
    const exts = ['.png', '.jpg', '.jpeg'];
    for (const ext of exts) {
        if (fs.existsSync(`./${baseName}${ext}`)) return `./${baseName}${ext}`;
    }
    return null;
}

async function startBot() {
    const { state, saveCreds } = await useMultiFileAuthState('auth_baileys');

    let version;
    try {
        const latest = await fetchLatestWaWebVersion();
        version = latest.version;
        console.log(`[SISTEM] Menggunakan WA Web v${version.join('.')}`);
    } catch (err) {
        console.log('[SISTEM] Gagal cek versi WA terbaru, pakai default Baileys.');
    }

    const sock = makeWASocket({
        ...(version ? { version } : {}),
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, logger)
        },
        logger,
        browser: Browsers.ubuntu('Chrome'),
        keepAliveIntervalMs: 25000,
        markOnlineOnConnect: false,
        syncFullHistory: false
    });

    if (!sock.authState.creds.registered) {
        const rawPhone = await askQuestion('\nMasukkan nomor WhatsApp Asisten (contoh: 628xxx): ');
        const phoneNumber = rawPhone.replace(/[^0-9]/g, '');
        setTimeout(async () => {
            try {
                const code = await sock.requestPairingCode(phoneNumber);
                console.log(`\n========================================\nPAIRING CODE LU: ${code}\n========================================\n`);
                console.log('[SISTEM] Masukkan kode di HP. Tunggu sampai muncul "BOT FOTOCOPY ATEKA AKTIF" (jangan Ctrl+C kalau reconnect otomatis 515).');
            } catch (err) {
                console.error('[PAIRING ERROR] Gagal minta pairing code:', err.message);
            }
        }, 2000);
    }

    sock.ev.on('connection.update', (update) => {
        if (update.connection === 'close') {
            const statusCode = update.lastDisconnect?.error?.output?.statusCode;
            console.log(`[SISTEM] Koneksi terputus (code=${statusCode || 'unknown'}), menyambung ulang dalam 5 detik...`);
            if (statusCode === DisconnectReason.loggedOut) {
                console.log('[SISTEM] Sesi LOGGED OUT (401). Hapus folder auth_baileys lalu login ulang.');
                return;
            }
            setTimeout(startBot, 5000);
        } else if (update.connection === 'open') {
            console.log('\n>>> BOT FOTOCOPY ATEKA AKTIF! <<<');
            console.log(`Sistem Auto-Reply (Jeda ${COOLDOWN_DAYS} Hari) + Monitoring Telegram & MySQL Berjalan.`);
            syncExistingJsonToDashboard();
        }
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('messages.upsert', async (m) => {
        try {
            if (!m.messages || m.messages.length === 0) return;
            for (const msg of m.messages) {
                const senderId = msg.key?.remoteJid || 'unknown';
                const altJid = msg.key?.remoteJidAlt || '';
                const phoneJid = senderId.endsWith('@s.whatsapp.net')
                    ? senderId
                    : (altJid.endsWith('@s.whatsapp.net') ? altJid : senderId);

                const innerMsg = msg.message?.ephemeralMessage?.message
                    || msg.message?.viewOnceMessage?.message
                    || msg.message?.viewOnceMessageV2?.message
                    || msg.message;
                const hasMsg = Boolean(innerMsg);

                const rawTs = msg.messageTimestamp;
                const rawNum = typeof rawTs === 'number'
                    ? rawTs
                    : (rawTs && typeof rawTs.toNumber === 'function'
                        ? rawTs.toNumber()
                        : Number(rawTs?.low ?? rawTs ?? 0));
                const msgTs = rawNum > 1e12 ? Math.floor(rawNum / 1000) : rawNum;
                const ageSec = msgTs > 0 ? (Math.floor(Date.now() / 1000) - msgTs) : 0;

                if (!senderId.endsWith('@g.us') && !senderId.includes('broadcast') && senderId !== 'status@broadcast') {
                    console.log(`[INCOMING] type=${m.type} | jid=${senderId}${altJid ? ` (alt=${altJid})` : ''} | fromMe=${msg.key?.fromMe} | hasMsg=${hasMsg} | age=${ageSec}s`);
                }

                if (!innerMsg) continue;
                if (!senderId || senderId === 'unknown' || senderId.endsWith('@g.us') || senderId.includes('broadcast')) continue;

                const textPesan = innerMsg.conversation
                    || innerMsg.extendedTextMessage?.text
                    || innerMsg.imageMessage?.caption
                    || innerMsg.documentMessage?.caption
                    || "";

                if (textPesan.trim().toLowerCase() === '#logwa') {
                    const now = Date.now();
                    const batasWaktu = 24 * 60 * 60 * 1000;
                    let listNomor = [];

                    for (const [id, time] of Object.entries(db)) {
                        if (now - time <= batasWaktu) {
                            listNomor.push(`- ${id.split('@')[0]}`);
                        }
                    }

                    let rekapTelegram = `[REKAP WA 24 JAM TERAKHIR]\nTotal: ${listNomor.length} nomor\n\n`;
                    rekapTelegram += listNomor.length > 0 ? listNomor.join('\n') : 'Belum ada chat masuk dalam 24 jam terakhir.';

                    console.log('[LOG] Perintah #logwa diterima, mengirim rekap ke Telegram...');
                    await sendTelegramLog(rekapTelegram);
                    continue;
                }

                if (msg.key.fromMe) continue;

                if (msgTs > 0 && ageSec > MAX_MSG_AGE_SECONDS) {
                    console.log(`[SKIP] Pesan lama (${ageSec} dtk) dari ${senderId} diabaikan.`);
                    continue;
                }

                const cooldownKeys = Array.from(new Set([senderId, phoneJid].filter(Boolean)));
                if (!shouldReply(cooldownKeys)) {
                    console.log(`[SKIP] ${phoneJid} masih dalam jeda ${COOLDOWN_DAYS} hari.`);
                    continue;
                }

                cooldownKeys.forEach((k) => processingUsers.add(k));

                const nomorPelanggan = phoneJid.split('@')[0];
                const namaPelanggan = msg.pushName || 'Pelanggan';
                const statusPesan = `Terkirim Auto-Reply (Jeda ${COOLDOWN_DAYS} Hari)`;
                console.log(`\n[LOG] Membalas chat otomatis ke ${nomorPelanggan}...`);

                let replyText = "Pesan otomatis sedang dalam perbaikan.";
                if (fs.existsSync('./pesan_toko.md')) {
                    replyText = fs.readFileSync('./pesan_toko.md', 'utf-8');
                }

                let captionQris = "Kirim pembayaran via QRIS.";
                if (fs.existsSync('./pesan_qris.md')) {
                    captionQris = fs.readFileSync('./pesan_qris.md', 'utf-8');
                }

                try {
                    await sock.sendMessage(senderId, { text: replyText });

                    db[phoneJid] = Date.now();
                    saveDB();

                    const qrisPath = findImage('qris');
                    if (qrisPath) {
                        await sock.sendMessage(senderId, { image: fs.readFileSync(qrisPath), caption: captionQris });
                    } else {
                        await sock.sendMessage(senderId, { text: captionQris + "\n\n_(Sistem: File QRIS belum ada di server)_" });
                    }

                    await sendTelegramLog(`[WA ATEKA]\nPelanggan: ${namaPelanggan}\nNomor: ${nomorPelanggan}\nStatus: ${statusPesan}`);
                    await setorKeDashboard(namaPelanggan, nomorPelanggan, statusPesan);

                    console.log(`[SUCCESS] Auto-reply mendarat ke ${nomorPelanggan}`);
                } catch (error) {
                    console.error('[ERROR] Gagal membalas:', error);
                } finally {
                    cooldownKeys.forEach((k) => processingUsers.delete(k));
                }
            }
        } catch (err) {
            console.error('[ERROR] Error di event upsert:', err);
        }
    });
}

startBot();
