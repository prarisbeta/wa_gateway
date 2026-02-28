const db = require('../config/db');

const checkLimit = (userId, featureType) => {
    return new Promise((resolve, reject) => {
        // 1. Mapping featureType ke system_name di database
        const systemNameMap = {
            'autoreply': 'is_autoreply_enabled',
            'blast_unlimited': 'is_blast_unlimited',
            'device': 'limit_devices',
            'contact': 'limit_contacts',
            'team': 'limit_team',
            'api': 'limit_api_slots',
            'rotator': 'limit_link_rotator'
        };

        const systemName = systemNameMap[featureType];
        
        // Jika fitur tidak dikenali, loloskan saja (fail safe)
        if (!systemName) return resolve({ allowed: true });

        // 2. Query untuk mengambil VALUE limit dari package_features 
        // berdasarkan package_id milik user
        const queryUser = `
            SELECT pf.value 
            FROM users u
            JOIN package_features pf ON u.package_id = pf.package_id
            WHERE u.id = ? AND pf.system_name = ? AND pf.is_active = 1
        `;

        db.query(queryUser, [userId, systemName], (err, rows) => {
            if (err) return resolve({ allowed: true }); // Loloskan jika error DB
            
            // Jika fitur tidak ditemukan di paket user (atau is_active = 0), anggap limitnya 0 (tidak boleh)
            let limitValue = rows.length > 0 ? parseInt(rows[0].value) : 0;

            // --- LOGIKA UNTUK FITUR ON/OFF (BOOLEAN) ---
            if (featureType === 'autoreply' || featureType === 'blast_unlimited') {
                if (limitValue === 1) return resolve({ allowed: true });
                return resolve({ allowed: false, message: 'Paket Anda tidak mendukung fitur ini. Silakan upgrade.' });
            }

            // --- LOGIKA UNTUK FITUR JUMLAH (NUMERIC) ---
            // Jika Limit -1, berarti UNLIMITED
            if (limitValue === -1) {
                return resolve({ allowed: true });
            }

            // Tentukan query untuk menghitung jumlah penggunaan saat ini
            let checkQuery = '';
            switch (featureType) {
                case 'device':
                    checkQuery = 'SELECT COUNT(*) as total FROM whatsapp_accounts WHERE user_id = ?';
                    break;
                case 'contact':
                    checkQuery = 'SELECT COUNT(*) as total FROM whatsapp_contacts WHERE user_id = ?';
                    break;
                case 'team':
                    checkQuery = 'SELECT COUNT(*) as total FROM users WHERE parent_id = ?';
                    break;
                default:
                    return resolve({ allowed: true });
            }

            // 3. Hitung Penggunaan Saat Ini
            db.query(checkQuery, [userId], (err, countRows) => {
                if (err) return resolve({ allowed: true });
                
                const used = countRows[0].total;

                if (used >= limitValue) {
                    resolve({ 
                        allowed: false, 
                        message: `Gagal! Limit tercapai. (Terpakai: ${used} / Limit: ${limitValue}). Silakan upgrade paket.`
                    });
                } else {
                    resolve({ allowed: true });
                }
            });
        });
    });
};

// const checkLimit = (userId, featureType) => {
//     return new Promise((resolve, reject) => {
//         // 1. Ambil Data Paket User Saat Ini
//         const queryUser = `
//             SELECT u.id, u.package_id, 
//                    p.limit_devices, p.limit_contacts, p.limit_team, 
//                    p.limit_api_slots, p.limit_link_rotator, p.limit_live_chat,
//                    p.is_autoreply_enabled, p.is_blast_unlimited
//             FROM users u
//             JOIN packages p ON u.package_id = p.id
//             WHERE u.id = ?
//         `;

//         db.query(queryUser, [userId], (err, userRows) => {
//             if (err) return reject(err);
//             if (!userRows.length) return reject(new Error('User tidak ditemukan / Belum berlangganan paket'));

//             const limits = userRows[0];
//             let currentTable = '';
//             let limitValue = 0;
//             let checkQuery = '';

//             // --- LOGIKA UNTUK FITUR ON/OFF (BOOLEAN) ---
//             if (featureType === 'autoreply') {
//                 if (limits.is_autoreply_enabled === 1) return resolve({ allowed: true });
//                 return resolve({ allowed: false, message: 'Paket Anda tidak mendukung fitur Auto Reply.' });
//             }
//             if (featureType === 'blast_unlimited') {
//                 // Jika tidak unlimited, mungkin ada kuota lain (misal kredit), disini kita cek flag saja
//                  if (limits.is_blast_unlimited === 1) return resolve({ allowed: true });
//                  // Jika tidak unlimited, logika kredit di whatsapp.js yang menangani
//                  return resolve({ allowed: true }); 
//             }

//             // --- LOGIKA UNTUK FITUR JUMLAH (NUMERIC) ---
            
//             // Tentukan tabel mana yang harus dihitung
//             switch (featureType) {
//                 case 'device':
//                     checkQuery = 'SELECT COUNT(*) as total FROM whatsapp_accounts WHERE user_id = ?';
//                     limitValue = limits.limit_devices;
//                     break;
//                 case 'contact':
//                     checkQuery = 'SELECT COUNT(*) as total FROM whatsapp_contacts WHERE user_id = ?';
//                     limitValue = limits.limit_contacts;
//                     break;
//                 case 'team':
//                     checkQuery = 'SELECT COUNT(*) as total FROM users WHERE parent_id = ?';
//                     limitValue = limits.limit_team;
//                     break;
//                 case 'api': // Asumsi Anda akan membuat tabel 'api_keys' nanti
//                     checkQuery = 'SELECT COUNT(*) as total FROM api_keys WHERE user_id = ?';
//                     limitValue = limits.limit_api_slots;
//                     break;
//                 case 'rotator': // Asumsi Anda akan membuat tabel 'wa_rotators' nanti
//                     checkQuery = 'SELECT COUNT(*) as total FROM wa_rotators WHERE user_id = ?';
//                     limitValue = limits.limit_link_rotator;
//                     break;
//                 default:
//                     return reject(new Error('Fitur tidak dikenali'));
//             }

//             // Jika Limit -1, berarti UNLIMITED
//             if (limitValue === -1) {
//                 return resolve({ allowed: true });
//             }

//             // Hitung Penggunaan Saat Ini
//             db.query(checkQuery, [userId], (err, countRows) => {
//                 if (err) return reject(err);
//                 const used = countRows[0].total;

//                 if (used >= limitValue) {
//                     resolve({ 
//                         allowed: false, 
//                         message: `Gagal! Anda telah mencapai batas paket. (Terpakai: ${used} / Limit: ${limitValue}). Silakan upgrade paket.`
//                     });
//                 } else {
//                     resolve({ allowed: true });
//                 }
//             });
//         });
//     });
// };

module.exports = checkLimit;