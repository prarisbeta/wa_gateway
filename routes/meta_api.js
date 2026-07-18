// ============================================================================
// MODUL: WHATSAPP BUSINESS OFFICIAL (META CLOUD API) - MULTI ACCOUNT SAAS
// - Wizard setup manual (WABA ID + Phone Number ID + Access Token per user)
// - Embedded Signup (Login Facebook)
// - Webhook multi-tenant: routing pesan masuk berdasarkan phone_number_id
// ============================================================================
const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const db = require('../config/db');
const auth = require('../middleware/authMiddleware');
const metaCloud = require('../services/metaCloud');

// Token verifikasi global (fallback). User yang memakai Meta App sendiri akan
// mendapat verify token unik per-akun yang digenerate oleh wizard.
const VERIFY_TOKEN = process.env.META_VERIFY_TOKEN || 'sebarpesan_meta_token_123';

// Fungsi helper cek Role (sama dengan yang ada di whatsapp.js)
async function getStoreId(userId) {
    return new Promise((resolve, reject) => {
        db.query('SELECT id, role, parent_id FROM users WHERE id = ?', [userId], (err, rows) => {
            if (err) return reject(err);
            if (!rows.length) return resolve(userId);
            const user = rows[0];
            if (user.role === 'agent' && user.parent_id) resolve(user.parent_id);
            else resolve(userId);
        });
    });
}

function generateVerifyToken() {
    return 'spv_' + crypto.randomBytes(12).toString('hex');
}

// Simpan akun official + tandai session ready
function saveOfficialAccount(ownerId, data) {
    return new Promise((resolve, reject) => {
        const verifyToken = generateVerifyToken();
        const query = `
            INSERT INTO whatsapp_accounts
            (user_id, name, provider, waba_id, phone_number_id, display_phone_number, access_token, webhook_verify_token)
            VALUES (?, ?, 'official', ?, ?, ?, ?, ?)
        `;
        db.query(query, [
            ownerId,
            data.name,
            data.waba_id,
            data.phone_number_id,
            data.display_phone_number || null,
            data.access_token,
            verifyToken
        ], (err, result) => {
            if (err) return reject(err);
            db.query(
                `INSERT INTO whatsapp_sessions (user_id, account_id, session_name, status)
                 VALUES (?, ?, ?, 'ready')
                 ON DUPLICATE KEY UPDATE status='ready'`,
                [ownerId, result.insertId, `meta_${ownerId}_${result.insertId}`]
            );
            resolve({ id: result.insertId, verifyToken });
        });
    });
}

