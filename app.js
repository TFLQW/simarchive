"use strict";

const $ = (selector) => document.querySelector(selector);
const owner = "TFLQW";
const repo = "simarchive";
const branch = "main";
const apiRoot = `https://api.github.com/repos/${owner}/${repo}`;
const maxFileSize = 50 * 1024 * 1024;
let token = "";
let folders = [];
let files = [];
let tree = [];
let head = "";
let selectedFolder = null;
let previewFile = null;
let busy = false;

function encodedPath(path) { return path.split("/").map(encodeURIComponent).join("/"); }
function rawUrl(path) { return `https://raw.githubusercontent.com/${owner}/${repo}/${head}/${encodedPath(path)}`; }

async function api(path, options = {}) {
  const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (options.body) headers["Content-Type"] = "application/json";
  const response = await fetch(`${apiRoot}${path}`, { ...options, headers, cache: "no-store" });
  if (!response.ok) {
    let detail = `GitHub 请求失败（${response.status}）`;
    try { const data = await response.json(); if (data.message) detail += `：${data.message}`; } catch (_) { /* Keep the HTTP status. */ }
    throw new Error(detail);
  }
  return response.status === 204 ? null : response.json();
}

function showError(error) {
  $("#message").textContent = `操作未完成：${error.message || String(error)}`;
  $("#message").hidden = false;
}
function clearError() { $("#message").hidden = true; }
function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function validName(name) {
  return name && name !== "." && name !== ".." && !/[\/\\\x00-\x1f\x7f]/.test(name) && new TextEncoder().encode(name).length <= 180;
}
function requireToken() {
  if (token) return true;
  showError(new Error("请先点击“连接 GitHub”，输入有本仓库 Contents 读写权限的令牌。"));
  $("#auth").showModal();
  return false;
}

async function refresh() {
  const ref = await api(`/git/ref/heads/${branch}`);
  const nextHead = ref.object.sha;
  const snapshot = await api(`/git/trees/${nextHead}?recursive=1`);
  if (snapshot.truncated) throw new Error("仓库文件过多，GitHub 返回的文件列表不完整。请减少仓库文件数量。");
  tree = snapshot.tree;
  head = nextHead;
  const folderNames = new Set();
  files = [];
  for (const entry of tree) {
    if (entry.type !== "blob" || !entry.path.startsWith("media/")) continue;
    const parts = entry.path.split("/");
    if (parts.length !== 3) continue;
    folderNames.add(parts[1]);
    if (parts[2] === ".folder") continue;
    if (!/\.(gif|mp4|webm|mov|m4v|ogv)$/i.test(parts[2])) continue;
    files.push({ name: parts[2], folderId: parts[1], path: entry.path, sha: entry.sha, size: entry.size || 0, kind: /\.gif$/i.test(parts[2]) ? "gif" : "video" });
  }
  folders = [...folderNames].sort((a, b) => a.localeCompare(b, "zh-CN")).map((name) => ({ id: name, name }));
  if (selectedFolder !== null && !folderNames.has(selectedFolder)) selectedFolder = null;
  render();
}

function render() {
  const nav = $("#folders");
  nav.replaceChildren();
  for (const folder of [{ id: null, name: "全部文件" }, ...folders]) {
    const row = element("div", `folder-row${selectedFolder === folder.id ? " active" : ""}`);
    const select = element("button", "folder-select");
    select.type = "button";
    select.append(element("span", "folder-icon", folder.id === null ? "▦" : "▱"), element("span", "folder-name", folder.name));
    select.append(element("span", "folder-count", String(folder.id === null ? files.length : files.filter((file) => file.folderId === folder.id).length)));
    select.addEventListener("click", () => { selectedFolder = folder.id; $("#search").value = ""; clearError(); render(); });
    row.append(select);
    if (folder.id !== null) {
      const remove = element("button", "icon-button folder-menu", "×");
      remove.type = "button";
      remove.setAttribute("aria-label", `删除文件夹 ${folder.name}`);
      remove.addEventListener("click", () => deleteFolder(folder));
      row.append(remove);
    }
    nav.append(row);
  }
  $("#page-title").textContent = selectedFolder || "全部文件";
  $("#breadcrumb").textContent = selectedFolder || "全部文件";
  $("#page-description").textContent = selectedFolder ? "这里收集了这个文件夹中的实验记录。" : "整理每一次实验，留住每一个灵感瞬间。";
  renderFiles();
}

