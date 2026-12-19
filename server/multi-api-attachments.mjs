import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { readHandle, withOpenFile } from "./safe-file.mjs";
import { ALLOWED_IMAGE_FORMATS, verifyImageAttachment } from "./attachment-format.mjs";
import { readFileBytesBounded, streamRequestToFile } from "./stream-upload.mjs";

const ALLOWED_IMAGE_TYPES = ALLOWED_IMAGE_FORMATS;

const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function safeDisplayName(value) {
  return String(value || "image")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[\\/]+/g, "_")
    .slice(0, 160) || "image";
}

function assertId(value) {
  const id = String(value || "");
  if (!ID_PATTERN.test(id)) throw new Error("Invalid attachment id");
  return id;
}

export function createMultiApiAttachmentStore({
  directory,
  maxBytes = 15 * 1024 * 1024,
  maxAgeMs = 24 * 60 * 60 * 1000
} = {}) {
  if (!directory) throw new Error("attachment directory is required");

  async function ensureDirectory() {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700).catch(() => {});
  }

  function paths(id, extension) {
    return {
      image: join(directory, `${id}${extension}`),
      metadata: join(directory, `${id}.json`)
    };
  }

  async function save({ name, mime, buffer }) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error("Image is empty");
    if (buffer.length > maxBytes) throw Object.assign(new Error("Image is larger than 15MB"), { status: 413 });
    const verified = verifyImageAttachment({ buffer, declaredMime: mime, fileName: name });
    const normalizedMime = verified.mime;
    const extension = verified.extension;

    await ensureDirectory();
    const id = randomUUID();
    const createdAt = Date.now();
    const record = {
      id,
      name: safeDisplayName(name),
      mime: normalizedMime,
      size: buffer.length,
      extension,
      createdAt
    };
    const target = paths(id, extension);

    await writeFile(target.image, buffer, { mode: 0o600 });
    await chmod(target.image, 0o600).catch(() => {});
    await writeFile(target.metadata, JSON.stringify(record), { mode: 0o600 });
    await chmod(target.metadata, 0o600).catch(() => {});

    return {
      id: record.id,
      name: record.name,
      mime: record.mime,
      size: record.size,
      createdAt: record.createdAt
    };
  }

  async function read(idValue) {
    const id = assertId(idValue);
    await ensureDirectory();
    const metadataPath = join(directory, `${id}.json`);
    const record = JSON.parse(await readFile(metadataPath, "utf8"));

    if (record?.id !== id || !ALLOWED_IMAGE_TYPES.has(record?.mime)) {
      throw new Error("Invalid attachment metadata");
    }
    const expectedExtension = ALLOWED_IMAGE_TYPES.get(record.mime);
    if (record.extension !== expectedExtension) throw new Error("Invalid attachment extension");

    const imagePath = join(directory, `${id}${expectedExtension}`);
    const { size, buffer } = await withOpenFile(imagePath, { noFollow: true }, async (handle, info) => {
      if (!info.isFile() || info.size <= 0 || info.size > maxBytes) {
        throw new Error("Invalid attachment file");
      }
      return { size: info.size, buffer: await readHandle(handle, maxBytes) };
    });

    return {
      id,
      name: safeDisplayName(record.name),
      mime: record.mime,
      size,
      createdAt: Number(record.createdAt) || 0,
      buffer
    };
  }

  async function remove(idValue) {
    const id = assertId(idValue);
    let record = null;
    try {
      record = JSON.parse(await readFile(join(directory, `${id}.json`), "utf8"));
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }

    const extension = ALLOWED_IMAGE_TYPES.get(record?.mime);
    if (extension) await rm(join(directory, `${id}${extension}`), { force: true });
    await rm(join(directory, `${id}.json`), { force: true });
    return { ok: true };
  }

  async function cleanup() {
    await ensureDirectory();
    const { readdir } = await import("node:fs/promises");
    const entries = await readdir(directory, { withFileTypes: true });
    const now = Date.now();

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const id = entry.name.slice(0, -5);
      if (!ID_PATTERN.test(id)) continue;
      try {
        const record = JSON.parse(await readFile(join(directory, entry.name), "utf8"));
        if (now - Number(record?.createdAt || 0) <= maxAgeMs) continue;
        await remove(id);
      } catch {
        await rm(join(directory, entry.name), { force: true }).catch(() => {});
      }
    }
  }

  async function saveFromStream({ name, mime, readable }) {
    await ensureDirectory();
    const id = randomUUID();
    const tempPath = join(directory, `${id}.upload.tmp`);
    let finalPath = "";
    try {
      const { size } = await streamRequestToFile(readable, {
        targetPath: tempPath,
        maxBytes,
        mode: 0o600
      });
      const sample = await readFileBytesBounded(tempPath, maxBytes);
      const verified = verifyImageAttachment({ buffer: sample, declaredMime: mime, fileName: name });
      const target = paths(id, verified.extension);
      finalPath = target.image;
      await rename(tempPath, target.image);
      await chmod(target.image, 0o600).catch(() => {});
      const createdAt = Date.now();
      const record = {
        id,
        name: safeDisplayName(name),
        mime: verified.mime,
        size,
        extension: verified.extension,
        createdAt
      };
      await writeFile(target.metadata, JSON.stringify(record), { mode: 0o600 });
      await chmod(target.metadata, 0o600).catch(() => {});
      return {
        id: record.id,
        name: record.name,
        mime: record.mime,
        size: record.size,
        createdAt: record.createdAt
      };
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => {});
      if (finalPath) await rm(finalPath, { force: true }).catch(() => {});
      throw error;
    }
  }

  return { save, saveFromStream, read, remove, cleanup, directory };
}
