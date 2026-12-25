import fs from "fs";
import fsPromises from "fs/promises";
import os from "os";
import nodePath from "path";
import readline from "readline";
import { execFile } from "child_process";
import { fileURLToPath } from "url";

import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  Browsers,
} from "baileys";
import { Boom } from "@hapi/boom";
import P from "pino";
import qrcode from "qrcode-terminal";
import moment from "moment-timezone";
import "colors";
import ffmpegStatic from "ffmpeg-static";
import { createCanvas, loadImage } from "@napi-rs/canvas";

const __filename = fileURLToPath(import.meta.url);
const __dirname = nodePath.dirname(__filename);

// Filter noisy libsignal session logs
const originalInfo = console.info;
console.info = function (...args) {
  if (
    typeof args[0] === "string" &&
    (args[0].includes("Closing session") ||
      args[0].includes("Opening session") ||
      args[0].includes("Removing old closed session") ||
      args[0].includes("Migrating session"))
  ) {
    return;
  }
  originalInfo.apply(console, args);
};

const originalWarn = console.warn;
console.warn = function (...args) {
  if (
    typeof args[0] === "string" &&
    (args[0].includes("Session already") ||
      args[0].includes("Closing open session") ||
      args[0].includes("Decrypted message with closed session"))
  ) {
    return;
  }
  originalWarn.apply(console, args);
};

const originalError = console.error;
console.error = function (...args) {
  const isLibsignalSpam = args.some((arg) => {
    if (!arg) return false;
    const str = typeof arg === "string" ? arg : arg?.stack || arg?.message || String(arg);
    return (
      str.includes("Bad MAC") ||
      str.includes("Failed to decrypt message") ||
      str.includes("Session error") ||
      str.includes("verifyMAC") ||
      str.includes("No matching sessions found")
    );
  });
  if (isLibsignalSpam) return;
  originalError.apply(console, args);
};

process.on("uncaughtException", (err) => {
  console.error("[Anti-Crash] Uncaught Exception:", err?.message || err);
});

process.on("unhandledRejection", (reason) => {
  console.error("[Anti-Crash] Unhandled Rejection:", reason?.message || reason);
});

const config = {
  name: "StickerBot",
  prefix: ".",
  timezone: "Asia/Jakarta",
  groups: true,
  ownerOnly: true,
};

const SESSIONS_ROOT = nodePath.join(__dirname, "sessions");
const logger = P({ level: "silent" });
const viewOnceCache = new Map();
const MAX_VIEW_ONCE_CACHE = 300;
let currentCacheFile = null;

function loadViewOnceCache(sessionDir) {
  currentCacheFile = nodePath.join(sessionDir, "viewonce_cache.json");
  viewOnceCache.clear();
  if (!fs.existsSync(currentCacheFile)) return;
  try {
    const raw = fs.readFileSync(currentCacheFile, "utf8");
    const entries = JSON.parse(raw);
    if (Array.isArray(entries)) {
      for (const [k, v] of entries) {
        viewOnceCache.set(k, v);
      }
    }
  } catch {}
}

function saveViewOnceCache() {
  if (!currentCacheFile) return;
  try {
    const entries = Array.from(viewOnceCache.entries());
    fs.writeFileSync(currentCacheFile, JSON.stringify(entries), "utf8");
  } catch {}
}

function cacheViewOnceMessage(msg) {
  const id = msg?.key?.id;
  if (!id || !msg?.message) return;
  if (!isViewOnceContent(msg.message)) return;

  const unwrapped = unwrapMessage(msg.message);
  const meta = extractMediaMeta(unwrapped);
  if (!meta?.node?.directPath && !meta?.node?.url) {
    console.log(`[${nowTime()}] [.v Cache] Pesan 1x lihat masuk (${id}) tapi tanpa directPath/url.`.yellow);
    return;
  }

  viewOnceCache.set(id, {
    key: msg.key,
    message: unwrapped,
    meta,
  });

  if (viewOnceCache.size > MAX_VIEW_ONCE_CACHE) {
    const oldestKey = viewOnceCache.keys().next().value;
    viewOnceCache.delete(oldestKey);
  }
  saveViewOnceCache();
  console.log(`[${nowTime()}] [.v Cache] Pesan 1x lihat tersimpan (${id}).`.cyan);
}

