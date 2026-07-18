const express = require('express');
const router = express.Router();
const db = require('../config/db'); 
const auth = require('../middleware/authMiddleware'); 

// =========================================================================
// KONFIGURASI WEBHOOK META
// =========================================================================
const VERIFY_TOKEN = process.env.IG_VERIFY_TOKEN || "KhszGN64e0EMMjf"; // Token verifikasi Webhook Meta

// Helper: jika login sebagai Agent, gunakan ID Owner (sama dengan whatsapp.js)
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

// 1. WEBHOOK GET (Untuk Verifikasi dari Dashboard Meta Developer)
router.get('/webhook', (req, res) => {
    let mode = req.query['hub.mode'];
    let token = req.query['hub.verify_token'];
    let challenge = req.query['hub.challenge'];

    if (mode && token) {
        if (mode === 'subscribe' && token === VERIFY_TOKEN) {
            console.log('WEBHOOK INSTAGRAM BERHASIL DIVERIFIKASI!');
            res.status(200).send(challenge);
        } else {
            res.sendStatus(403);
        }
    } else {
        res.status(400).send('Bad Request');
    }
});

// =========================================================================
// 2. WEBHOOK POST (Menerima Pesan Masuk dari Instagram)
// =========================================================================
router.post('/webhook', (req, res) => {
    let body = req.body;

    if (body.object === 'instagram') {
        body.entry.forEach(function(entry) {
            if (entry.messaging) {
                let webhook_event = entry.messaging[0];
                let sender_id = webhook_event.sender.id; 
                let recipient_id = webhook_event.recipient.id; // INI ADALAH IG_ACCOUNT_ID USER ANDA
                
                if (webhook_event.message && webhook_event.message.text) {
                    let messageText = webhook_event.message.text;
                    let messageId = webhook_event.message.mid;

                    // CARI SIAPA PEMILIK IG_ACCOUNT_ID INI DI DATABASE
                    db.query(`SELECT id, user_id FROM instagram_accounts WHERE ig_account_id = ?`, [recipient_id], (err, rows) => {
                        if (rows && rows.length > 0) {
                            const accountId = rows[0].id; // Pakai ID dari tabel IG sebagai account_id
                            const ownerId = rows[0].user_id;

                            // 1. Simpan ke whatsapp_logs
                            db.query(
                                `INSERT INTO whatsapp_logs 
                                 (user_id, account_id, platform, recipient_number, contact_name, message, status, direction, is_read, message_id) 
                                 VALUES (?, ?, 'instagram', ?, ?, ?, 'success', 'inbound', 0, ?)`,
                                [ownerId, accountId, sender_id, `IG User (${sender_id})`, messageText, messageId]
                            );

                            // 2. Tembak UI Frontend (Realtime Socket.io)
                            const io = req.app.get('io');
                            if (io) {
                                io.emit('wa:new-message', {
                                    accountId: accountId,
                                    from: sender_id,
                                    senderName: `IG User`,
                                    message: messageText,
                                    direction: 'inbound',
                                    created_at: new Date()
                                });
                            }
                        }
                    });
                }
            }
        });
        res.status(200).send('EVENT_RECEIVED');
    } else {
        res.sendStatus(404);
    }
});

