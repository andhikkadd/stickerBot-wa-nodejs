const { Client, LocalAuth, MessageMedia } = require("whatsapp-web.js");
const qrcode = require("qrcode-terminal");
const moment = require("moment-timezone");
const colors = require("colors");
const fs = require("fs");
const { createCanvas, loadImage } = require("@napi-rs/canvas");

// Helper function to upscale/resize image to 512x512 for crisp WhatsApp sticker quality
async function prepareImageForSticker(imageBuffer) {
  try {
    const image = await Jimp.read(imageBuffer);
    const STICKER_SIZE = 512;
    // Resize to fit within 512x512 maintaining aspect ratio, then pad to square
    image.contain({ w: STICKER_SIZE, h: STICKER_SIZE });
    return await image.getBuffer("image/png");
  } catch (err) {
    console.error("Error preparing sticker image:", err);
    return imageBuffer;
  }
}

// Helper function to render meme text overlay on an image buffer using Canvas
async function addTextToImage(imageBuffer, topText = "", bottomText = "") {
  try {
    const img = await loadImage(imageBuffer);
    const width = img.width;
    const height = img.height;

    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0, width, height);

    const renderText = (text, isTop) => {
      if (!text) return;

      // Dynamic font size proportional to canvas width (no small artificial cap)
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

      // Word wrapping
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

const https = require("https");
const crypto = require("crypto");

/**
 * Download and decrypt WhatsApp media directly from CDN using Node.js crypto.
 * Does NOT use pupPage.evaluate at all — fully bypasses all WA Web internal APIs.
 *
 * WhatsApp media encryption: HKDF-SHA256 → AES-256-CBC
 * Ref: https://github.com/WhiskeySockets/Baileys
 */
async function downloadMediaDirect(message) {
  if (!message.hasMedia) return undefined;

  const d = message._data || {};
  const { directPath, mediaKey: mediaKeyB64, mimetype } = d;

  if (!directPath || !mediaKeyB64) {
    console.error("[downloadMediaDirect] Missing directPath or mediaKey in _data");
    return undefined;
  }

  try {
    // 1. Determine media type info string for HKDF
    let mediaType = "Image";
    if (mimetype?.startsWith("video/")) mediaType = "Video";
    else if (mimetype?.startsWith("audio/")) mediaType = "Audio";

    // 2. HKDF-SHA256: derive 112 bytes from mediaKey
    const mediaKey = Buffer.from(mediaKeyB64, "base64");
    const salt = Buffer.alloc(32, 0);
    const info = Buffer.from(`WhatsApp ${mediaType} Keys`);
    const expandedKey = Buffer.from(
      crypto.hkdfSync("sha256", mediaKey, salt, info, 112)
    );

    const iv = expandedKey.slice(0, 16);
    const cipherKey = expandedKey.slice(16, 48);

    // 3. Download encrypted file from WhatsApp CDN
    const cdnUrl = `https://mmg.whatsapp.net${directPath}`;
    const encData = await new Promise((resolve, reject) => {
      const req = https.get(cdnUrl, { timeout: 15000 }, (res) => {
        if (res.statusCode !== 200) {
          reject(new Error(`CDN HTTP ${res.statusCode}`));
          return;
        }
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve(Buffer.concat(chunks)));
        res.on("error", reject);
      });
      req.on("error", reject);
      req.on("timeout", () => { req.destroy(); reject(new Error("CDN timeout")); });
    });

    // 4. AES-256-CBC decrypt (remove last 10 bytes MAC first)
    const encDataNoMac = encData.slice(0, -10);
    const decipher = crypto.createDecipheriv("aes-256-cbc", cipherKey, iv);
    decipher.setAutoPadding(true);
    const decrypted = Buffer.concat([decipher.update(encDataNoMac), decipher.final()]);

    // 5. Return as MessageMedia
    const base64 = decrypted.toString("base64");
    const ext = mimetype === "image/jpeg" ? "jpg" : mimetype?.split("/")[1] ?? "bin";
    return new MessageMedia(mimetype ?? "image/jpeg", base64, `media.${ext}`);
  } catch (err) {
    console.error("[downloadMediaDirect] Error:", err.message);
    return undefined;
  }
}

const { execFile } = require("child_process");
const os = require("os");
const nodePath = require("path");
const fsPromises = require("fs").promises;

/**
 * Convert any image buffer to a high-quality 512x512 WebP using FFmpeg.
 * Sending WebP directly makes whatsapp-web.js skip its broken WAWebImageUtils
 * conversion, giving us full control over quality.
 */
async function convertToWebpSticker(imageBuffer, ffmpegExe) {
  const tmpIn = nodePath.join(os.tmpdir(), `wa_in_${Date.now()}.jpg`);
  const tmpOut = nodePath.join(os.tmpdir(), `wa_out_${Date.now()}.webp`);
  try {
    await fsPromises.writeFile(tmpIn, imageBuffer);
    await new Promise((resolve, reject) => {
      execFile(
        ffmpegExe,
        [
          "-y",
          "-i", tmpIn,
          "-vf", "format=rgba,scale=w=512:h=512:force_original_aspect_ratio=decrease:flags=lanczos,pad=512:512:(512-iw)/2:(512-ih)/2:color=0x00000000",
          "-vcodec", "libwebp",
          "-quality", "95",
          "-preset", "picture",
          tmpOut,
        ],
        { timeout: 20000 },
        (err) => (err ? reject(err) : resolve())
      );
    });
    const webpBuf = await fsPromises.readFile(tmpOut);
    return new MessageMedia("image/webp", webpBuf.toString("base64"), "sticker.webp");
  } catch (err) {
    console.error("[convertToWebpSticker] FFmpeg error:", err.message);
    return null;
  } finally {
    fsPromises.unlink(tmpIn).catch(() => { });
    fsPromises.unlink(tmpOut).catch(() => { });
  }
}


const findChromiumExecutable = () => {
  const possiblePaths = [
    // Windows paths
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe` : undefined,
    // Linux paths
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/google-chrome",
    "/snap/bin/chromium",
  ];

  for (const path of possiblePaths) {
    if (path && fs.existsSync(path)) {
      return path;
    }
  }

  return undefined;
};

// Find available FFmpeg executable
const findFfmpegExecutable = () => {
  try {
    const ffmpegStatic = require("ffmpeg-static");
    if (ffmpegStatic && fs.existsSync(ffmpegStatic)) {
      return ffmpegStatic;
    }
  } catch (e) { }

  const possiblePaths = [
    // Windows paths
    "C:\\ffmpeg\\bin\\ffmpeg.exe",
    // Linux paths
    "/usr/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
  ];

  for (const path of possiblePaths) {
    if (path && fs.existsSync(path)) {
      return path;
    }
  }

  return "ffmpeg";
};

const chromiumPath = findChromiumExecutable();
const ffmpegPath = findFfmpegExecutable();

const puppeteerArgs = ["--no-sandbox", "--disable-setuid-sandbox"];

const puppeteerConfig = chromiumPath
  ? {
    executablePath: chromiumPath,
    args: puppeteerArgs,
  }
  : { args: puppeteerArgs };

const client = new Client({
  restartOnAuthFail: true,
  ffmpegPath: ffmpegPath,
  authStrategy: new LocalAuth({ clientId: "client" }),
  puppeteer: puppeteerConfig,
  webVersionCache: {
    type: "remote",
    remotePath: "https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/2.3000.1045840685.html",
  },
});

const config = {
  name: "GugugagaStickerBot",
  author: "gipang manis cap matahari komposisi gula beras minyak perasa tepung jagung",
  prefix: ".",
  timezone: "Asia/Jakarta",
  groups: true,
};

client.on("qr", (qr) => {
  console.log(
    `[${moment().tz(config.timezone).format("HH:mm:ss")}] Scan the QR below : `
  );
  qrcode.generate(qr, { small: true });
});

client.on("ready", async () => {
  console.clear();

  console.log(
    `[${moment().tz(config.timezone).format("HH:mm:ss")}] ${config.name
      } is Already!`.green
  );
});

client.on("message_create", async (message) => {
  try {
    const chatId = message.id.remote || (message.fromMe ? message.to : message.from);
    const isGroups = chatId.endsWith("@g.us");

    if ((isGroups && config.groups) || !isGroups) {
      const messageText = message.body || message._data?.caption || "";
      const isStickerCommand = messageText.startsWith(`${config.prefix}sticker`);
      const isMemeCommand = messageText.startsWith(`${config.prefix}smeme`);

      if (isStickerCommand || isMemeCommand) {
        let media = null;

        // Case 1: message itself has media (sent as caption)
        if (message.hasMedia) {
          media = await downloadMediaDirect(message);
        }
        // Case 2: .sticker sent as reply to a media message
        else if (message.hasQuotedMsg && message._data?.quotedMsg) {
          const quotedData = message._data.quotedMsg;
          if (quotedData.directPath && quotedData.mediaKey) {
            media = await downloadMediaDirect({ _data: quotedData, hasMedia: true });
          }
          // Fallback: if direct CDN download didn't work, try getQuotedMessage
          if (!media || !media.data) {
            try {
              const quoted = await message.getQuotedMessage();
              if (quoted && quoted.hasMedia) {
                media = await downloadMediaDirect(quoted);
              }
            } catch (_) {
              // getQuotedMessage failed
            }
          }
        }

        if (media && media.data) {
          // Extract text overlay parameter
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
                topText = "";
                bottomText = rawText;
              }
            }
          } else if (isStickerCommand) {
            const rawText = messageText.slice(`${config.prefix}sticker`.length).trim();
            if (rawText) {
              bottomText = rawText;
            }
          }

          // Convert to WebP ourselves using FFmpeg (high quality, 512x512).
          // This bypasses WAWebImageUtils.toWebpSticker which is broken.
          // Library skips its own conversion for image/webp files.
          if (media.mimetype && media.mimetype.startsWith("image/") && !media.mimetype.includes("webp")) {
            let imageBuf = Buffer.from(media.data, "base64");

            // Apply text overlay first if needed (.smeme)
            if (topText || bottomText) {
              imageBuf = await addTextToImage(imageBuf, topText, bottomText);
            }

            const webpMedia = await convertToWebpSticker(imageBuf, ffmpegPath);
            if (webpMedia) media = webpMedia;
          }

          await client.sendMessage(chatId, media, {
            sendMediaAsSticker: true,
            stickerName: config.name,
            stickerAuthor: config.author,
          });
        }
      }
    }
  } catch (err) {
    console.error("Error processing sticker:", err);
  }
});

client.initialize();
