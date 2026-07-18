const express = require('express');
const QRCode = require('qrcode');
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const db = require('../config/db');
const auth = require('../middleware/authMiddleware');
const checkLimit = require('../middleware/limitCheck');
const fs = require('fs');
const path = require('path');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const multer = require('multer');
const cron = require('node-cron');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const { MessageMedia } = require('whatsapp-web.js'); // Pastikan import ini ada
const metaCloud = require('../services/metaCloud'); // Engine WhatsApp Business Official (Meta Cloud API)
const upload = multer({ storage: multer.memoryStorage() }); // Simpan di RAM untuk sementara

const manualLogout = new Set();
const router = express.Router();
const clients = {};
const blastJobs = {};

// --- HELPER: GET DATA OWNER (UNTUK AGENT) ---
// Jika login sebagai Agent, gunakan ID Owner. Jika Admin, gunakan ID sendiri.
async function getStoreId(userId) {
    return new Promise((resolve, reject) => {
        db.query('SELECT id, role, parent_id FROM users WHERE id = ?', [userId], (err, rows) => {
            if (err) return reject(err);
            if (!rows.length) return resolve(userId);
            
            const user = rows[0];
            // Jika user adalah agent, kembalikan ID bos-nya (parent_id)
            if (user.role === 'agent' && user.parent_id) {
                resolve(user.parent_id);
            } else {
                resolve(userId); // Jika admin, kembalikan ID sendiri
            }
        });
    });
}

// Helper: Nama Sesi Standar
const getSessionName = (ownerId, accountId) => `wa_${ownerId}_${accountId}`;

// Helper: Cek dan Potong Saldo
async function deductCredit(userId, cost = 1) {
    return new Promise((resolve, reject) => {
        db.query('SELECT credits FROM users WHERE id = ?', [userId], (err, rows) => {
            if (err) return reject(err);
            if (!rows.length || rows[0].credits < cost) {
                return resolve(false); // Saldo tidak cukup
            }
            
            // Kurangi saldo
            db.query('UPDATE users SET credits = credits - ? WHERE id = ?', [cost, userId], (err) => {
                if (err) return reject(err);
                resolve(true); // Berhasil
            });
        });
    });
}

async function initClient(req, accountId) {
    const ownerId = await getStoreId(req.userId);
    const sessionName = `wa_${req.userId}_${accountId}`;

    if (clients[sessionName]) return;
    const lockFilePath = path.join(__dirname, '../.wwebjs_auth', `session-${sessionName}`, 'SingletonLock');
    if (fs.existsSync(lockFilePath)) {
        try {
            fs.unlinkSync(lockFilePath);
            console.log(`[${sessionName}] Lock file dihapus untuk mencegah error running browser.`);
        } catch (e) {
            console.error(`[${sessionName}] Gagal hapus lock file.`);
        }
    }

    const client = new Client({
        authStrategy: new LocalAuth({ clientId: sessionName }),
        puppeteer: { 
            headless: true, 
            args: [
                '--no-sandbox', 
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-accelerated-2d-canvas',
                '--no-first-run',
                '--no-zygote',
                '--disable-gpu'
            ] 
        }
    });

    client.on('qr', qr => {
        const io = req.app.get('io');
        // Update status jadi scanning saat QR muncul
        db.query(`UPDATE whatsapp_sessions SET status='scanning' WHERE account_id=?`, [accountId]);
        io.emit('wa:qr', { accountId, qr });
    });

    client.on('ready', () => {
        const io = req.app.get('io');
        db.query(
            `INSERT INTO whatsapp_sessions (user_id, account_id, session_name, status)
             VALUES (?, ?, ?, 'ready')
             ON DUPLICATE KEY UPDATE status='ready', session_name=VALUES(session_name)`,
            [ownerId, accountId, sessionName]
        );

        io.emit('wa:status', { accountId, status: 'ready' });
        io.emit('wa:ready', { accountId }); 
    });

    client.on('ready', () => {
        const io = req.app.get('io');

        db.query(
            `INSERT INTO whatsapp_sessions
             (user_id, account_id, session_name, status)
             VALUES (?, ?, ?, 'ready')
             ON DUPLICATE KEY UPDATE status='ready'`,
            [req.userId, accountId, sessionName]
        );

        io.emit('wa:status', {
            accountId,
            status: 'ready'
        });
    });

    client.on('disconnected', async (reason) => {
        const io = req.app.get('io');
        await db.query(
            `UPDATE whatsapp_sessions SET status='disconnected' WHERE account_id=?`,
            [accountId]
        );

        // Hapus dari memori server
        if (clients[sessionName]) {
            try { await clients[sessionName].destroy(); } catch (e) {}
            delete clients[sessionName];
        }

        io.emit('wa:status', { accountId, status: 'disconnected' });

        // Hapus folder session auth agar tidak corrupt saat init ulang
        const authPath = path.join(__dirname, '../.wwebjs_auth', `session-${sessionName}`);
        if (fs.existsSync(authPath)) {
            fs.rm(authPath, { recursive: true, force: true }, () => {});
        }

        // Jangan auto-reconnect jika logout manual (logika manualLogout Anda sudah benar)
        if (!manualLogout.has(sessionName)) {
            // setTimeout(() => initClient(req, accountId), 5000); // Opsional: Auto reconnect
        } else {
            manualLogout.delete(sessionName);
        }
    });


    client.on('message', async (msg) => {
        try {
            // ⛔️ FILTER BARU: Abaikan pesan dari Akun Resmi WhatsApp (+0)
            if (msg.from === '0@c.us' || msg.from === '0@s.whatsapp.net' || msg.from.startsWith('0@')) {
                return;
            }
            // ⛔️ FILTER: Abaikan status update dan broadcast messages
            if (msg.isStatus || msg.from === 'status@broadcast') {
                return; 
            }

            // ⛔️ FILTER: Abaikan pesan dari broadcast lists
            if (msg.id.remote.includes('broadcast')) {
                return;
            }

            // ⛔️ FILTER: Abaikan pesan sistem
            if (msg.type === 'notification' || msg.isNotification) {
                return;
            }
            
            const chat = await msg.getChat();
            if (!chat) return;

            let messageBody = msg.body;

            // --- LOGIKA KONVERSI MENTION ID KE NAMA KONTAK ---
            if (msg.mentionedIds && msg.mentionedIds.length > 0) {
                for (const mentionId of msg.mentionedIds) {
                    try {
                        const contact = await client.getContactById(mentionId);
                        const nameToDisplay = contact?.pushname || contact?.name || mentionId.split('@')[0];
                        const mentionRegex = new RegExp(`@${mentionId.split('@')[0]}`, 'g');
                        messageBody = messageBody.replace(mentionRegex, `@${nameToDisplay}`);
                    } catch (contactErr) {
                        console.error("Gagal ambil detail kontak mention:", contactErr);
                    }
                }
            }
            
            let chatName = chat.name || msg.from.split('@')[0];
            // Handle Group Sender Name
            if (chat.isGroup && msg.author) {
                try {
                    const authorContact = await client.getContactById(msg.author);
                    const authorName = authorContact.pushname || authorContact.name || authorContact.number;
                    const authorNumber = authorContact.number; // Ambil nomor aslinya
                    
                    // PERBAIKAN: Sisipkan nomor ke dalam format (menggunakan pemisah garis lurus "|")
                    // Format Baru: [Nama Pengirim|Nomor]: Pesan
                    messageBody = `[${authorName}|${authorNumber}]: ${messageBody}`;
                    
                    // Simpan juga di contact_name untuk reference
                    chatName = `${chat.name} (${authorName})`;
                } catch (e) {
                    console.error("Error getting author contact:", e);
                }
            }
    
            let mediaPath = null;
            // Penanganan Media Masuk
            if (msg.hasMedia) {
                try {
                    const media = await msg.downloadMedia();
                    if (media) {
                        let extension = media.mimetype ? media.mimetype.split('/')[1].split(';')[0] : '';
                        let fileName = media.filename ? `${Date.now()}-${media.filename}` : `file_${Date.now()}.${extension}`;
                        
                        const uploadDir = path.join(__dirname, '../public/uploads');
                        if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
                        
                        fs.writeFileSync(path.join(uploadDir, fileName), media.data, 'base64');
                        mediaPath = `/uploads/${fileName}`;
                    }
                } catch (e) { console.error("Media error:", e.message); }
            }

            // 1. SIMPAN PESAN MASUK KE DATABASE
            const unifiedJid = chat.id._serialized;
            db.query(
                `INSERT INTO whatsapp_logs 
                 (user_id, account_id, platform, recipient_number, contact_name, message, file_path, status, direction, is_read, message_id) 
                 VALUES (?, ?, 'whatsapp', ?, ?, ?, ?, 'success', 'inbound', 0, ?)`,
                [ownerId, accountId, unifiedJid, chatName, messageBody, mediaPath, msg.id._serialized]
            );

            // 2. EMIT REALTIME UPDATE KE FRONTEND
            req.app.get('io').emit('wa:new-message', {
                accountId,
                from: unifiedJid,
                senderName: chatName,
                message: messageBody,
                file_path: mediaPath,
                direction: 'inbound',
                created_at: new Date()
            });

            // ==================================================
            // 3. LOGIKA SMART AUTO REPLY (TARGETED)
            // ==================================================
            
            db.query(
                `SELECT * FROM whatsapp_autoreplies WHERE user_id = ?`, 
                [ownerId], 
                async (err, rules) => {
                    if (err || !rules.length) return; 

                    const incomingText = msg.body.toLowerCase();
                    const isGroup = msg.from.includes('@g.us'); // Deteksi Grup

                    for (const rule of rules) {
                        // --- FILTER TARGET (Personal vs Group) ---
                        // Jika target 'personal' tapi chat dari grup -> SKIP
                        if (rule.reply_target === 'personal' && isGroup) continue;
                        // Jika target 'group' tapi chat personal -> SKIP
                        if (rule.reply_target === 'group' && !isGroup) continue;

                        let isMatch = false;
                        const keyword = rule.keyword.toLowerCase();

                        // Cek Tipe Match
                        if (rule.match_type === 'exact') {
                            if (incomingText === keyword) isMatch = true;
                        } else {
                            if (incomingText.includes(keyword)) isMatch = true;
                        }

                        if (isMatch) {
                            console.log(`[AutoReply] Match: "${keyword}" (Target: ${rule.reply_target})`);
                            
                            try {
                                const replyChatId = msg.from; // Balas ke pengirim
                                const cleanReplyNum = msg.from.split('@')[0]; // Hanya angka
                                // ==================================================
                                // FITUR BARU: AUTO SAVE LEADS KE LABEL (LIST)
                                // ==================================================
                                if (rule.label_id && !isGroup) {
                                    // 1. Pastikan kontak tersimpan di buku telepon sistem
                                    db.query(
                                        `INSERT INTO whatsapp_contacts (user_id, account_id, number, name, type) 
                                        VALUES (?, ?, ?, ?, 'user') ON DUPLICATE KEY UPDATE number=number`,
                                        [ownerId, accountId, cleanReplyNum, chatName]
                                    );
                                    
                                    // 2. Masukkan nomor tersebut ke dalam Label/List target
                                    db.query(
                                        `INSERT IGNORE INTO whatsapp_contact_labels (label_id, contact_number) VALUES (?, ?)`,
                                        [rule.label_id, cleanReplyNum]
                                    );
                                    console.log(`[Leads Captured] Kontak ${cleanReplyNum} otomatis masuk ke Label ID: ${rule.label_id}`);
                                }

                                // A. Balasan Teks
                                if (rule.reply_type === 'text') {
                                    await client.sendMessage(replyChatId, rule.response);
                                } 
                                // B. Balasan Media
                                else if (rule.reply_type === 'media' && rule.media_path) {
                                    const fullPath = path.join(__dirname, '../public', rule.media_path);
                                    if (fs.existsSync(fullPath)) {
                                        const media = MessageMedia.fromFilePath(fullPath);
                                        await client.sendMessage(replyChatId, media, { caption: rule.response });
                                    } else {
                                        await client.sendMessage(replyChatId, rule.response); // Fallback text
                                    }
                                }
                                
                                // C. Simpan Log Balasan
                                db.query(
                                    `INSERT INTO whatsapp_logs 
                                    (user_id, account_id, recipient_number, message, status, direction) 
                                    VALUES (?, ?, ?, ?, 'success', 'outbound')`,
                                    [ownerId, accountId, replyChatId, `[Auto] ${rule.response}`]
                                );
                                
                                // D. Emit ke Frontend
                                req.app.get('io').emit('wa:new-message', {
                                    accountId,
                                    from: replyChatId,
                                    message: `[Auto] ${rule.response}`,
                                    direction: 'outbound',
                                    status: 'success',
                                    created_at: new Date()
                                });

                            } catch (replyErr) {
                                console.error("[AutoReply] Gagal kirim balasan:", replyErr);
                            }
                            
                            break; // Stop loop setelah 1 match
                        }
                    }
                }
            );
            // ==================================================

        } catch (error) {
            console.error("Error processing inbound message:", error);
        }
    });

    client.on('message_create', async (msg) => {
        // 1. Hanya proses pesan dari kita sendiri
        if (!msg.fromMe) return;
        if (msg.isStatus || msg.to === 'status@broadcast') return;

        // [PERBAIKAN]: Tunda eksekusi selama 1.5 detik (Race Condition Fix)
        // Hal ini memberi waktu bagi API Dashboard untuk menyimpan data ke database terlebih dahulu
        setTimeout(async () => {
            try {
                const chat = await msg.getChat();
                if (!chat) return;

                const unifiedJid = chat.id._serialized; 
                let messageBody = msg.body;
                let chatName = chat.name || msg.to.split('@')[0];
                let mediaPath = null;

                // Cek apakah pesan dengan ID WA ini sudah disimpan ke database oleh Dashboard
                const checkQuery = `SELECT id FROM whatsapp_logs WHERE message_id = ?`;
                
                db.query(checkQuery, [msg.id._serialized], async (err, rows) => {
                    if (err) return console.error("DB Check Error:", err);
                    
                    // JIKA DATA SUDAH ADA DI DB, BATALKAN! (Berarti pesan ini diketik dari Web Dashboard)
                    if (rows.length > 0) return; 

                    // JIKA DATA TIDAK ADA DI DB (Berarti pesan benar-benar diketik fisik dari HP), mari simpan!
                    if (msg.hasMedia) {
                        try {
                            const media = await msg.downloadMedia();
                            if (media) {
                                let extension = media.mimetype ? media.mimetype.split('/')[1].split(';')[0] : '';
                                let fileName = media.filename ? `${Date.now()}-${media.filename}` : `file_${Date.now()}.${extension}`;
                                
                                const uploadDir = path.join(__dirname, '../public/uploads');
                                if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
                                
                                fs.writeFileSync(path.join(uploadDir, fileName), media.data, 'base64');
                                mediaPath = `/uploads/${fileName}`;
                            }
                        } catch (e) { 
                            console.error("Gagal download media dari HP:", e.message); 
                        }
                    }

                    // Simpan ke Database sebagai pesan KELUAR (Sinkronisasi HP)
                    db.query(
                        `INSERT INTO whatsapp_logs 
                         (user_id, account_id, platform, recipient_number, contact_name, message, file_path, status, direction, is_read, message_id) 
                         VALUES (?, ?, 'whatsapp', ?, ?, ?, ?, 'success', 'outbound', 1, ?)`,
                        [ownerId, accountId, unifiedJid, chatName, messageBody, mediaPath, msg.id._serialized]
                    );

                    // Tembak UI Frontend agar layar chat ter-update
                    const io = req.app.get('io');
                    if (io) {
                        io.emit('wa:new-message', {
                            accountId,
                            from: unifiedJid,
                            senderName: chatName,
                            message: messageBody,
                            file_path: mediaPath,
                            direction: 'outbound',
                            status: 'success',
                            created_at: new Date()
                        });
                    }
                });

            } catch (error) {
                console.error("Gagal memproses sinkronisasi pesan dari HP:", error);
            }
        }, 1500); // Delay 1.5 Detik
    });

    client.on('message_ack', async (msg, ack) => {
        /*
            ACK STATUS:
            1 = Server (Centang 1)
            2 = Device (Centang 2 Abu)
            3 = Read (Centang 2 Biru)
            4 = Played (Voice Note diputar)
            -1 = Error
        */
        let statusStr = 'sent';
        if (ack === 1) statusStr = 'sent';
        else if (ack === 2) statusStr = 'delivered';
        else if (ack === 3) statusStr = 'read';
        else if (ack === -1) statusStr = 'failed';

        // Update status di database berdasarkan message_id
        if (msg.id._serialized) {
            db.query(
                `UPDATE whatsapp_logs SET status = ? WHERE message_id = ?`,
                [statusStr, msg.id._serialized]
            );

            // --- TAMBAHAN BARU: Emit sinyal socket agar UI berubah otomatis ---
            const io = req.app.get('io');
            if (io) {
                io.emit('wa:message-ack', {
                    accountId,
                    messageId: msg.id._serialized,
                    status: statusStr
                });
            }
        }
    });

    client.on('message_revoke_everyone', async (after, before) => {
        // 'before' adalah data pesan asli (jika masih ada di memori cache server)
        if (before && before.id && before.id._serialized) {
            const revokedMsgId = before.id._serialized;
            console.log(`[Event] Pesan ditarik. Menghapus log: ${revokedMsgId}`);
            
            // 1. Hapus dari Database
            db.query('DELETE FROM whatsapp_logs WHERE message_id = ?', [revokedMsgId]);
            
            // 2. Beritahu Frontend agar menghapus balon chat secara realtime
            req.app.get('io').emit('wa:message-revoked', { 
                accountId, 
                messageId: revokedMsgId 
            });
        }
    });

    client.initialize();
    clients[sessionName] = client;
}

