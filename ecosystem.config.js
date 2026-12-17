const path = require('node:path');

module.exports = {
  apps: [{
    name: 'rose-online',
    script: 'server.js',
    cwd: __dirname,
    instances: 1,
    exec_mode: 'fork',
    autorestart: true,
    max_memory_restart: '600M',
    env_production: {
      NODE_ENV: 'production',
      PORT: process.env.PORT || '3000',
      HOST: process.env.HOST || '127.0.0.1',
      ROSE_DB_FILE: process.env.ROSE_DB_FILE || path.join(__dirname, 'rose.db'),
      WA_AUTH_DIR: process.env.WA_AUTH_DIR || path.join(__dirname, 'wa_auth'),
      NODE_OPTIONS: process.env.NODE_OPTIONS || '--max-old-space-size=512'
    }
  }]
};
