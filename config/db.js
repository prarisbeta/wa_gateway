const mysql = require('mysql2');

const db = mysql.createPool({
    host: '116.66.205.211',
    user: 'root',
    password: 'Cy13erM4mp4ng@2024',
    database: 'sp_sender',
    charset: 'utf8mb4'
});

module.exports = db;
