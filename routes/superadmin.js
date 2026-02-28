const express = require('express');
const db = require('../config/db'); // Sesuaikan path config db
const auth = require('../middleware/authMiddleware'); // Sesuaikan path middleware
const router = express.Router();

// Middleware: Pastikan hanya Superadmin yang bisa akses
const checkSuperAdmin = (req, res, next) => {
    if (req.user?.role !== 'superadmin') {
        return res.status(403).json({ message: 'Akses Ditolak: Khusus Superadmin' });
    }
    next();
};

// 1. GET ALL USERS + STATISTIK PENGGUNAAN
router.get('/users', auth, checkSuperAdmin, (req, res) => {
    const query = `
        SELECT 
            u.id, u.username, u.role, u.credits, u.status, u.created_at,
            COUNT(l.id) as total_sent,
            SUM(CASE WHEN l.status = 'success' THEN 1 ELSE 0 END) as success_sent,
            (SELECT COUNT(*) FROM whatsapp_sessions s WHERE s.account_id IN (SELECT id FROM whatsapp_accounts WHERE user_id = u.id) AND s.status = 'ready') as active_sessions
        FROM users u
        LEFT JOIN whatsapp_logs l ON u.id = l.user_id
        GROUP BY u.id
        ORDER BY u.created_at DESC
    `;
    
    db.query(query, (err, rows) => {
        if (err) return res.status(500).json(err);
        res.json(rows);
    });
});

// 2. UPDATE USER (Kredit, Status, Password)
router.post('/users/:id/update', auth, checkSuperAdmin, async (req, res) => {
    const { credits, status, password } = req.body;
    const userId = req.params.id;
    
    let fields = [];
    let values = [];

    if (credits !== undefined) {
        fields.push('credits = ?');
        values.push(credits);
    }
    if (status) {
        fields.push('status = ?');
        values.push(status);
    }
    // Jika ingin fitur reset password user
    if (password) {
        const bcrypt = require('bcrypt');
        const hash = await bcrypt.hash(password, 10);
        fields.push('password = ?');
        values.push(hash);
    }

    if (fields.length === 0) return res.json({ message: 'Tidak ada data diupdate' });

    values.push(userId);
    const query = `UPDATE users SET ${fields.join(', ')} WHERE id = ?`;

    db.query(query, values, (err) => {
        if (err) return res.status(500).json(err);
        res.json({ success: true, message: 'Data user berhasil diperbarui' });
    });
});

// 3. DELETE USER
router.delete('/users/:id', auth, checkSuperAdmin, (req, res) => {
    // Hapus data terkait (Logs, Session, Account, dll biasanya perlu dihapus dulu atau pakai ON DELETE CASCADE di DB)
    // Disini kita hapus user-nya saja, pastikan relasi DB aman
    db.query('DELETE FROM users WHERE id = ?', [req.params.id], (err) => {
        if (err) return res.status(500).json(err);
        res.json({ success: true, message: 'User dihapus permanen' });
    });
});

// 4. GLOBAL STATISTICS
router.get('/stats', auth, checkSuperAdmin, (req, res) => {
    const query = `
        SELECT 
            (SELECT COUNT(*) FROM users) as total_users,
            (SELECT COUNT(*) FROM whatsapp_logs) as total_messages,
            (SELECT COUNT(*) FROM whatsapp_logs WHERE status='success') as success_messages,
            (SELECT SUM(credits) FROM users) as total_credits_circulating,
            (SELECT COUNT(*) FROM whatsapp_sessions WHERE status='ready') as active_devices
    `;
    
    db.query(query, (err, rows) => {
        if (err) return res.status(500).json(err);
        res.json(rows[0]);
    });
});

