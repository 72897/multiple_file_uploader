const CHUNK = 1024 * 1024;
const MAX_SIZE = 200 * 1024 * 1024;
const PARALLEL = 3;
const RETRIES = 3;

const find = (selector) => document.querySelector(selector);
const dropBox = find(".file-upload-box");
const picker = find(".file-browse-input");

const uploads = [];
let stored = [];

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function formatTime(seconds) {
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s left`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min left`;
  return `${(seconds / 3600).toFixed(1)} h left`;
}

// Text always goes in as text, never as HTML: file names come from the user
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label, onClick) {
  const node = element("button", "action", label);
  node.type = "button";
  node.addEventListener("click", onClick);
  return node;
}

async function api(path, options) {
  const response = await fetch(`/api/${path}`, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(body.error || "The server refused the request"), { status: response.status, body });
  return body;
}

class Upload {
  constructor(file) {
    this.file = file;
    this.offset = 0;
    this.state = "queued";
    this.build();
    if (file.size > MAX_SIZE) this.setState("failed", "File is over 200 MB");
  }

  build() {
    this.node = element("li", "file-item");
    const extension = this.file.name.includes(".") ? this.file.name.split(".").pop().slice(0, 4) : "file";
    let badge = element("div", "file-extension", extension);
    if (this.file.type.startsWith("image/")) {
      badge = element("img", "file-extension");
      badge.alt = "";
      badge.src = URL.createObjectURL(this.file);
      badge.onload = () => URL.revokeObjectURL(badge.src);
    }
    const body = element("div", "file-content-wrapper");
    this.status = element("small", "file-status");
    this.bar = element("div", "file-progress");
    const track = element("div", "file-progress-bar");
    track.append(this.bar);
    this.actions = element("div", "file-actions");
    body.append(element("h3", "file-name", this.file.name), this.status, track);
    this.node.append(badge, body, this.actions);
  }

  setState(state, detail = "") {
    this.state = state;
    this.detail = detail;
    this.render();
    renderSummary();
  }

  render() {
    const { size } = this.file;
    const percent = size ? (this.offset / size) * 100 : this.state === "done" ? 100 : 0;
    this.bar.style.width = `${percent}%`;
    const labels = { queued: "Waiting", uploading: "Uploading", paused: "Paused", done: "Completed", failed: "Failed" };
    const speed = this.state === "uploading" && this.speed ? ` · ${formatSize(this.speed)}/s · ${formatTime((size - this.offset) / this.speed)}` : "";
    this.status.textContent = `${labels[this.state]}${this.detail ? `: ${this.detail}` : ""} · ${formatSize(this.offset)} / ${formatSize(size)}${speed}`;
    this.node.dataset.state = this.state;

    if (this.shownState === this.state) return; // do not rebuild a button while it is being clicked
    this.shownState = this.state;
    const buttons = [];
    if (["queued", "uploading"].includes(this.state)) buttons.push(button("Pause", () => this.pause()));
    if (this.state === "paused") buttons.push(button("Resume", () => this.resume()));
    if (this.state === "failed" && size <= MAX_SIZE) buttons.push(button("Retry", () => this.resume()));
    buttons.push(button(this.state === "done" ? "Hide" : "Cancel", () => this.discard()));
    this.actions.replaceChildren(...buttons);
  }

  pause() {
    this.setState("paused");
    this.controller?.abort();
  }

  resume() {
    this.setState("queued");
    runQueue();
  }

  async discard() {
    const finished = this.state === "done";
    this.state = "removed";
    this.controller?.abort();
    this.node.remove();
    uploads.splice(uploads.indexOf(this), 1);
    renderSummary();
    await this.running;
    if (!finished && this.id) await api(`uploads/${this.id}`, { method: "DELETE" }).catch(() => {});
    runQueue();
  }

  async sendChunk() {
    this.controller = new AbortController();
    const started = performance.now();
    const chunk = this.file.slice(this.offset, this.offset + CHUNK);
    const { offset } = await api(`uploads/${this.id}`, {
      method: "PATCH",
      headers: { "Upload-Offset": this.offset, "Content-Type": "application/octet-stream" },
      body: chunk,
      signal: this.controller.signal,
    });
    const speed = (offset - this.offset) / ((performance.now() - started) / 1000);
    this.speed = this.speed ? this.speed * 0.7 + speed * 0.3 : speed; // smooth, or the time left jumps around
    this.offset = offset;
  }