// INIT WHATSAPP

router.post('/init/:accountId', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    const { accountId } = req.params;

    db.query(
        'SELECT * FROM whatsapp_accounts WHERE id=? AND user_id=?',
        [accountId, req.userId],
        (err, rows) => {
            if (err) return res.status(500).json(err);
            if (!rows.length)
                return res.status(404).json({ message: 'Account not found' });

            initClient(req, accountId);
            res.json({ message: 'Init started' });
        }
    );
});

// --- AGENT MANAGEMENT ROUTES ---
router.get('/agents', auth, (req, res) => {
    // Tambahkan 'status' di select
    db.query('SELECT id, username, role, credits, status, created_at FROM users WHERE parent_id = ?', [req.userId], (err, rows) => {
        if (err) return res.status(500).json(err);
        res.json(rows);
    });
});

// 2. TAMBAHKAN ROUTE BARU: UPDATE STATUS
router.post('/agents/:id/status', auth, (req, res) => {
    const agentId = req.params.id;
    const { status } = req.body; // 'active' atau 'suspended'

    // Validasi input status
    if (!['active', 'suspended'].includes(status)) {
        return res.status(400).json({ message: 'Status tidak valid' });
    }

    // Pastikan hanya update agent milik admin yang login (parent_id = req.userId)
    db.query(
        'UPDATE users SET status = ? WHERE id = ? AND parent_id = ?',
        [status, agentId, req.userId],
        (err, result) => {
            if (err) return res.status(500).json(err);
            if (result.affectedRows === 0) return res.status(404).json({ message: 'Agent tidak ditemukan' });
            
            res.json({ success: true, message: `Status agent berhasil diubah menjadi ${status}` });
        }
    );
});

router.post('/agents', auth, async (req, res) => {
    try {
        const limitCheck = await checkLimit(req.userId, 'team');
        if (!limitCheck.allowed) {
            return res.status(403).json({ message: limitCheck.message });
        }
    } catch (e) {
        return res.status(500).json({ message: 'Gagal cek limit' });
    }
    const { username, password } = req.body;    
    const hash = await bcrypt.hash(password, 10);
    db.query('SELECT * FROM users WHERE username = ?', [username], (err, rows) => {
        if (rows.length) return res.status(400).json({ message: 'Username sudah ada' });
        db.query('INSERT INTO users (username, password, role, parent_id) VALUES (?, ?, "agent", ?)', 
            [username, hash, req.userId], 
            (err) => err ? res.status(500).json(err) : res.json({ success: true })
        );
    });
});

router.delete('/agents/:id', auth, (req, res) => {
    db.query('DELETE FROM users WHERE id = ? AND parent_id = ?', [req.params.id, req.userId], 
        (err) => err ? res.status(500).json(err) : res.json({ success: true })
    );
});

// POST ACCOUNT WA
router.post('/account', auth, async(req, res) => {
    const ownerId = await getStoreId(req.userId);
    const { name } = req.body;
    const userRole = req.user.role; 
    if (userRole === 'agent') {
        return res.status(403).json({ 
            success: false, 
            message: 'Akses Ditolak: Agent tidak diizinkan menambah perangkat!' 
        });
    }
    // --- CEK LIMIT DEVICE ---
    try {
        const limitCheck = await checkLimit(ownerId, 'limit_devices');
        if (!limitCheck.allowed) {
            return res.status(403).json({ success: false, message: limitCheck.message });
        }
    } catch (e) {
        return res.status(500).json({ message: 'Gagal cek limit' });
    }

    db.query(
        'INSERT INTO whatsapp_accounts (user_id, name) VALUES (?, ?)',
        [ownerId, name],
        (err, result) => {
            if (err) return res.status(500).json(err);
            res.json({ message: 'Account created', id: result.insertId });
        }
    );
});

// LIST WHATSAPP ACCOUNTS
router.get('/accounts', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    db.query(
        `SELECT wa.id, wa.name,
                IFNULL(wa.provider, 'unofficial') AS provider,
                wa.display_phone_number,
                IFNULL(ws.status,'init') AS status
         FROM whatsapp_accounts wa
         LEFT JOIN whatsapp_sessions ws 
              ON wa.id = ws.account_id
         WHERE wa.user_id = ?`,
        [ownerId],
        (err, rows) => {
            if (err) return res.status(500).json(err);
            res.json(rows);
        }
    );
});

//LOGOUT 
router.post('/logout/:accountId', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    const userRole = req.user.role; 
    if (userRole === 'agent') {
        return res.status(403).json({ 
            success: false, 
            message: 'Akses Ditolak: Agent tidak diizinkan logout perangkat!' 
        });
    }

    const { accountId } = req.params;
    const sessionName = `wa_${ownerId}_${accountId}`;
    const client = clients[sessionName];
    
    // Proteksi role (tetap pertahankan logika Anda)
    if (req.userRole === 'agent') return res.status(403).json({ message: 'Forbidden' });
    
    if (!client) {
        return res.json({ message: 'Sesi tidak aktif di memori' });
    }

    // Tandai logout manual agar tidak auto-reconnect
    manualLogout.add(sessionName);

    try {
        // Gunakan timeout untuk mencegah proses menggantung jika browser macet
        const logoutPromise = client.logout();
        const timeout = new Promise((_, reject) => 
            setTimeout(() => reject(new Error('Timeout logout')), 8000)
        );

        await Promise.race([logoutPromise, timeout]);
        console.log(`[${sessionName}] Berhasil logout dari WhatsApp`);
    } catch (err) {
        // Abaikan error "Target closed" karena itu berarti browser memang sudah menutup
        console.warn(`[${sessionName}] Logout terinterupsi (Target closed/Timeout):`, err.message);
    } finally {
        // Blok finally menjamin resource dibersihkan apapun yang terjadi
        try {
            if (clients[sessionName]) {
                await client.destroy();
            }
        } catch (destroyErr) {
            console.error(`[${sessionName}] Gagal destroy client:`, destroyErr.message);
        }

        // Hapus dari memori
        delete clients[sessionName];

        // Update database agar status tetap sinkron
        db.query(
            `UPDATE whatsapp_sessions SET status='disconnected' WHERE account_id=?`,
            [accountId]
        );

        // Beritahu frontend via socket
        req.app.get('io').emit('wa:status', {
            accountId,
            status: 'disconnected'
        });

        res.json({ message: 'Logout selesai' });
    }
});
//DELETE SESSION
router.post('/delete/:accountId', auth, (req, res) => {
    const { accountId } = req.params;
    const sessionName = `wa_${req.userId}_${accountId}`;

    // 1️⃣ cek status session
    db.query(
        `SELECT status FROM whatsapp_sessions
         WHERE account_id=? AND user_id=?`,
        [accountId, req.userId],
        (err, rows) => {
            if (err) return res.status(500).json(err);

            if (rows.length && rows[0].status === 'ready') {
                return res.status(400).json({
                    message: 'Disconnect WhatsApp terlebih dahulu'
                });
            }

            // 2️⃣ hapus dari memory (jika ada)
            if (clients[sessionName]) {
                try {
                    clients[sessionName].destroy();
                } catch (e) { }
                delete clients[sessionName];
            }

            // 3️⃣ hapus DB session
            db.query(
                `DELETE FROM whatsapp_sessions
                 WHERE account_id=? AND user_id=?`,
                [accountId, req.userId]
            );

            db.query(
                `DELETE FROM whatsapp_accounts
                 WHERE id=?`,
                [accountId]
            );
            // 4️⃣ hapus folder LocalAuth
            const authPath = path.join(
                __dirname,
                '../.wwebjs_auth',
                sessionName
            );

            if (fs.existsSync(authPath)) {
                fs.rmSync(authPath, { recursive: true, force: true });
            }

            // 5️⃣ emit realtime
            const io = req.app.get('io');
            io.emit('wa:status', {
                accountId,
                status: 'deleted'
            });

            res.json({ message: 'Session berhasil dihapus' });
        }
    );
});

// SEND MESSAGE
// router.post('/send/:accountId', auth, async (req, res) => {
//     const ownerId = await getStoreId(req.userId);
//     const { accountId } = req.params;
//     const { number, message } = req.body;
//     const sessionName = `wa_${ownerId}_${accountId}`;
//     const client = clients[sessionName];

