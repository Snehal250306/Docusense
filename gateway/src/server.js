// gateway/src/server.js
import http from "http";
import path from "path";
import fs from "fs";
import Busboy from "busboy";
import dotenv from "dotenv";
import { randomUUID } from "crypto";

dotenv.config();

const PORT = process.env.PORT || 8080;

// Base uploads folder (repo-root/uploads by default)
const UPLOAD_ROOT =
  process.env.UPLOAD_ROOT ||
  path.join(process.cwd(), "..", "uploads"); // if running from gateway/

function safeSlug(s = "") {
  return String(s)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "") || "unknown";
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function nowStamp() {
  // YYYYMMDD_HHMMSS
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const YYYY = d.getFullYear();
  const MM = pad(d.getMonth() + 1);
  const DD = pad(d.getDate());
  const HH = pad(d.getHours());
  const mm = pad(d.getMinutes());
  const ss = pad(d.getSeconds());
  return `${YYYY}${MM}${DD}_${HH}${mm}${ss}`;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  });
  res.end(body);
}

function notFound(res) {
  sendJson(res, 404, { error: "Not Found" });
}

function handleOptions(res) {
  res.writeHead(204, {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  });
  res.end();
}

function parseMultipart(req) {
  return new Promise((resolve, reject) => {
    const busboy = Busboy({ headers: req.headers });

    let uploaded_by = "unknown";
    const owners = [];            // owners[] in order
    const filesMeta = [];         // { originalName, mime, tmpPath, bytes, idx }
    let fileIndex = 0;

    busboy.on("field", (name, val) => {
      if (name === "uploaded_by") uploaded_by = val || "unknown";
      if (name === "owners[]" || name === "owners") owners.push(val || "");
    });

    busboy.on("file", (name, file, info) => {
      // Accept both files[] and files
      if (name !== "files[]" && name !== "files") {
        file.resume();
        return;
      }

      const { filename, mimeType } = info;

      const tmpDir = path.join(process.cwd(), "tmp_uploads");
      ensureDir(tmpDir);

      const tmpPath = path.join(
        tmpDir,
        `${Date.now()}_${fileIndex}_${safeSlug(filename)}`
      );

      const writeStream = fs.createWriteStream(tmpPath);
      let bytes = 0;

      file.on("data", (data) => (bytes += data.length));
      file.pipe(writeStream);

      writeStream.on("close", () => {
        filesMeta.push({
          idx: fileIndex,
          originalName: filename,
          mime: mimeType,
          tmpPath,
          bytes,
        });
        fileIndex += 1;
      });

      writeStream.on("error", reject);
    });

    busboy.on("finish", () => {
      resolve({ uploaded_by, owners, filesMeta });
    });

    busboy.on("error", reject);

    req.pipe(busboy);
  });
}

function moveToUploads({ uploaded_by, owner_name, doc_type, originalName, tmpPath }) {
  const ext = path.extname(originalName || "").toLowerCase() || ".bin";

  const userDir = path.join(UPLOAD_ROOT, safeSlug(uploaded_by), safeSlug(doc_type));
  ensureDir(userDir);

  const fname = `${safeSlug(owner_name)}_${safeSlug(doc_type)}_${nowStamp()}_${randomUUID()
    .replace(/-/g, "")
    .slice(0, 8)}${ext}`;

  const finalPath = path.join(userDir, fname);
  fs.renameSync(tmpPath, finalPath);

  return finalPath;
}

async function handleBulkUpload(req, res) {
  try {
    const { uploaded_by, owners, filesMeta } = await parseMultipart(req);

    if (!filesMeta.length) {
      return sendJson(res, 400, { error: "No files provided (files[])" });
    }
    if (owners.length && owners.length !== filesMeta.length) {
      return sendJson(res, 400, { error: "owners[] length must match files[]" });
    }

    // Grouped response (MVP)
    const grouped = { aadhaar: [], pan: [], invoice: [], receipt: [], other: [] };

    for (let i = 0; i < filesMeta.length; i++) {
      const f = filesMeta[i];
      const owner_name = (owners[i] || "unknown").trim() || "unknown";

      // For Day0/Day1 keep doc_type = other.
      // Later: call Flask processor here and set doc_type accordingly.
      const doc_type = "other";

      const saved_path = moveToUploads({
        uploaded_by,
        owner_name,
        doc_type,
        originalName: f.originalName,
        tmpPath: f.tmpPath,
      });

      grouped[doc_type].push({
        document_id: null, // later fill from DB
        owner_name,
        original_filename: f.originalName,
        saved_path,
        doc_type,
        extracted_fields: [], // later fill from Flask result
      });
    }

    return sendJson(res, 200, { uploaded_by, grouped });
  } catch (e) {
    return sendJson(res, 500, { error: String(e?.message || e) });
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === "OPTIONS") return handleOptions(res);

  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, { status: "ok" });
  }

  if (req.method === "POST" && url.pathname === "/api/documents/bulk-upload") {
    return handleBulkUpload(req, res);
  }

  return notFound(res);
});

server.listen(PORT, () => {
  console.log(`Gateway running on http://localhost:${PORT}`);
  console.log(`UPLOAD_ROOT=${UPLOAD_ROOT}`);
});
