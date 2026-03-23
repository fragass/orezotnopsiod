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
const ALLOWED_IMAGE_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/jpg"]);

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

function extractStoragePathFromPublicUrl(publicUrl) {
  if (!publicUrl || typeof publicUrl !== "string") return null;
  try {
    const cleanUrl = publicUrl.split("?")[0];
    const marker = "/storage/v1/object/public/profile-avatars/";
    const index = cleanUrl.indexOf(marker);
    if (index === -1) return null;
    return decodeURIComponent(cleanUrl.slice(index + marker.length));
  } catch {
    return null;
  }
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, message: "Método não permitido" });
  }

  const username = getAuthUser(req);
  if (!username) {
    return res.status(401).json({ success: false, message: "Não autenticado" });
  }

  const form = new formidable.IncomingForm({ multiples: false, maxFileSize: 3 * 1024 * 1024, allowEmptyFiles: false });

  form.parse(req, async (err, fields, files) => {
    let tempFilePath = null;
    try {
      if (err) return res.status(500).json({ success: false, message: "Erro ao processar upload" });
      let file = files.file;
      if (Array.isArray(file)) file = file[0];
      if (!file) return res.status(400).json({ success: false, message: "Nenhum arquivo enviado" });
      tempFilePath = file.filepath;
      if (!ALLOWED_IMAGE_MIME_TYPES.has(file.mimetype)) return res.status(400).json({ success: false, message: "Formato inválido" });
      if (file.size > 3 * 1024 * 1024) return res.status(400).json({ success: false, message: "Imagem muito grande (máx. 3MB)" });

      const safeUsername = String(username).trim().replace(/[^\w.-]/g, "_");
      const ext = String(file.originalFilename || "").split(".").pop()?.toLowerCase() || (file.mimetype.split("/")[1] || "png");
      const normalizedExt = ext === "jpeg" ? "jpg" : ext;
      const filePath = `${safeUsername}/avatar-${Date.now()}.${normalizedExt}`;

      const { data: oldProfile, error: oldProfileError } = await supabase.from("user_profiles").select("display_name, avatar_url").eq("username", username).maybeSingle();
      if (oldProfileError) return res.status(500).json({ success: false, message: oldProfileError.message });

      const oldStoragePath = extractStoragePathFromPublicUrl(oldProfile?.avatar_url || null);
      const displayName = oldProfile?.display_name || username;
      const fileData = fs.readFileSync(file.filepath);

      const { error: uploadError } = await supabase.storage.from("profile-avatars").upload(filePath, fileData, { contentType: file.mimetype, upsert: false });
      if (uploadError) return res.status(500).json({ success: false, message: uploadError.message });

      const { data: publicData } = supabase.storage.from("profile-avatars").getPublicUrl(filePath);
      const avatarUrl = `${publicData.publicUrl}?v=${Date.now()}`;

      const { error: profileError } = await supabase.from("user_profiles").upsert({ username, display_name: displayName, avatar_url: avatarUrl }, { onConflict: "username" });
      if (profileError) {
        await supabase.storage.from("profile-avatars").remove([filePath]);
        return res.status(500).json({ success: false, message: profileError.message });
      }

      const pathsToRemove = [];
      if (oldStoragePath && oldStoragePath !== filePath) pathsToRemove.push(oldStoragePath);
      if (pathsToRemove.length) await supabase.storage.from("profile-avatars").remove(pathsToRemove);
      return res.status(200).json({ success: true, url: avatarUrl });
    } catch {
      return res.status(500).json({ success: false, message: "Erro interno no upload" });
    } finally {
      if (tempFilePath) {
        try { fs.unlinkSync(tempFilePath); } catch {}
      }
    }
  });
};