//     // 1. VALIDASI KETERSEDIAAN CLIENT
//     if (!client) {
//         return res.status(400).json({ 
//             message: 'WhatsApp client tidak ditemukan. Silakan init terlebih dahulu.' 
//         });
//     }

//     const hasCredit = await deductCredit(ownerId, 1);
//     if (!hasCredit) {
//         return res.status(402).json({ message: 'Gagal kirim: Sisa Credits tidak mencukupi!' });
//     }
//     // 2. CEK STATUS KONEKSI
//     try {
//         const info = await client.getState();
//         if (info !== 'CONNECTED') {
//             return res.status(400).json({ 
//                 message: 'WhatsApp belum terhubung sepenuhnya. Status: ' + info 
//             });
//         }
//     } catch (stateErr) {
//         // Terkadang getState gagal jika baru init, kita log saja tapi coba lanjut
//         console.warn("Gagal cek state (diabaikan):", stateErr.message);
//     }

//     // 3. VALIDASI INPUT
//     if (!number || !message) {
//         return res.status(400).json({ message: 'Nomor dan pesan wajib diisi' });
//     }

//     // 4. BERSIHKAN NOMOR (Hanya angka)
//     // Hati-hati: Jika input sudah mengandung @g.us, cleaning ini bisa merusaknya
//     // Jadi kita bersihkan HANYA JIKA belum ada suffix
//     let cleanNumber = number;
//     if (!number.includes('@')) {
//         cleanNumber = number.replace(/\D/g, '');
//         if (cleanNumber.length < 10) {
//             return res.status(400).json({ message: 'Format nomor tidak valid' });
//         }
//     }

//     try {
//         // 5. TENTUKAN JID (Personal vs Group)
//         let jid = cleanNumber;
        
//         // Logika Cerdas: Hanya tambahkan suffix jika belum ada
//         if (!cleanNumber.endsWith('@g.us') && !cleanNumber.endsWith('@c.us')) {
//             const isGroup = cleanNumber.includes('-') || cleanNumber.length > 15;
//             jid = isGroup ? `${cleanNumber}@g.us` : `${cleanNumber}@c.us`;
//         }

//         console.log(`Mengirim pesan ke: ${jid} (${accountId})`);
        
//         // 6. KIRIM PESAN DENGAN TIMEOUT (30 Detik)
//         const sendPromise = client.sendMessage(jid, message);
//         const timeoutPromise = new Promise((_, reject) => 
//             setTimeout(() => reject(new Error('Timeout: Pengiriman terlalu lama')), 30000)
//         );

//         await Promise.race([sendPromise, timeoutPromise]);

//         // 7. SIMPAN LOG SUKSES
//         db.query(
//             `INSERT INTO whatsapp_logs 
//              (user_id, account_id, platform, recipient_number, message, status, direction, is_read) 
//              VALUES (?, ?, 'whatsapp', ?, ?, 'success', 'outbound', 1)`,
//             [ownerId, accountId, jid, message], // Simpan JID asli
//             (dbErr) => {
//                 if (dbErr) console.error("Gagal menyimpan log:", dbErr);
//             }
//         );

//         // 8. REALTIME UPDATE KE FRONTEND
//         req.app.get('io')?.emit('wa:new-message', {
//             accountId,
//             from: jid,
//             message: message,
//             direction: 'outbound',
//             status: 'success',
//             created_at: new Date()
//         });

//         // Emit update credit ke frontend (Realtime UI)
//         db.query('SELECT credits FROM users WHERE id = ?', [ownerId], (err, rows) => {
//             if(rows.length) req.app.get('io').emit('wa:credit-update', { userId: ownerId, credits: rows[0].credits });
//         });

//         res.json({ 
//             success: true,
//             message: 'Pesan berhasil dikirim',
//             to: jid
//         });

//     } catch (err) {
//         console.error("❌ Error mengirim pesan:", err.message);

//         // Format Pesan Error User-Friendly
//         let errorMessage = 'Gagal mengirim pesan';
//         if (err.message.includes('Timeout')) errorMessage = 'Timeout: WhatsApp tidak merespons';
//         else if (err.message.includes('not registered')) errorMessage = 'Nomor tidak terdaftar di WhatsApp';
//         else if (err.message.includes('group')) errorMessage = 'Grup tidak ditemukan/Anda bukan admin';

//         // 9. SIMPAN LOG GAGAL
//         db.query(
//             `INSERT INTO whatsapp_logs 
//              (user_id, account_id, platform, recipient_number, message, status, direction, error_message) 
//              VALUES (?, ?, 'whatsapp', ?, ?, 'failed', 'outbound', ?)`,
//             [req.userId, accountId, cleanNumber, message, errorMessage + ': ' + err.message]
//         );

//         db.query('UPDATE users SET credits = credits + 1 WHERE id = ?', [ownerId]);

//         res.status(500).json({ 
//             success: false,
//             message: errorMessage,
//             error: err.message
//         });
//     }
// });

// 3. SEND SINGLE MESSAGE (FIXED)
router.post('/send/:accountId', auth, async (req, res) => {
    const { accountId } = req.params;
    const { number, message } = req.body;
    
    const ownerId = await getStoreId(req.userId);

    // --- DISPATCH: AKUN OFFICIAL (META CLOUD API) ---
    try {
        const officialAccount = await metaCloud.getOfficialAccount(accountId, ownerId);
        if (officialAccount) {
            const cleanTo = metaCloud.normalizeNumber(number);
            const result = await metaCloud.sendText(officialAccount, cleanTo, message);
            db.query(`INSERT INTO whatsapp_logs (user_id, account_id, platform, recipient_number, message, status, direction, is_read, message_id) VALUES (?, ?, 'whatsapp', ?, ?, 'success', 'outbound', 1, ?)`,
                [ownerId, accountId, `${cleanTo}@c.us`, message, result.messageId]);
            return res.json({ success: true, to: cleanTo, provider: 'official' });
        }
    } catch (e) {
        return res.status(500).json({ message: 'Gagal kirim via Cloud API', error: metaCloud.friendlyError(e) });
    }

    const sessionName = getSessionName(ownerId, accountId);
    const client = clients[sessionName];

    if (!client) return res.status(400).json({ message: 'WhatsApp belum READY' });

    // Cek Paket User
    let packageId = 1;
    try {
        const [userRows] = await db.promise().query('SELECT package_id FROM users WHERE id = ?', [ownerId]);
        if (userRows.length > 0) packageId = userRows[0].package_id;
    } catch (e) {}

    try {
        let cleanNumber = number.replace(/\D/g, '');
        let jid = cleanNumber;

        if (!number.includes('@')) {
            if (cleanNumber.startsWith('08')) cleanNumber = '62' + cleanNumber.substring(1);
            if (cleanNumber.length > 15) {
                jid = `${cleanNumber}@g.us`; 
            } else {
                jid = `${cleanNumber}@c.us`; 
                const isRegistered = await client.isRegisteredUser(jid);
                if (!isRegistered) throw new Error('Nomor tidak terdaftar');
            }
        } else {
            jid = number;
        }

        // --- WATERMARK UNTUK FREE TIER ---
        let finalMessage = message;
        if (packageId === 1) {
            finalMessage += "\n\n_~ dikirim via *SebarPesan*_";
        }

        const sentMsg = await client.sendMessage(jid, finalMessage);
        
        db.query(`INSERT INTO whatsapp_logs (user_id, account_id, recipient_number, message, status, direction, message_id) VALUES (?, ?, ?, ?, 'success', 'outbound', ?)`, 
            [ownerId, accountId, jid, finalMessage, sentMsg.id._serialized]);

        res.json({ success: true, to: jid });
    } catch (e) {
        console.error("Gagal kirim:", e.message);
        res.status(500).json({ message: e.message === 't' ? 'Format nomor salah' : 'Gagal kirim', error: e.message });
    }
});

// 3. SEND MEDIA (FIXED)
router.post('/send-media/:accountId', auth, upload.single('file'), async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    const { accountId } = req.params;
    const { number, caption } = req.body;
    
    if (!req.file) return res.status(400).json({ message: 'File tidak ditemukan' });

    // --- DISPATCH: AKUN OFFICIAL (META CLOUD API) ---
    try {
        const officialAccount = await metaCloud.getOfficialAccount(accountId, ownerId);
        if (officialAccount) {
            const fileName = Date.now() + '-' + req.file.originalname.replace(/[^a-zA-Z0-9.]/g, '_');
            const uploadDir = path.join(__dirname, '../public/uploads');
            if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
            fs.writeFileSync(path.join(uploadDir, fileName), req.file.buffer);
            const dbPath = `/uploads/${fileName}`;

            const cleanTo = metaCloud.normalizeNumber(number);
            const result = await metaCloud.sendMediaByUrl(officialAccount, cleanTo, dbPath, req.file.mimetype, caption || '', req.file.originalname);
            db.query(`INSERT INTO whatsapp_logs (user_id, account_id, platform, recipient_number, message, file_path, status, direction, is_read, message_id) VALUES (?, ?, 'whatsapp', ?, ?, ?, 'success', 'outbound', 1, ?)`,
                [ownerId, accountId, `${cleanTo}@c.us`, caption || '', dbPath, result.messageId]);
            return res.json({ message: 'File berhasil dikirim', path: dbPath, provider: 'official' });
        }
    } catch (e) {
        return res.status(500).json({ message: 'Gagal kirim file via Cloud API', error: metaCloud.friendlyError(e) });
    }

    const sessionName = getSessionName(ownerId, accountId);
    const client = clients[sessionName];

    if (!client) return res.status(400).json({ message: 'WhatsApp belum siap' });

    // Cek Paket User
    let packageId = 1;
    try {
        const [userRows] = await db.promise().query('SELECT package_id FROM users WHERE id = ?', [ownerId]);
        if (userRows.length > 0) packageId = userRows[0].package_id;
    } catch (e) {}

    try {
        let cleanNumber = number.replace(/\D/g, '');
        if (cleanNumber.startsWith('08')) cleanNumber = '62' + cleanNumber.substring(1);
        let jid = number.includes('@') ? number : (cleanNumber.length > 15 ? `${cleanNumber}@g.us` : `${cleanNumber}@c.us`);

        const fileName = Date.now() + '-' + req.file.originalname;
        const uploadDir = path.join(__dirname, '../public/uploads');
        if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
        
        const uploadPath = path.join(uploadDir, fileName);
        const dbPath = `/uploads/${fileName}`;

        fs.writeFileSync(uploadPath, req.file.buffer);

        const media = new MessageMedia(req.file.mimetype, req.file.buffer.toString('base64'), req.file.originalname);

        // --- WATERMARK PADA CAPTION MEDIA UNTUK FREE TIER ---
        let finalCaption = caption || '';
        if (packageId === 1) {
            finalCaption += (finalCaption ? "\n\n" : "") + "_~ dikirim via *SebarPesan*_";
        }

        const sentMsg = await client.sendMessage(jid, media, { caption: finalCaption });
        db.query(`INSERT INTO whatsapp_logs (user_id, account_id, platform, recipient_number, message, file_path, status, direction, is_read, message_id) VALUES (?, ?, 'whatsapp', ?, ?, ?, 'success', 'outbound', 1, ?)`,
            [ownerId, accountId, jid, finalCaption, dbPath, sentMsg.id._serialized]);

        res.json({ message: 'File berhasil dikirim', path: dbPath });
    } catch (err) {
        res.status(500).json({ message: 'Gagal kirim file', error: err.message });
    }
});

// ==========================================
// 2. ROUTE: SIMPAN JADWAL BARU
// ==========================================
router.post('/blast/schedule', auth, upload.single('media'), async (req, res) => {    
    try {
        const ownerId = await getStoreId(req.userId);         
        const { accountId, message, scheduleTime } = req.body;
        
        // Parse numbers karena dari FormData dikirim sebagai String JSON
        let numbers = [];
        try { numbers = JSON.parse(req.body.numbers); } catch(e) {}

        if(!accountId || !numbers.length || !scheduleTime) {
            return res.status(400).json({ message: 'Data tidak lengkap (Akun, Nomor, Waktu)' });
        }

        // Penanganan Lampiran File (Attachment)
        let attachmentPath = null;
        if (req.file) {
            const safeName = req.file.originalname.replace(/[^a-zA-Z0-9.]/g, '_');
            const fileName = `${Date.now()}-blast-${safeName}`;
            const uploadDir = path.join(__dirname, '../public/uploads');
            
            if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
            fs.writeFileSync(path.join(uploadDir, fileName), req.file.buffer);
            attachmentPath = `/uploads/${fileName}`;
        }

        // Query Insert ke DB
        const query = `
            INSERT INTO whatsapp_scheduled_blasts 
            (user_id, account_id, numbers, message, schedule_time, status, attachment)
            VALUES (?, ?, ?, ?, ?, 'pending', ?)
        `;

        db.query(query, [ownerId, accountId, JSON.stringify(numbers), message || '', scheduleTime, attachmentPath], (err, result) => {
            if(err) {
                console.error("Gagal simpan jadwal:", err);
                return res.status(500).json({ message: 'Gagal menyimpan ke database' });
            }
            res.json({ success: true, message: 'Jadwal berhasil disimpan', id: result.insertId });
        });
    } catch (error) {
        console.error("Error route schedule:", error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
});

// ==========================================
// 3. ROUTE: LIST JADWAL
// ==========================================
router.get('/blast/scheduled', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId); 
    
    const query = `
        SELECT t1.*, t2.name as account_name 
        FROM whatsapp_scheduled_blasts t1
        LEFT JOIN whatsapp_accounts t2 ON t1.account_id = t2.id
        WHERE t1.user_id = ? 
        ORDER BY t1.schedule_time DESC
    `;
    
    db.query(query, [ownerId], (err, rows) => {
        if(err) return res.status(500).json(err);
        res.json(rows);
    });
});

