const express = require('express');
const router = express.Router();
const db = require('../config/db');
const auth = require('../middleware/authMiddleware');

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

// 1. GENERATE WIDGET
router.post('/generate-widget', auth, async (req, res) => {
    try {
        const ownerId = await getStoreId(req.userId);
        // Tangkap data dari frontend (termasuk widget_model)
        const { phone, message, text, color, position, widget_model } = req.body;

        // PERBAIKAN: Hitung (COUNT) langsung dari tabel user_widgets
        const [rows] = await db.promise().query(`
            SELECT 
                (SELECT COUNT(*) FROM user_widgets WHERE user_id = ?) AS current_count,
                pf.value AS max_limit
            FROM users u
            LEFT JOIN package_features pf ON u.package_id = pf.package_id AND pf.system_name = 'wa_widget'
            WHERE u.id = ? LIMIT 1
        `, [ownerId, ownerId]);

        if (!rows.length) return res.status(403).json({ status: 'error', message: 'User tidak valid' });

        const current = parseInt(rows[0].current_count) || 0;
        const max = parseInt(rows[0].max_limit) || 0;

        if (max === 0) return res.status(403).json({ status: 'error', message: 'Paket tidak mendukung fitur ini' });
        if (current >= max) return res.status(403).json({ status: 'error', message: `Limit tercapai (${current}/${max})` });

        const token = require('crypto').randomBytes(16).toString('hex');
        const modelToSave = widget_model || '1';

        await db.promise().query(`
            INSERT INTO user_widgets (user_id, widget_token, phone, message, text, color, position, widget_model)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `, [ownerId, token, phone, message, text, color, position, modelToSave]);

        // PERBAIKAN: Baris UPDATE users SET widget_count telah DIHAPUS karena sudah tidak diperlukan

        res.json({ status: 'success' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ status: 'error' });
    }
});

// 2. LIST WIDGET
router.get('/list', auth, async (req, res) => {
    try {
        const ownerId = await getStoreId(req.userId);
        const [rows] = await db.promise().query(
            'SELECT id, phone, text, color, position, widget_model, widget_token FROM user_widgets WHERE user_id = ? ORDER BY created_at DESC',
            [ownerId]
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: 'Server error' });
    }
});

// 3. DELETE WIDGET
router.delete('/delete/:id', auth, async (req, res) => {
    try {
        const ownerId = await getStoreId(req.userId);
        const widgetId = req.params.id;
        const [result] = await db.promise().query('DELETE FROM user_widgets WHERE id = ? AND user_id = ?', [widgetId, ownerId]);
        if (result.affectedRows > 0) {
            await db.promise().query('UPDATE users SET widget_count = GREATEST(widget_count - 1, 0) WHERE id = ?', [ownerId]);
        }
        res.json({ status: 'success' });
    } catch (err) {
        res.status(500).json({ error: 'Server error' });
    }
});

