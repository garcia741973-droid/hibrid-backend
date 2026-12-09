const { Pool } = require("pg");
require("dotenv").config();

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: {
    rejectUnauthorized: false
  }
});

// Evitar la caída de Node.js por errores
// en conexiones inactivas de PostgreSQL.
pool.on("error", (err) => {
  console.error("[POSTGRES POOL ERROR]", {
    code: err.code || "UNKNOWN",
    message: err.message,
    timestamp: new Date().toISOString()
  });
});

module.exports = { pool };