// ==========================================
// ROUTE: HAPUS JADWAL
// ==========================================
router.delete('/blast/scheduled/:id', auth, async(req, res) => {
    const ownerId = await getStoreId(req.userId); 
    
    db.query('DELETE FROM whatsapp_scheduled_blasts WHERE id = ? AND user_id = ?', [req.params.id, ownerId], (err) => {
        if(err) return res.status(500).json(err);
        res.json({ success: true });
    });
});

// ==========================================
// ROUTE: LAPORAN PENGIRIMAN
// ==========================================
router.get('/blast/report/:id', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    const blastId = req.params.id;

    const query = `
        SELECT recipient_number, status, updated_at, error_message 
        FROM whatsapp_logs 
        WHERE blast_id = ? AND user_id = ?
        ORDER BY id DESC
    `;

    db.query(query, [blastId, ownerId], (err, rows) => {
        if (err) return res.status(500).json(err);
        res.json(rows);
    });
});

// 4. BLAST (INSTAN) DENGAN SMART DELAY PACKAGE
router.post('/blast/:accountId', auth, upload.single('media'), async (req, res) => {
    const { accountId } = req.params;
    const message = req.body.message || '';
    const ownerId = await getStoreId(req.userId);
    
    // Parse numbers dari FormData
    let numbers = [];
    try { numbers = JSON.parse(req.body.numbers); } catch(e) {}

    // --- DISPATCH: BLAST VIA AKUN OFFICIAL (META CLOUD API) ---
    let officialAccount = null;
    try {
        officialAccount = await metaCloud.getOfficialAccount(accountId, ownerId);
    } catch (e) {}

    const sessionName = getSessionName(ownerId, accountId);
    const client = clients[sessionName];

    if (!officialAccount && !client) return res.status(400).json({ message: 'WhatsApp belum READY' });

    const totalCost = numbers.length;
    const hasCredit = await deductCredit(ownerId, totalCost);
    if (!hasCredit) return res.status(402).json({ message: 'Saldo tidak cukup!' });

    if (officialAccount) {
        // Penanganan upload media untuk Cloud API (dikirim via link publik)
        let officialMediaPath = null;
        if (req.file) {
            const safeName = req.file.originalname.replace(/[^a-zA-Z0-9.]/g, '_');
            const fileName = `${Date.now()}-blast-${safeName}`;
            const uploadDir = path.join(__dirname, '../public/uploads');
            if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
            fs.writeFileSync(path.join(uploadDir, fileName), req.file.buffer);
            officialMediaPath = `/uploads/${fileName}`;
        }

        res.json({ message: 'Blast dimulai (Official Cloud API)', total: numbers.length });

        const io = req.app.get('io');
        let processed = 0, successCount = 0, failedCount = 0;

        for (let i = 0; i < numbers.length; i++) {
            const cleanTo = metaCloud.normalizeNumber(numbers[i]);

            // Personalisasi [nama]
            let finalMessage = message;
            if (finalMessage && finalMessage.match(/\[nama\]/gi)) {
                try {
                    const [contactRows] = await db.promise().query("SELECT name, pushname FROM whatsapp_contacts WHERE number = ? AND user_id = ? LIMIT 1", [cleanTo, ownerId]);
                    const contactName = contactRows.length > 0 && contactRows[0].name !== 'Tanpa Nama' ? contactRows[0].name : (contactRows[0]?.pushname || "Kak");
                    finalMessage = finalMessage.replace(/\[nama\]/gi, contactName);
                } catch (e) {}
            }

            try {
                let result;
                if (officialMediaPath) {
                    result = await metaCloud.sendMediaByUrl(officialAccount, cleanTo, officialMediaPath, req.file.mimetype, finalMessage, req.file.originalname);
                } else {
                    result = await metaCloud.sendText(officialAccount, cleanTo, finalMessage);
                }
                successCount++;
                db.query(`INSERT INTO whatsapp_logs (user_id, account_id, platform, recipient_number, message, file_path, status, direction, message_id) VALUES (?, ?, 'whatsapp', ?, ?, ?, 'success', 'outbound', ?)`,
                    [ownerId, accountId, cleanTo, finalMessage, officialMediaPath, result.messageId]);
                io.emit('wa:blast-progress', { accountId, index: ++processed, total: numbers.length, number: numbers[i], status: 'success' });
            } catch (e) {
                failedCount++;
                db.query(`INSERT INTO whatsapp_logs (user_id, account_id, platform, recipient_number, message, status, error_message, direction) VALUES (?, ?, 'whatsapp', ?, ?, 'failed', ?, 'outbound')`,
                    [ownerId, accountId, cleanTo, finalMessage, metaCloud.friendlyError(e)]);
                io.emit('wa:blast-progress', { accountId, index: ++processed, total: numbers.length, number: numbers[i], status: 'failed' });
            }

            // Cloud API resmi: cukup jeda pendek (rate limit Meta, bukan anti-banned)
            if (i < numbers.length - 1) await new Promise(r => setTimeout(r, 1000));
        }

        io.emit('wa:blast-done', { accountId, success: successCount, failed: failedCount, total: numbers.length });
        return;
    }

    // Cek Package ID untuk Watermark & Smart Delay
    let packageId = 1; 
    try {
        const [userRows] = await db.promise().query('SELECT package_id FROM users WHERE id = ?', [ownerId]);
        if (userRows.length > 0) packageId = userRows[0].package_id;
    } catch (e) {}

    // Penanganan Upload File Media
    let mediaObj = null;
    let dbMediaPath = null;
    if (req.file) {
        const safeName = req.file.originalname.replace(/[^a-zA-Z0-9.]/g, '_');
        const fileName = `${Date.now()}-blast-${safeName}`;
        const uploadDir = path.join(__dirname, '../public/uploads');
        if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
        
        fs.writeFileSync(path.join(uploadDir, fileName), req.file.buffer);
        dbMediaPath = `/uploads/${fileName}`;
        mediaObj = new MessageMedia(req.file.mimetype, req.file.buffer.toString('base64'), req.file.originalname);
    }

    res.json({ message: 'Blast dimulai', total: numbers.length });

    const io = req.app.get('io');
    let processed = 0, successCount = 0, failedCount = 0;

    for (let i = 0; i < numbers.length; i++) {
        let cleanNumber = numbers[i].replace(/\D/g, '');
        if (cleanNumber.startsWith('08')) cleanNumber = '62' + cleanNumber.substring(1);
        const jid = cleanNumber.includes('@') ? cleanNumber : `${cleanNumber}@c.us`;

        // Logika Replace [nama] & Watermark
        let finalMessage = message;
        if (finalMessage && finalMessage.match(/\[nama\]/gi)) {
            const [contactRows] = await db.promise().query("SELECT name, pushname FROM whatsapp_contacts WHERE number = ? AND user_id = ? LIMIT 1", [cleanNumber, ownerId]);
            let contactName = contactRows.length > 0 && contactRows[0].name !== 'Tanpa Nama' ? contactRows[0].name : (contactRows[0]?.pushname || "Kak");
            finalMessage = finalMessage.replace(/\[nama\]/gi, contactName);
        }
        if (packageId === 1) finalMessage += (finalMessage ? "\n\n" : "") + "_~ Pesan ini dikirim via *SebarPesan*_";

        // EKSEKUSI KIRIM
        try {
            let sentMsg;
            if (mediaObj) {
                sentMsg = await client.sendMessage(jid, mediaObj, { caption: finalMessage });
            } else {
                sentMsg = await client.sendMessage(jid, finalMessage);
            }
            successCount++;
            db.query(`INSERT INTO whatsapp_logs (user_id, account_id, recipient_number, message, file_path, status, direction, message_id) VALUES (?, ?, ?, ?, ?, 'success', 'outbound', ?)`, 
                [ownerId, accountId, cleanNumber, finalMessage, dbMediaPath, sentMsg.id._serialized]); 
            io.emit('wa:blast-progress', { accountId, index: ++processed, total: numbers.length, number: numbers[i], status: 'success' });
        } catch (e) {
            failedCount++;
            db.query(`INSERT INTO whatsapp_logs (user_id, account_id, recipient_number, message, status, error_message, direction) VALUES (?, ?, ?, ?, 'failed', ?, 'outbound')`, 
                [ownerId, accountId, cleanNumber, finalMessage, e.message]);
            io.emit('wa:blast-progress', { accountId, index: ++processed, total: numbers.length, number: numbers[i], status: 'failed' });
        }

        // Smart Delay
        if (i < numbers.length - 1) {
            let dynamicDelay = packageId === 1 ? [60000, 120000, 180000][Math.floor(Math.random() * 3)] : [5000, 10000, 15000][Math.floor(Math.random() * 3)];
            await new Promise(r => setTimeout(r, dynamicDelay));
        }
    }
    
    io.emit('wa:blast-done', { accountId, success: successCount, failed: failedCount, total: numbers.length });
});

// ==========================================
// ROUTE: KIRIM REAKSI (REACTION) PESAN
// ==========================================
router.post('/message/:accountId/react', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    const { accountId } = req.params;
    const { messageId, emoji } = req.body;

    const sessionName = getSessionName(ownerId, accountId);
    const client = clients[sessionName];

    if (!client) return res.status(400).json({ message: 'WhatsApp belum terhubung' });

    try {
        // Cari pesan berdasarkan ID di memori WhatsApp
        const msg = await client.getMessageById(messageId);
        if (msg) {
            // Kirim reaksi (jika emoji kosong string '', maka reaksi akan dihapus)
            await msg.react(emoji);
            res.json({ success: true, message: 'Reaksi terkirim' });
        } else {
            res.status(404).json({ success: false, message: 'Pesan sudah tidak ada di sistem WA' });
        }
    } catch (error) {
        console.error('Gagal mengirim reaksi:', error);
        res.status(500).json({ success: false, message: 'Gagal mengirim reaksi: ' + error.message });
    }
});

