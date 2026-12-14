const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const Database = require("better-sqlite3");

const rootDir = __dirname;
const dataDir = path.join(rootDir, "data");
const dbPath = path.join(dataDir, process.env.DB_NAME || "vertice.db");
fs.mkdirSync(dataDir, { recursive: true });

if (!fs.existsSync(dbPath)) {
  const init = require("./scripts/init-db");
  void init;
}

const db = new Database(dbPath);
db.pragma("foreign_keys = ON");
db.pragma("journal_mode = WAL");

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false }));
app.use((req, res, next) => {
  const blocked = /^\/(data|backups|scripts|schema\.sql|package\.json|package-lock\.json)(\/|$)/;
  if (blocked.test(req.path)) return res.status(404).json({ error: "No encontrado." });
  next();
});
app.use(express.static(rootDir, {
  extensions: ["html"],
  index: "index.html",
  setHeaders(res, filePath) {
    if (filePath.endsWith(".html")) res.setHeader("Cache-Control", "no-cache");
  }
}));

function cleanText(value, maxLength) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function isEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function ipHash(req) {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  return crypto.createHash("sha256").update(ip).digest("hex").slice(0, 32);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt:${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored?.startsWith("scrypt:")) return false;
  const [, salt, expected] = stored.split(":");
  const actual = crypto.scryptSync(password, salt, 64).toString("hex");
  const expectedBuffer = Buffer.from(expected, "hex");
  const actualBuffer = Buffer.from(actual, "hex");
  return expectedBuffer.length === actualBuffer.length &&
    crypto.timingSafeEqual(expectedBuffer, actualBuffer);
}

const authSecret = process.env.AUTH_SECRET || "vertice-local-development-secret-change-me";

function createAuthToken(user) {
  const payload = Buffer.from(JSON.stringify({
    id: user.id,
    email: user.email,
    role: user.role,
    exp: Date.now() + 24 * 60 * 60 * 1000
  })).toString("base64url");
  const signature = crypto.createHmac("sha256", authSecret).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

function readAuthToken(req) {
  const authorization = req.get("authorization");
  const supplied = authorization?.startsWith("Bearer ")
    ? authorization.slice(7)
    : req.get("x-auth-token");
  if (!supplied) return null;
  const [payload, signature, extra] = supplied.split(".");
  if (!payload || !signature || extra) return null;
  const expected = crypto.createHmac("sha256", authSecret).update(payload).digest("base64url");
  if (signature.length !== expected.length ||
      !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data.id || data.exp <= Date.now()) return null;
    return data;
  } catch (_) {
    return null;
  }
}

function requireAdmin(req, res, next) {
  const tokenData = readAuthToken(req);
  if (tokenData) {
    const user = db.prepare(
      "SELECT id, name, email, role, is_active FROM users WHERE id = ?"
    ).get(tokenData.id);
    if (user?.is_active && (user.role === "admin" || user.role === "editor" || user.role === "author")) {
      req.user = user;
      return next();
    }
  }
  const expected = process.env.ADMIN_TOKEN;
  if (!expected) return res.status(503).json({ error: "ADMIN_TOKEN no está configurado." });
  const supplied = req.get("x-admin-token");
  if (!supplied || supplied.length !== expected.length ||
      !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) {
    return res.status(401).json({ error: "No autorizado." });
  }
  req.user = db.prepare(
    "SELECT id, name, email, role, is_active FROM users WHERE role = 'admin' LIMIT 1"
  ).get();
  next();
}

app.get("/api/posts", (req, res) => {
  const category = cleanText(req.query.category, 80);
  const query = cleanText(req.query.q, 100).toLocaleLowerCase("es");
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 12, 1), 100);
  let sql = `
    SELECT p.id, p.title, p.slug, p.excerpt, p.status, p.featured,
           p.published_at, p.updated_at, p.created_at, p.reading_time_minutes,
           c.name AS category,
           c.slug AS category_slug
    FROM posts p
    LEFT JOIN categories c ON c.id = p.category_id
    WHERE p.status = 'published'
  `;
  const params = [];
  if (category) {
    sql += " AND c.slug = ?";
    params.push(category);
  }
  if (query) {
    sql += " AND (lower(p.title) LIKE ? OR lower(p.excerpt) LIKE ?)";
    params.push(`%${query}%`, `%${query}%`);
  }
  sql += " ORDER BY COALESCE(p.updated_at, p.published_at, p.created_at) DESC, p.published_at DESC, p.id DESC LIMIT ?";
  params.push(limit);
  res.json(db.prepare(sql).all(...params));
});

