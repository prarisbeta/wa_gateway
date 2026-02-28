const express = require('express');
const crypto = require('crypto');
const db = require('../config/db');
const auth = require('../middleware/authMiddleware'); 
const router = express.Router();

// --- KONFIGURASI DUITKU (Gunakan Sandbox untuk Testing, Production untuk Live) ---
const DUITKU_ENV = 'sandbox'; // Ubah ke 'production' jika sudah live
const MERCHANT_CODE = 'DS28305'; // Masukkan Merchant Code Anda
const MERCHANT_KEY = 'cb70ae9b0cc4c3ae3bb876af6767246f'; // Masukkan Merchant Key Anda
const BASE_URL = DUITKU_ENV === 'sandbox' 
    ? 'https://api-sandbox.duitku.com' 
    : 'https://api-prod.duitku.com';

// router.post('/create-invoice', auth, async (req, res) => {
//     const userId = req.userId;
//     const { packageId } = req.body;

//     try {
//         // 1. Ambil data paket & user dari database
//         const [pkgRows] = await db.promise().query('SELECT * FROM packages WHERE id = ?', [packageId]);
//         const [userRows] = await db.promise().query('SELECT * FROM users WHERE id = ?', [userId]);

//         if (pkgRows.length === 0 || userRows.length === 0) {
//             return res.status(404).json({ message: 'Data tidak ditemukan' });
//         }

//         const pkg = pkgRows[0];
//         const user = userRows[0];
//         const merchantOrderId = 'INV-' + Date.now() + '-' + userId;
//         const paymentAmount = parseInt(pkg.price_monthly); 
        
//         // 2. Persiapkan Headers Signature (Sesuai Gambar 2 & 3)
//         // FORMAT: SHA256(MERCHANT_CODE + TIMESTAMP + API_KEY)
//         const timestamp = Date.now().toString(); 
//         const stringToHash = MERCHANT_CODE + timestamp + MERCHANT_KEY;
//         const xDuitkuSignature = crypto.createHash('sha256').update(stringToHash).digest('hex');

//         // 3. Susun Request Body (Sesuai Gambar 3 - Request Parameter)
//         const payload = {
//             merchantCode: MERCHANT_CODE,
//             paymentAmount: paymentAmount,
//             merchantOrderId: merchantOrderId,
//             productDetails: `Pembelian Paket ${pkg.name}`,
//             additionalParam: '',
//             merchantUserInfo: user.username,
//             customerVaName: user.username,
//             email: user.email || `${user.username}@test.com`,
//             phoneNumber: user.phone || '08123456789',
//             itemDetails: [{
//                 name: pkg.name,
//                 price: paymentAmount,
//                 quantity: 1
//             }],
//             customerDetail: {
//                 firstName: user.firstName || user.username,
//                 lastName: user.lastName || '08123456789',
//                 email: user.email || `${user.username}@test.com`,
//                 phoneNumber: user.phone || '08123456789',
//                 billingAddress: {
//                     firstName: user.firstName || user.username,
//                     lastName: user.lastName || "",
//                     address: user.address || "Jl. Kembangan Raya",
//                     city: user.city || "Jakarta",
//                     postalCode: user.postalCode || "11530",
//                     phone: user.phone || '08123456789',
//                     countryCode: "ID"
//                 },
//                 shippingAddress: {
//                     firstName: user.firstName || user.username,
//                     lastName: user.lastName || "",
//                     address: user.address || "Jl. Kembangan Raya",
//                     city: user.city || "Jakarta",
//                     postalCode: user.postalCode || "11530",
//                     phone: user.phone || '08123456789',
//                     countryCode: "ID"
//                 }
//             },
//             callbackUrl: `https://apps.sebarpesan.id/api/payment/callback`,
//             returnUrl: `https://apps.sebarpesan.id/dashboard.html`,
//             expiryPeriod: 10 // Sesuai contoh JSON di gambar
//         };