// ==========================================
// ROUTE: STAR / UNSTAR PESAN (PESAN BERBINTANG)
// ==========================================
router.post('/message/:accountId/star', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    const { accountId } = req.params;
    const { messageId, isStar } = req.body;

    const sessionName = getSessionName(ownerId, accountId);
    const client = clients[sessionName];

    if (!client) return res.status(400).json({ message: 'WhatsApp belum terhubung' });

    try {
        const msg = await client.getMessageById(messageId);
        if (msg) {
            if (isStar) await msg.star();
            else await msg.unstar();
            res.json({ success: true, message: isStar ? 'Pesan diberi bintang ⭐' : 'Bintang dihapus' });
        } else {
            res.status(404).json({ success: false, message: 'Pesan tidak ditemukan di sistem' });
        }
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// ==========================================
// ROUTE: PIN / UNPIN PESAN (SEMATKAN PESAN)
// ==========================================
router.post('/message/:accountId/pin', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    const { accountId } = req.params;
    const { messageId, duration } = req.body; // duration dalam detik

    const sessionName = getSessionName(ownerId, accountId);
    const client = clients[sessionName];

    if (!client) return res.status(400).json({ message: 'WhatsApp belum terhubung' });

    try {
        const msg = await client.getMessageById(messageId);
        if (msg) {
            if (duration > 0) {
                await msg.pin(duration);
                res.json({ success: true, message: 'Pesan berhasil disematkan 📌' });
            } else {
                await msg.unpin();
                res.json({ success: true, message: 'Sematkan pesan dilepas' });
            }
        } else {
            res.status(404).json({ success: false, message: 'Pesan tidak ditemukan di sistem' });
        }
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// ROUTE: HAPUS / TARIK PESAN DARI WHATSAPP
router.delete('/message/:accountId/:messageId', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    const { accountId, messageId } = req.params;
    
    // Parameter revoke: true (Tarik pesan/Delete for Everyone), false (Delete for Me)
    const revoke = req.query.revoke === 'true'; 

    const sessionName = getSessionName(ownerId, accountId);
    const client = clients[sessionName];

    if (!client) return res.status(400).json({ message: 'WhatsApp belum terhubung' });

    try {
        // 1. Cari objek pesan langsung dari memori WhatsApp
        const msg = await client.getMessageById(messageId);
        
        if (msg) {
            // 2. Eksekusi perintah hapus ke server WhatsApp
            await msg.delete(revoke);

            // 3. Hapus juga log-nya dari database MySQL kita
            db.query('DELETE FROM whatsapp_logs WHERE message_id = ?', [messageId]);

            res.json({ success: true, message: revoke ? 'Pesan berhasil ditarik' : 'Pesan berhasil dihapus' });
        } else {
            // Jika pesan sudah terlalu lama dan tidak ada di cache WA Web
            // Tetap hapus dari database kita
            db.query('DELETE FROM whatsapp_logs WHERE message_id = ?', [messageId]);
            res.json({ success: true, message: 'Pesan dihapus dari database lokal (tidak ditemukan di WhatsApp)' });
        }
    } catch (error) {
        console.error('Gagal menghapus pesan:', error);
        res.status(500).json({ success: false, message: 'Gagal menghapus pesan: ' + error.message });
    }
});

// GET CLIENT STATUS (untuk debugging)
router.get('/status/:accountId', auth, async (req, res) => {
    const { accountId } = req.params;
    const sessionName = `wa_${req.userId}_${accountId}`;
    const client = clients[sessionName];

    if (!client) {
        return res.json({
            exists: false,
            message: 'Client tidak ditemukan di memory'
        });
    }

    try {
        const state = await client.getState();
        const info = await client.info;
        
        return res.json({
            exists: true,
            state: state,
            isConnected: state === 'CONNECTED',
            info: info || 'No info available',
            sessionName: sessionName,
            puppeteer: client.pupPage ? 'Browser aktif' : 'Browser tidak aktif'
        });
    } catch (err) {
        return res.json({
            exists: true,
            state: 'ERROR',
            error: err.message,
            sessionName: sessionName
        });
    }
});

router.post('/blast/:jobId/pause', auth, (req, res) => {
    blastJobs[req.params.jobId].status = 'paused';
    res.json({ ok: true });
});

router.post('/blast/:jobId/resume', auth, (req, res) => {
    blastJobs[req.params.jobId].status = 'running';
    res.json({ ok: true });
});

router.post('/blast/:jobId/stop', auth, (req, res) => {
    blastJobs[req.params.jobId].status = 'stopped';
    res.json({ ok: true });
});

// TOP UP CREDITS
router.post('/credits/topup', auth, (req, res) => {
    // Hanya Admin yang boleh topup (cek role di auth middleware/disini)
    // if (req.user.role !== 'admin') return res.status(403).json({message: 'Forbidden'});

    const { userId, amount } = req.body;
    db.query('UPDATE users SET credits = credits + ? WHERE id = ?', [amount, userId], (err) => {
        if (err) return res.status(500).json(err);
        res.json({ success: true, message: 'Topup berhasil' });
    });
});

//GET LOG CHAT
router.get('/logs/summary', auth, async (req, res) => {
    try {
        const ownerId = await getStoreId(req.userId);

        // 1. Ambil data chat yang valid (hanya yang benar-benar ada percakapan)
        const query = `
            SELECT 
                t1.id,
                t1.platform, 
                t1.recipient_number, 
                t1.message, 
                t1.direction, 
                t1.account_id,
                t1.contact_name,
                t1.created_at,
                t1.is_read,
                t1.file_path,
                -- Hitung unread count hanya untuk pesan inbound yang belum dibaca
                SUM(CASE WHEN t2.direction = 'inbound' AND t2.is_read = 0 THEN 1 ELSE 0 END) as unread_count,
                -- Ambil pesan terakhir untuk preview (bukan pesan sistem)
                SUBSTRING_INDEX(GROUP_CONCAT(
                    CASE 
                        WHEN t2.message NOT LIKE '%pesan otomatis dari sistem%' 
                        AND t2.message NOT LIKE '%BEGIN:VCARD%'
                        THEN t2.message 
                        ELSE NULL 
                    END 
                    ORDER BY t2.created_at DESC SEPARATOR '|||'
                ), '|||', 1) as last_message,
                -- Cek apakah benar-benar ada percakapan
                COUNT(t2.id) as total_messages
            FROM whatsapp_logs t1
            INNER JOIN whatsapp_logs t2 ON t1.recipient_number = t2.recipient_number 
                AND t1.account_id = t2.account_id
            WHERE t1.id IN (
                SELECT MAX(id) FROM whatsapp_logs 
                WHERE user_id = ? 
                  -- FILTER DISINI AGAR QUERY LEBIH RINGAN DAN TIDAK AMBIGU
                  AND recipient_number NOT LIKE '%@newsletter%' 
                  AND recipient_number NOT LIKE '%@broadcast%'
                  AND recipient_number NOT LIKE '%@lid%'
                  AND recipient_number NOT LIKE '0@%'
                GROUP BY recipient_number, account_id
            )
            AND t2.user_id = ?
            GROUP BY t1.id, t1.platform, t1.recipient_number, t1.message, t1.direction, 
                     t1.account_id, t1.contact_name, t1.created_at, t1.is_read, t1.file_path
            HAVING total_messages > 0
            ORDER BY t1.created_at DESC`;

        db.query(query, [ownerId, ownerId], (err, rows) => {
            if (err) return res.status(500).json(err);

            // Filter dan format hasil
            const chatMap = new Map();

            for (const chat of rows) {
                // Abaikan pesan yang hanya berisi pesan sistem
                if (chat.message && chat.message.includes('pesan otomatis dari sistem')) {
                    continue;
                }

                // Normalisasi nomor
                let cleanNumber = chat.recipient_number.replace(/\D/g, '');
                if (cleanNumber.startsWith('08')) {
                    cleanNumber = '62' + cleanNumber.substring(1);
                }

                const uniqueKey = `${chat.account_id}_${cleanNumber}`;

                if (!chatMap.has(uniqueKey)) {
                    chatMap.set(uniqueKey, {
                        ...chat,
                        clean_number: cleanNumber,
                        // Gunakan last_message untuk preview jika ada
                        display_message: chat.last_message || chat.message
                    });
                } else {
                    const existingChat = chatMap.get(uniqueKey);
                    
                    // Update unread count
                    existingChat.unread_count += chat.unread_count || 0;
                    
                    // Update jika ada pesan yang lebih baru
                    if (new Date(chat.created_at) > new Date(existingChat.created_at)) {
                        existingChat.created_at = chat.created_at;
                        existingChat.display_message = chat.last_message || chat.message;
                    }
                }
            }

            // Konversi ke array dan filter lagi
            const uniqueChats = Array.from(chatMap.values())
                .filter(chat => {
                    // Hanya tampilkan chat yang memiliki pesan valid
                    return chat.display_message && 
                           !chat.display_message.includes('BEGIN:VCARD') &&
                           chat.total_messages > 0;
                })
                .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

            res.json(uniqueChats);
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Error fetching summary' });
    }
});

router.post('/logs/read/:number', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    const { number } = req.params;
    db.query(
        `UPDATE whatsapp_logs SET is_read = 1 
         WHERE user_id = ? AND recipient_number = ? AND direction = 'inbound'`,
        [ownerId, number],
        (err) => {
            if (err) return res.status(500).json(err);
            res.json({ message: 'Marked as read' });
        }
    );
});

// 2. Ambil detail pesan untuk nomor tertentu
router.get('/logs/:number', auth, async (req, res) => { // Tambahkan async
    try {
        // PERBAIKAN: Gunakan ownerId, bukan req.userId
        // Agar Agent bisa membaca chat milik Owner/Bos
        const ownerId = await getStoreId(req.userId); 
        const { number } = req.params;

        db.query(
            `SELECT * FROM whatsapp_logs 
             WHERE user_id = ? AND recipient_number = ?
             ORDER BY created_at ASC`,
            [ownerId, number], // Gunakan ownerId disini
            (err, rows) => {
                if (err) return res.status(500).json(err);
                res.json(rows);
            }
        );
    } catch (error) {
        return res.status(500).json({ message: 'Error retrieving logs', error });
    }
});

// FITUR GRAB CONTACTS
router.post('/grab-contacts/:accountId', auth, async (req, res) => {
    const { accountId } = req.params;
    // Gunakan ownerId untuk pengecekan limit & penyimpanan database
    const ownerId = await getStoreId(req.userId); 
    
    // Pastikan sessionName sesuai dengan logic login Anda (req.userId atau ownerId)
    // Di sini saya ikuti default pattern sebelumnya:
    const sessionName = `wa_${req.userId}_${accountId}`; 
    const client = clients[sessionName];

    if (!client) {
        return res.status(400).json({ message: 'WhatsApp belum READY' });
    }

    try {
        // 1. Ambil kontak dari WhatsApp Client
        const contacts = await client.getContacts();

        // 2. Filter kontak yang valid
        const validContacts = contacts.filter(c => 
            c.id._serialized && 
            !c.isMe && 
            !c.isBlocked &&
            c.id.server === 'c.us'
        );

        if (validContacts.length === 0) {
            return res.json({ message: 'Tidak ada kontak ditemukan di WhatsApp', total: 0 });
        }

        // 3. Cek Limit & Usage di Database
        const limits = await new Promise((resolve, reject) => {
            const query = `
                SELECT p.limit_contacts, 
                       (SELECT COUNT(*) FROM whatsapp_contacts WHERE user_id = u.id) as used 
                FROM users u 
                JOIN packages p ON u.package_id = p.id 
                WHERE u.id = ?`;
            
            db.query(query, [ownerId], (err, rows) => {
                if (err) reject(err);
                else resolve(rows[0] || { limit_contacts: 0, used: 0 });
            });
        });

        const limit = limits.limit_contacts;
        const used = limits.used;
        
        // Handle Unlimited (-1) atau Hitung Sisa
        let remaining = (limit === -1) ? 999999999 : (limit - used);

        // Jika kuota sudah habis total
        if (remaining <= 0) {
            return res.status(403).json({ 
                message: `Kuota kontak penuh! (Terpakai: ${used} / Limit: ${limit}). Upgrade paket untuk menyimpan lebih banyak.` 
            });
        }

        // 4. Potong array kontak sesuai sisa kuota (Slice)
        // Jika kontak yg diambil 500, tapi sisa kuota 100, maka ambil 100 pertama saja
        const contactsToSave = validContacts.slice(0, remaining);

        // 5. Siapkan data untuk Bulk Insert
        const values = contactsToSave.map(c => [
            ownerId, // Simpan atas nama Owner
            accountId,
            c.number, 
            c.name || c.pushname || c.number, 
            c.pushname || null, 
            c.isGroup ? 'group' : 'user'
        ]);

        // 6. Eksekusi Query Insert
        if (values.length > 0) {
            const query = `
                INSERT INTO whatsapp_contacts 
                (user_id, account_id, number, name, pushname, type) 
                VALUES ?
                ON DUPLICATE KEY UPDATE 
                name = VALUES(name), 
                pushname = VALUES(pushname)`;

            db.query(query, [values], (err, result) => {
                if (err) {
                    console.error("Gagal simpan kontak:", err);
                    return res.status(500).json({ message: 'Gagal menyimpan ke database', error: err.message });
                }

                // 7. Kirim Response Lengkap
                res.json({ 
                    success: true,
                    message: 'Proses grab kontak selesai', 
                    total_found: validContacts.length,       // Total yg ada di HP
                    saved: contactsToSave.length,            // Yg berhasil disimpan (masuk kuota)
                    skipped: validContacts.length - contactsToSave.length, // Yg dilewati
                    quota_remaining: (limit === -1) ? 'Unlimited' : (remaining - contactsToSave.length),
                    note: (limit !== -1 && contactsToSave.length < validContacts.length) 
                          ? '⚠️ Sebagian kontak tidak disimpan karena limit paket tercapai.' 
                          : ''
                });
            });
        } else {
            res.json({ message: 'Tidak ada kontak baru yang perlu disimpan.' });
        }

    } catch (err) {
        console.error("Error grab contacts:", err);
        res.status(500).json({ message: 'Terjadi kesalahan saat mengambil kontak', error: err.message });
    }
});

router.post('/grab-groups/:accountId', auth, async (req, res) => {
    const { accountId } = req.params;
    const sessionName = `wa_${req.userId}_${accountId}`;
    const client = clients[sessionName];

    if (!client) {
        return res.status(400).json({ message: 'WhatsApp belum READY' });
    }

    try {
        // 1. Ambil semua chat yang aktif
        const chats = await client.getChats();
        
        // 2. Filter hanya yang bertipe GRUP
        const groups = chats.filter(c => c.isGroup);

        if (groups.length === 0) {
            return res.json({ message: 'Tidak ada grup ditemukan', total: 0 });
        }

        // 3. Siapkan data untuk Bulk Insert
        // Format: [user_id, account_id, number(ID Grup), name, pushname(null), type]
        const values = groups.map(g => [
            req.userId,
            accountId,
            g.id._serialized, // ID Grup (contoh: 120363...@g.us)
            g.name || 'Tanpa Nama', // Nama Grup
            null, // Pushname tidak ada untuk grup
            'group' // Set tipe sebagai GROUP
        ]);

        // 4. Simpan ke Database
        const query = `
            INSERT INTO whatsapp_contacts 
            (user_id, account_id, number, name, pushname, type) 
            VALUES ?
            ON DUPLICATE KEY UPDATE 
            name = VALUES(name), 
            type = 'group'`;

        db.query(query, [values], (err, result) => {
            if (err) {
                console.error("Gagal simpan grup:", err);
                return res.status(500).json({ message: 'Gagal menyimpan grup', error: err.message });
            }

            res.json({ 
                message: 'Berhasil grab grup', 
                total_grabbed: groups.length,
                inserted_or_updated: result.affectedRows 
            });
        });

    } catch (err) {
        console.error("Error grab groups:", err);
        res.status(500).json({ message: 'Terjadi kesalahan saat mengambil grup', error: err.message });
    }
});

router.post('/grab-group-members/:accountId', auth, async (req, res) => {
    const { accountId } = req.params;
    const { groupId } = req.body; // Menerima ID Grup dari frontend
    
    const ownerId = await getStoreId(req.userId); 
    const sessionName = `wa_${req.userId}_${accountId}`; 
    const client = clients[sessionName];

    if (!client) {
        return res.status(400).json({ message: 'WhatsApp belum READY' });
    }

    if (!groupId) {
        return res.status(400).json({ message: 'ID Grup tidak valid' });
    }

    try {
        // 1. Ambil objek chat Grup berdasarkan ID
        const chat = await client.getChatById(groupId);
        if (!chat || !chat.isGroup) {
            return res.status(404).json({ message: 'Grup tidak ditemukan di WhatsApp Anda' });
        }

        // 2. Ambil daftar participant (anggota)
        const participants = chat.participants;
        if (!participants || participants.length === 0) {
            return res.json({ message: 'Tidak ada anggota di grup ini', total: 0 });
        }

        // 3. Cek Limit & Usage di Database (Sama seperti logika grab contact biasa)
        const limits = await new Promise((resolve, reject) => {
            const query = `
                SELECT p.limit_contacts, 
                       (SELECT COUNT(*) FROM whatsapp_contacts WHERE user_id = u.id) as used 
                FROM users u 
                JOIN packages p ON u.package_id = p.id 
                WHERE u.id = ?`;
            
            db.query(query, [ownerId], (err, rows) => {
                if (err) reject(err);
                else resolve(rows[0] || { limit_contacts: 0, used: 0 });
            });
        });

        const limit = limits.limit_contacts;
        const used = limits.used;
        let remaining = (limit === -1) ? 999999999 : (limit - used);

        if (remaining <= 0) {
            return res.status(403).json({ 
                message: `Kuota kontak penuh! (Terpakai: ${used} / Limit: ${limit}). Upgrade paket untuk menyimpan lebih banyak.` 
            });
        }

        // 4. Proses Ekstrak Info Kontak Anggota (Kecuali nomor kita sendiri)
        let validContacts = [];
        for (let participant of participants) {
            // Lewati jika itu adalah nomor bot/sendiri
            if (participant.id._serialized === client.info.wid._serialized) continue;

            try {
                // Ambil detail kontak untuk mendapatkan nama/pushname
                const contact = await client.getContactById(participant.id._serialized);
                validContacts.push(contact);
            } catch (e) {
                // Jika gagal getContact, buat objek manual dari ID
                validContacts.push({
                    number: participant.id.user,
                    name: null,
                    pushname: null,
                    isGroup: false
                });
            }
        }

        // 5. Potong array kontak sesuai sisa kuota (Slice)
        const contactsToSave = validContacts.slice(0, remaining);

        // 6. Siapkan data untuk Bulk Insert (Disimpan sebagai 'user' personal)
        const values = contactsToSave.map(c => [
            ownerId, 
            accountId,
            c.number, 
            c.name || c.pushname || c.number, 
            c.pushname || null, 
            'user' // Selalu simpan sebagai user biasa agar bisa di-blast
        ]);

        // 7. Eksekusi Query Insert
        if (values.length > 0) {
            const query = `
                INSERT INTO whatsapp_contacts 
                (user_id, account_id, number, name, pushname, type) 
                VALUES ?
                ON DUPLICATE KEY UPDATE 
                name = VALUES(name), 
                pushname = VALUES(pushname)`;

            db.query(query, [values], (err, result) => {
                if (err) return res.status(500).json({ message: 'Gagal menyimpan ke database', error: err.message });

                res.json({ 
                    success: true,
                    message: `Berhasil mengekstrak anggota dari grup: ${chat.name}`, 
                    total_found: validContacts.length,       
                    saved: contactsToSave.length,            
                    skipped: validContacts.length - contactsToSave.length,
                    quota_remaining: (limit === -1) ? 'Unlimited' : (remaining - contactsToSave.length)
                });
            });
        } else {
            res.json({ message: 'Tidak ada anggota baru yang perlu disimpan.' });
        }

    } catch (err) {
        console.error("Error grab group members:", err);
        res.status(500).json({ message: 'Terjadi kesalahan saat mengambil anggota grup', error: err.message });
    }
});

// API UNTUK MELIHAT KONTAK YANG SUDAH DIGRAB
router.get('/contacts/:accountId', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId); 
    const { accountId } = req.params;
    
    db.query(
        `SELECT number, name, pushname, type FROM whatsapp_contacts 
         WHERE user_id = ? AND account_id = ? 
         ORDER BY name ASC`,
        [ownerId, accountId],
        (err, rows) => {
            if (err) return res.status(500).json(err);
            res.json(rows);
        }
    );
});

router.delete('/contacts/:accountId/:number', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    const { accountId, number } = req.params;
    
    db.query(
        'DELETE FROM whatsapp_contacts WHERE number = ? AND account_id = ? AND user_id = ?', 
        [number, accountId, ownerId], 
        (err) => {
            if (err) return res.status(500).json({ success: false, message: 'Database error', error: err });
            res.json({ success: true, message: 'Kontak berhasil dihapus' });
        }
    );
});

// --- FITUR BARU: BERSIHKAN KONTAK "TANPA NAMA" ---
router.post('/contacts/cleanup', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId); 
    const query = `
        DELETE FROM whatsapp_contacts 
        WHERE (name = 'Tanpa Nama' OR name IS NULL OR name = '') 
        AND type = 'user' -- Hanya hapus user, jangan grup
        AND user_id = ?
    `;
    db.query(query, [ownerId], (err, result) => {
        if (err) return res.status(500).json(err);
        res.json({ message: 'Cleanup berhasil', deleted: result.affectedRows });
    });
});

