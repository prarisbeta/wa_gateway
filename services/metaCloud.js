// ============================================================================
// SERVICE: META WHATSAPP CLOUD API (OFFICIAL)
// Helper terpusat untuk semua akun WhatsApp Business Official (Multi-Account).
// Setiap akun menyimpan kredensialnya sendiri (waba_id, phone_number_id,
// access_token) di tabel whatsapp_accounts dengan provider='official'.
// Menggunakan fetch bawaan Node.js 18+ (tanpa dependensi tambahan).
// ============================================================================
const db = require('../config/db');

const GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v19.0';
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;

// Base URL publik aplikasi (dipakai untuk mengirim media via link)
const APP_BASE_URL = process.env.APP_BASE_URL || 'https://apps.sebarpesan.id';

// Normalisasi nomor tujuan ke format internasional tanpa simbol (628xxx)
function normalizeNumber(number) {
    let clean = String(number).split('@')[0].replace(/\D/g, '');
    if (clean.startsWith('08')) clean = '62' + clean.substring(1);
    return clean;
}

// Ambil akun official milik owner tertentu. Return null jika bukan official.
function getOfficialAccount(accountId, ownerId) {
    return new Promise((resolve, reject) => {
        db.query(
            `SELECT * FROM whatsapp_accounts WHERE id = ? AND user_id = ? AND provider = 'official'`,
            [accountId, ownerId],
            (err, rows) => {
                if (err) return reject(err);
                resolve(rows.length ? rows[0] : null);
            }
        );
    });
}

// Cari akun official berdasarkan phone_number_id (untuk routing webhook masuk)
function findAccountByPhoneNumberId(phoneNumberId) {
    return new Promise((resolve, reject) => {
        db.query(
            `SELECT * FROM whatsapp_accounts WHERE phone_number_id = ? AND provider = 'official' LIMIT 1`,
            [phoneNumberId],
            (err, rows) => {
                if (err) return reject(err);
                resolve(rows.length ? rows[0] : null);
            }
        );
    });
}

// Request generic ke Graph API. Melempar Error dengan properti .meta jika gagal.
async function graphFetch(url, options = {}) {
    const res = await fetch(url, options);
    let data = null;
    try { data = await res.json(); } catch (e) {}

    if (!res.ok) {
        const metaErr = data && data.error ? data.error : null;
        const err = new Error(metaErr ? metaErr.message : `Graph API HTTP ${res.status}`);
        err.meta = metaErr;
        throw err;
    }
    return data;
}

async function graphPost(account, payload) {
    return graphFetch(`${GRAPH_BASE}/${account.phone_number_id}/messages`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${account.access_token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
    });
}

// Ubah error Graph API jadi pesan yang bisa dibaca user
function friendlyError(err) {
    const metaErr = err && err.meta;
    if (metaErr) {
        if (metaErr.code === 190) return 'Access token kadaluarsa / tidak valid. Perbarui token di Wizard Setup.';
        if (metaErr.code === 131030) return 'Nomor tujuan belum terdaftar sebagai penerima uji coba (mode development).';
        if (metaErr.code === 131047) return 'Di luar jendela 24 jam. Gunakan template message untuk memulai percakapan.';
        return metaErr.message + (metaErr.error_data && metaErr.error_data.details ? ` (${metaErr.error_data.details})` : '');
    }
    return err.message;
}

// Kirim pesan teks. Return { messageId }
async function sendText(account, to, text) {
    const data = await graphPost(account, {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: normalizeNumber(to),
        type: 'text',
        text: { preview_url: true, body: text }
    });
    return { messageId: data.messages && data.messages[0] ? data.messages[0].id : null };
}

// Kirim media via link publik (image/video/audio/document)
async function sendMediaByUrl(account, to, mediaUrl, mimetype, caption, filename) {
    let type = 'document';
    if (mimetype) {
        if (mimetype.startsWith('image/')) type = 'image';
        else if (mimetype.startsWith('video/')) type = 'video';
        else if (mimetype.startsWith('audio/')) type = 'audio';
    }

    const fullUrl = mediaUrl.startsWith('http') ? mediaUrl : `${APP_BASE_URL}${mediaUrl}`;
    const mediaObj = { link: fullUrl };
    if (type === 'image' || type === 'video' || type === 'document') {
        if (caption) mediaObj.caption = caption;
    }
    if (type === 'document' && filename) mediaObj.filename = filename;

    const data = await graphPost(account, {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: normalizeNumber(to),
        type,
        [type]: mediaObj
    });
    return { messageId: data.messages && data.messages[0] ? data.messages[0].id : null };
}

// Kirim template message (untuk memulai percakapan di luar jendela 24 jam)
async function sendTemplate(account, to, templateName, langCode = 'id') {
    const data = await graphPost(account, {
        messaging_product: 'whatsapp',
        to: normalizeNumber(to),
        type: 'template',
        template: { name: templateName, language: { code: langCode } }
    });
    return { messageId: data.messages && data.messages[0] ? data.messages[0].id : null };
}

// Verifikasi kredensial (dipakai wizard sebelum menyimpan akun)
// Return info nomor: { display_phone_number, verified_name, quality_rating }
async function verifyCredentials(phoneNumberId, accessToken) {
    return graphFetch(
        `${GRAPH_BASE}/${phoneNumberId}?fields=display_phone_number,verified_name,quality_rating`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
    );
}

// Daftarkan aplikasi ke WABA agar webhook pesan masuk diterima
async function subscribeApp(wabaId, accessToken) {
    return graphFetch(`${GRAPH_BASE}/${wabaId}/subscribed_apps`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}` }
    });
}

module.exports = {
    GRAPH_BASE,
    APP_BASE_URL,
    normalizeNumber,
    getOfficialAccount,
    findAccountByPhoneNumberId,
    graphFetch,
    friendlyError,
    sendText,
    sendMediaByUrl,
    sendTemplate,
    verifyCredentials,
    subscribeApp
};
