const mysql = require('mysql2');

const db = mysql.createPool({
    host: '202.155.91.69',
    user: 'root',
    password: 'm4nj4dd4w4j4dd4',
    database: 'wagateway_prod',
    charset: 'utf8mb4'
});

module.exports = db;