function findFfmpegExecutable() {
  if (ffmpegStatic && fs.existsSync(ffmpegStatic)) {
    return ffmpegStatic;
  }
  const possiblePaths = [
    "/usr/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
    "C:\\ffmpeg\\bin\\ffmpeg.exe",
  ];
  for (const p of possiblePaths) {
    if (fs.existsSync(p)) return p;
  }
  return "ffmpeg";
}

const ffmpegPath = findFfmpegExecutable();

/**
 * Render meme text overlay on an image buffer using Canvas.
 */
async function addTextToImage(imageBuffer, topText = "", bottomText = "") {
  try {
    const img = await loadImage(imageBuffer);
    // Upscale small images to at least 512px on the longest side before drawing text
    // so meme text is always rendered at crisp high resolution.
    const maxDim = Math.max(img.width, img.height);
    const scale = maxDim < 512 ? 512 / maxDim : 1;
    const width = Math.round(img.width * scale);
    const height = Math.round(img.height * scale);

    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, width, height);

    const renderText = (text, isTop) => {
      if (!text) return;

      let fontSize = Math.floor(width / 6.5);
      if (text.length > 12) fontSize = Math.floor(width / 9);
      if (text.length > 25) fontSize = Math.floor(width / 12);
      if (text.length > 40) fontSize = Math.floor(width / 15);
      fontSize = Math.max(32, fontSize);

      ctx.font = `bold ${fontSize}px "Impact", "Arial Black", sans-serif`;
      ctx.letterSpacing = `${Math.max(2, Math.floor(fontSize * 0.05))}px`;
      ctx.textAlign = "center";
      ctx.fillStyle = "white";
      ctx.strokeStyle = "black";
      ctx.lineWidth = Math.max(8, Math.floor(fontSize / 5));
      ctx.lineJoin = "round";
      ctx.miterLimit = 2;

      const words = text.split(" ");
      const lines = [];
      let currentLine = "";
      const maxLineWidth = width * 0.92;

      for (const word of words) {
        const testLine = currentLine ? `${currentLine} ${word}` : word;
        const metrics = ctx.measureText(testLine);
        if (metrics.width > maxLineWidth && currentLine) {
          lines.push(currentLine);
          currentLine = word;
        } else {
          currentLine = testLine;
        }
      }
      if (currentLine) lines.push(currentLine);

      const lineHeight = fontSize * 1.12;
      const totalHeight = lines.length * lineHeight;

      let startY;
      if (isTop) {
        ctx.textBaseline = "top";
        startY = height * 0.04;
      } else {
        ctx.textBaseline = "bottom";
        startY = height * 0.96 - totalHeight + lineHeight;
      }

      lines.forEach((line, idx) => {
        const y = startY + idx * lineHeight;
        ctx.strokeText(line, width / 2, y);
        ctx.fillText(line, width / 2, y);
      });
    };

    renderText(topText, true);
    renderText(bottomText, false);

    return canvas.toBuffer("image/png");
  } catch (err) {
    console.error("Error adding text to image:", err);
    return imageBuffer;
  }
}

/**
 * Convert an image buffer to a 512x512 WebP sticker buffer using FFmpeg.
 */
