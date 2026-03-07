module.exports = {
  apps: [{
    name: 'wa-gateway',
    script: 'app.js',  // Change this to your main file (index.js, server.js, etc.)
    log_date_format: "YYYY-MM-DD HH:mm:ss",
    instances: 1,
    autorestart: true,
    watch: false,
    max_memory_restart: '1G',
    env: {
      NODE_ENV: 'production',
      PORT: 3000  // Change to your staging port
    }
  }]
}
