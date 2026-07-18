const express = require('express');
const path = require('path');
const fs = require('fs');
const http = require('http');
const socketIO = require('socket.io');
const cors = require('cors');
const db = require('./config/db');

// Import modul WA (yang berisi router, clients, dan fungsi initClient)
const wa = require('./routes/whatsapp'); 

const app = express();
const server = http.createServer(app);
const io = socketIO(server, {
    cors: { origin: '*' }
});

// Setup Favicon & Index Redirect
app.get('/favicon.ico', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'favicon.ico'));
});
app.get('/index.html', (req, res) => {
    res.redirect('/login.html');
});

// Setup Upload Directory
const uploadDir = path.join(__dirname, 'public/uploads');
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
    console.log('✅ Folder "public/uploads" berhasil dibuat secara otomatis.');
} else {
    console.log('📂 Folder "public/uploads" sudah tersedia.');
}

app.use(cors());
app.set('io', io);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// 👉 Serve static UI
app.use(express.static(path.join(__dirname, 'public')));

// Redirect root ke login
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public/login.html'));
});

// ==========================================
// ROUTES API
// ==========================================
app.use('/auth', require('./routes/auth'));
app.use('/superadmin', require('./routes/superadmin'));
app.use('/user', require('./routes/user'));
app.use('/widget', require('./routes/widget'));
app.use('/api/payment', require('./routes/payment'));
app.use('/api/followup', require('./routes/followup'));
app.use('/api/templates', require('./routes/template'));
app.use('/instagram', require('./routes/instagram'));
app.use('/meta', require('./routes/meta_api'));
// PERBAIKAN: Gunakan 'wa' langsung karena itu adalah router
app.use('/wa', wa); 

// ==========================================
// SOCKET & SERVER
// ==========================================
io.on('connection', socket => {
    console.log('Client connected:', socket.id);
});

server.listen(3000, () => {
    console.log('🚀 Server running on http://localhost:3000');
});

// ==========================================
// CRON JOBS & AUTO-RESTORE SESSIONS
// ==========================================
// PERBAIKAN: Panggil cron job setelah server berjalan agar aman
require('./cronjob');

// Re-init session saat server restart
setTimeout(() => {
    db.query(
        `SELECT ws.account_id, ws.user_id, wa.user_id as owner_id
         FROM whatsapp_sessions ws
         JOIN whatsapp_accounts wa ON ws.account_id = wa.id
         WHERE ws.status='ready'
           AND IFNULL(wa.provider, 'unofficial') != 'official'`,
        (err, rows) => {
            if (err) return console.error("DB Error Re-init:", err);

            if(rows.length > 0) {
                console.log(`🔄 Membangunkan kembali ${rows.length} sesi WhatsApp...`);
            }

            rows.forEach(row => {
                // Buat req object palsu untuk initClient
                const fakeReq = {
                    userId: row.user_id, // Gunakan user_id dari session
                    app: app,
                    get: (key) => key === 'io' ? io : null
                };
                
                // Panggil fungsi initClient yang diekspor dari routes/whatsapp.js
                if (typeof wa.initClient === 'function') {
                    wa.initClient(fakeReq, row.account_id)
                        .catch(err => console.error(`Gagal re-init session ${row.account_id}:`, err));
                } else {
                    console.log(`⚠️ wa.initClient tidak ditemukan. Pastikan Anda sudah mengekspornya di routes/whatsapp.js`);
                }
            });
        }
    );
}, 5000); // Delay 5 detik