async function convertToWebpSticker(imageBuffer, ffmpegExe) {
  const tmpIn = nodePath.join(os.tmpdir(), `wa_in_${Date.now()}_${Math.random().toString(36).slice(2)}.png`);
  const tmpOut = nodePath.join(os.tmpdir(), `wa_out_${Date.now()}_${Math.random().toString(36).slice(2)}.webp`);
  const vfFilter =
    "format=rgba,scale=w=512:h=512:force_original_aspect_ratio=decrease:flags=lanczos,unsharp=3:3:0.4,pad=512:512:(512-iw)/2:(512-ih)/2:color=0x00000000";

  const runFfmpeg = (extraArgs) =>
    new Promise((resolve, reject) => {
      execFile(
        ffmpegExe,
        ["-y", "-i", tmpIn, "-vf", vfFilter, "-vcodec", "libwebp", ...extraArgs, tmpOut],
        { timeout: 20000 },
        (err) => (err ? reject(err) : resolve())
      );
    });

  try {
    await fsPromises.writeFile(tmpIn, imageBuffer);

    // Try lossless WebP first for razor-sharp text/QR/meme edges
    await runFfmpeg(["-lossless", "1", "-compression_level", "6"]);
    let webpBuf = await fsPromises.readFile(tmpOut);

    // If lossless exceeds WhatsApp's comfortable static sticker size (~450 KB),
    // fall back to high-quality lossy WebP.
    if (webpBuf.length > 450 * 1024) {
      await runFfmpeg(["-lossless", "0", "-quality", "95", "-compression_level", "6", "-preset", "picture"]);
      webpBuf = await fsPromises.readFile(tmpOut);
    }

    return webpBuf;
  } catch (err) {
    console.error("[convertToWebpSticker] FFmpeg error:", err.message);
    return null;
  } finally {
    fsPromises.unlink(tmpIn).catch(() => {});
    fsPromises.unlink(tmpOut).catch(() => {});
  }
}

/**
 * Convert short video / GIF buffer to an animated 512x512 WebP sticker buffer using FFmpeg.
 */
async function convertVideoToWebpSticker(videoBuffer, ffmpegExe) {
  const tmpIn = nodePath.join(os.tmpdir(), `wa_in_vid_${Date.now()}_${Math.random().toString(36).slice(2)}.mp4`);
  const tmpOut = nodePath.join(os.tmpdir(), `wa_out_vid_${Date.now()}_${Math.random().toString(36).slice(2)}.webp`);
  try {
    await fsPromises.writeFile(tmpIn, videoBuffer);
    await new Promise((resolve, reject) => {
      execFile(
        ffmpegExe,
        [
          "-y",
          "-t", "6",
          "-i", tmpIn,
          "-vf", "fps=15,format=rgba,scale=w=512:h=512:force_original_aspect_ratio=decrease:flags=lanczos,pad=512:512:(512-iw)/2:(512-ih)/2:color=0x00000000",
          "-vcodec", "libwebp",
          "-quality", "80",
          "-compression_level", "4",
          "-preset", "default",
          "-loop", "0",
          "-vsync", "0",
          "-fs", "950k",
          tmpOut,
        ],
        { timeout: 35000 },
        (err) => (err ? reject(err) : resolve())
      );
    });
    return await fsPromises.readFile(tmpOut);
  } catch (err) {
    console.error("[convertVideoToWebpSticker] FFmpeg error:", err.message);
    return null;
  } finally {
    fsPromises.unlink(tmpIn).catch(() => {});
    fsPromises.unlink(tmpOut).catch(() => {});
  }
}

/**
 * Unwrap nested Baileys message wrappers (ephemeral, viewOnce, documentWithCaption, etc.).
 */
function unwrapMessage(msg) {
  let current = msg;
  for (let i = 0; i < 6 && current && typeof current === "object"; i++) {
    if (current.deviceSentMessage?.message) {
      current = current.deviceSentMessage.message;
    } else if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message;
    } else if (current.viewOnceMessage?.message) {
      current = current.viewOnceMessage.message;
    } else if (current.viewOnceMessageV2?.message) {
      current = current.viewOnceMessageV2.message;
    } else if (current.viewOnceMessageV2Extension?.message) {
      current = current.viewOnceMessageV2Extension.message;
    } else if (current.documentWithCaptionMessage?.message) {
      current = current.documentWithCaptionMessage.message;
    } else {
      break;
    }
  }
  return current;
}

function getMessageText(rawMsg) {
  const m = unwrapMessage(rawMsg);
  if (!m) return "";
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ""
  );
}