app.get("/api/posts/:slug", (req, res) => {
  const post = db.prepare(`
    SELECT p.*, c.name AS category, c.slug AS category_slug,
           u.name AS author_name
    FROM posts p
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN users u ON u.id = p.author_id
    WHERE p.slug = ? AND p.status = 'published'
  `).get(req.params.slug);
  if (!post) return res.status(404).json({ error: "Artículo no encontrado." });
  db.prepare("UPDATE posts SET view_count = view_count + 1 WHERE id = ?").run(post.id);
  res.json(post);
});

app.post("/api/auth/register", (req, res) => {
  const name = cleanText(req.body.name, 100);
  const email = cleanText(req.body.email, 254).toLocaleLowerCase("es");
  const password = typeof req.body.password === "string" ? req.body.password : "";
  if (!name || !isEmail(email) || password.length < 8) {
    return res.status(400).json({ error: "Usa un nombre y un correo válido; la contraseña debe tener 8 caracteres." });
  }
  try {
    const result = db.prepare(`
      INSERT INTO users (name, email, password_hash, role)
      VALUES (?, ?, ?, 'author')
    `).run(name, email, hashPassword(password));
    const user = db.prepare(
      "SELECT id, name, email, role, is_active FROM users WHERE id = ?"
    ).get(result.lastInsertRowid);
    res.status(201).json({
      message: "Registro completado.",
      token: createAuthToken(user),
      user: { id: user.id, name: user.name, email: user.email, role: user.role }
    });
  } catch (error) {
    if (String(error.message).includes("UNIQUE")) {
      return res.status(409).json({ error: "Ya existe una cuenta con ese correo." });
    }
    console.error(error);
    res.status(500).json({ error: "No se pudo crear la cuenta." });
  }
});

app.post("/api/auth/login", (req, res) => {
  const email = cleanText(req.body.email, 254).toLocaleLowerCase("es");
  const password = typeof req.body.password === "string" ? req.body.password : "";
  const user = db.prepare(
    "SELECT id, name, email, password_hash, role, is_active FROM users WHERE email = ?"
  ).get(email);
  if (!user?.is_active || !verifyPassword(password, user.password_hash)) {
    return res.status(401).json({ error: "Correo o contraseña incorrectos." });
  }
  res.json({
    message: "Sesión iniciada.",
    token: createAuthToken(user),
    user: { id: user.id, name: user.name, email: user.email, role: user.role }
  });
});

app.post("/api/subscribers", (req, res) => {
  const email = cleanText(req.body.email, 254).toLocaleLowerCase("es");
  if (!isEmail(email)) return res.status(400).json({ error: "Introduce un correo válido." });
  const token = crypto.randomBytes(24).toString("hex");
  try {
    const result = db.prepare(`
      INSERT INTO subscribers (email, source, unsubscribe_token)
      VALUES (?, 'web', ?)
    `).run(email, token);
    res.status(201).json({ message: "Suscripción registrada.", id: result.lastInsertRowid });
  } catch (error) {
    if (String(error.message).includes("UNIQUE")) {
      return res.status(409).json({ error: "Este correo ya está suscrito." });
    }
    console.error(error);
    res.status(500).json({ error: "No se pudo guardar la suscripción." });
  }
});