router.get('/packages', (req, res) => {
    // Tambahkan system_name dan value ke dalam JSON_OBJECT
    const query = `
        SELECT p.*, 
               CONCAT('[', IFNULL(GROUP_CONCAT(JSON_OBJECT(
                   'id', pf.id, 
                   'text', pf.feature_text, 
                   'system_name', IFNULL(pf.system_name, ''),
                   'value', IFNULL(pf.value, 0),
                   'active', pf.is_active
               ) ORDER BY pf.sort_order ASC), ''), ']') as features
        FROM packages p
        LEFT JOIN package_features pf ON p.id = pf.package_id
        GROUP BY p.id
        ORDER BY p.id ASC
    `;
    
    db.query(query, (err, rows) => {
        if (err) return res.status(500).json({ message: 'Database Error', error: err.code });

        const results = rows.map(row => {
            let features = [];
            try {
                if (row.features && row.features !== '[]') {
                    // Bersihkan object kosong dari IFNULL concat
                    features = JSON.parse(row.features).filter(f => f.id !== undefined);
                }
            } catch (e) { features = []; }
            return { ...row, features };
        });
        res.json(results);
    });
});

// --- ADMIN: TAMBAH FITUR BARU ---
router.post('/packages/:id/features', auth, (req, res) => {
    const { feature_text, system_name, value } = req.body;
    db.query(
        'INSERT INTO package_features (package_id, feature_text, system_name, value, is_active) VALUES (?, ?, ?, ?, 1)',
        [req.params.id, feature_text, system_name || null, value || null],
        (err, result) => {
            if (err) return res.status(500).json(err);
            res.json({ success: true, id: result.insertId });
        }
    );
});

// --- ADMIN: UPDATE FITUR (Teks, System Name, Value, Active) ---
router.put('/features/:id', auth, (req, res) => {
    const { feature_text, system_name, value, is_active } = req.body;
    
    // Jika body hanya kirim is_active (toggle switch)
    if (feature_text === undefined) {
        db.query('UPDATE package_features SET is_active=? WHERE id=?', [is_active, req.params.id], (err) => {
            if (err) return res.status(500).json(err);
            res.json({ success: true });
        });
    } else {
        // Jika update full (Save tombol)
        db.query(
            'UPDATE package_features SET feature_text=?, system_name=?, value=? WHERE id=?',
            [feature_text, system_name || null, value || null, req.params.id],
            (err) => {
                if (err) return res.status(500).json(err);
                res.json({ success: true });
            }
        );
    }
});

// --- ADMIN: HAPUS PAKET ---
router.delete('/packages/:id', auth, (req, res) => {
    const packageId = req.params.id;

    // 1. Hapus fitur-fiturnya dulu (untuk menghindari error foreign key jika tidak cascade)
    db.query('DELETE FROM package_features WHERE package_id = ?', [packageId], (err) => {
        if (err) {
            console.error("Gagal hapus fitur paket:", err);
            return res.status(500).json(err);
        }

        // 2. Hapus paketnya
        db.query('DELETE FROM packages WHERE id = ?', [packageId], (err, result) => {
            if (err) {
                console.error("Gagal hapus paket:", err);
                return res.status(500).json(err);
            }
            res.json({ success: true, message: 'Paket berhasil dihapus' });
        });
    });
});

// --- ADMIN: UPDATE FITUR (Edit Teks / Toggle Active) ---
router.put('/features/:id', auth, (req, res) => {
    const { feature_text, is_active } = req.body;
    db.query(
        'UPDATE package_features SET feature_text=?, is_active=? WHERE id=?',
        [feature_text, is_active, req.params.id],
        (err) => {
            if (err) return res.status(500).json(err);
            res.json({ success: true });
        }
    );
});

// --- ADMIN: TAMBAH FITUR BARU ---
router.post('/packages/:id/features', auth, (req, res) => {
    const { feature_text } = req.body;
    db.query(
        'INSERT INTO package_features (package_id, feature_text, is_active) VALUES (?, ?, 1)',
        [req.params.id, feature_text],
        (err, result) => {
            if (err) return res.status(500).json(err);
            res.json({ success: true, id: result.insertId });
        }
    );
});

// --- ADMIN: HAPUS FITUR ---
router.delete('/features/:id', auth, (req, res) => {
    db.query('DELETE FROM package_features WHERE id=?', [req.params.id], (err) => {
        if (err) return res.status(500).json(err);
        res.json({ success: true });
    });
});

module.exports = router;