//         // 4. Kirim Request dengan Headers yang diminta (Sesuai Gambar 2)
//         const response = await fetch(`${BASE_URL}/api/merchant/createInvoice`, {
//             method: 'POST',
//             headers: {
//                 'Accept': 'application/json',
//                 'Content-Type': 'application/json',
//                 'x-duitku-signature': xDuitkuSignature,
//                 'x-duitku-timestamp': timestamp,
//                 'x-duitku-merchantcode': MERCHANT_CODE
//             },
//             body: JSON.stringify(payload)
//         });

//         // Menangani kemungkinan error "Unexpected end of JSON input"
//         const textResponse = await response.text();
//         let data;
//         try {
//             data = JSON.parse(textResponse);
//         } catch (e) {
//             console.error(">>> [ERROR] Respon bukan JSON:", textResponse);
//             return res.status(502).json({ message: 'Respon gateway tidak valid' });
//         }

//         if (data.statusCode === '00') {
//             await db.promise().query(
//                 'INSERT INTO transactions (user_id, package_id, merchant_order_id, reference, amount, status) VALUES (?, ?, ?, ?, ?, "pending")',
//                 [userId, packageId, merchantOrderId, data.reference, paymentAmount]
//             );
//             res.json({ success: true, reference: data.reference, paymentUrl: data.paymentUrl });
//         } else {
//             res.status(400).json({ message: data.statusMessage || 'Gagal membuat invoice' });
//         }

//     } catch (error) {
//         console.error("Fatal Error:", error);
//         res.status(500).json({ message: 'Internal Server Error' });
//     }
// });


// router.post('/callback', (req, res) => {
//     const {
//         merchantCode, amount, merchantOrderId, productDetail,
//         additionalParam, paymentCode, resultCode, merchantUserId,
//         reference, signature, publisherOrderId, spUserHash,
//         settlementDate, issuerCode, bankAppCode, bankOrderId,
//         bankRespCode, bankRespMsg, cardName, cardType,
//         maskedNumber, tokenId
//     } = req.body;

//     console.log(`\n=== [DEBUG CALLBACK START] ===`);

//     // 1. Verifikasi Signature
//     const calcSignature = crypto.createHash('md5')
//         .update(merchantCode + amount + merchantOrderId + MERCHANT_KEY)
//         .digest('hex');

//     if (signature !== calcSignature) {
//         console.error(`>>> [DEBUG ERROR] Signature Mismatch!`);
//         return res.status(400).json({ message: 'Bad Signature' });
//     }

//     // 2. Persiapkan Update Transaksi
//     const sqlUpdateTrans = `
//         UPDATE transactions SET 
//             status = ?, product_detail = ?, additional_param = ?, payment_code = ?, 
//             result_code = ?, merchant_user_id = ?, reference = ?, publisher_order_id = ?, 
//             sp_user_hash = ?, settlement_date = ?, issuer_code = ?, bank_app_code = ?, 
//             bank_order_id = ?, bank_resp_code = ?, bank_resp_msg = ?, card_name = ?, 
//             card_type = ?, masked_number = ?, token_id = ?, signature = ?
//         WHERE merchant_order_id = ?
//     `;

//     const statusFinal = (resultCode === '00') ? 'success' : 'failed';
//     const paramsUpdate = [
//         statusFinal, productDetail, additionalParam, paymentCode, 
//         resultCode, merchantUserId, reference, publisherOrderId, 
//         spUserHash, settlementDate, issuerCode, bankAppCode, 
//         bankOrderId, bankRespCode, bankRespMsg, cardName, 
//         cardType, maskedNumber, tokenId, signature, merchantOrderId
//     ];

//     db.query(sqlUpdateTrans, paramsUpdate, (err, result) => {
//         if (err) {
//             console.error(">>> [DEBUG ERROR SQL 1]:", err.message);
//             return res.status(500).json({ message: 'DB Update Error' });
//         }

//         // 3. Jika Pembayaran Sukses (00)
//         if (resultCode === '00') {
//             const qSelect = `
//                 SELECT t.user_id, t.package_id, pf.value as credit_value
//                 FROM transactions t
//                 JOIN package_features pf ON t.package_id = pf.package_id
//                 WHERE t.merchant_order_id = ? AND pf.system_name = 'credits'
//                 LIMIT 1
//             `;

