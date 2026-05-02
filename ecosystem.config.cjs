module.exports = {
  apps: [
    {
      name: "agentic-development",
      script: "dist/main.js",
      cwd: __dirname,
      env: {
        NODE_ENV: "production",
        // Forward PATH from the pm2 daemon shell so spawned gh/git/claude
        // can be found. Without this, pm2 hands out a minimal PATH and we
        // get ENOENT.
        PATH: process.env.PATH,
        HOME: process.env.HOME,
      },
      max_memory_restart: "512M",
      autorestart: true,
      watch: false,
    },
  ],
};