function getContextInfo(rawMsg) {
  const m = unwrapMessage(rawMsg);
  if (!m) return null;
  return (
    m.extendedTextMessage?.contextInfo ||
    m.imageMessage?.contextInfo ||
    m.videoMessage?.contextInfo ||
    m.stickerMessage?.contextInfo ||
    m.audioMessage?.contextInfo ||
    m.documentMessage?.contextInfo ||
    null
  );
}

function extractMediaMeta(rawMsg) {
  const m = unwrapMessage(rawMsg);
  if (!m) return null;
  if (m.imageMessage) {
    return { kind: "image", mimetype: m.imageMessage.mimetype || "image/jpeg", caption: m.imageMessage.caption || "", node: m.imageMessage };
  }
  if (m.videoMessage) {
    return { kind: "video", mimetype: m.videoMessage.mimetype || "video/mp4", caption: m.videoMessage.caption || "", gifPlayback: Boolean(m.videoMessage.gifPlayback), node: m.videoMessage };
  }
  if (m.audioMessage) {
    return { kind: "audio", mimetype: m.audioMessage.mimetype || "audio/ogg; codecs=opus", ptt: Boolean(m.audioMessage.ptt), caption: "", node: m.audioMessage };
  }
  if (m.stickerMessage) {
    return { kind: "sticker", mimetype: m.stickerMessage.mimetype || "image/webp", caption: "", node: m.stickerMessage };
  }
  return null;
}

function isViewOnceContent(rawMsg) {
  if (!rawMsg || typeof rawMsg !== "object") return false;
  const inner = rawMsg.deviceSentMessage?.message || rawMsg;
  if (
    inner.viewOnceMessage ||
    inner.viewOnceMessageV2 ||
    inner.viewOnceMessageV2Extension
  ) {
    return true;
  }
  const m = unwrapMessage(rawMsg);
  return Boolean(
    m?.imageMessage?.viewOnce ||
    m?.videoMessage?.viewOnce ||
    m?.audioMessage?.viewOnce
  );
}

function askQuestion(promptText) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return new Promise((resolve) => {
    rl.question(promptText, (ans) => {
      rl.close();
      resolve(ans.trim());
    });
  });
}