app.post("/api/posts/:slug/comments", (req, res) => {
  const post = db.prepare("SELECT id FROM posts WHERE slug = ? AND status = 'published'").get(req.params.slug);
  if (!post) return res.status(404).json({ error: "Artículo no encontrado." });
  const authorName = cleanText(req.body.author_name, 80);
  const authorEmail = cleanText(req.body.author_email, 254).toLocaleLowerCase("es");
  const content = cleanText(req.body.content, 3000);
  if (!authorName || !isEmail(authorEmail) || content.length < 3) {
    return res.status(400).json({ error: "Revisa nombre, correo y comentario." });
  }
  const spamScore = Number(db.prepare("SELECT COUNT(*) AS count FROM comments WHERE ip_hash = ?").get(ipHash(req)).count);
  const status = spamScore >= 20 ? "spam" : "pending";
  const result = db.prepare(`
    INSERT INTO comments (post_id, author_name, author_email, content, status, ip_hash)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(post.id, authorName, authorEmail, content, status, ipHash(req));
  res.status(201).json({ message: "Comentario enviado para moderación.", id: result.lastInsertRowid });
});

app.get("/api/posts/:slug/comments", (req, res) => {
  const post = db.prepare("SELECT id FROM posts WHERE slug = ?").get(req.params.slug);
  if (!post) return res.status(404).json({ error: "Artículo no encontrado." });
  const comments = db.prepare(`
    SELECT id, author_name, content, created_at
    FROM comments
    WHERE post_id = ? AND status = 'approved'
    ORDER BY created_at DESC
  `).all(post.id);
  res.json(comments);
});

app.post("/api/contact", (req, res) => {
  const name = cleanText(req.body.name, 100);
  const email = cleanText(req.body.email, 254).toLocaleLowerCase("es");
  const subject = cleanText(req.body.subject, 150);
  const message = cleanText(req.body.message, 5000);
  if (!name || !isEmail(email) || message.length < 10) {
    return res.status(400).json({ error: "Completa nombre, correo y mensaje." });
  }
  const result = db.prepare(`
    INSERT INTO contact_messages (name, email, subject, message, ip_hash)
    VALUES (?, ?, ?, ?, ?)
  `).run(name, email, subject, message, ipHash(req));
  res.status(201).json({ message: "Mensaje recibido.", id: result.lastInsertRowid });
});

app.post("/api/analytics", (req, res) => {
  const eventName = cleanText(req.body.event_name, 80);
  if (!eventName) return res.status(400).json({ error: "Falta el evento." });
  db.prepare(`
    INSERT INTO analytics_events (event_name, post_id, path, referrer, visitor_hash, metadata)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    eventName,
    Number.isInteger(req.body.post_id) ? req.body.post_id : null,
    cleanText(req.body.path, 500),
    cleanText(req.body.referrer, 500),
    ipHash(req),
    JSON.stringify(req.body.metadata || {})
  );
  res.status(204).end();
});

app.get("/api/admin/posts", requireAdmin, (req, res) => {
const posts = db.prepare(`
  SELECT p.id, p.title, p.slug, p.excerpt, p.status, p.featured,
         p.published_at, p.scheduled_at, p.updated_at,
         c.name AS category, c.slug AS category_slug,
         u.name AS author_name
  FROM posts p
  LEFT JOIN categories c ON c.id = p.category_id
  LEFT JOIN users u ON u.id = p.author_id
  ORDER BY p.updated_at DESC
`).all();
res.json(posts);
});

app.get("/api/admin/posts/:id", requireAdmin, (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const post = db.prepare(`
    SELECT p.*, c.name AS category, c.slug AS category_slug
    FROM posts p
    LEFT JOIN categories c ON c.id = p.category_id
    WHERE p.id = ?
  `).get(id);
  if (!post) return res.status(404).json({ error: "Artículo no encontrado." });
  res.json(post);
});

