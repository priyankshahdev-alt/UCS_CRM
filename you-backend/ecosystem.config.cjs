module.exports = {
  apps: [
    {
      name: 'you-backend',
      cwd: __dirname,
      script: 'src/server.js',
      interpreter: 'node',
      autorestart: true,
      max_memory_restart: '512M',
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};