// --- ENDPOINT IMPORT KONTAK MASSAL ---
router.post('/contacts/import', auth, async (req, res) => {
    try {
        const ownerId = await getStoreId(req.userId);
        const { contacts } = req.body; 

        if (!contacts || !Array.isArray(contacts)) {
            return res.status(400).json({ message: 'Data tidak valid atau kosong' });
        }

        const now = new Date(); // Objek waktu untuk created_at & updated_at

        // MAPPING: Harus ada 8 elemen sesuai urutan query INSERT
        const values = contacts.map(c => [
            ownerId,                            // 1. user_id
            c.account_id || null,               // 2. account_id (bisa null jika tidak ditentukan)
            c.number || c.Nomor || '',          // 3. number
            c.name || c.Nama || 'No Name',      // 4. name
            c.pushname || c.Pushname || '',     // 5. pushname
            c.type || 'user',                // 6. type
            now,                                // 7. created_at
            now                                 // 8. updated_at
        ]);

        // QUERY: Definisi 8 kolom lengkap
        const query = `INSERT INTO whatsapp_contacts
            (user_id, account_id, number, name, pushname, type, created_at, updated_at) 
            VALUES ? 
            ON DUPLICATE KEY UPDATE 
                name = VALUES(name), 
                pushname = VALUES(pushname), 
                type = VALUES(type),
                updated_at = VALUES(updated_at)`;

        db.query(query, [values], (err, result) => {
            if (err) {
                console.error("Database Error (Import):", err);
                // Memberikan detail error SQL agar mudah dilacak jika gagal
                return res.status(500).json({ 
                    success: false, 
                    message: 'Gagal simpan ke database: ' + err.sqlMessage 
                });
            }
            res.json({ 
                success: true, 
                message: `${result.affectedRows} data kontak berhasil diproses` 
            });
        });

    } catch (error) {
        console.error("Error Import Contacts:", error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
});

// --- FITUR BARU: BUAT LABEL/GROUP LIST ---
router.post('/labels', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);         
    const { name } = req.body;
    db.query('INSERT INTO whatsapp_labels (user_id, name) VALUES (?, ?)', [ownerId, name], (err, result) => {
        if (err) return res.status(500).json(err);
        res.json({ id: result.insertId, name });
    });
});

// --- FITUR BARU: AMBIL DAFTAR LABEL ---
router.get('/labels', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);         
    db.query('SELECT * FROM whatsapp_labels WHERE user_id = ?', [ownerId], (err, rows) => {
        if (err) return res.status(500).json(err);
        res.json(rows);
    });
});

// --- FITUR BARU: TAMBAHKAN KONTAK KE LABEL ---
router.post('/labels/:id/add', auth, (req, res) => {
    const labelId = req.params.id;
    const { numbers } = req.body; // Array of numbers

    if (!numbers || numbers.length === 0) return res.status(400).json({ message: 'Tidak ada nomor dipilih' });

    const values = numbers.map(num => [labelId, num]);
    
    db.query(
        'INSERT IGNORE INTO whatsapp_contact_labels (label_id, contact_number) VALUES ?', 
        [values], 
        (err, result) => {
            if (err) return res.status(500).json(err);
            res.json({ message: 'Kontak ditambahkan ke label', added: result.affectedRows });
        }
    );
});

router.delete('/labels/:id', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    // Hapus label (Cascade delete akan otomatis menghapus isi di whatsapp_contact_labels jika di-set di DB)
    // Jika tidak pakai foreign key cascade, kita hapus manual isinya dulu:
    db.query('DELETE FROM whatsapp_contact_labels WHERE label_id = ?', [req.params.id]); 
    
    db.query('DELETE FROM whatsapp_labels WHERE id = ? AND user_id = ?', [req.params.id, ownerId], (err, result) => {
        if (err) return res.status(500).json(err);
        res.json({ success: true, message: 'List berhasil dihapus' });
    });
});

// --- MANAJEMEN LABEL: LIHAT ANGGOTA LIST ---
router.get('/labels/:id/members', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    const labelId = req.params.id;

    // Join ke tabel contacts untuk mendapatkan nama (jika ada)
    const query = `
                SELECT t1.contact_number, MAX(t2.name) as name, MAX(t2.pushname) as pushname 
                FROM whatsapp_contact_labels t1
                LEFT JOIN whatsapp_contacts t2 ON t1.contact_number = t2.number AND t2.user_id = ?
                WHERE t1.label_id = ?
                GROUP BY t1.contact_number`;

    db.query(query, [ownerId, labelId], (err, rows) => {
        if (err) return res.status(500).json(err);
        res.json(rows);
    });
});

router.put('/labels/:id', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    const { name } = req.body;

    if (!name) return res.status(400).json({ message: 'Nama tidak boleh kosong' });

    db.query(
        'UPDATE whatsapp_labels SET name = ? WHERE id = ? AND user_id = ?', 
        [name, req.params.id, ownerId], 
        (err, result) => {
            if (err) return res.status(500).json(err);
            res.json({ success: true, message: 'Nama list diperbarui' });
        }
    );
});

// --- MANAJEMEN LABEL: HAPUS ANGGOTA DARI LIST ---
router.delete('/labels/:id/members/:number', auth, (req, res) => {
    const { id, number } = req.params;
    
    db.query(
        'DELETE FROM whatsapp_contact_labels WHERE label_id = ? AND contact_number = ?', 
        [id, number], 
        (err, result) => {
            if (err) return res.status(500).json(err);
            res.json({ success: true, message: 'Kontak dihapus dari list' });
        }
    );
});

// ---- PAKET LAYANAN  ------
router.get('/packages', (req, res) => {
    const query = `
        SELECT p.*, 
               CONCAT('[', GROUP_CONCAT(JSON_OBJECT(
                   'id', pf.id, 
                   'text', pf.feature_text, 
                   'active', pf.is_active
               ) ORDER BY pf.sort_order ASC), ']') as features
        FROM packages p
        LEFT JOIN package_features pf ON p.id = pf.package_id
        GROUP BY p.id
        ORDER BY p.id ASC
    `;
    
    db.query(query, (err, rows) => {
        if (err) {
            console.error(err); // Log error agar terlihat di terminal
            return res.status(500).json({ message: 'Database Error', error: err.code });
        }

        // Parsing JSON string dari SQL manual
        const results = rows.map(row => {
            let features = [];
            try {
                // Cek jika features null atau string kosong
                if (row.features) {
                    features = JSON.parse(row.features);
                }
            } catch (e) {
                console.error("JSON Parse Error:", e);
                features = [];
            }

            return {
                ...row,
                features: features
            };
        });

        res.json(results);
    });
});

