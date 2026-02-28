const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const db = require('../config/db');
const auth = require('../middleware/authMiddleware'); // Pastikan path ini benar
const { OAuth2Client } = require('google-auth-library');

const router = express.Router();

const GOOGLE_CLIENT_ID = '873609365707-778317lgqsnj9s8p42labce19fqhituh.apps.googleusercontent.com';
const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID);

// REGISTER
router.post('/register', async (req, res) => {
    const { username, password, email, first_name, last_name } = req.body;
    try {
        const hash = await bcrypt.hash(password, 10);
        const upperFirstName = first_name ? first_name.toUpperCase() : '';
        const upperLastName = last_name ? last_name.toUpperCase() : '';
        db.query(
            'INSERT INTO users (username, password, email, firstName, lastName) VALUES (?, ?, ?, ?, ?)',
            [username, hash, email, upperFirstName, upperLastName],
            (err) => {
                if (err) return res.status(500).json(err);
                res.json({ message: 'Register berhasil' });
            }
        );
    } catch (e) {
        res.status(500).json({ message: 'Error hashing password' });
    }
});

router.post('/google', async (req, res) => {
    const { credential } = req.body;

    try {
        // 1. Verifikasi token dari Google
        const ticket = await googleClient.verifyIdToken({
            idToken: credential,
            audience: GOOGLE_CLIENT_ID,
        });
        
        // Dapatkan data profil user dari Google
        const payload = ticket.getPayload();
        const googleId = payload['sub'];
        const email = payload['email'];
        const name = payload['name'];
        
        // 2. Cek apakah user sudah terdaftar di database
        db.query('SELECT * FROM users WHERE email = ? OR google_id = ?', [email, googleId], (err, rows) => {
            if (err) return res.status(500).json({ message: 'Database error' });

            if (rows.length > 0) {
                // 3a. USER SUDAH ADA -> Lakukan proses LOGIN
                const user = rows[0];
                
                if (!user.google_id) {
                    db.query('UPDATE users SET google_id = ? WHERE id = ?', [googleId, user.id]);
                }

                // FIX 1: Gunakan 'SECRET_KEY' agar sama dengan login biasa
                const token = jwt.sign(
                    { id: user.id, role: user.role }, 
                    'SECRET_KEY', 
                    { expiresIn: '1d' }
                );

                // FIX 2: Tambahkan pengiriman credits
                return res.json({ 
                    success: true, 
                    token, 
                    username: user.username, 
                    role: user.role,
                    credits: user.credits 
                });

            } else {
                // 3b. USER BELUM ADA -> Lakukan proses REGISTER OTOMATIS
                const username = name.replace(/\s+/g, '').toLowerCase() + Math.floor(Math.random() * 1000);
                const defaultPackageId = 1; 

                const insertQuery = `
                    INSERT INTO users (username, email, google_id, role, package_id, status, credits) 
                    VALUES (?, ?, ?, 'user', ?, 'active', 0)
                `;

                db.query(insertQuery, [username, email, googleId, defaultPackageId], (insertErr, result) => {
                    if (insertErr) return res.status(500).json({ message: 'Gagal register otomatis' });

                    const newUserId = result.insertId;
                    
                    // FIX 1: Gunakan 'SECRET_KEY'
                    const token = jwt.sign(
                        { id: newUserId, role: 'user' }, 
                        'SECRET_KEY', 
                        { expiresIn: '1d' }
                    );

                    // FIX 2: Tambahkan credits
                    res.json({ 
                        success: true, 
                        token, 
                        username: username, 
                        role: 'user',
                        credits: 0 
                    });
                });
            }
        });

    } catch (error) {
        console.error("Google Auth Error:", error);
        res.status(401).json({ message: 'Token Google tidak valid' });
    }
});

router.post('/facebook', async (req, res) => {
    const { accessToken } = req.body;

    try {
        // 1. Ambil data profil dari server Facebook menggunakan Token
        const fbResponse = await fetch(`https://graph.facebook.com/me?fields=id,name,email&access_token=${accessToken}`);
        const fbData = await fbResponse.json();

        if (fbData.error) {
            return res.status(401).json({ message: 'Token Facebook tidak valid' });
        }

        const facebookId = fbData.id;
        const name = fbData.name;
        // Catatan: Kadang user FB tidak mendaftarkan email (pakai no HP), jadi kita buat fallback email dummy
        const email = fbData.email || `${facebookId}@facebook-user.com`; 

        // 2. Cek apakah user sudah ada di database
        db.query('SELECT * FROM users WHERE email = ? OR facebook_id = ?', [email, facebookId], (err, rows) => {
            if (err) return res.status(500).json({ message: 'Database error' });

            if (rows.length > 0) {
                // 3a. USER SUDAH ADA -> LOGIN
                const user = rows[0];
                
                // Jika user login via FB untuk pertama kali (tapi email sudah terdaftar), update facebook_id
                if (!user.facebook_id) {
                    db.query('UPDATE users SET facebook_id = ? WHERE id = ?', [facebookId, user.id]);
                }

                // Generate JWT Token persis seperti login manual & google (Gunakan 'SECRET_KEY')
                const token = jwt.sign(
                    { id: user.id, role: user.role }, 
                    'SECRET_KEY', 
                    { expiresIn: '1d' }
                );

                return res.json({ 
                    success: true, 
                    token, 
                    username: user.username, 
                    role: user.role,
                    credits: user.credits 
                });

            } else {
                // 3b. USER BELUM ADA -> REGISTER OTOMATIS
                // Buat username dari nama (hilangkan spasi & tambah angka random)
                const username = name.replace(/\s+/g, '').toLowerCase() + Math.floor(Math.random() * 1000);
                const defaultPackageId = 1;

                const insertQuery = `
                    INSERT INTO users (username, email, facebook_id, role, package_id, status, credits) 
                    VALUES (?, ?, ?, 'user', ?, 'active', 0)
                `;

                db.query(insertQuery, [username, email, facebookId, defaultPackageId], (insertErr, result) => {
                    if (insertErr) return res.status(500).json({ message: 'Gagal register otomatis' });

                    const newUserId = result.insertId;
                    
                    const token = jwt.sign(
                        { id: newUserId, role: 'user' }, 
                        'SECRET_KEY', 
                        { expiresIn: '1d' }
                    );

                    res.json({ 
                        success: true, 
                        token, 
                        username: username, 
                        role: 'user',
                        credits: 0 
                    });
                });
            }
        });

    } catch (error) {
        console.error("Facebook Auth Error:", error);
        res.status(500).json({ message: 'Terjadi kesalahan pada server' });
    }
});

