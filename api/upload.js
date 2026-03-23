const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");
const formidable = require("formidable");
const fs = require("fs");

module.exports.config = {
  api: {
    bodyParser: false,
  },
};

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const AUTH_SECRET = process.env.AUTH_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || "workday-dev-secret-change-me";
const MAX_CHAT_UPLOAD_SIZE = Number(process.env.MAX_CHAT_UPLOAD_SIZE || 8 * 1024 * 1024);
const ALLOWED_IMAGE_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif", "image/jpg"]);

function base64UrlDecode(value) {
  const normalized = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
  const padding = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + padding, "base64").toString("utf8");
}

function verifyAuthToken(token) {
  if (!token || typeof token !== "string" || !token.includes(".")) return null;
  const [encoded, signature] = token.split(".");
  if (!encoded || !signature) return null;
  const expected = crypto.createHmac("sha256", AUTH_SECRET).update(encoded).digest("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(base64UrlDecode(encoded));
    return payload?.username ? payload : null;
  } catch {
    return null;
  }
}

function getAuthUser(req) {
  const authHeader = String(req.headers?.authorization || "").trim();
  const token = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
  const payload = verifyAuthToken(token);
  return payload?.username || null;
}

function getSafeImageExtension(file) {
  const byMime = { "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };
  if (file?.mimetype && byMime[file.mimetype]) return byMime[file.mimetype];
  const ext = String(file?.originalFilename || "").split(".").pop()?.toLowerCase();
  return ["jpg", "jpeg", "png", "webp", "gif"].includes(ext) ? (ext === "jpeg" ? "jpg" : ext) : "png";
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const username = getAuthUser(req);
  if (!username) {
    return res.status(401).json({ error: "Não autenticado" });
  }

  const form = new formidable.IncomingForm({
    multiples: false,
    maxFileSize: MAX_CHAT_UPLOAD_SIZE,
    allowEmptyFiles: false,
  });

  form.parse(req, async (err, fields, files) => {
    let tempFilePath = null;
    try {
      if (err) {
        return res.status(500).json({ error: "Erro ao processar upload" });
      }

      let file = files.file;
      if (Array.isArray(file)) file = file[0];
      if (!file) {
        return res.status(400).json({ error: "Nenhum arquivo enviado" });
      }

      tempFilePath = file.filepath;

      if (!ALLOWED_IMAGE_MIME_TYPES.has(file.mimetype)) {
        return res.status(400).json({ error: "Formato inválido" });
      }

      const fileName = `${username}/${Date.now()}-${crypto.randomBytes(6).toString("hex")}.${getSafeImageExtension(file)}`;
      const fileData = fs.readFileSync(file.filepath);

      const { error } = await supabase.storage
        .from("chat-images")
        .upload(fileName, fileData, {
          contentType: file.mimetype,
          upsert: false,
        });

      if (error) {
        return res.status(500).json({ error: error.message });
      }

      const { data } = supabase.storage.from("chat-images").getPublicUrl(fileName);
      return res.status(200).json({ url: data.publicUrl });
    } catch (e) {
      return res.status(500).json({ error: "Erro interno no upload" });
    } finally {
      if (tempFilePath) {
        try { fs.unlinkSync(tempFilePath); } catch {}
      }
    }
  });
};