// Contoh di route update user oleh Admin
router.put('/users/:id/package', auth, (req, res) => {
    const { packageId } = req.body;
    
    db.query(
        'UPDATE users SET package_id = ? WHERE id = ?', 
        [packageId, req.params.id], 
        (err) => {
            if (err) return res.status(500).json(err);
            res.json({ success: true, message: 'Paket user berhasil diupdate' });
        }
    );
});


// ==========================================
// MODUL MANAJEMEN API KEY (UI)
// ==========================================
// 1. BUAT API KEY BARU
router.post('/api-keys', auth, async (req, res) => {
    try {
        const ownerId = await getStoreId(req.userId);
        const { accountId } = req.body;

        if (!accountId) return res.status(400).json({ message: 'Pilih Akun WhatsApp terlebih dahulu' });

        // Cek Limit API Slot dari Paket
        const limit = await checkLimit(ownerId, 'api');
        if (!limit.allowed) return res.status(403).json({ message: limit.message });

        // Generate API Key Acak yang Aman (Contoh: gw_abc123def456...)
        const apiKey = 'gw_' + crypto.randomBytes(24).toString('hex');

        db.query(
            'INSERT INTO api_keys (user_id, account_id, api_key) VALUES (?, ?, ?)', 
            [ownerId, accountId, apiKey], 
            (err) => {
                if (err) return res.status(500).json({ message: 'Gagal membuat API Key' });
                res.json({ success: true, message: 'API Key berhasil dibuat' });
            }
        );
    } catch (error) {
        res.status(500).json({ message: 'Internal Server Error' });
    }
});

// 2. LIHAT DAFTAR API KEY
router.get('/api-keys', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    const query = `
        SELECT k.id, k.api_key, k.created_at, a.name as account_name 
        FROM api_keys k 
        JOIN whatsapp_accounts a ON k.account_id = a.id 
        WHERE k.user_id = ?
        ORDER BY k.created_at DESC
    `;
    db.query(query, [ownerId], (err, rows) => {
        if (err) return res.status(500).json(err);
        res.json(rows);
    });
});

// 3. HAPUS API KEY
router.delete('/api-keys/:id', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    db.query('DELETE FROM api_keys WHERE id = ? AND user_id = ?', [req.params.id, ownerId], (err) => {
        if (err) return res.status(500).json(err);
        res.json({ success: true });
    });
});

// ==========================================
// 🔥 ENDPOINT REST API EXTERNAL 🔥
// (Ini yang dipanggil dari website/aplikasi luar tanpa login)
// ==========================================

router.post('/v1/send-message', async (req, res) => {
    // Tangkap API Key dari Header
    const apiKey = req.headers['x-api-key'];
    const { number, message } = req.body;

    // 1. Validasi Input
    if (!apiKey) return res.status(401).json({ status: false, message: 'Unauthorized: Header x-api-key tidak ditemukan' });
    if (!number || !message) return res.status(400).json({ status: false, message: 'Parameter number dan message wajib diisi' });

    // 2. Cek API Key di Database
    db.query('SELECT user_id, account_id FROM api_keys WHERE api_key = ?', [apiKey], async (err, rows) => {
        if (err || rows.length === 0) {
            return res.status(401).json({ status: false, message: 'Unauthorized: API Key tidak valid' });
        }

        const ownerId = rows[0].user_id;
        const accountId = rows[0].account_id;

        // --- DISPATCH: AKUN OFFICIAL (META CLOUD API) ---
        let officialAccount = null;
        try {
            officialAccount = await metaCloud.getOfficialAccount(accountId, ownerId);
        } catch (e) {}

        const sessionName = `wa_${ownerId}_${accountId}`;
        const client = clients[sessionName];

        // 3. Cek Status WhatsApp
        if (!officialAccount && !client) {
            return res.status(503).json({ status: false, message: 'Service Unavailable: WhatsApp belum discan/offline' });
        }

        // 4. Potong Saldo (Credits)
        const hasCredit = await deductCredit(ownerId, 1);
        if (!hasCredit) {
            return res.status(402).json({ status: false, message: 'Payment Required: Saldo credits Anda habis' });
        }

        if (officialAccount) {
            try {
                const cleanTo = metaCloud.normalizeNumber(number);
                const result = await metaCloud.sendText(officialAccount, cleanTo, message);

                db.query(
                    `INSERT INTO whatsapp_logs (user_id, account_id, platform, recipient_number, message, status, direction, message_id) VALUES (?, ?, 'whatsapp', ?, ?, 'success', 'outbound', ?)`,
                    [ownerId, accountId, `${cleanTo}@c.us`, message, result.messageId]
                );

                if (req.app.get('io')) {
                    req.app.get('io').emit('wa:new-message', {
                        accountId, from: `${cleanTo}@c.us`, message: message, direction: 'outbound', status: 'success', created_at: new Date()
                    });
                }

                return res.json({
                    status: true,
                    message: 'Pesan berhasil dikirim (Official Cloud API)',
                    data: { to: cleanTo, message_id: result.messageId }
                });
            } catch (error) {
                db.query('UPDATE users SET credits = credits + 1 WHERE id = ?', [ownerId]);
                db.query(
                    `INSERT INTO whatsapp_logs (user_id, account_id, platform, recipient_number, message, status, error_message, direction) VALUES (?, ?, 'whatsapp', ?, ?, 'failed', ?, 'outbound')`,
                    [ownerId, accountId, number, message, metaCloud.friendlyError(error)]
                );
                return res.status(500).json({ status: false, message: 'Gagal mengirim pesan', error: metaCloud.friendlyError(error) });
            }
        }

        try {
            // 5. Format Nomor & Kirim
            let cleanNumber = number.replace(/\D/g, '');
            if (cleanNumber.startsWith('08')) cleanNumber = '62' + cleanNumber.substring(1);
            const jid = cleanNumber.includes('@') ? cleanNumber : (cleanNumber.length > 15 ? `${cleanNumber}@g.us` : `${cleanNumber}@c.us`);

            // Eksekusi Kirim
            const sentMsg = await client.sendMessage(jid, message);

            // 6. Simpan Log Database
            db.query(
                `INSERT INTO whatsapp_logs (user_id, account_id, recipient_number, message, status, direction, message_id) VALUES (?, ?, ?, ?, 'success', 'outbound', ?)`, 
                [ownerId, accountId, jid, message, sentMsg.id._serialized]
            );

            // Emit UI (Opsional agar muncul di Dashboard jika sedang dibuka)
            if (req.app.get('io')) {
                req.app.get('io').emit('wa:new-message', {
                    accountId, from: jid, message: message, direction: 'outbound', status: 'success', created_at: new Date()
                });
            }

            // 7. Response Sukses
            res.json({ 
                status: true, 
                message: 'Pesan berhasil dikirim', 
                data: { to: jid, message_id: sentMsg.id._serialized }
            });

        } catch (error) {
            // Refund Credit jika gagal kirim
            db.query('UPDATE users SET credits = credits + 1 WHERE id = ?', [ownerId]);
            
            // Simpan Log Gagal
            db.query(
                `INSERT INTO whatsapp_logs (user_id, account_id, recipient_number, message, status, error_message, direction) VALUES (?, ?, ?, ?, 'failed', ?, 'outbound')`, 
                [ownerId, accountId, number, message, error.message]
            );

            res.status(500).json({ status: false, message: 'Gagal mengirim pesan', error: error.message });
        }
    });
});

router.get('/link-preview', auth, async (req, res) => {
    const targetUrl = req.query.url;
    if (!targetUrl) return res.status(400).json({ error: 'URL is required' });

    try {
        // Menggunakan fetch bawaan Node.js (Pastikan Node.js versi 18+)
        // Spoofing User-Agent sebagai WhatsApp Bot agar website mau memberikan Meta Image
        const response = await fetch(targetUrl, {
            headers: { 'User-Agent': 'WhatsApp/2.21.12.21 A' },
            timeout: 5000 // Maksimal 5 detik agar server tidak hang
        });
        
        const html = await response.text();
        
        // Regex sederhana untuk mengekstrak <meta property="og:...">
        const getMeta = (prop) => {
            const match = html.match(new RegExp(`<meta[^>]*property=['"]og:${prop}['"][^>]*content=['"]([^'"]+)['"]`, 'i')) ||
                          html.match(new RegExp(`<meta[^>]*content=['"]([^'"]+)['"][^>]*property=['"]og:${prop}['"]`, 'i'));
            return match ? match[1] : null;
        };

        const title = getMeta('title') || html.match(/<title>([^<]*)<\/title>/i)?.[1] || '';
        const description = getMeta('description') || '';
        const image = getMeta('image') || '';

        res.json({ title, description, image, url: targetUrl });
    } catch (e) {
        res.status(500).json({ error: 'Failed to fetch metadata' });
    }
});

// FITUR BARU: GET INFO ANGGOTA GRUP (FIXED EVALUATE ERROR)
router.get('/group-info/:accountId/:groupId', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    const { accountId, groupId } = req.params;
    
    const sessionName = getSessionName(ownerId, accountId);
    const client = clients[sessionName];

    // 1. PERBAIKAN: Gunakan client.info sebagai indikator bahwa WA benar-benar siap
    // Jangan gunakan client.pupPage karena properti internal tersebut seringkali disembunyikan oleh library
    if (!client || !client.info) {
        return res.status(400).json({ error: 'WhatsApp belum siap atau sedang proses restart' });
    }

    try {
        const chat = await client.getChatById(groupId);
        if (!chat || !chat.isGroup) return res.status(404).json({ error: 'Bukan grup' });

        // 2. Batasi cukup 10 peserta pertama saja agar UI cepat merespons dan browser tidak hang
        const participantsToProcess = chat.participants.slice(0, 10); 
        const names = [];
        const myWId = client.info.wid._serialized;

        // 3. Eksekusi secara BERURUTAN (Satu per satu)
        for (const p of participantsToProcess) {
            const pId = p.id._serialized;
            
            // Jika itu adalah nomor bot kita sendiri
            if (pId === myWId) {
                names.push('Anda');
                continue;
            }
            
            try {
                const contact = await client.getContactById(pId);
                if (contact && (contact.name || contact.pushname)) {
                    names.push(contact.name || contact.pushname);
                } else {
                    names.push(`+${p.id.user}`);
                }
            } catch (e) {
                // Fallback aman jika gagal membaca profil
                names.push(`+${p.id.user}`);
            }
        }

        // Jika anggota grup lebih dari 10, tambahkan indikator sisa angkanya
        if (chat.participants.length > 10) {
            names.push(`dan ${chat.participants.length - 10} lainnya...`);
        }

        res.json({ participants: names.join(', ') });
    } catch (error) {
        console.error("Gagal load info grup:", error.message);
        res.status(500).json({ error: 'Gagal memproses data grup' });
    }
});

// FITUR BARU: GET LABEL KONTAK INDIVIDU (UNTUK INBOX)
router.get('/contact-labels/:accountId/:number', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    const { number } = req.params;

    // Bersihkan nomor (hilangkan @c.us) agar cocok dengan database
    const cleanNumber = number.replace(/\D/g, '');

    const query = `
        SELECT l.name 
        FROM whatsapp_contact_labels cl
        JOIN whatsapp_labels l ON cl.label_id = l.id
        WHERE cl.contact_number = ? AND l.user_id = ?
    `;

    db.query(query, [cleanNumber, ownerId], (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        
        // Ekstrak hanya array nama-nama labelnya
        const labels = rows.map(r => r.name);
        res.json({ labels });
    });
});