// ============================================================================
// WIZARD SETUP: SIMPAN AKUN OFFICIAL SECARA MANUAL (MULTI-ACCOUNT)
// ============================================================================
router.post('/accounts', auth, async (req, res) => {
    try {
        const ownerId = await getStoreId(req.userId);
        const { name, waba_id, phone_number_id, access_token } = req.body;

        if (!waba_id || !phone_number_id || !access_token) {
            return res.status(400).json({ message: 'WABA ID, Phone Number ID, dan Access Token wajib diisi.' });
        }

        // Tolak duplikasi phone_number_id (satu nomor official = satu akun)
        const existing = await new Promise((resolve, reject) => {
            db.query(`SELECT id FROM whatsapp_accounts WHERE phone_number_id = ?`, [phone_number_id],
                (err, rows) => err ? reject(err) : resolve(rows));
        });
        if (existing.length) {
            return res.status(400).json({ message: 'Nomor ini (Phone Number ID) sudah terdaftar di sistem.' });
        }

        // 1. Verifikasi kredensial langsung ke server Meta
        let phoneInfo;
        try {
            phoneInfo = await metaCloud.verifyCredentials(phone_number_id, access_token);
        } catch (err) {
            return res.status(400).json({
                message: 'Verifikasi gagal: ' + metaCloud.friendlyError(err),
                step: 'verify'
            });
        }

        // 2. Daftarkan aplikasi ke WABA agar webhook aktif (best-effort)
        let webhookSubscribed = false;
        try {
            await metaCloud.subscribeApp(waba_id, access_token);
            webhookSubscribed = true;
        } catch (e) {
            console.warn('[META API] Gagal subscribe app ke WABA (bisa dilakukan manual):', metaCloud.friendlyError(e));
        }

        // 3. Simpan ke database
        const saved = await saveOfficialAccount(ownerId, {
            name: name || `Official: ${phoneInfo.display_phone_number}`,
            waba_id,
            phone_number_id,
            display_phone_number: phoneInfo.display_phone_number,
            access_token
        });

        res.json({
            success: true,
            message: 'Akun WhatsApp Official berhasil dihubungkan!',
            account: {
                id: saved.id,
                display_phone_number: phoneInfo.display_phone_number,
                verified_name: phoneInfo.verified_name,
                quality_rating: phoneInfo.quality_rating,
                webhook_verify_token: saved.verifyToken,
                webhook_subscribed: webhookSubscribed
            }
        });
    } catch (error) {
        console.error('[META API] Error simpan akun:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
});

// ============================================================================
// LIST AKUN OFFICIAL MILIK USER (tanpa membocorkan access_token penuh)
// ============================================================================
router.get('/accounts', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    db.query(
        `SELECT id, name, waba_id, phone_number_id, display_phone_number, webhook_verify_token, created_at
         FROM whatsapp_accounts WHERE user_id = ? AND provider = 'official'
         ORDER BY created_at DESC`,
        [ownerId],
        (err, rows) => {
            if (err) return res.status(500).json(err);
            res.json(rows);
        }
    );
});

// ============================================================================
// HAPUS AKUN OFFICIAL
// ============================================================================
router.delete('/accounts/:id', auth, async (req, res) => {
    const ownerId = await getStoreId(req.userId);
    if (req.user && req.user.role === 'agent') {
        return res.status(403).json({ message: 'Agent tidak diizinkan menghapus akun.' });
    }
    db.query(`DELETE FROM whatsapp_sessions WHERE account_id = ? AND user_id = ?`, [req.params.id, ownerId]);
    db.query(
        `DELETE FROM whatsapp_accounts WHERE id = ? AND user_id = ? AND provider = 'official'`,
        [req.params.id, ownerId],
        (err, result) => {
            if (err) return res.status(500).json(err);
            if (result.affectedRows === 0) return res.status(404).json({ message: 'Akun tidak ditemukan' });
            res.json({ success: true, message: 'Akun official dihapus.' });
        }
    );
});

// ============================================================================
// TEST KIRIM PESAN (dipakai step terakhir wizard)
// ============================================================================
router.post('/accounts/:id/test', auth, async (req, res) => {
    try {
        const ownerId = await getStoreId(req.userId);
        const { number, message, template } = req.body;
        const account = await metaCloud.getOfficialAccount(req.params.id, ownerId);
        if (!account) return res.status(404).json({ message: 'Akun official tidak ditemukan.' });
        if (!number) return res.status(400).json({ message: 'Nomor tujuan wajib diisi.' });

        let result;
        if (template) {
            result = await metaCloud.sendTemplate(account, number, template, req.body.lang || 'en_US');
        } else {
            result = await metaCloud.sendText(account, number, message || 'Halo! Pesan uji coba dari SebarPesan via Meta Cloud API ✅');
        }

        db.query(
            `INSERT INTO whatsapp_logs (user_id, account_id, platform, recipient_number, message, status, direction, is_read, message_id)
             VALUES (?, ?, 'whatsapp', ?, ?, 'success', 'outbound', 1, ?)`,
            [ownerId, account.id, metaCloud.normalizeNumber(number), message || '[Test] Pesan uji coba', result.messageId]
        );

        res.json({ success: true, message: 'Pesan test berhasil dikirim!', message_id: result.messageId });
    } catch (err) {
        res.status(500).json({ success: false, message: metaCloud.friendlyError(err) });
    }
});

// ============================================================================
// INFO WEBHOOK (URL + verify token) UNTUK WIZARD
// ============================================================================
router.get('/webhook-info', auth, async (req, res) => {
    const base = process.env.APP_BASE_URL || `${req.protocol}://${req.get('host')}`;
    res.json({
        webhook_url: `${base}/meta/webhook`,
        global_verify_token: VERIFY_TOKEN
    });
});

// ============================================================================
// EMBEDDED SIGNUP: MENERIMA TOKEN DARI FRONTEND (LOGIN FACEBOOK)
// ============================================================================
router.post('/connect-embedded', auth, async (req, res) => {
    try {
        const ownerId = await getStoreId(req.userId);
        const { access_token } = req.body;

        if (!access_token) return res.status(400).json({ message: 'Token otorisasi Meta tidak valid.' });

        // 1. Ambil WABA (WhatsApp Business Account) milik klien
        const wabaData = await metaCloud.graphFetch(
            `${metaCloud.GRAPH_BASE}/me/client_whatsapp_business_accounts?access_token=${access_token}`
        );

        if (!wabaData.data || wabaData.data.length === 0) {
            return res.status(400).json({ message: 'Tidak ada WhatsApp Business Account yang ditemukan di Facebook Anda.' });
        }

        let connectedCount = 0;
        const connectedNumbers = [];

        // 2. Loop SEMUA WABA & SEMUA nomor (dukungan multi-account penuh)
        for (const waba of wabaData.data) {
            let phoneData;
            try {
                phoneData = await metaCloud.graphFetch(
                    `${metaCloud.GRAPH_BASE}/${waba.id}/phone_numbers?access_token=${access_token}`
                );
            } catch (e) { continue; }

            if (!phoneData.data) continue;

            for (const phone of phoneData.data) {
                // Lewati nomor yang sudah terdaftar
                const exists = await new Promise((resolve) => {
                    db.query(`SELECT id FROM whatsapp_accounts WHERE phone_number_id = ?`, [phone.id],
                        (err, rows) => resolve(!err && rows.length > 0));
                });
                if (exists) continue;

                await saveOfficialAccount(ownerId, {
                    name: `Official: ${phone.display_phone_number}`,
                    waba_id: waba.id,
                    phone_number_id: phone.id,
                    display_phone_number: phone.display_phone_number,
                    access_token
                });

                try { await metaCloud.subscribeApp(waba.id, access_token); } catch (e) {}

                connectedCount++;
                connectedNumbers.push(phone.display_phone_number);
            }
        }

        if (connectedCount === 0) {
            return res.status(400).json({ message: 'Tidak ada nomor baru yang bisa dihubungkan (mungkin sudah terdaftar atau belum diverifikasi).' });
        }

        res.json({ success: true, message: `${connectedCount} Nomor Official berhasil ditambahkan: ${connectedNumbers.join(', ')}` });
    } catch (error) {
        console.error(error.response ? error.response.data : error);
        res.status(500).json({ message: 'Gagal mengambil data dari server Meta. Pastikan akun Business Manager Anda aktif.' });
    }
});

// ============================================================================
// WEBHOOK GET: VERIFIKASI DARI META
// Menerima token global ATAU verify token unik milik salah satu akun user
// (untuk user yang memakai Meta App mereka sendiri).
// ============================================================================
router.get('/webhook', (req, res) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    if (!mode || !token) return res.sendStatus(400);
    if (mode !== 'subscribe') return res.sendStatus(403);

    if (token === VERIFY_TOKEN) {
        console.log('✅ [META API] Webhook diverifikasi (token global).');
        return res.status(200).send(challenge);
    }

    // Cek token per-akun
    db.query(
        `SELECT id FROM whatsapp_accounts WHERE webhook_verify_token = ? AND provider = 'official' LIMIT 1`,
        [token],
        (err, rows) => {
            if (!err && rows.length > 0) {
                console.log('✅ [META API] Webhook diverifikasi (token akun #' + rows[0].id + ').');
                return res.status(200).send(challenge);
            }
            console.error('❌ [META API] Gagal verifikasi webhook. Token tidak cocok.');
            res.sendStatus(403);
        }
    );
});