app.post("/api/admin/posts", requireAdmin, (req, res) => {
  const title = cleanText(req.body.title, 250);
  const slug = cleanText(req.body.slug, 250).toLocaleLowerCase("es").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const content = cleanText(req.body.content_html, 200000);
  if (!title || !slug) return res.status(400).json({ error: "Título y slug son obligatorios." });
  try {
    const category = db.prepare("SELECT id FROM categories WHERE slug = ?").get(cleanText(req.body.category_slug, 80));
    const result = db.prepare(`
      INSERT INTO posts (author_id, category_id, title, slug, excerpt, content_html, status,
                         published_at, scheduled_at, seo_title, meta_description, canonical_url)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      req.user?.id || db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get()?.id,
      category?.id || null, title, slug, cleanText(req.body.excerpt, 500), content,
      cleanText(req.body.status, 20) || "draft",
      cleanText(req.body.published_at, 30) || null,
      cleanText(req.body.scheduled_at, 30) || null,
      cleanText(req.body.seo_title, 250) || title,
      cleanText(req.body.meta_description, 500),
      cleanText(req.body.canonical_url, 500) || null
    );
    res.status(201).json({ id: result.lastInsertRowid, slug });
  } catch (error) {
    if (String(error.message).includes("UNIQUE")) return res.status(409).json({ error: "El slug ya existe." });
    console.error(error);
    res.status(500).json({ error: "No se pudo crear el artículo." });
  }
});

app.put("/api/admin/posts/:id", requireAdmin, (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const existing = db.prepare("SELECT * FROM posts WHERE id = ?").get(id);
  if (!existing) return res.status(404).json({ error: "Artículo no encontrado." });
  const title = cleanText(req.body.title, 250) || existing.title;
  const slug = cleanText(req.body.slug, 250).toLocaleLowerCase("es").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || existing.slug;
  const content = typeof req.body.content_html === "string" ? cleanText(req.body.content_html, 200000) : existing.content_html;
  const statusValues = ["draft", "review", "scheduled", "published", "archived"];
  const status = statusValues.includes(req.body.status) ? req.body.status : existing.status;
  const category = db.prepare("SELECT id FROM categories WHERE slug = ?").get(cleanText(req.body.category_slug, 80));
  try {
    db.prepare(`
      INSERT INTO post_revisions (post_id, author_id, title, excerpt, content_html, status)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(existing.id, req.user?.id || existing.author_id, existing.title, existing.excerpt, existing.content_html, existing.status);
    db.prepare(`
      UPDATE posts
      SET title = ?, slug = ?, excerpt = ?, content_html = ?, status = ?,
          category_id = ?, published_at = ?, scheduled_at = ?, seo_title = ?,
          meta_description = ?, canonical_url = ?, updated_at = datetime('now')
      WHERE id = ?
    `).run(
      title, slug, cleanText(req.body.excerpt, 500) || existing.excerpt,
      content, status, category?.id || existing.category_id,
      cleanText(req.body.published_at, 30) || existing.published_at,
      cleanText(req.body.scheduled_at, 30) || existing.scheduled_at,
      cleanText(req.body.seo_title, 250) || title,
      cleanText(req.body.meta_description, 500) || existing.meta_description,
      cleanText(req.body.canonical_url, 500) || existing.canonical_url,
      id
    );
    res.json({ message: "Artículo actualizado.", id, slug });
  } catch (error) {
    if (String(error.message).includes("UNIQUE")) return res.status(409).json({ error: "El slug ya existe." });
    console.error(error);
    res.status(500).json({ error: "No se pudo actualizar el artículo." });
  }
});

app.delete("/api/admin/posts/:id", requireAdmin, (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const existing = db.prepare("SELECT id, status FROM posts WHERE id = ?").get(id);
  if (!existing) return res.status(404).json({ error: "Artículo no encontrado." });
  db.prepare(
    "UPDATE posts SET status = 'archived', updated_at = datetime('now') WHERE id = ?"
  ).run(id);
  res.json({ message: "Artículo dado de baja.", id });
});

app.get("/api/admin/stats", requireAdmin, (req, res) => {
  const stats = {
    posts: db.prepare("SELECT COUNT(*) AS value FROM posts").get().value,
    published: db.prepare("SELECT COUNT(*) AS value FROM posts WHERE status = 'published'").get().value,
    subscribers: db.prepare("SELECT COUNT(*) AS value FROM subscribers WHERE status = 'active'").get().value,
    pending_comments: db.prepare("SELECT COUNT(*) AS value FROM comments WHERE status = 'pending'").get().value,
    unread_contact: db.prepare("SELECT COUNT(*) AS value FROM contact_messages WHERE status = 'new'").get().value
  };
  res.json(stats);
});

app.get("/api/health", (req, res) => {
  res.json({ ok: true, database: "sqlite", timestamp: new Date().toISOString() });
});

app.use("/api", (req, res) => {
  res.status(404).json({ error: "Endpoint no encontrado." });
});

app.use((req, res) => {
  res.status(404).sendFile(path.join(rootDir, "index.html"));
});

const port = Number(process.env.PORT) || 3000;
app.listen(port, "0.0.0.0", () => {
  console.log(`Vértice disponible en http://localhost:${port}`);
});
