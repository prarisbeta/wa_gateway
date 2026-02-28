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

// 1. Endpoint untuk Cek Limit & Update Count (Dipanggil saat klik Copy)
router.post('/generate-widget-limit', auth, async (req, res) => {
    try {
        // Mendapatkan ID Owner/Bos jika yang login adalah Agent
        const ownerId = await getStoreId(req.userId);

        if (!ownerId) {
            return res.status(401).json({ status: 'error', message: 'Unauthorized' });
        }

        // Query untuk mengambil widget_count owner DAN limit dari package_features
        // Gunakan db.promise() karena user.js menggunakan mysql2 promise wrapper
        const query = `
            SELECT 
                u.widget_count, 
                pf.value AS max_limit
            FROM users u
            JOIN package_features pf ON u.package_id = pf.package_id
            WHERE u.id = ? AND pf.system_name = 'wa_widget'
            LIMIT 1
        `;

        const [rows] = await db.promise().query(query, [ownerId]);

        if (rows.length === 0) {
            return res.status(404).json({ 
                status: 'error', 
                message: 'Fitur WA Widget tidak tersedia di paket Anda.' 
            });
        }

        const ownerData = rows[0];
        const currentCount = ownerData.widget_count || 0;
        const maxLimit = parseInt(ownerData.max_limit) || 0;

        // Validasi Limit berdasarkan data Owner
        if (currentCount >= maxLimit) {
            return res.json({ 
                status: 'error', 
                message: `Limit tercapai (${currentCount}/${maxLimit}). Silakan hubungi admin/upgrade paket!` 
            });
        }

        // Update count pada ID Owner (agar limit terhitung secara akumulatif satu tim)
        await db.promise().query(
            'UPDATE users SET widget_count = widget_count + 1 WHERE id = ?', 
            [ownerId]
        );

        res.json({ 
            status: 'success', 
            current: currentCount + 1, 
            limit: maxLimit 
        });

    } catch (err) {
        console.error('Widget Limit Error:', err);
        res.status(500).json({ status: 'error', message: 'Internal Server Error' });
    }
});


// URL: /api/widget.js?n=628...&t=Halo&c=25d366&m=1&pkg=1
router.get('/widget-render.js', (req, res) => {
    const { n, t, c, m, pkg } = req.query;
    res.setHeader('Content-Type', 'application/javascript');

    const isFree = pkg === "1";
    const color = `#${c || '25D366'}`;

    // Logika 5 Model CSS
    let modelStyle = "";
    switch(m) {
        case "2": modelStyle = "border-radius: 50%; width: 60px; height: 60px; justify-content: center;"; break; // Circle
        case "3": modelStyle = `box-shadow: 0 0 15px ${color}; animation: sp-pulse 2s infinite;`; break; // Neon
        case "4": modelStyle = "position: fixed; top: 50%; right: 0; transform: translateY(-50%); border-radius: 10px 0 0 10px;"; break; // Sidebar
        case "5": modelStyle = "transition: all 0.3s ease; transform: scale(1.1);"; break; // Wave
        default: modelStyle = "border-radius: 50px;"; // Classic Pill
    }

    const script = `
    (function() {
        const styleTag = document.createElement('style');
        styleTag.innerHTML = '@keyframes sp-pulse { 0% { transform: scale(1); } 50% { transform: scale(1.05); } 100% { transform: scale(1); } }';
        document.head.appendChild(styleTag);

        const container = document.createElement('div');
        container.id = 'sp-wa-container';
        container.style.cssText = "position:fixed; bottom:20px; right:20px; z-index:999999; font-family:sans-serif; display:flex; flex-direction:column; align-items:center;";

        const btn = \`<a href="https://wa.me/${n}" target="_blank" style="background:${color}; color:white; padding:12px 20px; text-decoration:none; display:flex; align-items:center; box-shadow:0 4px 10px rgba(0,0,0,0.1); ${modelStyle}">
                        <svg viewBox="0 0 32 32" width="24" height="24" fill="white" style="margin-right:8px;"><path d="M16 2a13.94 13.94 0 0 0-11.83 21.3L2 30l6.86-2.14A13.94 13.94 0 1 0 16 2zm0 25.56a11.53 11.53 0 0 1-5.91-1.61l-.42-.25-4.41 1.38 1.4-4.3-.27-.43A11.55 11.55 0 1 1 16 27.56zm6.34-8.66c-.35-.18-2.05-1-2.37-1.12-.31-.11-.54-.18-.77.18-.22.35-.9 1.12-1.1 1.35-.2.22-.4.25-.75.07a9.42 9.42 0 0 1-2.77-1.71 10.43 10.43 0 0 1-1.92-2.39c-.2-.35-.02-.54.15-.71.15-.15.35-.4.52-.61.18-.2.24-.35.35-.59.11-.24.06-.45-.03-.64-.09-.18-.77-1.86-1.05-2.54-.28-.67-.56-.58-.77-.59h-.66c-.24 0-.63.09-.96.45s-1.27 1.25-1.27 3.04 1.3 3.52 1.48 3.76c.18.24 2.56 3.9 6.2 5.48.87.38 1.54.6 2.07.77.87.28 1.66.24 2.29.15.7-.11 2.05-.84 2.34-1.64.29-.8.29-1.49.2-1.64-.08-.15-.31-.24-.65-.42z"/></svg>
                        <span>${t}</span>
                    </a>\`;

        const credit = \`<div id="sp-credit" style="text-align:center!important; font-size:10px!important; margin-top:5px!important; display:block!important; visibility:visible!important;">Powered by <a href="https://sebarpesan.id" target="_blank" style="color:${color}; text-decoration:none; font-weight:bold;">SebarPesan</a></div>\`;

        container.innerHTML = btn + (${isFree} ? credit : '');
        document.body.appendChild(container);

        // ANTI-TAMPER LOGIC
        if(${isFree}) {
            setInterval(() => {
                const c = document.getElementById('sp-credit');
                if(!c || c.offsetHeight === 0 || window.getComputedStyle(c).display === 'none') {
                    document.body.innerHTML = "<div style='text-align:center;margin-top:20%;'><h2>Widget Error: Credit SebarPesan dihapus.</h2></div>";
                }
            }, 3000);
        }
    })();`;
    res.send(script);
});

module.exports = router;