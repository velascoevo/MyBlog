const fs = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");

const dataDir = path.join(__dirname, "..", "data");
const backupDir = path.join(__dirname, "..", "backups");
const dbPath = path.join(dataDir, process.env.DB_NAME || "vertice.db");
fs.mkdirSync(backupDir, { recursive: true });

if (!fs.existsSync(dbPath)) {
  console.error("No existe la base de datos. Ejecuta primero npm run db:init.");
  process.exit(1);
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backupPath = path.join(backupDir, `vertice-${stamp}.db`);
const db = new Database(dbPath);
db.backup(backupPath).then(() => {
  db.close();
  console.log(`Respaldo creado: ${backupPath}`);
}).catch((error) => {
  db.close();
  console.error(error.message);
  process.exit(1);
});
