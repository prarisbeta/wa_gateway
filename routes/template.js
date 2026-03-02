const express = require('express');
const router = express.Router();
const db = require('../config/db');
const auth = require('../middleware/authMiddleware');

// 1. AMBIL SEMUA TEMPLATE
router.get('/', auth, async (req, res) => {
    try {
        const [rows] = await db.promise().query('SELECT * FROM message_templates WHERE user_id = ? ORDER BY created_at DESC', [req.userId]);
        res.json(rows);
    } catch (err) {
        res.status(500).json({ message: 'Server error' });
    }
});

// 2. SIMPAN TEMPLATE BARU
router.post('/', auth, async (req, res) => {
    // Tangkap header_type
    const { name, header_type, header, message, footer } = req.body; 
    if (!name || !message) return res.status(400).json({ message: 'Nama dan isi pesan wajib diisi' });

    try {
        await db.promise().query(
            'INSERT INTO message_templates (user_id, name, header_type, header, message, footer) VALUES (?, ?, ?, ?, ?, ?)', 
            [req.userId, name, header_type || 'none', header || null, message, footer || null]
        );
        res.json({ status: 'success', message: 'Template berhasil disimpan' });
    } catch (err) {
        res.status(500).json({ message: 'Server error' });
    }
});

// 3. UPDATE TEMPLATE
router.put('/:id', auth, async (req, res) => {
    const { name, header_type, header, message, footer } = req.body;
    try {
        await db.promise().query(
            'UPDATE message_templates SET name = ?, header_type = ?, header = ?, message = ?, footer = ? WHERE id = ? AND user_id = ?', 
            [name, header_type || 'none', header || null, message, footer || null, req.params.id, req.userId]
        );
        res.json({ status: 'success', message: 'Template berhasil diupdate' });
    } catch (err) {
        res.status(500).json({ message: 'Server error' });
    }
});

// 4. HAPUS TEMPLATE
router.delete('/:id', auth, async (req, res) => {
    try {
        await db.promise().query('DELETE FROM message_templates WHERE id = ? AND user_id = ?', [req.params.id, req.userId]);
        res.json({ status: 'success', message: 'Template berhasil dihapus' });
    } catch (err) {
        res.status(500).json({ message: 'Server error' });
    }
});

module.exports = router;