  async run() {
    this.setState("uploading");
    let failures = 0;
    while (this.state === "uploading") {
      try {
        if (!this.id) {
          const { name, size, type } = this.file;
          this.id = (await api("uploads", { method: "POST", body: JSON.stringify({ name, size, type }) })).id;
        } else if (this.needsSync) {
          this.offset = (await api(`uploads/${this.id}`)).offset;
          this.needsSync = false;
        }
        if (this.state !== "uploading") break;
        if (this.offset >= this.file.size) {
          this.setState("done");
          loadStored();
          break;
        }
        await this.sendChunk();
        failures = 0;
        if (this.state === "uploading") this.render();
      } catch (error) {
        this.needsSync = true; // ask the server how much it really has before going on
        if (this.state !== "uploading") break;
        if ((error.status >= 400 && error.status !== 409 && error.status < 500) || ++failures > RETRIES) {
          this.setState("failed", error.message);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** failures));
      }
    }
  }
}

function runQueue() {
  const active = uploads.filter((upload) => upload.running).length;
  const waiting = uploads.filter((upload) => upload.state === "queued" && !upload.running);
  for (const upload of waiting.slice(0, Math.max(0, PARALLEL - active))) {
    upload.running = upload.run().finally(() => {
      upload.running = null;
      runQueue();
    });
  }
}

function renderSummary() {
  const done = uploads.filter((upload) => upload.state === "done").length;
  find(".file-completed-status").textContent = uploads.length ? `${done} / ${uploads.length} files completed` : "";
}

function addFiles(files) {
  for (const file of files) {
    const upload = new Upload(file);
    uploads.push(upload);
    upload.render();
    find(".file-list").prepend(upload.node);
  }
  renderSummary();
  runQueue();
}

const ORDER = {
  new: (a, b) => b.createdAt.localeCompare(a.createdAt),
  name: (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }), // file2 before file10
  size: (a, b) => b.size - a.size,
};

function renderStored() {
  const term = find(".search").value.trim().toLowerCase();
  const visible = stored.filter((file) => file.name.toLowerCase().includes(term)).sort(ORDER[find(".sort").value]);
  const rows = visible.map((file) => {
    const row = element("li");
    const link = element("a", "", file.name);
    link.href = `/api/files/${file.id}`;
    row.append(
      link,
      element("small", "", formatSize(file.size)),
      button("SHA-256", async () => {
        const { sha256 } = await api(`checksums/${file.id}`).catch((error) => ({ sha256: error.message }));
        prompt(`SHA-256 of ${file.name}`, sha256); // a prompt lets people copy the text
      }),
      button("Rename", async () => {
        const name = prompt("New name", file.name)?.trim();
        if (!name || name === file.name) return;
        await api(`files/${file.id}`, { method: "PATCH", body: JSON.stringify({ name }) }).catch((error) => alert(error.message));
        loadStored();
      }),
      button("Delete", async () => {
        if (!confirm(`Delete ${file.name}?`)) return;
        await api(`files/${file.id}`, { method: "DELETE" }).catch((error) => alert(error.message));
        loadStored();
      })
    );
    return row;
  });
  const total = stored.reduce((sum, file) => sum + file.size, 0);
  find(".stored h2").textContent = stored.length ? `Uploaded files (${stored.length}, ${formatSize(total)})` : "Uploaded files";
  find(".stored-list").replaceChildren(...rows);
  if (!rows.length) find(".stored-list").textContent = stored.length ? "No files match." : "Nothing uploaded yet.";
}

async function loadStored() {
  try {
    stored = await api("files");
    renderStored();
  } catch {
    find(".stored-list").textContent = "The upload server is not running. Start it with: npm start";
  }
}

function setDragging(active) {
  dropBox.classList.toggle("active", active);
  find(".file-instruction").textContent = active ? "Release to upload or" : "Drag files here or";
}

dropBox.addEventListener("dragover", (event) => {
  event.preventDefault();
  setDragging(true);
});
dropBox.addEventListener("dragleave", () => setDragging(false));
dropBox.addEventListener("drop", (event) => {
  event.preventDefault();
  setDragging(false);
  addFiles(event.dataTransfer.files);
});
picker.addEventListener("change", () => {
  addFiles(picker.files);
  picker.value = ""; // allow the same file to be chosen again
});
find(".file-browse-button").addEventListener("click", () => picker.click());
find(".search").addEventListener("input", renderStored);
find(".sort").addEventListener("change", renderStored);
window.addEventListener("beforeunload", (event) => {
  if (uploads.some((upload) => upload.running)) event.preventDefault();
});

loadStored();