function renderFiles() {
  const gallery = $("#gallery");
  gallery.replaceChildren();
  const query = $("#search").value.trim().toLocaleLowerCase();
  const visible = files.filter((file) => (selectedFolder === null || file.folderId === selectedFolder) && file.name.toLocaleLowerCase().includes(query));
  $("#file-count").textContent = visible.length;
  $("#empty").hidden = visible.length > 0;
  $("#empty-title").textContent = query ? "没有找到匹配的文件" : "这里还没有文件";
  $("#empty-description").textContent = query ? "试试其他文件名称。" : folders.length ? "选择文件夹并上传仿真记录吧。" : "创建文件夹并上传你的第一个仿真记录吧。";
  $("#empty-action").hidden = Boolean(query);
  $("#empty-action").textContent = folders.length ? "＋ 上传文件" : "＋ 新建文件夹";
  for (const file of visible) {
    const card = element("article", "card");
    const button = element("button", "card-preview");
    button.type = "button";
    button.setAttribute("aria-label", `预览 ${file.name}`);
    const media = document.createElement(file.kind === "gif" ? "img" : "video");
    media.src = rawUrl(file.path);
    if (file.kind === "gif") media.alt = "";
    else { media.preload = "metadata"; media.muted = true; media.playsInline = true; }
    button.append(media, element("span", "play-badge", file.kind === "gif" ? "" : "▷"));
    button.addEventListener("click", () => openPreview(file));
    const body = element("div", "card-body");
    const title = element("div", "card-title");
    const name = element("strong", "", file.name);
    name.title = file.name;
    const remove = element("button", "card-delete", "×");
    remove.type = "button";
    remove.setAttribute("aria-label", `删除文件 ${file.name}`);
    remove.addEventListener("click", () => deleteFile(file));
    title.append(name, remove);
    const meta = element("div", "card-meta");
    meta.append(element("span", "", `${file.folderId} · ${formatSize(file.size)}`), element("span", "file-type", file.kind === "gif" ? "GIF" : "VIDEO"));
    body.append(title, meta);
    card.append(button, body);
    gallery.append(card);
  }
}

async function mutate(action) {
  if (busy || !requireToken()) return;
  busy = true;
  $("#upload-button").disabled = true;
  try { clearError(); await action(); await refresh(); }
  catch (error) {
    showError(error);
    try { await refresh(); } catch (refreshError) { showError(new Error(`${error.message}；刷新列表失败：${refreshError.message}`)); }
  } finally { busy = false; $("#upload-button").disabled = false; }
}

function putContent(path, content, message) {
  return api(`/contents/${encodedPath(path)}`, { method: "PUT", body: JSON.stringify({ message, content, branch }) });
}

async function createFolder() {
  if (busy || !requireToken()) return;
  const input = prompt("请输入文件夹名称：");
  if (input === null) return;
  const name = input.trim();
  if (!validName(name) || name.startsWith(".")) { showError(new Error("文件夹名称无效：不能以点开头，不能包含斜杠或控制字符，长度不能超过 180 字节。")); return; }
  if (folders.some((folder) => folder.name === name)) { showError(new Error("已存在同名文件夹。")); return; }
  await mutate(async () => {
    await putContent(`media/${name}/.folder`, btoa("SimArchive folder\n"), `Create folder ${name}`);
    selectedFolder = name;
    $("#search").value = "";
  });
}

async function deleteFolder(folder) {
  if (busy || !requireToken()) return;
  const entries = tree.filter((entry) => entry.type === "blob" && entry.path.startsWith(`media/${folder.id}/`));
  if (!confirm(`确定删除文件夹“${folder.name}”及其中的所有文件吗？Git 历史中仍会保留已删除的内容。`)) return;
  await mutate(async () => {
    const commit = await api(`/git/commits/${head}`);
    const nextTree = await api("/git/trees", { method: "POST", body: JSON.stringify({ base_tree: commit.tree.sha, tree: entries.map((entry) => ({ path: entry.path, mode: entry.mode, type: "blob", sha: null })) }) });
    const nextCommit = await api("/git/commits", { method: "POST", body: JSON.stringify({ message: `Delete folder ${folder.name}`, tree: nextTree.sha, parents: [head] }) });
    await api(`/git/refs/heads/${branch}`, { method: "PATCH", body: JSON.stringify({ sha: nextCommit.sha, force: false }) });
  });
}