// LOGIN
router.post('/login', (req, res) => {
    const { username, password } = req.body;

    db.query(
        'SELECT * FROM users WHERE username = ?',
        [username],
        async (err, result) => {
            if (err) return res.status(500).json(err);
            if (result.length === 0)
                return res.status(401).json({ message: 'User tidak ditemukan' });

            // Cek Status Suspend
            if (result[0].status === 'suspended') {
                return res.status(403).json({ 
                    message: 'Akun Anda telah disuspend oleh Admin. Hubungi pemilik.' 
                });
            }

            // Cek Password
            const valid = await bcrypt.compare(password, result[0].password);
            if (!valid)
                return res.status(401).json({ message: 'Password salah' });

            // --- LOGIKA BARU: AMBIL CREDIT ---
            let finalCredits = result[0].credits;
            const userRole = result[0].role;
            const parentId = result[0].parent_id;

            // Fungsi Helper untuk kirim respon akhir
            const sendResponse = (creditValue) => {
                const token = jwt.sign(
                    { id: result[0].id, role: userRole },                
                    'SECRET_KEY',
                    { expiresIn: '1d' }
                );

                res.json({ 
                    token, 
                    role: userRole,
                    username: result[0].username,
                    credits: creditValue // Mengirim credit yang sudah disesuaikan
                });
            };

            // Jika Agent, ambil credit milik BOSS (Parent)
            if (userRole === 'agent' && parentId) {
                db.query('SELECT credits FROM users WHERE id = ?', [parentId], (err, parentRows) => {
                    if (!err && parentRows.length > 0) {
                        finalCredits = parentRows[0].credits;
                    }
                    sendResponse(finalCredits);
                });
            } else {
                // Jika Admin/Owner, pakai credit sendiri
                sendResponse(finalCredits);
            }
        }
    );
});

// MENUS (DILINDUNGI AUTH)
router.get('/menus', auth, (req, res) => {
    // req.user diisi oleh middleware 'auth'
    const userRole = req.user.role; 

    let query = '';
    if (userRole === 'superadmin') {
        query = "SELECT * FROM menus WHERE role_access IN ('all', 'superadmin') ORDER BY ordering ASC";
    } else if (userRole === 'admin') {
        query = "SELECT * FROM menus WHERE role_access IN ('all', 'admin') ORDER BY ordering ASC";
    } else if (userRole === 'user') {
        query = "SELECT * FROM menus WHERE role_access IN ('all', 'user') ORDER BY ordering ASC";
    } else {
        query = "SELECT * FROM menus WHERE role_access IN ('all', 'agent') ORDER BY ordering ASC";
    }
    console.log(query);
    db.query(query, [], (err, rows) => {
        if (err) return res.status(500).json(err);
        res.json(rows);
    });
});

// --- GET USER PROFILE ---
router.get('/profile', auth, (req, res) => {
    db.query('SELECT id, username, email, role, credits FROM users WHERE id = ?', [req.userId], (err, rows) => {
        if (err) return res.status(500).json(err);
        if (!rows.length) return res.status(404).json({ message: 'User not found' });
        res.json(rows[0]);
    });
});

// --- UPDATE PROFILE (Email/Username) ---
router.put('/profile', auth, (req, res) => {
    const { email, username } = req.body;
    
    // Cek apakah username sudah dipakai orang lain
    db.query('SELECT id FROM users WHERE username = ? AND id != ?', [username, req.userId], (err, rows) => {
        if (rows.length > 0) return res.status(400).json({ message: 'Username sudah digunakan user lain' });

        db.query('UPDATE users SET email = ?, username = ? WHERE id = ?', [email, username, req.userId], (err) => {
            if (err) return res.status(500).json(err);
            res.json({ success: true, message: 'Profil berhasil diperbarui' });
        });
    });
});

// --- CHANGE PASSWORD ---
router.put('/profile/password', auth, async (req, res) => {
    const { oldPassword, newPassword } = req.body;

    // 1. Ambil password lama dari DB
    db.query('SELECT password FROM users WHERE id = ?', [req.userId], async (err, rows) => {
        if (err) return res.status(500).json(err);
        const user = rows[0];

        // 2. Cek kecocokan password lama
        const match = await bcrypt.compare(oldPassword, user.password);
        if (!match) return res.status(400).json({ message: 'Password lama salah!' });

        // 3. Hash password baru
        const hash = await bcrypt.hash(newPassword, 10);

        // 4. Update ke DB
        db.query('UPDATE users SET password = ? WHERE id = ?', [hash, req.userId], (err) => {
            if (err) return res.status(500).json(err);
            res.json({ success: true, message: 'Password berhasil diubah' });
        });
    });
});

module.exports = router;