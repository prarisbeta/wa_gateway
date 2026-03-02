const cron = require('node-cron');
const db = require('./config/db');
const waRoute = require('./routes/whatsapp'); 

function getLocalTimeStr() {
    const now = new Date();
    const tzOffsetMs = now.getTimezoneOffset() * 60000;
    const localTime = new Date(now.getTime() - tzOffsetMs);
    return localTime.toISOString().slice(0, 19).replace('T', ' '); 
}

// ============================================================================
// 1. CRON JOB: SCHEDULED BLAST
// ============================================================================
cron.schedule('* * * * *', async () => {
    try {
        const clients = waRoute.clients; 
        const nowStr = getLocalTimeStr();

        const [blasts] = await db.promise().query(`
            SELECT * FROM whatsapp_scheduled_blasts 
            WHERE status = 'pending' AND schedule_time <= ?
        `, [nowStr]);

        if (blasts.length === 0) return;

        for (const blast of blasts) {
            const accountId = blast.account_id;
            const blastId = blast.id;
            const ownerId = blast.user_id; 
            
            const sessionKey = Object.keys(clients).find(key => key.endsWith(`_${accountId}`));
            const client = sessionKey ? clients[sessionKey] : null;

            if (!client) continue; 

            console.log(`[BLAST START] Mengeksekusi Blast Terjadwal ID: ${blastId}`);
            await db.promise().query("UPDATE whatsapp_scheduled_blasts SET status = 'processing' WHERE id = ?", [blastId]);

            // Cek Paket User
            let packageId = 1;
            try {
                const [userRows] = await db.promise().query('SELECT package_id FROM users WHERE id = ?', [ownerId]);
                if (userRows.length > 0) packageId = userRows[0].package_id;
            } catch (e) {}

            let numbers = [];
            try { numbers = JSON.parse(blast.numbers); } 
            catch (e) { continue; }

            let successCount = 0; let failedCount = 0;

            for (let i = 0; i < numbers.length; i++) {
                let rawNumber = numbers[i];
                let cleanNumber = rawNumber.replace(/\D/g, '');
                let jid = cleanNumber;

                if (!rawNumber.includes('@')) {
                    if (cleanNumber.startsWith('08')) cleanNumber = '62' + cleanNumber.substring(1);
                    jid = (cleanNumber.length > 15) ? `${cleanNumber}@g.us` : `${cleanNumber}@c.us`;
                } else {
                    jid = rawNumber;
                }

                // --- LOGIKA REPLACE [nama] ---
                let finalMessage = blast.message;
                if (finalMessage && finalMessage.match(/\[nama\]/gi)) {
                    const [contactRows] = await db.promise().query(
                        "SELECT name, pushname FROM whatsapp_contacts WHERE number = ? AND user_id = ? LIMIT 1", 
                        [cleanNumber, ownerId]
                    );
                    let contactName = "Kak"; 
                    if (contactRows.length > 0) {
                        const dbName = contactRows[0].name;
                        const dbPushname = contactRows[0].pushname;
                        contactName = (dbName && dbName !== 'Tanpa Nama') ? dbName : (dbPushname || "Kak");
                    }
                    finalMessage = finalMessage.replace(/\[nama\]/gi, contactName);
                }

                // --- WATERMARK UNTUK PAKET FREE ---
                if (packageId === 1) {
                    finalMessage += "\n\n_~ dikirim via *SebarPesan*_";
                }

                // --- PENANGANAN FILE ATTACHMENT UNTUK SCHEDULE ---
                let mediaObj = null;
                if (blast.attachment) {
                    const fullPath = require('path').join(__dirname, 'public', blast.attachment);
                    const fs = require('fs');
                    if (fs.existsSync(fullPath)) {
                        const { MessageMedia } = require('whatsapp-web.js');
                        mediaObj = MessageMedia.fromFilePath(fullPath);
                    }
                }

                try {
                    let sentMsg;
                    // Jika ada gambar/file, kirim bersama caption
                    if (mediaObj) {
                        sentMsg = await client.sendMessage(jid, mediaObj, { caption: finalMessage });
                    } else {
                        // Jika tidak ada gambar, kirim teks biasa
                        sentMsg = await client.sendMessage(jid, finalMessage);
                    }
                    
                    successCount++;
                    await db.promise().query(`INSERT INTO whatsapp_logs (user_id, account_id, blast_id, recipient_number, message, file_path, status, direction, message_id) VALUES (?, ?, ?, ?, ?, ?, 'success', 'outbound', ?)`, 
                        [ownerId, accountId, blastId, cleanNumber, finalMessage, blast.attachment, sentMsg.id._serialized]);
                } catch (err) {
                    failedCount++;
                    await db.promise().query(`INSERT INTO whatsapp_logs (user_id, account_id, blast_id, recipient_number, message, status, direction, error_message) VALUES (?, ?, ?, ?, ?, 'failed', 'outbound', ?)`, 
                        [ownerId, accountId, blastId, cleanNumber, finalMessage, err.message]);
                }
                

                try {
                    const sentMsg = await client.sendMessage(jid, finalMessage);
                    successCount++;
                    await db.promise().query(`INSERT INTO whatsapp_logs (user_id, account_id, blast_id, recipient_number, message, status, direction, message_id) VALUES (?, ?, ?, ?, ?, 'success', 'outbound', ?)`, 
                        [ownerId, accountId, blastId, cleanNumber, finalMessage, sentMsg.id._serialized]);
                } catch (err) {
                    failedCount++;
                    await db.promise().query(`INSERT INTO whatsapp_logs (user_id, account_id, blast_id, recipient_number, message, status, direction, error_message) VALUES (?, ?, ?, ?, ?, 'failed', 'outbound', ?)`, 
                        [ownerId, accountId, blastId, cleanNumber, finalMessage, err.message]);
                }

                // Smart Delay
                if (i < numbers.length - 1) {
                    let dynamicDelay = packageId === 1 
                        ? [60000, 120000, 180000][Math.floor(Math.random() * 3)] 
                        : [5000, 10000, 15000][Math.floor(Math.random() * 3)];
                    await new Promise(res => setTimeout(res, dynamicDelay));
                }
            }

            await db.promise().query("UPDATE whatsapp_scheduled_blasts SET status = 'completed' WHERE id = ?", [blastId]);
        }
    } catch (error) { console.error("[CRON ERROR] Scheduled Blast:", error); }
});