//             db.query(qSelect, [merchantOrderId], (err, rows) => {
//                 if (err || !rows || rows.length === 0) {
//                     console.error(">>> [DEBUG ERROR SQL 2]: Gagal ambil data paket.");
//                     return;
//                 }

//                 const { user_id, package_id, credit_value } = rows[0];
//                 const creditsToAdd = parseInt(credit_value);

//                 // 4. Update Saldo User
//                 const sqlUpdateUser = 'UPDATE users SET package_id = ?, credits = credits + ? WHERE id = ?';
//                 db.query(sqlUpdateUser, [package_id, creditsToAdd, user_id], (err) => {
//                     if (err) {
//                         console.error(">>> [DEBUG ERROR SQL 3]:", err.message);
//                     } else {
//                         // 5. AMBIL SALDO TERBARU
//                         db.query('SELECT credits FROM users WHERE id = ?', [user_id], (err, userRow) => {
//                             if (!err && userRow.length > 0) {
//                                 const finalCredits = userRow[0].credits;
                                
//                                 // --- PERBAIKAN DI SINI ---
//                                 // Ambil instance socket.io yang sudah diset di app.js
//                                 const io = req.app.get('socketio');                                 
//                                 if (io) {
//                                     io.emit('update:credits', { 
//                                         userId: user_id, 
//                                         credits: finalCredits 
//                                     });
//                                     console.log(`>>> [SOCKET] Berhasil kirim update ke User ${user_id}: ${finalCredits}`);
//                                 } else {
//                                     console.warn(">>> [WARN] Socket.io instance tidak ditemukan di req.app");
//                                 }
//                             }
//                         });
//                     }
//                 });
//             });
//         } else {
//             console.log(`>>> [DEBUG] Payment Failed/Cancelled. Status: ${statusFinal}`);
//         }

//         res.status(200).send('OK');
//     });
// });