// =========================================================================
// 3. API KIRIM BALASAN (Dari Dashboard / Inbox ke Instagram) - [DIPERBAIKI UNTUK SAAS]
// =========================================================================
router.post('/send', auth, async (req, res) => {
    const { ig_user_id, message, account_id } = req.body;
    const ownerId = await getStoreId(req.userId); // Dukungan Agent: pakai ID Owner

    if (!ig_user_id || !message) {
        return res.status(400).json({ message: 'Target IG ID dan pesan wajib diisi' });
    }

    // [PENTING] AMBIL TOKEN DINAMIS DARI DATABASE BERDASARKAN USER YANG LOGIN
    // Jika account_id dikirim dari Inbox, pakai akun IG tersebut (multi-akun IG)
    let query = `SELECT id, access_token, ig_account_id FROM instagram_accounts WHERE user_id = ?`;
    const params = [ownerId];
    if (account_id) {
        query += ` AND id = ?`;
        params.push(account_id);
    }
    query += ` LIMIT 1`;

    db.query(query, params, async (err, rows) => {
        if (err || rows.length === 0) {
            return res.status(403).json({ success: false, message: 'Anda belum menghubungkan akun Instagram Bisnis.' });
        }

        const PAGE_ACCESS_TOKEN = rows[0].access_token;
        const IG_ACCOUNT_ID = rows[0].ig_account_id;
        const accountId = rows[0].id; // Gunakan ID instagram_accounts

        try {
            // Tembak API Meta Graph
            const response = await fetch(`https://graph.facebook.com/v19.0/${IG_ACCOUNT_ID}/messages`, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${PAGE_ACCESS_TOKEN}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    recipient: { id: ig_user_id },
                    message: { text: message }
                })
            });

            const data = await response.json();

            if (response.ok) {
                // Simpan log pesan keluar ke database
                db.query(
                    `INSERT INTO whatsapp_logs 
                     (user_id, account_id, platform, recipient_number, message, status, direction, is_read, message_id) 
                     VALUES (?, ?, 'instagram', ?, ?, 'success', 'outbound', 1, ?)`,
                    [ownerId, accountId, ig_user_id, message, data.message_id]
                );

                res.json({ success: true, message: 'Pesan IG berhasil dikirim' });
            } else {
                console.error('Meta API Error:', data.error);
                res.status(500).json({ success: false, message: data.error.message });
            }
        } catch (err) {
            console.error('Send Error:', err);
            res.status(500).json({ success: false, message: 'Terjadi kesalahan server saat menghubungi Meta' });
        }
    });
});

// =========================================================================
// 4. API UNTUK MENERIMA TOKEN DARI FRONTEND DAN MENYIMPANNYA (LOGIN FB)
// =========================================================================
router.post('/connect', auth, async (req, res) => {
    const { access_token } = req.body;
    const userId = req.userId; // Langsung dari auth middleware

    if (!access_token) {
        return res.status(400).json({ success: false, message: 'Access token dari Facebook tidak ditemukan' });
    }

    try {
        // 1. Minta Meta menampilkan semua Halaman Facebook milik User ini
        const pagesRes = await fetch(`https://graph.facebook.com/v19.0/me/accounts?access_token=${access_token}`);
        const pagesData = await pagesRes.json();

        if (!pagesData.data || pagesData.data.length === 0) {
            return res.status(404).json({ success: false, message: 'Tidak ada Halaman Facebook Bisnis di akun Anda.' });
        }

        let linkedAccountsCount = 0;

        // 2. Cek satu per satu, halaman mana yang dikaitkan ke Instagram Bisnis
        for (let page of pagesData.data) {
            const pageToken = page.access_token; 
            
            const igRes = await fetch(`https://graph.facebook.com/v19.0/${page.id}?fields=instagram_business_account&access_token=${pageToken}`);
            const igData = await igRes.json();

            // Jika halaman ini punya akun Instagram Bisnis
            if (igData.instagram_business_account) {
                const igAccountId = igData.instagram_business_account.id;
                
                // 3. Simpan ID dan Token ke Database
                await new Promise((resolve, reject) => {
                    db.query(
                        `INSERT INTO instagram_accounts (user_id, fb_page_id, ig_account_id, access_token, account_name) 
                         VALUES (?, ?, ?, ?, ?)
                         ON DUPLICATE KEY UPDATE access_token = VALUES(access_token), account_name = VALUES(account_name)`,
                        [userId, page.id, igAccountId, pageToken, page.name],
                        (err, result) => {
                            if (err) reject(err);
                            else resolve(result);
                        }
                    );
                });
                linkedAccountsCount++;
            }
        }

        // 4. Beri respon ke Frontend
        if (linkedAccountsCount > 0) {
            res.json({ success: true, message: `Berhasil menghubungkan ${linkedAccountsCount} akun Instagram.` });
        } else {
            res.status(404).json({ success: false, message: 'Halaman Facebook ditemukan, tapi tidak ada akun Instagram Bisnis yang terhubung kepadanya.' });
        }

    } catch (error) {
        console.error("Error IG Connect:", error);
        res.status(500).json({ success: false, message: 'Terjadi kesalahan server saat memverifikasi Meta.' });
    }
});

module.exports = router;