// ============================================================================
// 2. CRON JOB: AUTO FOLLOW UP 
// ============================================================================
cron.schedule('* * * * *', async () => {
    try {
        const clients = waRoute.clients; 
        const nowStr = getLocalTimeStr();

        const [subscribers] = await db.promise().query(`
            SELECT fs.id as sub_id, fs.campaign_id, fs.phone, fs.current_step_order, 
                   c.user_id, c.status as campaign_status
            FROM followup_subscribers fs
            JOIN followup_campaigns c ON fs.campaign_id = c.id
            WHERE fs.next_schedule <= ? AND fs.status = 'active' AND c.status = 'active'
        `, [nowStr]);

        if (subscribers.length === 0) return;

        for (const sub of subscribers) {
            const [accounts] = await db.promise().query("SELECT id FROM whatsapp_sessions WHERE user_id = ? AND status = 'ready' LIMIT 1", [sub.user_id]);
            if(accounts.length === 0) continue; 
            
            const accountId = accounts[0].id;
            const sessionKey = Object.keys(clients).find(key => key.endsWith(`_${accountId}`));
            const client = sessionKey ? clients[sessionKey] : null;
            
            if(!client) continue;

            // Cek Paket User
            let packageId = 1;
            try {
                const [userRows] = await db.promise().query('SELECT package_id FROM users WHERE id = ?', [sub.user_id]);
                if (userRows.length > 0) packageId = userRows[0].package_id;
            } catch (e) {}

            const [nextSteps] = await db.promise().query(`
                SELECT * FROM followup_steps WHERE campaign_id = ? AND sequence_order > ? ORDER BY sequence_order ASC LIMIT 1
            `, [sub.campaign_id, sub.current_step_order]);

            if (nextSteps.length > 0) {
                const step = nextSteps[0];
                const chatId = sub.phone.includes('@c.us') ? sub.phone : `${sub.phone}@c.us`;
                
                let finalMessage = step.message;
                if (finalMessage && finalMessage.match(/\[nama\]/gi)) {
                    let cleanPhone = sub.phone.replace(/\D/g, '');
                    if (cleanPhone.startsWith('08')) cleanPhone = '62' + cleanPhone.substring(1);

                    const [contactRows] = await db.promise().query(
                        "SELECT name, pushname FROM whatsapp_contacts WHERE number = ? AND user_id = ? LIMIT 1", 
                        [cleanPhone, sub.user_id]
                    );
                    let contactName = "Kak"; 
                    if (contactRows.length > 0) {
                        const dbName = contactRows[0].name;
                        const dbPushname = contactRows[0].pushname;
                        contactName = (dbName && dbName !== 'Tanpa Nama') ? dbName : (dbPushname || "Kak");
                    }
                    finalMessage = finalMessage.replace(/\[nama\]/gi, contactName);
                }

                // --- WATERMARK UNTUK PAKET FREE ---
                if (packageId === 1) {
                    finalMessage += "\n\n_~ dikirim via *SebarPesan*_";
                }

                try {
                    await client.sendMessage(chatId, finalMessage);
                } catch(err) { console.error(`[AUTO FOLLOW UP ERROR]`, err.message); }

                const [futureSteps] = await db.promise().query(`
                    SELECT * FROM followup_steps WHERE campaign_id = ? AND sequence_order > ? ORDER BY sequence_order ASC LIMIT 1
                `, [sub.campaign_id, step.sequence_order]);

                if (futureSteps.length > 0) {
                    const nextStep = futureSteps[0];
                    await db.promise().query(`
                        UPDATE followup_subscribers SET current_step_order = ?, next_schedule = DATE_ADD(NOW(), INTERVAL ? DAY) + INTERVAL ? HOUR + INTERVAL ? MINUTE WHERE id = ?
                    `, [step.sequence_order, nextStep.delay_days, nextStep.delay_hours, nextStep.delay_minutes, sub.sub_id]);
                } else {
                    await db.promise().query(`UPDATE followup_subscribers SET current_step_order = ?, status = 'completed' WHERE id = ?`, [step.sequence_order, sub.sub_id]);
                }
            } else {
                await db.promise().query(`UPDATE followup_subscribers SET status = 'completed' WHERE id = ?`, [sub.sub_id]);
            }
        }
    } catch (error) { console.error("[CRON ERROR] Auto Follow Up:", error); }
});

module.exports = cron;