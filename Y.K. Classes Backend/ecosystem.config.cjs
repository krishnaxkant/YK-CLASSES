module.exports = {
  apps: [
    {
      name: "yk-classes-backend",
      script: "./server.js",
      cwd: __dirname,
      // Keep single instance (fork mode) so the 9 in-process setInterval
      // reminder/email workers never run duplicate jobs.
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      watch: false,
      max_memory_restart: "450M",
      kill_timeout: 8000,
      merge_logs: true,
      time: true,
      env: {
        NODE_ENV: "development",
        PORT: 5001
      },
      env_production: {
        NODE_ENV: "production",
        PORT: 5001
      }
    }
  ]
};
