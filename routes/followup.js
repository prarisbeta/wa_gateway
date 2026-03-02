const express = require('express');
const router = express.Router();
const db = require('../config/db');
const auth = require('../middleware/authMiddleware');

// 1. Buat Campaign Baru
router.post('/campaign', auth, async (req, res) => {
    const { name } = req.body;
    try {
        const [result] = await db.promise().query(
            'INSERT INTO followup_campaigns (user_id, name) VALUES (?, ?)', 
            [req.userId, name]
        );
        res.json({ status: 'success', campaign_id: result.insertId });
    } catch (err) {
        res.status(500).json({ status: 'error', message: err.message });
    }
});

// 2. Tambah Langkah Pesan (Step) ke Campaign
router.post('/step', auth, async (req, res) => {
    const { campaign_id, sequence_order, delay_days, delay_hours, delay_minutes, message } = req.body;
    try {
        await db.promise().query(
            `INSERT INTO followup_steps (campaign_id, sequence_order, delay_days, delay_hours, delay_minutes, message) 
             VALUES (?, ?, ?, ?, ?, ?)`,
            [campaign_id, sequence_order, delay_days || 0, delay_hours || 0, delay_minutes || 0, message]
        );
        res.json({ status: 'success', message: 'Langkah pesan berhasil ditambahkan' });
    } catch (err) {
        res.status(500).json({ status: 'error' });
    }
});

// 3. Masukkan Nomor Kontak ke Campaign
router.post('/add-subscriber', auth, async (req, res) => {
    const { campaign_id, phone } = req.body;
    try {
        // Cari langkah pertama (sequence_order = 1) untuk menentukan jadwal eksekusi pertama
        const [steps] = await db.promise().query(
            'SELECT * FROM followup_steps WHERE campaign_id = ? ORDER BY sequence_order ASC LIMIT 1', 
            [campaign_id]
        );

        if (steps.length === 0) {
            return res.status(400).json({ message: 'Campaign ini belum memiliki langkah pesan!' });
        }

        const firstStep = steps[0];
        
        // Hitung jadwal kirim menggunakan INTERVAL MySQL
        const queryInsert = `
            INSERT INTO followup_subscribers (campaign_id, phone, current_step_order, next_schedule)
            VALUES (?, ?, 0, DATE_ADD(NOW(), INTERVAL ? DAY) + INTERVAL ? HOUR + INTERVAL ? MINUTE)
        `;

        await db.promise().query(queryInsert, [
            campaign_id, phone, firstStep.delay_days, firstStep.delay_hours, firstStep.delay_minutes
        ]);

        res.json({ status: 'success', message: 'Kontak berhasil dimasukkan ke antrean Auto Follow Up' });
    } catch (err) {
        res.status(500).json({ status: 'error' });
    }
});

router.get('/campaigns', auth, async (req, res) => {
    try {
        const [rows] = await db.promise().query(
            'SELECT * FROM followup_campaigns WHERE user_id = ? ORDER BY created_at DESC', 
            [req.userId]
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ status: 'error' });
    }
});

// 5. Ambil Detail Langkah Pesan & Target berdasarkan Campaign ID
router.get('/campaign/:id', auth, async (req, res) => {
    try {
        const campaignId = req.params.id;
        
        // Pastikan campaign ini milik user yang login
        const [campaignCheck] = await db.promise().query('SELECT id FROM followup_campaigns WHERE id = ? AND user_id = ?', [campaignId, req.userId]);
        if (campaignCheck.length === 0) return res.status(403).json({ message: 'Akses ditolak' });

        const [steps] = await db.promise().query('SELECT * FROM followup_steps WHERE campaign_id = ? ORDER BY sequence_order ASC', [campaignId]);
        const [subscribers] = await db.promise().query('SELECT * FROM followup_subscribers WHERE campaign_id = ? ORDER BY id DESC LIMIT 50', [campaignId]);

        res.json({ steps, subscribers });
    } catch (err) {
        res.status(500).json({ status: 'error' });
    }
});

module.exports = router;