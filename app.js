const express = require('express');
const path = require('path');
const fs = require('fs');
const http = require('http');
const socketIO = require('socket.io');
const cors = require('cors');
const db = require('./config/db');
const wa = require('./routes/whatsapp'); 
const superadminRoutes = require('./routes/superadmin');
const paymentRoute = require('./routes/payment');
// const cron = require('node-cron'); // Tidak butuh cron di sini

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

// Routes API
app.use('/auth', require('./routes/auth'));
app.use('/wa', wa.router);
app.use('/superadmin', superadminRoutes);
app.use('/user', require('./routes/user'));
app.use('/api/payment', paymentRoute);

io.on('connection', socket => {
    console.log('Client connected:', socket.id);
});

server.listen(3000, () => {
    console.log('Server running on http://localhost:3000');
});

// Re-init session saat server restart
setTimeout(() => {
    db.query(
        `SELECT ws.account_id, ws.user_id, wa.user_id as owner_id
         FROM whatsapp_sessions ws
         JOIN whatsapp_accounts wa ON ws.account_id = wa.id
         WHERE ws.status='ready'`,
        (err, rows) => {
            if (err) return console.error(err);

            rows.forEach(row => {
                // Buat req object palsu untuk initClient
                const fakeReq = {
                    userId: row.user_id, // Gunakan user_id dari session
                    app: app,
                    get: (key) => key === 'io' ? io : null
                };
                
                wa.initClient(fakeReq, row.account_id)
                    .catch(err => console.error(`Gagal re-init session ${row.account_id}:`, err));
            });
            
            console.log(`🔄 Mere-init ${rows.length} session WhatsApp`);
        }
    );
}, 5000); // Tambah delay menjadi 5 detik
