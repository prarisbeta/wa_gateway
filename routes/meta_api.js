const express = require('express');
const axios = require('axios');
const router = express.Router();
const db = require('../config/db');

// Token rahasia untuk verifikasi (Anda bisa menggantinya dengan string apapun)
// Pastikan token ini NANTI SAMA dengan yang Anda masukkan di Dasbor Meta Developer
const VERIFY_TOKEN = 'sebarpesan_meta_token_123';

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

// ============================================================================
// 3. ENDPOINT POST: MENERIMA TOKEN DARI FRONTEND DAN MENYIMPAN AKUN OFFICIAL
// ============================================================================
router.post('/connect-embedded', auth, async (req, res) => {
    try {
        const ownerId = await getStoreId(req.userId);
        const { access_token } = req.body;

        if (!access_token) return res.status(400).json({ message: 'Token otorisasi Meta tidak valid.' });

        // 1. Ambil WABA (WhatsApp Business Account) yang baru dibuat klien
        const wabaUrl = `https://graph.facebook.com/v19.0/me/client_whatsapp_business_accounts?access_token=${access_token}`;
        const wabaResponse = await axios.get(wabaUrl);
        
        if (!wabaResponse.data.data || wabaResponse.data.data.length === 0) {
             return res.status(400).json({ message: 'Tidak ada WhatsApp Business Account yang ditemukan di Facebook Anda.' });
        }

        // Ambil WABA pertama (index 0)
        const wabaId = wabaResponse.data.data[0].id;

        // 2. Ambil Nomor Telepon (Phone Number ID) dari WABA tersebut
        const phoneUrl = `https://graph.facebook.com/v19.0/${wabaId}/phone_numbers?access_token=${access_token}`;
        const phoneResponse = await axios.get(phoneUrl);

        if (!phoneResponse.data.data || phoneResponse.data.data.length === 0) {
             return res.status(400).json({ message: 'WABA berhasil terhubung, tetapi belum ada Nomor Telepon yang diverifikasi.' });
        }

        const phoneNumberId = phoneResponse.data.data[0].id;
        const displayPhoneNumber = phoneResponse.data.data[0].display_phone_number;

        // 3. Simpan seluruh identitas Meta API ke Database kita
        const query = `
            INSERT INTO whatsapp_accounts 
            (user_id, name, provider, waba_id, phone_number_id, access_token) 
            VALUES (?, ?, 'official', ?, ?, ?)
        `;
        
        // Simpan dengan status 'ready' agar bisa langsung digunakan untuk nge-blast
        db.query(query, [ownerId, `Official: ${displayPhoneNumber}`, wabaId, phoneNumberId, access_token], (err, result) => {
            if (err) return res.status(500).json({ message: 'Gagal menyimpan data ke database server Anda.' });
            
            // Otomatis ubah status session jadi 'ready' untuk UI
            db.query(`INSERT INTO whatsapp_sessions (user_id, account_id, status) VALUES (?, ?, 'ready')`, [ownerId, result.insertId]);

            res.json({ success: true, message: 'Nomor Official berhasil ditambahkan!' });
        });

    } catch (error) {
        console.error(error.response ? error.response.data : error);
        res.status(500).json({ message: 'Gagal mengambil data dari server Meta. Pastikan akun Business Manager Anda aktif.' });
    }
});

// ============================================================================
// 1. ENDPOINT GET: UNTUK VERIFIKASI WEBHOOK DARI META
// ============================================================================
router.get('/webhook', (req, res) => {
    let mode = req.query['hub.mode'];
    let token = req.query['hub.verify_token'];
    let challenge = req.query['hub.challenge'];

    if (mode && token) {
        // Cek apakah token dan mode sesuai
        if (mode === 'subscribe' && token === VERIFY_TOKEN) {
            console.log('✅ [META API] WEBHOOK BERHASIL DIVERIFIKASI!');
            // Meta mewajibkan kita membalas dengan 'challenge' yang mereka kirim
            res.status(200).send(challenge);
        } else {
            console.error('❌ [META API] Gagal verifikasi webhook. Token tidak cocok.');
            res.sendStatus(403);
        }
    } else {
        res.sendStatus(400);
    }
});

// ============================================================================
// 2. ENDPOINT POST: UNTUK MENERIMA PESAN MASUK & STATUS UPDATE
// ============================================================================
router.post('/webhook', async (req, res) => {
    let body = req.body;

    // Pastikan request datang dari objek WhatsApp/Page
    if (body.object) {
        
        // Memeriksa apakah ini adalah event pesan masuk
        if (body.entry && body.entry[0].changes && body.entry[0].changes[0] && body.entry[0].changes[0].value.messages && body.entry[0].changes[0].value.messages[0]) {
            
            const value = body.entry[0].changes[0].value;
            const phoneNumberId = value.metadata.phone_number_id; // ID Nomor WA Pengirim (Milik Anda)
            const msg = value.messages[0];
            const contactName = value.contacts[0].profile.name || 'Tanpa Nama';
            
            const senderNumber = msg.from; // Nomor klien yang nge-chat
            const messageId = msg.id;

            let messageText = '';
            
            // Cek tipe pesan (Teks)
            if (msg.type === 'text') {
                messageText = msg.text.body;
            } else {
                messageText = `[Pesan ${msg.type} diterima]`; // Bisa image, document, button, dll
            }

            console.log(`💬 [META API] Pesan Masuk dari ${contactName} (${senderNumber}): ${messageText}`);

            /* * TODO NANTI: 
             * Di sini kita akan memasukkan query INSERT INTO whatsapp_logs 
             * dan memancarkan io.emit('wa:new-message') ke frontend inbox.html
             */
        }
        
        // Memeriksa apakah ini adalah status update (Sent, Delivered, Read, Failed)
        if (body.entry && body.entry[0].changes && body.entry[0].changes[0] && body.entry[0].changes[0].value.statuses) {
            const statusObj = body.entry[0].changes[0].value.statuses[0];
            console.log(`📡 [META API] Status Pesan (${statusObj.id}): ${statusObj.status}`);
            
            /*
             * TODO NANTI:
             * Di sini kita akan UPDATE tabel whatsapp_logs SET status = statusObj.status
             */
        }

        // Meta mewajibkan kita selalu membalas dengan status 200 OK
        // Jika tidak dibalas 200, Meta akan menganggap server kita mati dan berhenti mengirim pesan
        res.sendStatus(200);
    } else {
        res.sendStatus(404);
    }
});

module.exports = router;