// ============================================================================
// WEBHOOK POST: PESAN MASUK & STATUS UPDATE (MULTI-TENANT)
// ============================================================================
router.post('/webhook', async (req, res) => {
    const body = req.body;
    if (!body.object) return res.sendStatus(404);

    // Wajib balas 200 secepatnya agar Meta tidak menganggap server mati
    res.sendStatus(200);

    if (!body.entry) return;

    for (const entry of body.entry) {
        if (!entry.changes) continue;
        for (const change of entry.changes) {
            const value = change.value;
            if (!value || !value.metadata) continue;

            const phoneNumberId = value.metadata.phone_number_id;
            let account;
            try {
                account = await metaCloud.findAccountByPhoneNumberId(phoneNumberId);
            } catch (e) {
                console.error('[META API] DB error routing webhook:', e);
                continue;
            }
            if (!account) {
                console.warn(`[META API] Webhook untuk phone_number_id ${phoneNumberId} tidak dikenal.`);
                continue;
            }

            // --- PESAN MASUK ---
            if (value.messages && value.messages.length) {
                for (const msg of value.messages) {
                    await handleInboundMessage(req, account, value, msg);
                }
            }

            // --- STATUS UPDATE (sent/delivered/read/failed) ---
            if (value.statuses && value.statuses.length) {
                for (const statusObj of value.statuses) {
                    let statusStr = statusObj.status; // sent | delivered | read | failed
                    if (!['sent', 'delivered', 'read', 'failed'].includes(statusStr)) statusStr = 'sent';

                    db.query(`UPDATE whatsapp_logs SET status = ? WHERE message_id = ?`, [statusStr, statusObj.id]);

                    const io = req.app.get('io');
                    if (io) {
                        io.emit('wa:message-ack', {
                            accountId: account.id,
                            messageId: statusObj.id,
                            status: statusStr
                        });
                    }
                }
            }
        }
    }
});

