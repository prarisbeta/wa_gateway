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
                    // Format: [Nama Pengirim]: Pesan
                    messageBody = `[${authorName}]: ${messageBody}`;
                    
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
                        if (!msg.body) messageBody += ` 📎 Attachment: ${fileName}`;
                    }
                } catch (e) { console.error("Media error:", e.message); }
            }

            // 1. SIMPAN PESAN MASUK KE DATABASE
            db.query(
                `INSERT INTO whatsapp_logs 
                 (user_id, account_id, platform, recipient_number, contact_name, message, file_path, status, direction, is_read) 
                 VALUES (?, ?, 'whatsapp', ?, ?, ?, ?, 'success', 'inbound', 0)`,
                [ownerId, accountId, msg.from, chatName, messageBody, mediaPath]
            );

            // 2. EMIT REALTIME UPDATE KE FRONTEND
            req.app.get('io').emit('wa:new-message', {
                accountId,
                from: msg.from,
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
    const sessionName = getSessionName(ownerId, accountId);
    const client = clients[sessionName];

    if (!client) return res.status(400).json({ message: 'WhatsApp belum READY. Silakan Scan QR ulang.' });

    const hasCredit = await deductCredit(ownerId, 1);
    if (!hasCredit) return res.status(402).json({ message: 'Saldo habis' });

    try {
        // Sanitasi Nomor (Hanya angka)
        let cleanNumber = number.replace(/\D/g, '');
        let jid = cleanNumber;

        // Logika Suffix & Validasi
        if (!number.includes('@')) {
            // Jika nomor Indonesia dimulai dengan 08..., ganti ke 628...
            if (cleanNumber.startsWith('08')) {
                cleanNumber = '62' + cleanNumber.substring(1);
            }

            if (cleanNumber.length > 15) {
                jid = `${cleanNumber}@g.us`; // Grup
            } else {
                jid = `${cleanNumber}@c.us`; // Personal
                
                // FIX UTAMA ERROR "t": Cek apakah nomor terdaftar
                const isRegistered = await client.isRegisteredUser(jid);
                if (!isRegistered) throw new Error('Nomor tidak terdaftar di WhatsApp');
            }
        } else {
            jid = number; // Jika user sudah kirim format lengkap (xxxx@c.us)
        }

        await client.sendMessage(jid, message);
        
        db.query(`INSERT INTO whatsapp_logs (user_id, account_id, recipient_number, message, status, direction) VALUES (?, ?, ?, ?, 'success', 'outbound')`, 
            [ownerId, accountId, jid, message]);

        // Update Credit UI
        db.query('SELECT credits FROM users WHERE id = ?', [ownerId], (err, rows) => {
            if(rows.length) req.app.get('io').emit('wa:credit-update', { userId: ownerId, credits: rows[0].credits });
        });

        res.json({ success: true, to: jid });

    } catch (e) {
        db.query('UPDATE users SET credits = credits + 1 WHERE id = ?', [ownerId]); // Refund
        console.error("Gagal kirim:", e.message);
        
        let msg = 'Gagal kirim';
        if (e.message === 't') msg = 'Error format nomor (pastikan gunakan 628...)';
        else msg = e.message;

        res.status(500).json({ message: msg, error: e.message });
    }
});

// 3. SEND MEDIA (FIXED)
router.post('/send-media/:accountId', auth, upload.single('file'), async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    const { accountId } = req.params;
    const { number, caption } = req.body;
    
    const sessionName = getSessionName(ownerId, accountId);
    const client = clients[sessionName];

    if (!client) return res.status(400).json({ message: 'WhatsApp belum siap' });
    if (!req.file) return res.status(400).json({ message: 'File tidak ditemukan' });

    try {
        let cleanNumber = number.replace(/\D/g, '');
        if (cleanNumber.startsWith('08')) cleanNumber = '62' + cleanNumber.substring(1);
        
        let jid = number.includes('@') ? number : (cleanNumber.length > 15 ? `${cleanNumber}@g.us` : `${cleanNumber}@c.us`);

        const fileName = Date.now() + '-' + req.file.originalname;
        const uploadDir = path.join(__dirname, '../public/uploads');
        // Pastikan folder ada
        if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
        
        const uploadPath = path.join(uploadDir, fileName);
        const dbPath = `/uploads/${fileName}`;

        fs.writeFileSync(uploadPath, req.file.buffer);

        const media = new MessageMedia(
            req.file.mimetype,
            req.file.buffer.toString('base64'),
            req.file.originalname
        );

        await client.sendMessage(jid, media, { caption });

        db.query(
            `INSERT INTO whatsapp_logs (user_id, account_id, platform, recipient_number, message, file_path, status, direction, is_read) 
             VALUES (?, ?, 'whatsapp', ?, ?, ?, 'success', 'outbound', 1)`,
            [ownerId, accountId, jid, caption || '', dbPath]
        );

        res.json({ message: 'File berhasil dikirim', path: dbPath });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Gagal kirim file', error: err.message });
    }
});

