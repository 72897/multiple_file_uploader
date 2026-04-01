// Resumable upload server using only Node's standard library.
//
//   POST   /api/uploads            { name, size, type }  -> { id, offset }
//   GET    /api/uploads/:id        -> { offset }           where to resume from
//   PATCH  /api/uploads/:id        raw bytes + Upload-Offset header
//   DELETE /api/uploads/:id        cancel
//   GET    /api/files              list finished files
//   GET    /api/files/:id          download
//   GET    /api/checksums/:id      { sha256 }
//   PATCH  /api/files/:id          { name }  rename
//   DELETE /api/files/:id          delete
const http = require("node:http");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { pipeline } = require("node:stream/promises");

const ID = /^[0-9a-f-]{36}$/;
const PUBLIC = path.join(__dirname, "public");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function createServer({ dir = path.join(__dirname, "uploads"), maxFileSize = 200 * 1024 * 1024, maxChunk = 8 * 1024 * 1024, maxAge = 24 * 60 * 60 * 1000 } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const busy = new Set(); // uploads with a chunk being written right now
  const metaPath = (id) => path.join(dir, `${id}.json`);
  const dataPath = (id) => path.join(dir, `${id}.data`);

  const send = (res, status, body) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(body === undefined ? "" : JSON.stringify(body));
  };

  async function readJson(req) {
    let text = "";
    for await (const chunk of req) {
      text += chunk;
      if (text.length > 10_000) throw new HttpError(413, "Request is too large");
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new HttpError(400, "Body must be JSON");
    }
  }

  async function load(id) {
    if (!ID.test(id)) throw new HttpError(404, "Not found");
    try {
      return JSON.parse(await fsp.readFile(metaPath(id), "utf8"));
    } catch {
      throw new HttpError(404, "Not found");
    }
  }

  // Uploads can be resumed for a while. After that the partial data only wastes space.
  async function cleanUp(now = Date.now()) {
    let removed = 0;
    for (const name of (await fsp.readdir(dir)).filter((item) => item.endsWith(".json"))) {
      const id = name.slice(0, -5);
      try {
        const meta = await load(id);
        const { size, mtimeMs } = await fsp.stat(dataPath(id));
        if (size === meta.size || busy.has(id) || now - mtimeMs < maxAge) continue;
        await remove(id);
        removed++;
      } catch {
        // deleted by somebody else in the meantime
      }
    }
    return removed;
  }

  const sizeOnDisk = async (id) => (await fsp.stat(dataPath(id))).size;

  async function remove(id) {
    await load(id);
    if (busy.has(id)) throw new HttpError(409, "Upload is still being written");
    await Promise.all([fsp.rm(metaPath(id), { force: true }), fsp.rm(dataPath(id), { force: true })]);
  }

  async function create(req, res) {
    const { name, size, type } = await readJson(req);
    if (typeof name !== "string" || !name.trim()) throw new HttpError(400, "File name is required");
    if (!Number.isInteger(size) || size < 0) throw new HttpError(400, "File size is required");
    if (size > maxFileSize) throw new HttpError(413, `Files can be at most ${Math.floor(maxFileSize / 1048576)} MB`);
    const id = randomUUID();
    const meta = { id, name: path.basename(name.replace(/\\/g, "/")).slice(0, 200), size, type: String(type || ""), createdAt: new Date().toISOString() };
    await fsp.writeFile(dataPath(id), "");
    await fsp.writeFile(metaPath(id), JSON.stringify(meta));
    send(res, 201, { id, offset: 0 });
  }

  async function rename(id, req, res) {
    const { name } = await readJson(req);
    if (typeof name !== "string" || !name.trim()) throw new HttpError(400, "File name is required");
    const meta = await load(id);
    meta.name = path.basename(name.trim().replace(/\\/g, "/")).slice(0, 200);
    await fsp.writeFile(metaPath(id), JSON.stringify(meta));
    send(res, 200, meta);
  }

  async function append(id, req, res) {
    const meta = await load(id);
    if (busy.has(id)) throw new HttpError(409, "Another chunk is being written");
    busy.add(id);
    try {
      const offset = await sizeOnDisk(id);
      if (Number(req.headers["upload-offset"]) !== offset) {
        return send(res, 409, { error: "Wrong offset", offset });
      }
      const limit = Math.min(maxChunk, meta.size - offset);
      let received = 0;
      await pipeline(
        req,
        async function* (source) {
          for await (const chunk of source) {
            received += chunk.length;
            if (received > limit) throw new HttpError(413, "Chunk is larger than expected");
            yield chunk;
          }
        },
        fs.createWriteStream(dataPath(id), { flags: "a" })
      ).catch(async (error) => {
        if (error instanceof HttpError) await fsp.truncate(dataPath(id), offset);
        throw error;
      });
      send(res, 200, { offset: offset + received, done: offset + received === meta.size });
    } finally {
      busy.delete(id);
    }
  }

  async function list(res) {
    const names = (await fsp.readdir(dir)).filter((name) => name.endsWith(".json"));
    const files = await Promise.all(
      names.map(async (name) => {
        const meta = await load(name.slice(0, -5));
        return (await sizeOnDisk(meta.id)) === meta.size ? meta : null;
      })
    );
    send(res, 200, files.filter(Boolean).sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
  }

  // "bytes=0-99", "bytes=100-" or "bytes=-50". Anything else is ignored, as the standard allows.
  function parseRange(header, size) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(header || "");
    if (!match || (!match[1] && !match[2])) return null;
    const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    if (match[1] && match[2] && Number(match[2]) < start) return null;
    return start > end ? { impossible: true } : { start, end };
  }

  async function download(id, req, res) {
    const meta = await load(id);
    if ((await sizeOnDisk(id)) !== meta.size) throw new HttpError(404, "Upload is not finished");
    const range = parseRange(req.headers.range, meta.size);
    if (range?.impossible) {
      res.writeHead(416, { "Content-Range": `bytes */${meta.size}` });
      return res.end();
    }
    // Always an attachment, so an uploaded HTML file cannot run on this origin
    res.writeHead(range ? 206 : 200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": range ? range.end - range.start + 1 : meta.size,
      "Accept-Ranges": "bytes",
      ...(range && { "Content-Range": `bytes ${range.start}-${range.end}/${meta.size}` }),
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(meta.name)}`,
      "X-Content-Type-Options": "nosniff",
    });
    await pipeline(fs.createReadStream(dataPath(id), range ?? {}), res);
  }

  async function checksum(id, res) {
    const meta = await load(id);
    if ((await sizeOnDisk(id)) !== meta.size) throw new HttpError(404, "Upload is not finished");
    const hash = createHash("sha256");
    await pipeline(fs.createReadStream(dataPath(id)), hash);
    send(res, 200, { sha256: hash.digest("hex") });
  }

  async function staticFile(pathname, res) {
    const file = path.join(PUBLIC, pathname === "/" ? "index.html" : path.normalize(pathname));
    if (!file.startsWith(PUBLIC + path.sep)) throw new HttpError(404, "Not found");
    const body = await fsp.readFile(file).catch(() => {
      throw new HttpError(404, "Not found");
    });
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
    res.end(body);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const { pathname } = new URL(req.url, "http://localhost");
      const [, api, kind, id] = pathname.split("/");
      if (api !== "api") {
        if (req.method !== "GET") throw new HttpError(405, "Method not allowed");
        return await staticFile(decodeURIComponent(pathname), res);
      }
      const route = `${req.method} ${kind}${id ? "/:id" : ""}`;
      if (route === "POST uploads") return await create(req, res);
      if (route === "PATCH uploads/:id") return await append(id, req, res);
      if (route === "GET uploads/:id") {
        await load(id);
        return send(res, 200, { offset: await sizeOnDisk(id) });
      }
      if (route === "GET files") return await list(res);
      if (route === "GET checksums/:id") return await checksum(id, res);
      if (route === "PATCH files/:id") return await rename(id, req, res);
      if (route === "GET files/:id") return await download(id, req, res);
      if (route === "DELETE uploads/:id" || route === "DELETE files/:id") {
        await remove(id);
        return send(res, 200, { deleted: true });
      }
      throw new HttpError(404, "Not found");
    } catch (error) {
      if (res.headersSent || res.destroyed) return res.destroy();
      if (!(error instanceof HttpError)) console.error(error);
      send(res, error.status || 500, { error: error.status ? error.message : "Something went wrong" });
    }
  });
  server.cleanUp = cleanUp;
  return server;
}

module.exports = { createServer };

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || "127.0.0.1"; // there is no login, so stay local by default
  const server = createServer();
  server.listen(port, host, () => console.log(`File uploader running at http://${host}:${port}`));
  const tidy = () => server.cleanUp().then((count) => count && console.log(`Removed ${count} unfinished uploads`), console.error);
  tidy();
  setInterval(tidy, 60 * 60 * 1000).unref();
}