// 1. TAMBAH AUTO REPLY BARU
router.post('/autoreply', auth, upload.single('media'), async (req, res) => {
    try {
        const ownerId = await getStoreId(req.userId);        
        const { keyword, response, match_type, reply_target, label_id } = req.body;

        // Cek Limit
        try {
            const limit = await checkLimit(ownerId, 'autoreply');
            if (!limit.allowed) return res.status(403).json({ message: limit.message });
        } catch (e) {}

        let replyType = 'text';
        let mediaPath = null;

        // Handle File Upload
        if (req.file) {
            replyType = 'media';
            // Bersihkan nama file dari karakter aneh
            const safeName = req.file.originalname.replace(/[^a-zA-Z0-9.]/g, '_');
            const fileName = `${Date.now()}-${safeName}`;
            const uploadDir = path.join(__dirname, '../public/uploads');
            
            if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
            fs.writeFileSync(path.join(uploadDir, fileName), req.file.buffer);
            mediaPath = `/uploads/${fileName}`;
        }

        // Pastikan target memiliki nilai default sesuai ENUM database ('all', 'personal', 'group')
        const target = reply_target || 'all'; 
        const targetLabel = label_id || null;

        const query = `
            INSERT INTO whatsapp_autoreplies 
            (user_id, keyword, response, match_type, reply_target, reply_type, media_path, label_id) 
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `;
        
        db.query(query, [ownerId, keyword, response, match_type, target, replyType, mediaPath, targetLabel], (err, result) => {
            if (err) {
                console.error("Database Error (Insert Auto Reply):", err);
                return res.status(500).json({ message: 'Database Error', error: err.code });
            }
            res.json({ success: true, message: 'Auto reply disimpan' });
        });

    } catch (error) {
        console.error("Error POST Auto Reply:", error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
});

// 2. LIST AUTO REPLY
router.get('/autoreply', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    db.query('SELECT * FROM whatsapp_autoreplies WHERE user_id = ? ORDER BY created_at DESC', [ownerId], (err, rows) => {
        if (err) return res.status(500).json(err);
        res.json(rows);
    });
});

// 3. EDIT AUTO REPLY (FIXED)
router.put('/autoreply/:id', auth, upload.single('media'), async (req, res) => {
    try {
        const ownerId = await getStoreId(req.userId);
        const { keyword, response, match_type, reply_target, label_id } = req.body;
        const ruleId = req.params.id;

        const target = reply_target || 'all'; 
        const targetLabel = label_id || null;
        let replyType = 'text';
        let mediaPath = null;  
        let query = '';
        let params = [];

        // Cek jika ada file baru diupload
        if (req.file) {
            replyType = 'media';
            const safeName = req.file.originalname.replace(/[^a-zA-Z0-9.]/g, '_');
            const fileName = `${Date.now()}-${safeName}`;
            const uploadDir = path.join(__dirname, '../public/uploads');
            
            if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
            fs.writeFileSync(path.join(uploadDir, fileName), req.file.buffer);
            mediaPath = `/uploads/${fileName}`;

            // Query Update DENGAN Media Baru
            query = `UPDATE whatsapp_autoreplies SET 
                     keyword=?, response=?, match_type=?, reply_target=?, reply_type=?, media_path=?, label_id=? 
                     WHERE id=? AND user_id=?`;
            params = [keyword, response, match_type, target, replyType, mediaPath, targetLabel, ruleId, ownerId];
        } else {
            // Query Update TANPA Mengubah Media (Tetap pakai yang lama)
            query = `UPDATE whatsapp_autoreplies SET 
                     keyword=?, response=?, match_type=?, reply_target=?, label_id=? 
                     WHERE id=? AND user_id=?`;
            params = [keyword, response, match_type, target, targetLabel, ruleId, ownerId];
        }

        db.query(query, params, (err, result) => {
            if (err) {
                console.error("Database Error (Update Auto Reply):", err);
                return res.status(500).json({ message: 'Database Error', error: err.code });
            }
            res.json({ success: true, message: 'Auto reply berhasil diupdate' });
        });
    } catch (error) {
        console.error("Error PUT Auto Reply:", error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
});

// 4. HAPUS AUTO REPLY
router.delete('/autoreply/:id', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    db.query('DELETE FROM whatsapp_autoreplies WHERE id = ? AND user_id = ?', [req.params.id, ownerId], (err) => {
        if (err) return res.status(500).json(err);
        res.json({ success: true });
    });
});

// FITUR: AUTO WARMER V3 (MULTIPLE TASKS SUPPORT)
// ====================================================
const activeWarmers = {}; 
const WARMER_DICTIONARY = require('./warmer_dictionary'); 
const WARMER_DB_PATH = path.join(__dirname, '../data_warmers.json'); // File penyimpan state

// Fungsi untuk Menyimpan Data Warmer ke Harddisk
function saveWarmerState() {
    try {
        const stateToSave = {};
        for (const ownerId in activeWarmers) {
            stateToSave[ownerId] = {};
            for (const jobId in activeWarmers[ownerId]) {
                const job = activeWarmers[ownerId][jobId];
                stateToSave[ownerId][jobId] = {
                    accountIds: job.accountIds,
                    delayMin: job.delayMin,
                    delayMax: job.delayMax,
                    maxConv: job.maxConv,
                    restMins: job.restMins,
                    lang: job.lang,
                    topic: job.topic,
                    count: job.count,
                    activeThread: job.activeThread,
                    activeThreadTurn: job.activeThreadTurn,
                    activeThreadSenderA: job.activeThreadSenderA,
                    activeThreadSenderB: job.activeThreadSenderB
                };
            }
        }
        fs.writeFileSync(WARMER_DB_PATH, JSON.stringify(stateToSave, null, 2));
    } catch (error) {
        console.error("Gagal menyimpan state warmer:", error.message);
    }
}

// Fungsi untuk Memulihkan Data Warmer setelah Restart
function loadWarmerState() {
    try {
        if (fs.existsSync(WARMER_DB_PATH)) {
            const data = JSON.parse(fs.readFileSync(WARMER_DB_PATH, 'utf-8'));
            for (const ownerId in data) {
                activeWarmers[ownerId] = {};
                for (const jobId in data[ownerId]) {
                    activeWarmers[ownerId][jobId] = data[ownerId][jobId];
                    
                    // Resume task otomatis setelah server direstart (delay 10 detik tunggu WA Ready)
                    console.log(`[WARMER] Memulihkan task ${jobId.slice(-4)} dari memori...`);
                    activeWarmers[ownerId][jobId].timer = setTimeout(() => {
                        runWarmerTask(ownerId, jobId, null); // io = null karena berjalan di background saat boot
                    }, 10000);
                }
            }
        }
    } catch (error) {
        console.error("Gagal memuat state warmer:", error.message);
    }
}

function getRandomItem(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

async function runWarmerTask(ownerId, jobId, io) {
    // Berhenti jika task sudah dihapus/dihentikan
    if (!activeWarmers[ownerId] || !activeWarmers[ownerId][jobId]) return;
    const state = activeWarmers[ownerId][jobId];

    try {
        // --- LOGIKA REST MODE ---
        if (state.maxConv > 0 && state.count >= state.maxConv) {
            const restMs = state.restMins * 60 * 1000;
            if (io) io.emit('warmer:log', { ownerId, log: `<span class="text-info fw-bold">[Task ${jobId.slice(-4)}] <i class="fas fa-bed"></i> Memasuki Mode Istirahat selama ${state.restMins} menit...</span>` });
            state.count = 0;
            state.timer = setTimeout(() => {
                if (io) io.emit('warmer:log', { ownerId, log: `<span class="text-success">[Task ${jobId.slice(-4)}] <i class="fas fa-play"></i> Istirahat selesai. Melanjutkan percakapan...</span>` });
                runWarmerTask(ownerId, jobId, io);
            }, restMs);
            return;
        }

        // --- PROSES PERCAKAPAN (A-B-A-B) ---
        if (!state.activeThread || state.activeThread.length === 0) {
            const threadList = WARMER_DICTIONARY[state.lang] && WARMER_DICTIONARY[state.lang][state.topic] ? WARMER_DICTIONARY[state.lang][state.topic] : WARMER_DICTIONARY['id']['general'];
            const randomThread = [...getRandomItem(threadList)]; 
            
            state.activeThreadSenderA = getRandomItem(state.accountIds);
            let receiverId = getRandomItem(state.accountIds);
            while (receiverId === state.activeThreadSenderA && state.accountIds.length > 1) {
                receiverId = getRandomItem(state.accountIds);
            }
            state.activeThreadSenderB = receiverId;
            state.activeThread = randomThread; 
            state.activeThreadTurn = 'A'; 
        }

        const msg = state.activeThread.shift(); 
        
        const senderId = (state.activeThreadTurn === 'A') ? state.activeThreadSenderA : state.activeThreadSenderB;
        const receiverId = (state.activeThreadTurn === 'A') ? state.activeThreadSenderB : state.activeThreadSenderA;

        const senderSession = getSessionName(ownerId, senderId);
        const receiverSession = getSessionName(ownerId, receiverId);
        const clientSender = clients[senderSession];
        const clientReceiver = clients[receiverSession];

        if (clientSender && clientReceiver && clientSender.info && clientReceiver.info) {
            const receiverJid = clientReceiver.info.wid._serialized;            
            await clientSender.sendMessage(receiverJid, msg);
            state.count++;
            saveWarmerState();            
            const timeStr = new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
            const logMsg = `[${timeStr}] <span class="text-warning">[Task ${jobId.slice(-4)}]</span> <b>(${senderId}) ➔ (${receiverId})</b>: "${msg}" <span class="text-muted small">(Pesan ke-${state.count})</span>`;
            
            if (io) io.emit('warmer:log', { ownerId, log: logMsg });

            state.activeThreadTurn = (state.activeThreadTurn === 'A') ? 'B' : 'A';
        }
    } catch (error) {
        if (io) io.emit('warmer:log', { ownerId, log: `<span class="text-danger">[Error Task ${jobId.slice(-4)}] ${error.message}</span>` });
    }

    // --- JEDA ANTAR PESAN ---
    if (activeWarmers[ownerId] && activeWarmers[ownerId][jobId]) {
        const nextDelayMs = Math.floor(Math.random() * (state.delayMax - state.delayMin + 1) + state.delayMin) * 1000;
        state.timer = setTimeout(() => {
            runWarmerTask(ownerId, jobId, io);
        }, nextDelayMs);
    }
}

router.post('/warmer/start', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    const { accountIds, delayMin, delayMax, maxConv, restMins, lang, topic } = req.body;
    const io = req.app.get('io'); 

    if (!accountIds || accountIds.length < 2) return res.status(400).json({ message: 'Pilih minimal 2 akun WhatsApp.' });

    // Buat kontainer jika belum ada
    if (!activeWarmers[ownerId]) activeWarmers[ownerId] = {};

    // Buat Unique Job ID untuk Multiple Tasks
    const jobId = 'wrm_' + Date.now();

    activeWarmers[ownerId][jobId] = {
        accountIds,
        delayMin: parseInt(delayMin),
        delayMax: parseInt(delayMax),
        maxConv: parseInt(maxConv) || 0,
        restMins: parseInt(restMins) || 0,
        lang: lang || 'id',
        topic: topic || 'general',
        count: 0,
        timer: null
    };
    saveWarmerState();
    io.emit('warmer:log', { ownerId, log: `<span class="text-success fw-bold">🚀 Memulai Task [${jobId.slice(-4)}] (Topik: ${topic.toUpperCase()} | Bahasa: ${lang.toUpperCase()})</span>` });

    activeWarmers[ownerId][jobId].timer = setTimeout(() => {
        runWarmerTask(ownerId, jobId, io);
    }, 2000);

    res.json({ success: true, message: 'Auto Warmer dijalankan!', jobId });
});

// ROUTE BARU: Stop dengan Parameter Job ID
router.post('/warmer/stop/:jobId', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    const { jobId } = req.params;
    const io = req.app.get('io');

    if (activeWarmers[ownerId] && activeWarmers[ownerId][jobId]) {
        if (activeWarmers[ownerId][jobId].timer) clearTimeout(activeWarmers[ownerId][jobId].timer);
        delete activeWarmers[ownerId][jobId];
        saveWarmerState();
        io.emit('warmer:log', { ownerId, log: `<span class="text-danger fw-bold">🛑 Task [${jobId.slice(-4)}] telah dihentikan.</span>` });
        res.json({ success: true, message: 'Auto Warmer dihentikan.' });
    } else {
        res.json({ success: false, message: 'Task tidak ditemukan.' });
    }
});

router.get('/warmer/status', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    const jobs = activeWarmers[ownerId] || {};
    
    // Kembalikan semua task yang sedang berjalan
    const runningJobs = Object.keys(jobs).map(k => ({
        jobId: k,
        accountIds: jobs[k].accountIds,
        topic: jobs[k].topic,
        count: jobs[k].count
    }));

    res.json({ isRunning: runningJobs.length > 0, runningJobs });
});

// PENCEGAH ZOMBIE PROCESS CHROME (GRACEFUL SHUTDOWN)
// Menutup semua browser WA saat PM2 di-restart
// ==========================================
const cleanupAndExit = async () => {
    console.log('\n[SERVER] Mematikan aplikasi. Menutup semua sesi browser WhatsApp...');
    const promises = [];
    
    for (const session in clients) {
        if (clients[session]) {
            console.log(`[SERVER] Menutup browser untuk sesi: ${session}`);
            promises.push(clients[session].destroy().catch(() => {}));
        }
    }
    
    // Tunggu maksimal 5 detik agar semua browser tertutup
    const timeout = new Promise((resolve) => setTimeout(resolve, 5000));
    await Promise.race([Promise.all(promises), timeout]);
    
    console.log('[SERVER] Selesai membersihkan browser. Keluar dari proses.');
    process.exit(0);
};

// Tangkap sinyal kill dari terminal atau PM2
process.on('SIGINT', cleanupAndExit);
process.on('SIGTERM', cleanupAndExit);
process.on('SIGUSR2', cleanupAndExit); // Untuk Nodemon

router.clients = clients;
router.initClient = initClient;
loadWarmerState();
// Ekspor tunggal
module.exports = router;