router.post('/create-invoice', auth, async (req, res) => {
    const userId = req.userId;
    // 1. Tangkap variabel cycle dari frontend (default 1 bulan jika kosong)
    const { packageId, cycle } = req.body;
    const billingCycle = parseInt(cycle) || 1;

    try {
        // Ambil data paket & user dari database
        const [pkgRows] = await db.promise().query('SELECT * FROM packages WHERE id = ?', [packageId]);
        const [userRows] = await db.promise().query('SELECT * FROM users WHERE id = ?', [userId]);

        if (pkgRows.length === 0 || userRows.length === 0) {
            return res.status(404).json({ message: 'Data tidak ditemukan' });
        }

        const pkg = pkgRows[0];
        const user = userRows[0];
        const merchantOrderId = 'INV-' + Date.now() + '-' + userId;

        // 2. Logika Penentuan Harga Berdasarkan Siklus Tagihan
        let paymentAmount = parseInt(pkg.price_monthly); 
        let cycleText = '1 Bulan';

        if (billingCycle === 3) {
            paymentAmount = parseInt(pkg.price_3_months) || (paymentAmount * 3); // Fallback hitung otomatis jika kolom kosong
            cycleText = '3 Bulan';
        } else if (billingCycle === 12) {
            paymentAmount = parseInt(pkg.price_annual);
            cycleText = '1 Tahun';
        }
        
        // Persiapkan Headers Signature
        const timestamp = Date.now().toString(); 
        const stringToHash = MERCHANT_CODE + timestamp + MERCHANT_KEY;
        const xDuitkuSignature = crypto.createHash('sha256').update(stringToHash).digest('hex');

        // Susun Request Body 
        const payload = {
            merchantCode: MERCHANT_CODE,
            paymentAmount: paymentAmount,
            merchantOrderId: merchantOrderId,
            productDetails: `Pembelian Paket ${pkg.name} (${cycleText})`, // Nama produk diupdate
            additionalParam: '',
            merchantUserInfo: user.username,
            customerVaName: user.username,
            email: user.email || `${user.username}@test.com`,
            phoneNumber: user.phone || '08123456789',
            itemDetails: [{
                name: `Langganan ${pkg.name} - ${cycleText}`, // Detail item diupdate
                price: paymentAmount,
                quantity: 1
            }],
            customerDetail: {
                firstName: user.firstName || user.username,
                lastName: user.lastName || '08123456789',
                email: user.email || `${user.username}@test.com`,
                phoneNumber: user.phone || '08123456789',
                billingAddress: {
                    firstName: user.firstName || user.username,
                    lastName: user.lastName || "",
                    address: user.address || "Jl. Kembangan Raya",
                    city: user.city || "Jakarta",
                    postalCode: user.postalCode || "11530",
                    phone: user.phone || '08123456789',
                    countryCode: "ID"
                },
                shippingAddress: {
                    firstName: user.firstName || user.username,
                    lastName: user.lastName || "",
                    address: user.address || "Jl. Kembangan Raya",
                    city: user.city || "Jakarta",
                    postalCode: user.postalCode || "11530",
                    phone: user.phone || '08123456789',
                    countryCode: "ID"
                }
            },
            callbackUrl: `https://apps.sebarpesan.id/api/payment/callback`,
            returnUrl: `https://apps.sebarpesan.id/dashboard.html`,
            expiryPeriod: 10
        };

        // Kirim Request
        const response = await fetch(`${BASE_URL}/api/merchant/createInvoice`, {
            method: 'POST',
            headers: {
                'Accept': 'application/json',
                'Content-Type': 'application/json',
                'x-duitku-signature': xDuitkuSignature,
                'x-duitku-timestamp': timestamp,
                'x-duitku-merchantcode': MERCHANT_CODE
            },
            body: JSON.stringify(payload)
        });

        const textResponse = await response.text();
        let data;
        try {
            data = JSON.parse(textResponse);
        } catch (e) {
            console.error(">>> [ERROR] Respon bukan JSON:", textResponse);
            return res.status(502).json({ message: 'Respon gateway tidak valid' });
        }

        if (data.statusCode === '00') {
            // 3. Simpan parameter 'billing_cycle' ke database transaksi
            await db.promise().query(
                'INSERT INTO transactions (user_id, package_id, billing_cycle, merchant_order_id, reference, amount, status) VALUES (?, ?, ?, ?, ?, ?, "pending")',
                [userId, packageId, billingCycle, merchantOrderId, data.reference, paymentAmount]
            );
            res.json({ success: true, reference: data.reference, paymentUrl: data.paymentUrl });
        } else {
            res.status(400).json({ message: data.statusMessage || 'Gagal membuat invoice' });
        }

    } catch (error) {
        console.error("Fatal Error:", error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
});


router.post('/callback', (req, res) => {
    const {
        merchantCode, amount, merchantOrderId, productDetail,
        additionalParam, paymentCode, resultCode, merchantUserId,
        reference, signature, publisherOrderId, spUserHash,
        settlementDate, issuerCode, bankAppCode, bankOrderId,
        bankRespCode, bankRespMsg, cardName, cardType,
        maskedNumber, tokenId
    } = req.body;

    console.log(`\n=== [DEBUG CALLBACK START] ===`);

    // 1. Verifikasi Signature
    const calcSignature = crypto.createHash('md5')
        .update(merchantCode + amount + merchantOrderId + MERCHANT_KEY)
        .digest('hex');

    if (signature !== calcSignature) {
        console.error(`>>> [DEBUG ERROR] Signature Mismatch!`);
        return res.status(400).json({ message: 'Bad Signature' });
    }

    // 2. Persiapkan Update Transaksi
    const sqlUpdateTrans = `
        UPDATE transactions SET 
            status = ?, product_detail = ?, additional_param = ?, payment_code = ?, 
            result_code = ?, merchant_user_id = ?, reference = ?, publisher_order_id = ?, 
            sp_user_hash = ?, settlement_date = ?, issuer_code = ?, bank_app_code = ?, 
            bank_order_id = ?, bank_resp_code = ?, bank_resp_msg = ?, card_name = ?, 
            card_type = ?, masked_number = ?, token_id = ?, signature = ?
        WHERE merchant_order_id = ?
    `;

    const statusFinal = (resultCode === '00') ? 'success' : 'failed';
    const paramsUpdate = [
        statusFinal, productDetail, additionalParam, paymentCode, 
        resultCode, merchantUserId, reference, publisherOrderId, 
        spUserHash, settlementDate, issuerCode, bankAppCode, 
        bankOrderId, bankRespCode, bankRespMsg, cardName, 
        cardType, maskedNumber, tokenId, signature, merchantOrderId
    ];

    db.query(sqlUpdateTrans, paramsUpdate, (err, result) => {
        if (err) {
            console.error(">>> [DEBUG ERROR SQL 1]:", err.message);
            return res.status(500).json({ message: 'DB Update Error' });
        }

        // 3. Jika Pembayaran Sukses (00)
        if (resultCode === '00') {
            // PERUBAHAN: Tambahkan t.billing_cycle pada SELECT query
            const qSelect = `
                SELECT t.user_id, t.package_id, t.billing_cycle, pf.value as credit_value
                FROM transactions t
                JOIN package_features pf ON t.package_id = pf.package_id
                WHERE t.merchant_order_id = ? AND pf.system_name = 'credits'
                LIMIT 1
            `;

            db.query(qSelect, [merchantOrderId], (err, rows) => {
                if (err || !rows || rows.length === 0) {
                    console.error(">>> [DEBUG ERROR SQL 2]: Gagal ambil data paket.");
                    return;
                }

                const { user_id, package_id, credit_value, billing_cycle } = rows[0];
                const creditsToAdd = parseInt(credit_value) || 0;
                const cycleMonths = parseInt(billing_cycle) || 1; // Default 1 bulan

                // 4. Update Saldo & Masa Aktif (expired_at) User
                // Logika GREATEST memastikan jika user beli saat masih aktif, masa aktif akan diakumulasi (ditambah dari tanggal expired).
                // Jika sudah hangus (atau NULL), dihitung mulai hari ini.
                const sqlUpdateUser = `
                    UPDATE users 
                    SET package_id = ?, 
                        credits = credits + ?,
                        expired_at = DATE_ADD(GREATEST(IFNULL(expired_at, NOW()), NOW()), INTERVAL ? MONTH)
                    WHERE id = ?
                `;
                
                db.query(sqlUpdateUser, [package_id, creditsToAdd, cycleMonths, user_id], (err) => {
                    if (err) {
                        console.error(">>> [DEBUG ERROR SQL 3]:", err.message);
                    } else {
                        // 5. AMBIL SALDO TERBARU
                        db.query('SELECT credits FROM users WHERE id = ?', [user_id], (err, userRow) => {
                            if (!err && userRow.length > 0) {
                                const finalCredits = userRow[0].credits;
                                
                                const io = req.app.get('socketio');                                
                                if (io) {
                                    io.emit('update:credits', { 
                                        userId: user_id, 
                                        credits: finalCredits 
                                    });
                                    console.log(`>>> [SOCKET] Berhasil kirim update ke User ${user_id}: ${finalCredits}`);
                                } else {
                                    console.warn(">>> [WARN] Socket.io instance tidak ditemukan di req.app");
                                }
                            }
                        });
                    }
                });
            });
        } else {
            console.log(`>>> [DEBUG] Payment Failed/Cancelled. Status: ${statusFinal}`);
        }

        res.status(200).send('OK');
    });
});

// 3. ENDPOINT UNTUK MENGAMBIL RIWAYAT TRANSAKSI USER
router.get('/history', auth, (req, res) => {
    const userId = req.userId;

    const query = `
        SELECT 
            t.merchant_order_id, 
            t.amount, 
            t.status, 
            t.created_at, 
            t.billing_cycle,
            p.name as package_name 
        FROM transactions t
        LEFT JOIN packages p ON t.package_id = p.id
        WHERE t.user_id = ?
        ORDER BY t.created_at DESC
    `;

    db.query(query, [userId], (err, rows) => {
        if (err) {
            console.error("Error Get History:", err);
            return res.status(500).json({ message: 'Terjadi kesalahan pada server' });
        }
        res.json(rows);
    });
});

module.exports = router;