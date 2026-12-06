cd ~/BOT-AUTO-REPLY-TOKO && \
git checkout -- README.md README.txt && \
cat << 'EOF' > index.js
require('dotenv').config();
const {
    default: makeWASocket,
    useMultiFileAuthState,
    fetchLatestWaWebVersion,
    DisconnectReason
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const fs = require('fs');
const readline = require('readline');

// ================= KONFIGURASI BOT =================
const COOLDOWN_DAYS = 3;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const DASHBOARD_API_URL = 'http://127.0.0.1:8000';
// ===================================================

// Siapkan database lokal JSON
const dbFile = './db_autoreply.json';
let db = {};
if (fs.existsSync(dbFile)) {
    try { db = JSON.parse(fs.readFileSync(dbFile)); } catch (e) { db = {}; }
}

function saveDB() {
    fs.writeFileSync(dbFile, JSON.stringify(db));
}

const processingUsers = new Set();

// Logika jeda auto-reply
function shouldReply(senderId) {
    if (processingUsers.has(senderId)) return false;
    const now = Date.now();
    const lastReplied = db[senderId] || 0;
    return (now - lastReplied) >= (COOLDOWN_DAYS * 24 * 60 * 60 * 1000);
}

// Fungsi Notif ke Telegram (Tetap Mandiri & Aman)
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
        console.error('[TELEGRAM NETWORK ERROR]', err.cause?.message || err.message);
    }
}

// Fungsi Setor Data Pelanggan Baru ke Dashboard MySQL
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

// Fungsi Sinkronisasi Histori Lama dari db_autoreply.json ke MySQL saat Bot Nyala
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

// Fungsi Cari Gambar QRIS
function findImage(baseName) {
    const exts = ['.png', '.jpg', '.jpeg'];
    for (const ext of exts) {
        if (fs.existsSync(`./${baseName}${ext}`)) return `./${baseName}${ext}`;
    }
    return null;
}

async function startBot() {
    const { state, saveCreds } = await useMultiFileAuthState('auth_baileys');

    // Minta nomor HP SEBELUM buka soket WA agar koneksi tidak keburu putus
    let phoneNumber = '';
    if (!state.creds.registered) {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const raw = await new Promise((resolve) =>
            rl.question('\nMasukkan nomor WhatsApp Asisten (contoh: 628xxx): ', resolve)
        );
        rl.close();
        phoneNumber = raw.replace(/[^0-9]/g, '');
    }

    // Tarik versi WA Web terbaru agar tidak ditolak server (405/428)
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
        auth: state,
        logger: pino({ level: 'silent' }),
        browser: ['Ubuntu', 'Chrome', '20.0.04']
    });

    let pairingRequested = false;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        // Minta pairing code persis saat soket sudah terbuka & siap (event qr)
        if (qr && !sock.authState.creds.registered && !pairingRequested && phoneNumber) {
            pairingRequested = true;
            try {
                const code = await sock.requestPairingCode(phoneNumber);
                console.log(`\n========================================\nPAIRING CODE LU: ${code}\n========================================\n`);
            } catch (err) {
                console.error('[ERROR] Gagal minta pairing code:', err.message);
            }
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const reason = lastDisconnect?.error?.message || 'unknown';
            console.log(`[SISTEM] Koneksi terputus (code=${statusCode}, reason=${reason})`);

            if (statusCode === DisconnectReason.loggedOut) {
                console.log('[SISTEM] Sesi LOGGED OUT (401). Hapus folder auth_baileys lalu jalankan node index.js untuk login ulang.');
                return;
            }
            console.log('[SISTEM] Menyambung ulang dalam 5 detik...');
            setTimeout(startBot, 5000);
        } else if (connection === 'open') {
            console.log('\n>>> BOT FOTOCOPY ATEKA AKTIF! <<<');
            console.log(`Sistem Auto-Reply (Jeda ${COOLDOWN_DAYS} Hari) + Monitoring Telegram & MySQL Berjalan.`);
            syncExistingJsonToDashboard();
        }
    });

    sock.ev.on('messages.upsert', async (m) => {
        try {
            if (!m.messages || m.messages.length === 0) return;
            for (const msg of m.messages) {
                if (!msg.message) continue;

                const senderId = msg.key.remoteJid;
                if (!senderId || senderId.endsWith('@g.us') || senderId.includes('broadcast')) continue;

                const textPesan = msg.message.conversation || msg.message.extendedTextMessage?.text || "";

                // FITUR COMMAND #logwa: Kirim daftar nomor 24 jam ke Telegram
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

                if (shouldReply(senderId)) {
                    processingUsers.add(senderId);
                    db[senderId] = Date.now();
                    saveDB();

                    const nomorPelanggan = senderId.split('@')[0];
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
                        // 1. Kirim pesan jadwal toko
                        await sock.sendMessage(senderId, { text: replyText });

                        // 2. Kirim pesan gambar QRIS + caption
                        const qrisPath = findImage('qris');
                        if (qrisPath) {
                            await sock.sendMessage(senderId, { image: fs.readFileSync(qrisPath), caption: captionQris });
                        } else {
                            await sock.sendMessage(senderId, { text: captionQris + "\n\n_(Sistem: File QRIS belum ada di server)_" });
                        }

                        // 3. Tembak Micro-Log ke Telegram
                        await sendTelegramLog(`[WA ATEKA]\nPelanggan: ${namaPelanggan}\nNomor: ${nomorPelanggan}\nStatus: ${statusPesan}`);

                        // 4. Setor ke Dashboard MySQL
                        await setorKeDashboard(namaPelanggan, nomorPelanggan, statusPesan);

                        console.log(`[SUCCESS] Auto-reply mendarat ke ${nomorPelanggan}`);
                    } catch (error) {
                        console.error('[ERROR] Gagal membalas:', error);
                    } finally {
                        processingUsers.delete(senderId);
                    }
                }
            }
        } catch (err) {
            console.error('[ERROR] Error di event upsert:', err);
        }
    });
}

startBot();
EOF
node -c index.js && grep -n "fetchLatestWaWebVersion" index.js