async function deleteFile(file) {
  if (busy || !requireToken()) return;
  if (!confirm(`确定删除“${file.name}”吗？Git 历史中仍会保留已删除的内容。`)) return;
  await mutate(() => api(`/contents/${encodedPath(file.path)}`, { method: "DELETE", body: JSON.stringify({ message: `Delete ${file.name}`, sha: file.sha, branch }) }));
}

function chooseFiles() {
  if (busy || !requireToken()) return;
  if (selectedFolder === null) { showError(new Error("请先在左侧选择或创建文件夹，再上传文件。")); return; }
  clearError();
  $("#file-input").click();
}
function toBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(",")[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
async function upload(event) {
  const chosen = Array.from(event.target.files);
  event.target.value = "";
  if (!chosen.length) return;
  const folderId = selectedFolder;
  const invalid = chosen.filter((file) => !validName(file.name) || !/\.(gif|mp4|webm|mov|m4v|ogv)$/i.test(file.name) || file.size > maxFileSize || !file.size);
  if (invalid.length) { showError(new Error(`仅支持非空 GIF、MP4、WebM、MOV、M4V、OGV，单文件不超过 50 MiB：${invalid.map((file) => file.name).join("、")}`)); return; }
  if (new Set(chosen.map((file) => file.name)).size !== chosen.length || chosen.some((file) => tree.some((entry) => entry.path === `media/${folderId}/${file.name}`))) {
    showError(new Error("存在同名文件，请先重命名后再上传。")); return;
  }
  await mutate(async () => {
    let completed = 0;
    try {
      for (const file of chosen) {
        $("#upload-button").textContent = `正在上传 ${completed + 1}/${chosen.length}…`;
        await putContent(`media/${folderId}/${file.name}`, await toBase64(file), `Add ${file.name}`);
        completed++;
      }
    } catch (error) {
      throw new Error(`已上传 ${completed}/${chosen.length} 个文件。${error.message}`);
    } finally { $("#upload-button").innerHTML = "<span>＋</span> 上传文件"; }
  });
}

function openPreview(file) {
  previewFile = file;
  $("#preview-title").textContent = file.name;
  $("#preview-details").textContent = formatSize(file.size);
  const media = document.createElement(file.kind === "gif" ? "img" : "video");
  media.src = rawUrl(file.path);
  if (file.kind === "gif") media.alt = file.name;
  else { media.controls = true; media.playsInline = true; }
  $("#preview-media").replaceChildren(media);
  $("#preview").showModal();
}

$("#connect").addEventListener("click", () => {
  if (token) { token = ""; $("#connect").textContent = "连接 GitHub"; $("#connection-status").textContent = "已断开连接。浏览公开资料无需登录。"; }
  else $("#auth").showModal();
});
$("#close-auth").addEventListener("click", () => $("#auth").close());
$("#auth").addEventListener("close", () => { $("#token").value = ""; });
$("#auth-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  token = $("#token").value.trim();
  if (!token) return;
  try {
    const info = await api("");
    if (!info.permissions || !info.permissions.push) throw new Error("令牌没有此仓库的写入权限。");
    $("#auth").close();
    $("#connect").textContent = "断开 GitHub";
    $("#connection-status").textContent = "已连接。关闭或刷新页面后令牌会清除。";
    clearError();
    await refresh();
  } catch (error) { token = ""; showError(error); $("#auth").close(); }
});
$("#new-folder").addEventListener("click", createFolder);
$("#upload-button").addEventListener("click", chooseFiles);
$("#empty-action").addEventListener("click", () => folders.length ? chooseFiles() : createFolder());
$("#file-input").addEventListener("change", upload);
$("#search").addEventListener("input", renderFiles);
$("#close-preview").addEventListener("click", () => $("#preview").close());
$("#preview").addEventListener("close", () => { $("#preview-media").replaceChildren(); previewFile = null; });
$("#download").addEventListener("click", async () => {
  if (!previewFile) return;
  const file = previewFile;
  try {
    const response = await fetch(rawUrl(file.path));
    if (!response.ok) throw new Error(`下载失败（${response.status}）`);
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = file.name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (error) { $("#preview").close(); showError(error); }
});
document.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); $("#search").focus(); }
});
refresh().catch(showError);
