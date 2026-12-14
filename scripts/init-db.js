const fs = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");
const crypto = require("node:crypto");

const dataDir = path.join(__dirname, "..", "data");
const dbPath = path.join(dataDir, process.env.DB_NAME || "vertice.db");
fs.mkdirSync(dataDir, { recursive: true });

const db = new Database(dbPath);
const schema = fs.readFileSync(path.join(__dirname, "..", "schema.sql"), "utf8");
db.exec(schema);
db.pragma("journal_mode = WAL");

const insertUser = db.prepare(`
  INSERT OR IGNORE INTO users (name, email, password_hash, role)
  VALUES (?, ?, ?, ?)
`);
insertUser.run(
  "Vértice",
  "editor@vertice.local",
  crypto.createHash("sha256").update("change-me").digest("hex"),
  "admin"
);

const categoryRows = [
  ["Tecnología", "tecnologia", "Herramientas digitales y creatividad"],
  ["Diseño", "diseno", "Diseño centrado en las personas"],
  ["Bienestar digital", "bienestar", "Atención y hábitos tecnológicos"]
];
const insertCategory = db.prepare(`
  INSERT OR IGNORE INTO categories (name, slug, description) VALUES (?, ?, ?)
`);
categoryRows.forEach((row) => insertCategory.run(...row));

const posts = [
  {
    title: "La creatividad en tiempos de inteligencia artificial",
    slug: "creatividad-inteligencia-artificial",
    category: "tecnologia",
    excerpt: "Una reflexión sobre cómo las nuevas herramientas están ampliando nuestra forma de crear.",
    published_at: "2026-11-12",
  },
  {
    title: "Diseñar para las personas, no para las pantallas",
    slug: "diseno-centrado-personas",
    category: "diseno",
    excerpt: "Pequeños principios que hacen que una experiencia digital se sienta más humana.",
    published_at: "2026-11-08",
  },
  {
    title: "Encontrar espacio para pensar en un mundo conectado",
    slug: "bienestar-atencion-digital",
    category: "bienestar",
    excerpt: "Ideas para recuperar la atención y conectar con lo que realmente importa.",
    published_at: "2026-11-02",
  }
];

const insertPost = db.prepare(`
  INSERT OR IGNORE INTO posts (
    author_id, category_id, title, slug, excerpt, content_html, status,
    published_at, seo_title, meta_description
  ) VALUES (
    (SELECT id FROM users WHERE email = 'editor@vertice.local'),
    (SELECT id FROM categories WHERE slug = ?),
    ?, ?, ?, '', 'published', ?, ?, ?
  )
`);
for (const post of posts) {
  insertPost.run(
    post.category,
    post.title,
    post.slug,
    post.excerpt,
    post.published_at,
    post.title,
    post.excerpt
  );
}

db.prepare(`
  INSERT OR IGNORE INTO settings (key, value) VALUES
  ('site_name', 'Vértice'),
  ('posts_per_page', '12'),
  ('newsletter_enabled', '1')
`).run();

console.log(`Base de datos inicializada: ${dbPath}`);
db.close();