// ==========================================
// 2. ROUTE: SIMPAN JADWAL BARU
// ==========================================
router.post('/blast/schedule', auth, async (req, res) => {    
    // Gunakan try-catch untuk menangani error async
    try {
        const ownerId = await getStoreId(req.userId);         
        const { accountId, numbers, message, scheduleTime, delay } = req.body;

        // 1. Validasi Input
        if(!accountId || !numbers || !message || !scheduleTime) {
            return res.status(400).json({ message: 'Data tidak lengkap (Akun, Nomor, Pesan, Waktu)' });
        }
        const finalDelay = delay || 10000;
        // 2. Query Insert (Langsung simpan ke DB, JANGAN cek koneksi WA disini)
        const query = `
            INSERT INTO whatsapp_scheduled_blasts 
            (user_id, account_id, numbers, message, schedule_time, status, attachment, delay)
            VALUES (?, ?, ?, ?, ?, 'pending', NULL, ?)
        `;

        // 3. Konversi Array Numbers ke JSON String agar muat di kolom TEXT/LONGTEXT
        const numbersJson = JSON.stringify(numbers);

        db.query(query, [ownerId, accountId, numbersJson, message, scheduleTime, finalDelay], (err, result) => {
            if(err) {
                console.error("Gagal simpan jadwal:", err);
                return res.status(500).json({ message: 'Gagal menyimpan ke database', error: err.message });
            }
            
            res.json({ 
                success: true, 
                message: 'Jadwal berhasil disimpan', 
                id: result.insertId 
            });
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

// 4. BLAST (FIXED)
router.post('/blast/:accountId', auth, async (req, res) => {
    const { accountId } = req.params;
    const { numbers, message, delay = 5000 } = req.body;
    
    const ownerId = await getStoreId(req.userId);
    const sessionName = getSessionName(ownerId, accountId);
    const client = clients[sessionName];

    if (!client) return res.status(400).json({ message: 'WhatsApp belum READY' });

    const totalCost = numbers.length;
    const hasCredit = await deductCredit(ownerId, totalCost);
    if (!hasCredit) return res.status(402).json({ message: 'Saldo tidak cukup!' });

    res.json({ message: 'Blast dimulai', total: numbers.length });

    const io = req.app.get('io');
    let processed = 0;
    let successCount = 0;
    let failedCount = 0;

    for (const number of numbers) {
        let cleanNumber = number.replace(/\D/g, '');
        if (cleanNumber.startsWith('08')) cleanNumber = '62' + cleanNumber.substring(1);
        
        const jid = cleanNumber.includes('@') ? cleanNumber : `${cleanNumber}@c.us`;

        try {
            await client.sendMessage(jid, message);
            successCount++;
            db.query(`INSERT INTO whatsapp_logs (user_id, account_id, recipient_number, message, status, direction) VALUES (?, ?, ?, ?, 'success', 'outbound')`, 
                [ownerId, accountId, cleanNumber, message]); // Gunakan OwnerID untuk log
            io.emit('wa:blast-progress', { accountId, index: ++processed, total: numbers.length, number, status: 'success' });
        } catch (e) {
            failedCount++;
            db.query(`INSERT INTO whatsapp_logs (user_id, account_id, recipient_number, message, status, error_message, direction) VALUES (?, ?, ?, ?, 'failed', ?, 'outbound')`, 
                [ownerId, accountId, cleanNumber, message, e.message]);
            io.emit('wa:blast-progress', { accountId, index: ++processed, total: numbers.length, number, status: 'failed' });
        }
        await new Promise(r => setTimeout(r, delay));
    }
    
    io.emit('wa:blast-done', { accountId, success: successCount, failed: failedCount, total: numbers.length });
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
            c.name || null, 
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

router.delete('/contacts/:id', auth, (req, res) => {
    db.query('DELETE FROM whatsapp_contacts WHERE id = ?', [req.params.id], (err) => {
        if (err) return res.status(500).json(err);
        res.json({ message: 'Kontak dihapus' });
    });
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
        const sessionName = `wa_${ownerId}_${accountId}`;
        const client = clients[sessionName];

        // 3. Cek Status WhatsApp
        if (!client) {
            return res.status(503).json({ status: false, message: 'Service Unavailable: WhatsApp belum discan/offline' });
        }

        // 4. Potong Saldo (Credits)
        const hasCredit = await deductCredit(ownerId, 1);
        if (!hasCredit) {
            return res.status(402).json({ status: false, message: 'Payment Required: Saldo credits Anda habis' });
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
                `INSERT INTO whatsapp_logs (user_id, account_id, recipient_number, message, status, direction) VALUES (?, ?, ?, ?, 'success', 'outbound')`, 
                [ownerId, accountId, jid, message]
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
// ==========================================
// 1. CRON JOB (AUTO SENDER)
// ==========================================
cron.schedule('* * * * *', () => {
    console.log(`[CRON] Tick: ${new Date().toLocaleString()}`); 
    
    const query = `
        SELECT t.*, u.parent_id, u.role 
        FROM whatsapp_scheduled_blasts t
        JOIN users u ON t.user_id = u.id
        WHERE t.status = 'pending' AND t.schedule_time <= NOW()
    `;
    
    db.query(query, async (err, tasks) => {
        if(err) return console.error("[CRON DB ERROR]:", err);
        if(!tasks.length) return; 

        console.log(`[CRON] Menemukan ${tasks.length} tugas blast.`);

        for (const task of tasks) {
            // A. Update status jadi processing
            db.query('UPDATE whatsapp_scheduled_blasts SET status="processing" WHERE id=?', [task.id]);

            // B. Tentukan Sesi WA
            const ownerId = (task.role === 'agent' && task.parent_id) ? task.parent_id : task.user_id;            
            const sessionName = `wa_${ownerId}_${task.account_id}`; // Pastikan format sama dengan initClient
            const client = clients[sessionName];
            
            // C. Cek Koneksi
            if (!client) {
                console.log(`[CRON ERROR] Sesi ${sessionName} tidak ditemukan di memori.`);
                db.query('UPDATE whatsapp_scheduled_blasts SET status="failed" WHERE id=?', [task.id]);
                continue; 
            }

            try {
                // D. Kirim Pesan Loop
                const numbers = JSON.parse(task.numbers); 
                console.log(`[CRON] Memulai blast ID ${task.id} ke ${numbers.length} nomor.`);

                for (let number of numbers) {
                    let cleanNumber = number.replace(/\D/g, '');
                    let jid = cleanNumber;

                    if (!number.includes('@')) {
                        if (cleanNumber.startsWith('08')) cleanNumber = '62' + cleanNumber.substring(1);
                        jid = (cleanNumber.length > 15) ? `${cleanNumber}@g.us` : `${cleanNumber}@c.us`;
                        
                        // Cek User Terdaftar (Optional: Bisa dikomentari jika bikin lambat/error)
                        try {
                            const isRegistered = await client.isRegisteredUser(jid);
                            if (!isRegistered) throw new Error('Nomor tidak terdaftar di WA');
                        } catch (regErr) {
                            console.error(`[CRON SKIP] ${cleanNumber}:`, regErr.message);
                            // Simpan log gagal
                            saveLog(ownerId, task.account_id, task.id, cleanNumber, task.message, 'failed', regErr.message);
                            continue; // Skip nomor ini
                        }
                    } else {
                        jid = number;
                    }
                    
                    try {
                        const sentMsg = await client.sendMessage(jid, task.message);
                        const msgId = sentMsg.id._serialized; 

                        // Simpan Log Sukses
                        saveLog(ownerId, task.account_id, task.id, cleanNumber, task.message, 'sent', null, msgId);
                            
                    } catch (e) {
                        console.error(`[CRON FAIL] Kirim ke ${jid}:`, e.message);
                        saveLog(ownerId, task.account_id, task.id, cleanNumber, task.message, 'failed', e.message);                   
                    }
                    
                    const delayTime = parseInt(task.delay) || 2000;
                    await new Promise(r => setTimeout(r, delayTime));
                }

                // E. Selesai
                db.query('UPDATE whatsapp_scheduled_blasts SET status="completed" WHERE id=?', [task.id]);
                console.log(`[CRON] Blast ID ${task.id} Selesai.`);

            } catch (error) {
                console.error("[CRON FATAL]:", error);
                db.query('UPDATE whatsapp_scheduled_blasts SET status="failed" WHERE id=?', [task.id]);
            }
        }
    });
});

// Helper untuk simpan log agar rapi dan error tertangkap
function saveLog(userId, accountId, blastId, number, message, status, error = null, msgId = null) {
    const query = `
        INSERT INTO whatsapp_logs 
        (user_id, account_id, blast_id, recipient_number, message, status, direction, error_message, message_id) 
        VALUES (?, ?, ?, ?, ?, ?, 'outbound', ?, ?)
    `;
    db.query(query, [userId, accountId, blastId, number, message, status, error, msgId], (err) => {
        if (err) console.error("[DB LOG ERROR] Gagal simpan log:", err.message);
    });
}

// 1. TAMBAH AUTO REPLY BARU
router.post('/autoreply', auth, upload.single('media'), async (req, res) => {
    try {
        const ownerId = await getStoreId(req.userId);
        const { keyword, response, match_type, reply_target } = req.body;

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

        const query = `
            INSERT INTO whatsapp_autoreplies 
            (user_id, keyword, response, match_type, reply_target, reply_type, media_path) 
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `;
        
        db.query(query, [ownerId, keyword, response, match_type, target, replyType, mediaPath], (err, result) => {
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
        const { keyword, response, match_type, reply_target } = req.body;
        const ruleId = req.params.id;

        const target = reply_target || 'all'; 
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
                     keyword=?, response=?, match_type=?, reply_target=?, reply_type=?, media_path=? 
                     WHERE id=? AND user_id=?`;
            params = [keyword, response, match_type, target, replyType, mediaPath, ruleId, ownerId];
        } else {
            // Query Update TANPA Mengubah Media (Tetap pakai yang lama)
            query = `UPDATE whatsapp_autoreplies SET 
                     keyword=?, response=?, match_type=?, reply_target=? 
                     WHERE id=? AND user_id=?`;
            params = [keyword, response, match_type, target, ruleId, ownerId];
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

module.exports = {
    router,
    initClient
};
