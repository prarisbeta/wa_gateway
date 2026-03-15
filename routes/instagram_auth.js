const express = require('express');
const router = express.Router();
const db = require('../config/db');
const auth = require('../middleware/authMiddleware');

const APP_ID = '1709169130492317'; 
const APP_SECRET = '93660859ea64b821c35f41342087d7b2';
const REDIRECT_URI = 'https://apps.sebarpesan.id/auth/facebook/callback';

// 1. Endpoint untuk mengarahkan user ke halaman Login Facebook
router.get('/login', auth, (req, res) => {
    const userId = req.userId; // ID dari SebarPesan
    // State digunakan untuk mengingat siapa user yang sedang login
    const state = Buffer.from(JSON.stringify({ userId })).toString('base64');
    
    const scope = 'instagram_manage_messages,instagram_basic,pages_show_list,pages_manage_metadata';
    const authUrl = `https://www.facebook.com/v19.0/dialog/oauth?client_id=${APP_ID}&redirect_uri=${REDIRECT_URI}&state=${state}&scope=${scope}`;
    
    res.json({ url: authUrl });
});

// 2. Endpoint Callback (Dipanggil oleh Meta setelah user mengizinkan)
router.get('/callback', async (req, res) => {
    const { code, state } = req.query;
    if (!code) return res.send('Otorisasi dibatalkan');

    const decodedState = JSON.parse(Buffer.from(state, 'base64').toString('ascii'));
    const userId = decodedState.userId;

    try {
        // A. Tukar "Code" dengan "Access Token" sementara
        const tokenRes = await fetch(`https://graph.facebook.com/v19.0/oauth/access_token?client_id=${APP_ID}&redirect_uri=${REDIRECT_URI}&client_secret=${APP_SECRET}&code=${code}`);
        const tokenData = await tokenRes.json();
        const accessToken = tokenData.access_token;

        // B. (Opsional tapi disarankan) Tukar token sementara dengan Long-Lived Token (Tahan 60 hari)
        // ... kode pertukaran long lived token ...

        // C. Cari Halaman Facebook (Fanspage) milik user ini
        const pagesRes = await fetch(`https://graph.facebook.com/v19.0/me/accounts?access_token=${accessToken}`);
        const pagesData = await pagesRes.json();
        
        if (pagesData.data.length === 0) return res.send('Tidak ada Halaman Facebook yang ditemukan.');

        // D. Cari Akun Instagram yang terhubung ke Halaman Facebook tersebut
        for (let page of pagesData.data) {
            const pageToken = page.access_token; // Gunakan Page Token untuk interaksi
            const igRes = await fetch(`https://graph.facebook.com/v19.0/${page.id}?fields=instagram_business_account&access_token=${pageToken}`);
            const igData = await igRes.json();

            if (igData.instagram_business_account) {
                const igAccountId = igData.instagram_business_account.id;
                
                // E. Simpan ke Database
                db.query(
                    `INSERT INTO instagram_accounts (user_id, fb_page_id, ig_account_id, access_token, account_name) 
                     VALUES (?, ?, ?, ?, ?)
                     ON DUPLICATE KEY UPDATE access_token = VALUES(access_token)`,
                    [userId, page.id, igAccountId, pageToken, page.name]
                );
            }
        }

        res.send('<script>alert("Instagram berhasil dihubungkan!"); window.close();</script>');
    } catch (error) {
        res.status(500).send('Terjadi kesalahan saat memproses token.');
    }
});

module.exports = router;