function listSavedSessions() {
  if (!fs.existsSync(SESSIONS_ROOT)) return [];
  try {
    return fs
      .readdirSync(SESSIONS_ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

async function selectSessionId() {
  const argSession = process.argv[2];
  if (argSession && !argSession.startsWith("-")) {
    return argSession;
  }

  if (!process.stdin.isTTY) {
    const existing = listSavedSessions();
    return existing[0] || "client";
  }

  while (true) {
    const savedSessions = listSavedSessions();
    if (savedSessions.length === 0) {
      return "client";
    }

    console.log("\n========================================".cyan);
    console.log("       PILIH SESI WHATSAPP BOT          ".yellow.bold);
    console.log("========================================".cyan);
    savedSessions.forEach((sess, idx) => {
      console.log(` [${idx + 1}] Sesi: ${sess.green}`);
    });
    console.log(` [${savedSessions.length + 1}] + Buat Sesi Baru`.blue);
    console.log(` [${savedSessions.length + 2}] - Hapus Sesi`.red);
    console.log("========================================".cyan);

    const answer = await askQuestion(
      `Pilih nomor (1-${savedSessions.length + 2}) [default: 1]: `
    );
    if (!answer) return savedSessions[0];

    const choiceIdx = parseInt(answer, 10) - 1;
    if (!isNaN(choiceIdx) && choiceIdx >= 0 && choiceIdx < savedSessions.length) {
      return savedSessions[choiceIdx];
    }

    if (choiceIdx === savedSessions.length) {
      const rawName = await askQuestion("Masukkan nama sesi baru (misal: akun2): ");
      let sanitized = rawName.replace(/\s+/g, "_").replace(/[^a-zA-Z0-9_-]/g, "");
      if (!sanitized) sanitized = `session_${Date.now()}`;
      return sanitized;
    }

    if (choiceIdx === savedSessions.length + 1) {
      const delAns = await askQuestion(
        `Masukkan nomor sesi yang ingin dihapus (1-${savedSessions.length}, atau batal): `
      );
      const delIdx = parseInt(delAns, 10) - 1;
      if (!isNaN(delIdx) && delIdx >= 0 && delIdx < savedSessions.length) {
        const targetSess = savedSessions[delIdx];
        const confirm = await askQuestion(
          `Yakin hapus sesi "${targetSess}"? (y/n): `
        );
        if (confirm.toLowerCase() === "y") {
          fs.rmSync(nodePath.join(SESSIONS_ROOT, targetSess), {
            recursive: true,
            force: true,
          });
          console.log(`[Info] Sesi "${targetSess}" berhasil dihapus.`.green);
        }
      }
      continue;
    }

    return savedSessions[0];
  }
}

let activeSock = null;
let reconnectTimer = null;
let isShuttingDown = false;
let isConnecting = false;
let reconnectAttempts = 0;

function nowTime() {
  return moment().tz(config.timezone).format("HH:mm:ss");
}

async function handleShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  console.log(`\n[${nowTime()}] Menerima ${signal}, menutup bot dengan aman...`.yellow);
  try {
    activeSock?.ev?.removeAllListeners();
    activeSock?.ws?.close();
  } catch {}
  process.exit(0);
}

process.on("SIGINT", () => handleShutdown("SIGINT"));
process.on("SIGTERM", () => handleShutdown("SIGTERM"));
process.on("SIGHUP", () => handleShutdown("SIGHUP"));

async function startBot(existingSessionId = null) {
  if (isShuttingDown || isConnecting) return;
  isConnecting = true;

  try {
    const sessionId = existingSessionId || (await selectSessionId());
    const sessionDir = nodePath.join(SESSIONS_ROOT, sessionId);
    if (!fs.existsSync(sessionDir)) {
      fs.mkdirSync(sessionDir, { recursive: true });
    }
    loadViewOnceCache(sessionDir);

    if (activeSock) {
      try {
        activeSock.ev.removeAllListeners();
        activeSock.ws?.close();
      } catch {}
      activeSock = null;
    }

    console.log(`[${nowTime()}] Menggunakan Sesi ID: ${sessionId.green}`);
    console.log(`[${nowTime()}] Menghubungkan ke WhatsApp (Baileys)...`.yellow);

    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);

    let version;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
    } catch (err) {
      console.warn(`[${nowTime()}] Gagal fetch versi WA terbaru (${err.message}), pakai default.`.yellow);
    }

    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      browser: Browsers.ubuntu("Chrome"),
      printQRInTerminal: false,
      connectTimeoutMs: 30000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 30000,
      retryRequestDelayMs: 2000,
      maxMsgRetryCount: 3,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      logger,
    });

    activeSock = sock;

    sock.ev.on("creds.update", saveCreds);

    let qrCount = 0;
    sock.ev.on("connection.update", (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        qrCount++;
        console.log(
          `\n[${nowTime()}] [Kode QR #${qrCount}] Scan QR ini lewat WhatsApp HP > Perangkat Tertaut:`.yellow
        );
        qrcode.generate(qr, { small: true });
      }

      if (connection === "open") {
        reconnectAttempts = 0;
        isConnecting = false;
        console.log(`[${nowTime()}] ${config.name} [Sesi: ${sessionId}] is Ready!`.green);
      }

      if (connection === "close") {
        isConnecting = false;
        if (isShuttingDown) return;

        const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode;
        const reasonText = lastDisconnect?.error?.message || `code ${statusCode ?? "unknown"}`;

        if (statusCode === DisconnectReason.loggedOut) {
          console.error(
            `[${nowTime()}] Sesi di-logout dari HP (${reasonText}). Hapus sesi atau scan QR ulang.`.red
          );
          process.exit(1);
        }

        reconnectAttempts++;
        const delayMs = Math.min(3000 * Math.pow(2, reconnectAttempts - 1), 30000);
        console.warn(
          `[${nowTime()}] Koneksi terputus (${reasonText}). Reconnect dalam ${delayMs / 1000} detik (#${reconnectAttempts})...`.yellow
        );

        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(() => {
          startBot(sessionId);
        }, delayMs);
      }
    });

    sock.ev.on("messages.upsert", async (upsert) => {
      try {
        const messages = upsert.messages || [];

        // Cache incoming view-once messages before ownerOnly/append filtering
        // because WhatsApp strips url/directPath when a view-once message is quoted/replied.
        for (const msg of messages) {
          if (!msg?.key?.fromMe) {
            const keys = msg?.message ? Object.keys(msg.message).join(",") : `NO_MSG(stub=${msg?.messageStubType})`;
            console.log(`[${nowTime()}] [MSG IN] upsert=${upsert?.type} id=${msg?.key?.id} keys=${keys}`.gray);
          }
          if (msg?.message) {
            cacheViewOnceMessage(msg);
          }
        }

        if (upsert?.type === "append") return;

        for (const message of messages) {
          if (!message?.message) continue;

          const fromMe = Boolean(message.key?.fromMe);
          if (config.ownerOnly && !fromMe) continue;

          const chatId = message.key?.remoteJid;
          if (!chatId || chatId === "status@broadcast") continue;

          const isGroup = chatId.endsWith("@g.us");
          if (isGroup && !config.groups) continue;

          const messageText = getMessageText(message.message).trim();
          if (!messageText.startsWith(config.prefix)) continue;

          const isStickerCommand =
            messageText.startsWith(`${config.prefix}sticker`) ||
            messageText.startsWith(`${config.prefix}stiker`);
          const isMemeCommand = messageText.startsWith(`${config.prefix}smeme`);
          const isViewOnceCommand =
            messageText === `${config.prefix}v` ||
            messageText.startsWith(`${config.prefix}v `);

          const contextInfo = getContextInfo(message.message);
          const quotedRaw = contextInfo?.quotedMessage;

          // 1. Anti View-Once (.v)
          if (isViewOnceCommand) {
            if (!quotedRaw) {
              console.log(`[${nowTime()}] [.v] Balas (reply) ke pesan 1x lihat!`.yellow);
              continue;
            }

            if (!isViewOnceContent(quotedRaw)) {
              console.log(`[${nowTime()}] [.v] Pesan yang dibalas bukan pesan 1x lihat.`.yellow);
              continue;
            }

            console.log(`[${nowTime()}] [.v] Memproses pesan 1x lihat...`.cyan);
            const cachedVo = contextInfo?.stanzaId ? viewOnceCache.get(contextInfo.stanzaId) : null;
            if (!cachedVo) {
              console.log(
                `[${nowTime()}] [.v] Tidak ada di cache (stanzaId=${contextInfo?.stanzaId}, cacheSize=${viewOnceCache.size}, quotedKeys=${Object.keys(quotedRaw || {}).join(",")}).`.yellow
              );
            }
            const unwrappedQuoted = cachedVo ? cachedVo.message : unwrapMessage(quotedRaw);
            const mediaMeta = cachedVo ? cachedVo.meta : extractMediaMeta(unwrappedQuoted);

            if (!mediaMeta) {
              console.log(`[${nowTime()}] [.v] Media 1x lihat tidak ditemukan.`.red);
              continue;
            }

            try {
              const targetVoMsg = cachedVo
                ? { key: cachedVo.key, message: cachedVo.message }
                : {
                    key: {
                      remoteJid: chatId,
                      id: contextInfo.stanzaId,
                      participant: contextInfo.participant,
                    },
                    message: unwrappedQuoted,
                  };

              const buffer = await downloadMediaMessage(
                targetVoMsg,
                "buffer",
                {},
                {
                  logger,
                  reuploadRequest: sock.updateMediaMessage,
                }
              );

              const resendCaption = mediaMeta.caption
                ? `[Anti View-Once]\n${mediaMeta.caption}`
                : "[Anti View-Once]";

              if (mediaMeta.kind === "image") {
                await sock.sendMessage(
                  chatId,
                  { image: buffer, caption: resendCaption },
                  { quoted: message }
                );
              } else if (mediaMeta.kind === "video") {
                await sock.sendMessage(
                  chatId,
                  { video: buffer, caption: resendCaption, gifPlayback: mediaMeta.gifPlayback },
                  { quoted: message }
                );
              } else if (mediaMeta.kind === "audio") {
                await sock.sendMessage(
                  chatId,
                  { audio: buffer, mimetype: mediaMeta.mimetype, ptt: mediaMeta.ptt },
                  { quoted: message }
                );
              }

              console.log(`[${nowTime()}] [.v] Berhasil membuka dan mengirim media 1x lihat!`.green);
            } catch (err) {
              console.error(`[${nowTime()}] [.v] Gagal mengunduh media 1x lihat:`, err?.message || err);
            }
            continue;
          }

          // 2. Sticker & Meme Sticker (.sticker / .stiker / .smeme)
          if (isStickerCommand || isMemeCommand) {
            let targetMsgObj = null;
            let mediaMeta = extractMediaMeta(message.message);

            if (mediaMeta) {
              targetMsgObj = {
                key: message.key,
                message: unwrapMessage(message.message),
              };
            } else if (quotedRaw) {
              const unwrappedQuoted = unwrapMessage(quotedRaw);
              mediaMeta = extractMediaMeta(unwrappedQuoted);
              if (mediaMeta) {
                targetMsgObj = {
                  key: {
                    remoteJid: chatId,
                    id: contextInfo.stanzaId,
                    participant: contextInfo.participant,
                  },
                  message: unwrappedQuoted,
                };
              }
            }

            if (!targetMsgObj || !mediaMeta) {
              console.log(`[${nowTime()}] [Sticker] Tidak ada gambar/video/GIF pada pesan atau reply.`.yellow);
              continue;
            }

            let mediaBuffer;
            try {
              mediaBuffer = await downloadMediaMessage(
                targetMsgObj,
                "buffer",
                {},
                {
                  logger,
                  reuploadRequest: sock.updateMediaMessage,
                }
              );
            } catch (err) {
              console.error(`[${nowTime()}] [Sticker] Gagal mengunduh media:`, err?.message || err);
              continue;
            }

            let topText = "";
            let bottomText = "";

            if (isMemeCommand) {
              const rawText = messageText.slice(`${config.prefix}smeme`.length).trim();
              if (rawText) {
                const parts = rawText.split("|");
                if (parts.length >= 2) {
                  topText = parts[0].trim();
                  bottomText = parts.slice(1).join("|").trim();
                } else {
                  bottomText = rawText;
                }
              }
            } else if (isStickerCommand) {
              const matchedCmd = messageText.startsWith(`${config.prefix}sticker`)
                ? `${config.prefix}sticker`
                : `${config.prefix}stiker`;
              const rawText = messageText.slice(matchedCmd.length).trim();
              if (rawText) bottomText = rawText;
            }

            let stickerBuf = null;
            if (mediaMeta.kind === "video") {
              stickerBuf = await convertVideoToWebpSticker(mediaBuffer, ffmpegPath);
            } else if (mediaMeta.kind === "image") {
              let imgBuf = mediaBuffer;
              if (topText || bottomText) {
                imgBuf = await addTextToImage(imgBuf, topText, bottomText);
              }
              stickerBuf = await convertToWebpSticker(imgBuf, ffmpegPath);
            } else if (mediaMeta.kind === "sticker") {
              stickerBuf = mediaBuffer;
            }

            if (!stickerBuf) {
              console.error(`[${nowTime()}] [Sticker] Gagal konversi media ke WebP.`.red);
              continue;
            }

            await sock.sendMessage(chatId, { sticker: stickerBuf }, { quoted: message });
          }
        }
      } catch (err) {
        console.error(`[${nowTime()}] Error memproses pesan:`, err?.message || err);
      }
    });
  } catch (err) {
    isConnecting = false;
    console.error(`[${nowTime()}] Gagal memulai bot:`, err?.message || err);
  }
}

startBot();