// Proses satu pesan masuk dari webhook Cloud API
async function handleInboundMessage(req, account, value, msg) {
    try {
        const ownerId = account.user_id;
        const accountId = account.id;
        const senderNumber = msg.from;
        const contact = (value.contacts || []).find(c => c.wa_id === senderNumber) || (value.contacts || [])[0];
        const contactName = (contact && contact.profile && contact.profile.name) || senderNumber;

        let messageText = '';
        if (msg.type === 'text') {
            messageText = msg.text.body;
        } else if (msg.type === 'button') {
            messageText = msg.button.text;
        } else if (msg.type === 'interactive' && msg.interactive) {
            messageText = (msg.interactive.button_reply && msg.interactive.button_reply.title)
                || (msg.interactive.list_reply && msg.interactive.list_reply.title)
                || '[Pesan interaktif]';
        } else {
            messageText = `[Pesan ${msg.type} diterima]`;
        }

        console.log(`💬 [META API] Pesan Masuk (akun #${accountId}) dari ${contactName} (${senderNumber}): ${messageText}`);

        // 1. Simpan ke whatsapp_logs (format nomor disamakan dgn engine unofficial)
        const unifiedJid = `${senderNumber}@c.us`;
        db.query(
            `INSERT INTO whatsapp_logs
             (user_id, account_id, platform, recipient_number, contact_name, message, status, direction, is_read, message_id)
             VALUES (?, ?, 'whatsapp', ?, ?, ?, 'success', 'inbound', 0, ?)`,
            [ownerId, accountId, unifiedJid, contactName, messageText, msg.id]
        );

        // 2. Emit realtime ke frontend inbox
        const io = req.app.get('io');
        if (io) {
            io.emit('wa:new-message', {
                accountId,
                from: unifiedJid,
                senderName: contactName,
                message: messageText,
                direction: 'inbound',
                created_at: new Date()
            });
        }

        // 3. Smart Auto Reply (aturan yang sama dengan engine unofficial, teks saja)
        db.query(`SELECT * FROM whatsapp_autoreplies WHERE user_id = ?`, [ownerId], async (err, rules) => {
            if (err || !rules || !rules.length) return;
            const incomingText = messageText.toLowerCase();

            for (const rule of rules) {
                // Cloud API hanya chat personal, skip aturan khusus grup
                if (rule.reply_target === 'group') continue;

                const keyword = (rule.keyword || '').toLowerCase();
                const isMatch = rule.match_type === 'exact'
                    ? incomingText === keyword
                    : incomingText.includes(keyword);
                if (!isMatch) continue;

                try {
                    const reply = await metaCloud.sendText(account, senderNumber, rule.response);

                    // Auto save leads ke label (sama seperti engine unofficial)
                    if (rule.label_id) {
                        db.query(
                            `INSERT INTO whatsapp_contacts (user_id, account_id, number, name, type)
                             VALUES (?, ?, ?, ?, 'user') ON DUPLICATE KEY UPDATE number=number`,
                            [ownerId, accountId, senderNumber, contactName]
                        );
                        db.query(
                            `INSERT IGNORE INTO whatsapp_contact_labels (label_id, contact_number) VALUES (?, ?)`,
                            [rule.label_id, senderNumber]
                        );
                    }

                    db.query(
                        `INSERT INTO whatsapp_logs
                         (user_id, account_id, platform, recipient_number, message, status, direction, is_read, message_id)
                         VALUES (?, ?, 'whatsapp', ?, ?, 'success', 'outbound', 1, ?)`,
                        [ownerId, accountId, unifiedJid, `[Auto] ${rule.response}`, reply.messageId]
                    );

                    if (io) {
                        io.emit('wa:new-message', {
                            accountId,
                            from: unifiedJid,
                            message: `[Auto] ${rule.response}`,
                            direction: 'outbound',
                            status: 'success',
                            created_at: new Date()
                        });
                    }
                } catch (replyErr) {
                    console.error('[META API] AutoReply gagal:', metaCloud.friendlyError(replyErr));
                }
                break; // stop setelah 1 match
            }
        });
    } catch (error) {
        console.error('[META API] Gagal memproses pesan masuk:', error);
    }
}

module.exports = router;