// 4. RENDER SCRIPT WIDGET KLIEN
router.get('/render/:token', async (req, res) => {
    try {
        const { token } = req.params;
        const [rows] = await db.promise().query(`
            SELECT uw.*, u.package_id 
            FROM user_widgets uw
            JOIN users u ON uw.user_id = u.id
            WHERE uw.widget_token = ? LIMIT 1
        `, [token]);

        if (!rows.length) return res.status(404).send("console.error('WhatsApp Widget: Not Found');");

        const widget = rows[0];
        const isFree = widget.package_id === 1;
        const waMessage = encodeURIComponent(widget.message || '');
        const positionCSS = widget.position === 'left' ? 'left: 20px;' : 'right: 20px;';
        const creditPosCSS = widget.position === 'left' ? 'left: 35px;' : 'right: 35px;';
        
        // --- LOGIKA 10 MODEL WIDGET ---
        const model = String(widget.widget_model || '1');
        const color = widget.color || '#25D366';
        const text = widget.text || 'Chat WhatsApp';
        
        const isOutline = (model === '6');
        const iconColor = isOutline ? color : 'white';
        const noTextModels = ['2', '3', '4', '5'];
        const hideText = noTextModels.includes(model);
        
        const svgIcon = `<svg viewBox="0 0 32 32" width="24" height="24" fill="${iconColor}" style="${!hideText && model !== '9' ? 'margin-right:8px;' : ''}"><path d="M16 2a13.94 13.94 0 0 0-11.83 21.3L2 30l6.86-2.14A13.94 13.94 0 1 0 16 2zm0 25.56a11.53 11.53 0 0 1-5.91-1.61l-.42-.25-4.41 1.38 1.4-4.3-.27-.43A11.55 11.55 0 1 1 16 27.56zm6.34-8.66c-.35-.18-2.05-1-2.37-1.12-.31-.11-.54-.18-.77.18-.22.35-.9 1.12-1.1 1.35-.2.22-.4.25-.75.07a9.42 9.42 0 0 1-2.77-1.71 10.43 10.43 0 0 1-1.92-2.39c-.2-.35-.02-.54.15-.71.15-.15.35-.4.52-.61.18-.2.24-.35.35-.59.11-.24.06-.45-.03-.64-.09-.18-.77-1.86-1.05-2.54-.28-.67-.56-.58-.77-.59h-.66c-.24 0-.63.09-.96.45s-1.27 1.25-1.27 3.04 1.3 3.52 1.48 3.76c.18.24 2.56 3.9 6.2 5.48.87.38 1.54.6 2.07.77.87.28 1.66.24 2.29.15.7-.11 2.05-.84 2.34-1.64.29-.8.29-1.49.2-1.64-.08-.15-.31-.24-.65-.42z"/></svg>`;

        let btnCss = "";
        let btnInner = "";

        switch(model) {
            case '1': // 1. Classic Pill
                btnCss = `padding:10px 20px; border-radius:50px; background-color:${color}; color:white; display:flex; align-items:center;`;
                btnInner = svgIcon + text; break;
            case '2': // 2. Circle Icon
                btnCss = `width:60px; height:60px; border-radius:50%; background-color:${color}; display:flex; align-items:center; justify-content:center;`;
                btnInner = svgIcon; break;
            case '3': // 3. Rounded Square
                btnCss = `width:55px; height:55px; border-radius:15px; background-color:${color}; display:flex; align-items:center; justify-content:center;`;
                btnInner = svgIcon; break;
            case '4': // 4. Pulse Circle
                btnCss = `width:60px; height:60px; border-radius:50%; background-color:${color}; display:flex; align-items:center; justify-content:center; animation: waPulse 2s infinite;`;
                btnInner = svgIcon; break;
            case '5': // 5. Notification Badge
                btnCss = `width:60px; height:60px; border-radius:50%; background-color:${color}; display:flex; align-items:center; justify-content:center;`;
                btnInner = svgIcon + `<span style="position:absolute; top:2px; right:2px; width:15px; height:15px; background:#dc3545; border-radius:50%; border:2px solid white;"></span>`; break;
            case '6': // 6. Minimalist Outline
                btnCss = `padding:10px 20px; border-radius:50px; background-color:#fff; color:${color}; border:2px solid ${color}; display:flex; align-items:center;`;
                btnInner = svgIcon + `<span style="font-weight:bold;">${text}</span>`; break;
            case '7': // 7. Gradient Pill
                btnCss = `padding:10px 20px; border-radius:50px; background:linear-gradient(135deg, ${color}, #4bffa5); color:white; display:flex; align-items:center; border:1px solid rgba(255,255,255,0.3);`;
                btnInner = svgIcon + text; break;
            case '8': // 8. Chat Bubble (Ekor)
                let br = widget.position === 'left' ? '20px 20px 20px 0' : '20px 20px 0 20px';
                btnCss = `padding:12px 20px; border-radius:${br}; background-color:${color}; color:white; display:flex; align-items:center;`;
                btnInner = svgIcon + text; break;
            case '9': // 9. Vertical Box
                btnCss = `padding:15px 10px; border-radius:12px; background-color:${color}; color:white; display:flex; flex-direction:column; align-items:center; gap:5px; font-size:12px; text-align:center; min-width:80px;`;
                btnInner = svgIcon + `<span>${text}</span>`; break;
            case '10': // 10. Heavy Shadow (3D)
                btnCss = `padding:12px 25px; border-radius:50px; background-color:${color}; color:white; display:flex; align-items:center; box-shadow: 0 10px 20px -5px ${color}; transform: translateY(-3px);`;
                btnInner = svgIcon + text; break;
            default:
                btnCss = `padding:10px 20px; border-radius:50px; background-color:${color}; color:white; display:flex; align-items:center;`;
                btnInner = svgIcon + text;
        }

        res.setHeader('Content-Type', 'application/javascript');

        const script = `
        (function(){
            // Inject CSS Keyframes untuk animasi pulse (Model 4)
            if(!document.getElementById('wa-widget-style')) {
                const style = document.createElement('style');
                style.id = 'wa-widget-style';
                style.innerHTML = "@keyframes waPulse { 0% { box-shadow: 0 0 0 0 rgba(37,211,102, 0.6); } 70% { box-shadow: 0 0 0 15px rgba(37,211,102, 0); } 100% { box-shadow: 0 0 0 0 rgba(37,211,102, 0); } }";
                document.head.appendChild(style);
            }

            const btn = document.createElement('a');
            btn.href = "https://wa.me/${widget.phone}?text=${waMessage}";
            btn.target = "_blank";
            // Set CSS dinamis
            btn.style.cssText = "position:fixed; bottom:25px; ${positionCSS} text-decoration:none; z-index:9999; box-shadow:0 4px 10px rgba(0,0,0,0.15); font-family:sans-serif; font-size:15px; font-weight:normal; transition:transform 0.2s; box-sizing:border-box; " + "${btnCss}";
            btn.innerHTML = '${btnInner}';
            
            btn.onmouseover = function() { this.style.transform = 'scale(1.05)'; };
            btn.onmouseout = function() { this.style.transform = '${model === '10' ? 'translateY(-3px)' : 'scale(1)'}'; };
            
            document.body.appendChild(btn);

            ${isFree ? `
            const credit = document.createElement('a');
            credit.href = "https://sebarpesan.id";
            credit.target = "_blank";
            credit.innerHTML = "Powered by <b>SebarPesan</b>";
            credit.style.cssText = "position:fixed; bottom:5px; ${creditPosCSS} font-size:10px; color:#888; text-decoration:none; z-index:9999; font-family:sans-serif;";
            document.body.appendChild(credit);

            setInterval(function() {
                const isRemoved = !document.body.contains(credit);
                const style = window.getComputedStyle(credit);
                const isHidden = style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0';
                
                if (isRemoved || isHidden) {
                    btn.style.display = 'none';
                    console.error('WhatsApp Widget Error: Attribution removed.');
                } else {
                    btn.style.display = 'flex';
                }
            }, 1000);
            ` : ''}
        })();
        `;

        res.send(script);
    } catch (err) {
        console.error(err);
        res.status(500).send("console.error('WhatsApp Widget: Server Error');");
    }
});

module.exports = router;