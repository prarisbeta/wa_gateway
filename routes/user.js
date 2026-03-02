const express = require('express');
const router = express.Router();
const db = require('../config/db');
const auth = require('../middleware/authMiddleware');
const bcrypt = require('bcrypt');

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
                resolve(userId); // Jika admin/owner, kembalikan ID sendiri
            }
        });
    });
}

// Ambil data profil lengkap
router.get('/profile', auth, async (req, res) => {
    try {
        const query = `
            SELECT u.id, u.username, u.email, u.phone, u.credits, u.role, p.name as package_name 
            FROM users u 
            LEFT JOIN packages p ON u.package_id = p.id 
            WHERE u.id = ?`;
        
        const [rows] = await db.promise().query(query, [req.userId]);
        
        if (rows.length === 0) return res.status(404).json({ message: 'User tidak ditemukan' });
        
        res.json(rows[0]);
    } catch (error) {
        res.status(500).json({ message: 'Server Error' });
    }
});

// Update profil (Username, Email, No HP)
router.post('/update', auth, async (req, res) => {
    // Mengambil data lengkap sesuai gambar struktur database
    const { firstName, lastName, email, phone, address, city, postalCode } = req.body;
    
    try {
        await db.promise().query(
            `UPDATE users SET 
                firstName = ?, 
                lastName = ?, 
                email = ?, 
                phone = ?, 
                address = ?, 
                city = ?, 
                postalCode = ? 
             WHERE id = ?`,
            [firstName, lastName, email, phone, address, city, postalCode, req.userId]
        );
        
        res.json({ success: true, message: 'Profil berhasil diperbarui' });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Gagal memperbarui profil di server' });
    }
});

router.post('/change-password', auth, async (req, res) => {
    const { currentPassword, newPassword } = req.body;

    try {
        // 1. Ambil data user dari database untuk cek password lama
        const [rows] = await db.promise().query('SELECT password FROM users WHERE id = ?', [req.userId]);
        if (rows.length === 0) return res.status(404).json({ message: 'User tidak ditemukan' });

        const user = rows[0];

        // 2. Verifikasi Password Saat Ini
        const isMatch = await bcrypt.compare(currentPassword, user.password);
        if (!isMatch) {
            return res.status(400).json({ message: 'Password saat ini salah' });
        }

        // 3. Hash Password Baru
        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(newPassword, salt);

        // 4. Update ke Database
        await db.promise().query('UPDATE users SET password = ? WHERE id = ?', [hashedPassword, req.userId]);

        res.json({ success: true, message: 'Password berhasil diubah' });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Gagal mengubah password' });
    }
});

module.exports = router;