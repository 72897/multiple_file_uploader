const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createServer } = require("../server");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uploader-"));
const server = createServer({ dir, maxFileSize: 1000, maxChunk: 100 });
let base;

test.before(() => new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
  base = `http://127.0.0.1:${server.address().port}`;
  resolve();
})));
test.after(() => {
  server.close();
  server.closeAllConnections();
  fs.rmSync(dir, { recursive: true });
});

const start = (body) => fetch(`${base}/api/uploads`, { method: "POST", body: JSON.stringify(body) });
const chunk = (id, offset, body) => fetch(`${base}/api/uploads/${id}`, { method: "PATCH", headers: { "Upload-Offset": offset }, body });

test("uploads in chunks, resumes, lists, downloads and deletes", async () => {
  const { id } = await (await start({ name: "../../notes é.txt", size: 10, type: "text/plain" })).json();
  assert.deepStrictEqual(await (await chunk(id, 0, "hello")).json(), { offset: 5, done: false });
  assert.strictEqual((await fetch(`${base}/api/files/${id}`)).status, 404); // not finished yet
  assert.deepStrictEqual(await (await fetch(`${base}/api/uploads/${id}`)).json(), { offset: 5 });

  const wrong = await chunk(id, 0, "again");
  assert.strictEqual(wrong.status, 409);
  assert.strictEqual((await wrong.json()).offset, 5);

  assert.deepStrictEqual(await (await chunk(id, 5, "world")).json(), { offset: 10, done: true });
  const [file] = await (await fetch(`${base}/api/files`)).json();
  assert.strictEqual(file.name, "notes é.txt"); // folder part removed
  const download = await fetch(`${base}/api/files/${id}`);
  assert.match(download.headers.get("content-disposition"), /^attachment/);
  assert.strictEqual(await download.text(), "helloworld");

  assert.strictEqual((await fetch(`${base}/api/files/${id}`, { method: "DELETE" })).status, 200);
  assert.deepStrictEqual(await (await fetch(`${base}/api/files`)).json(), []);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test("refuses bad requests", async () => {
  assert.strictEqual((await start({ name: "big", size: 1001 })).status, 413);
  assert.strictEqual((await start({ size: 5 })).status, 400);
  assert.strictEqual((await start({ name: "x", size: -1 })).status, 400);
  assert.strictEqual((await fetch(`${base}/api/files/..%2f..%2fserver.js`)).status, 404);
  assert.strictEqual((await fetch(`${base}/..%2fserver.js`)).status, 404);
});

test("a chunk longer than the declared size is rejected and rolled back", async () => {
  const { id } = await (await start({ name: "x", size: 3 })).json();
  assert.strictEqual((await chunk(id, 0, "12345")).status, 413);
  assert.deepStrictEqual(await (await fetch(`${base}/api/uploads/${id}`)).json(), { offset: 0 });
});

test("old unfinished uploads are removed, finished ones stay", async () => {
  const { id: open } = await (await start({ name: "open", size: 5 })).json();
  const { id: done } = await (await start({ name: "done", size: 2 })).json();
  await chunk(done, 0, "ok");
  assert.strictEqual(await server.cleanUp(), 0); // still fresh, can be resumed
  assert.ok((await server.cleanUp(Date.now() + 25 * 60 * 60 * 1000)) >= 1);
  assert.strictEqual((await fetch(`${base}/api/uploads/${open}`)).status, 404);
  assert.strictEqual((await fetch(`${base}/api/files/${done}`)).status, 200);
  await fetch(`${base}/api/files/${done}`, { method: "DELETE" });
});

test("parts of a file can be downloaded", async () => {
  const { id } = await (await start({ name: "digits", size: 10 })).json();
  await chunk(id, 0, "0123456789");
  const part = async (range) => {
    const response = await fetch(`${base}/api/files/${id}`, { headers: { Range: range } });
    return [response.status, response.headers.get("content-range"), await response.text()];
  };
  assert.deepStrictEqual(await part("bytes=2-4"), [206, "bytes 2-4/10", "234"]);
  assert.deepStrictEqual(await part("bytes=7-"), [206, "bytes 7-9/10", "789"]);
  assert.deepStrictEqual(await part("bytes=-2"), [206, "bytes 8-9/10", "89"]);
  assert.deepStrictEqual(await part("bytes=5-99"), [206, "bytes 5-9/10", "56789"]);
  assert.deepStrictEqual(await part("bytes=10-"), [416, "bytes */10", ""]);
  assert.deepStrictEqual(await part("lines=1-2"), [200, null, "0123456789"]);
  await fetch(`${base}/api/files/${id}`, { method: "DELETE" });
});

test("a file can be renamed, but not moved to another folder", async () => {
  const { id } = await (await start({ name: "old.txt", size: 1 })).json();
  await chunk(id, 0, "x");
  const rename = (name) => fetch(`${base}/api/files/${id}`, { method: "PATCH", body: JSON.stringify({ name }) });
  assert.strictEqual((await (await rename("../../new.txt")).json()).name, "new.txt");
  assert.strictEqual((await rename("  ")).status, 400);
  const response = await fetch(`${base}/api/files/${id}`);
  assert.match(response.headers.get("content-disposition"), /new\.txt/);
  assert.strictEqual(await response.text(), "x");
  await fetch(`${base}/api/files/${id}`, { method: "DELETE" });
});

test("the checksum matches the content", async () => {
  const { id } = await (await start({ name: "abc", size: 3 })).json();
  assert.strictEqual((await fetch(`${base}/api/checksums/${id}`)).status, 404); // not finished yet
  await chunk(id, 0, "abc");
  const { sha256 } = await (await fetch(`${base}/api/checksums/${id}`)).json();
  assert.strictEqual(sha256, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  await fetch(`${base}/api/files/${id}`, { method: "DELETE" });
});
