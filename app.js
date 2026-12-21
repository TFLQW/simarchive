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
let draggedFile = null;
const rootTreeKey = Symbol("root");
const collapsedFolders = new Set();

function encodedPath(path) { return path.split("/").map(encodeURIComponent).join("/"); }
function rawUrl(path) { return `https://raw.githubusercontent.com/${owner}/${repo}/${head}/${encodedPath(path)}`; }
function updateFolderUrl(folderId, replace = false) {
  const url = new URL(window.location.href);
  if (folderId) url.searchParams.set("folder", folderId);
  else url.searchParams.delete("folder");
  window.history[replace ? "replaceState" : "pushState"]({}, "", url);
}
function selectFolder(folderId, updateUrl = true) {
  selectedFolder = folderId;
  $("#search").value = "";
  clearError();
  if (updateUrl) updateFolderUrl(folderId);
  render();
}

async function api(path, options = {}) {
  const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (options.body) headers["Content-Type"] = "application/json";
  const response = await fetch(`${apiRoot}${path}`, { ...options, headers, cache: "no-store" });
  if (!response.ok) {
    let detail = `GitHub request failed (${response.status})`;
    try { const data = await response.json(); if (data.message) detail += `: ${data.message}`; } catch (_) { /* Keep the HTTP status. */ }
    throw new Error(detail);
  }
  return response.status === 204 ? null : response.json();
}

function showError(error) {
  $("#message").classList.remove("message-success");
  $("#message").textContent = `Operation failed: ${error.message || String(error)}`;
  $("#message").hidden = false;
}
function clearError() { $("#message").hidden = true; }
function showStatus(message) {
  $("#message").classList.add("message-success");
  $("#message").textContent = message;
  $("#message").hidden = false;
}
function isFileDrag(event) {
  return draggedFile !== null || Array.from(event.dataTransfer.types).includes("Files");
}
function clearDropHighlights() {
  document.querySelectorAll(".drop-target").forEach((node) => node.classList.remove("drop-target"));
}
function enableDropTarget(node, folderId) {
  node.addEventListener("dragover", (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = draggedFile ? "move" : "copy";
    clearDropHighlights();
    node.classList.add("drop-target");
  });
  node.addEventListener("dragleave", (event) => {
    if (!node.contains(event.relatedTarget)) node.classList.remove("drop-target");
  });
  node.addEventListener("drop", (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    clearDropHighlights();
    if (busy) { showError(new Error("Please wait for the current operation to finish.")); return; }
    if (draggedFile) {
      const file = draggedFile;
      draggedFile = null;
      moveFile(file, folderId);
      return;
    }
    const items = Array.from(event.dataTransfer.items || []);
    if (items.some((item) => item.webkitGetAsEntry && item.webkitGetAsEntry()?.isDirectory)) {
      showError(new Error("Please drop individual files, not folders."));
      return;
    }
    uploadFiles(Array.from(event.dataTransfer.files), folderId);
  });
}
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
  showError(new Error("Click Connect to GitHub and enter a token with Contents read and write access to this repository."));
  $("#auth").showModal();
  return false;
}

function editName(node, name, onSave, extension = "") {
  if (busy || !requireToken()) return;
  const input = element("input", "rename-input");
  input.type = "text";
  input.value = name;
  input.setAttribute("aria-label", `Rename ${name}`);
  node.replaceWith(input);
  let finished = false;
  const finish = (save) => {
    if (finished) return;
    finished = true;
    input.replaceWith(node);
    if (save && input.value !== name) onSave(input.value, extension);
  };
  input.addEventListener("click", (event) => event.stopPropagation());
  input.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Enter") { event.preventDefault(); finish(true); }
    if (event.key === "Escape") { event.preventDefault(); finish(false); }
  });
  input.addEventListener("blur", () => finish(true));
  input.focus();
  input.setSelectionRange(0, extension ? name.length - extension.length : name.length);
}

async function refresh() {
  const ref = await api(`/git/ref/heads/${branch}`);
  const nextHead = ref.object.sha;
  const snapshot = await api(`/git/trees/${nextHead}?recursive=1`);
  if (snapshot.truncated) throw new Error("GitHub returned an incomplete file list. Please reduce the number of files in the repository.");
  tree = snapshot.tree;
  head = nextHead;
  const folderNames = new Set();
  files = [];
  for (const entry of tree) {
    if (entry.type !== "blob" || !entry.path.startsWith("media/")) continue;
    const parts = entry.path.split("/");
    if (parts.length < 3) continue;
    const folderParts = parts.slice(1, -1);
    for (let depth = 1; depth <= folderParts.length; depth++) folderNames.add(folderParts.slice(0, depth).join("/"));
    const name = parts[parts.length - 1];
    if (name === ".folder") continue;
    if (!/\.(gif|mp4|webm|mov|m4v|ogv)$/i.test(name)) continue;
    files.push({ name, folderId: folderParts.join("/"), path: entry.path, sha: entry.sha, size: entry.size || 0, kind: /\.gif$/i.test(name) ? "gif" : "video" });
  }
  const folderById = new Map([...folderNames].map((id) => {
    const segments = id.split("/");
    return [id, { id, name: segments[segments.length - 1], parentId: segments.slice(0, -1).join("/") || null, depth: segments.length - 1 }];
  }));
  const children = new Map();
  for (const folder of folderById.values()) {
    const siblings = children.get(folder.parentId) || [];
    siblings.push(folder);
    children.set(folder.parentId, siblings);
  }
  folders = [];
  function appendChildren(parentId) {
    const siblings = children.get(parentId) || [];
    siblings.sort((a, b) => a.name.localeCompare(b.name, "en"));
    for (const folder of siblings) {
      folders.push(folder);
      appendChildren(folder.id);
    }
  }
  appendChildren(null);
  for (const folderId of collapsedFolders) {
    if (folderId !== rootTreeKey && !folderNames.has(folderId)) collapsedFolders.delete(folderId);
  }
  const sharedFolder = new URLSearchParams(window.location.search).get("folder");
  if (sharedFolder !== null) {
    if (folderNames.has(sharedFolder)) selectedFolder = sharedFolder;
    else {
      selectedFolder = null;
      updateFolderUrl(null, true);
      showError(new Error("This folder link is no longer valid because the folder does not exist."));
    }
  } else if (selectedFolder !== null && !folderNames.has(selectedFolder)) {
    selectedFolder = null;
    updateFolderUrl(null, true);
  }
  render();
}

function render() {
  const nav = $("#folders");
  nav.replaceChildren();
  const folderById = new Map(folders.map((folder) => [folder.id, folder]));
  const visibleFolders = folders.filter((folder) => {
    if (collapsedFolders.has(rootTreeKey)) return false;
    let parentId = folder.parentId;
    while (parentId) {
      if (collapsedFolders.has(parentId)) return false;
      parentId = folderById.get(parentId)?.parentId;
    }
    return true;
  });
  for (const folder of [{ id: null, name: "All files", depth: 0 }, ...visibleFolders]) {
    const row = element("div", `folder-row${selectedFolder === folder.id ? " active" : ""}`);
    const hasChildren = folder.id === null
      ? folders.some((item) => item.parentId === null)
      : folders.some((item) => item.parentId === folder.id);
    const collapseKey = folder.id === null ? rootTreeKey : folder.id;
    if (hasChildren) {
      const collapsed = collapsedFolders.has(collapseKey);
      const toggle = element("button", "folder-toggle", collapsed ? "▸" : "▾");
      toggle.type = "button";
      toggle.style.marginLeft = `${folder.depth * 14}px`;
      toggle.setAttribute("aria-expanded", String(!collapsed));
      toggle.setAttribute("aria-label", `${collapsed ? "Expand" : "Collapse"} ${folder.id ? `subfolders of ${folder.id}` : "all folders"}`);
      toggle.title = toggle.getAttribute("aria-label");
      toggle.addEventListener("click", (event) => {
        event.stopPropagation();
        if (collapsed) collapsedFolders.delete(collapseKey);
        else collapsedFolders.add(collapseKey);
        render();
      });
      row.append(toggle);
    } else {
      const spacer = element("span", "folder-toggle-spacer");
      spacer.style.marginLeft = `${folder.depth * 14}px`;
      row.append(spacer);
    }
    const select = element("button", "folder-select");
    select.type = "button";
    select.style.paddingLeft = "4px";
    const folderName = element("span", "folder-name", folder.name);
    select.append(element("span", "folder-icon", folder.id === null ? "▦" : "▱"), folderName);
    select.append(element("span", "folder-count", String(folder.id === null ? files.length : files.filter((file) => file.folderId === folder.id).length)));
    select.addEventListener("click", (event) => {
      if (folder.id !== null && folder.id === selectedFolder && event.target === folderName) {
        editName(select, folder.name, (name) => renameFolder(folder, name));
      } else {
        selectFolder(folder.id);
      }
    });
    row.append(select);
    if (folder.id !== null) {
      enableDropTarget(row, folder.id);
      const addChild = element("button", "icon-button folder-menu folder-add", "＋");
      addChild.type = "button";
      addChild.setAttribute("aria-label", `Add subfolder to ${folder.id}`);
      addChild.title = `Add subfolder to ${folder.id}`;
      addChild.addEventListener("click", () => createFolder(folder.id));
      row.append(addChild);
      const remove = element("button", "icon-button folder-menu", "×");
      remove.type = "button";
      remove.setAttribute("aria-label", `Delete folder ${folder.id}`);
      remove.addEventListener("click", () => deleteFolder(folder));
      row.append(remove);
    }
    nav.append(row);
  }
  const currentFolder = folders.find((folder) => folder.id === selectedFolder);
  $("#page-title").textContent = currentFolder ? currentFolder.name : "All files";
  $("#breadcrumb").textContent = selectedFolder || "All files";
  $("#page-description").textContent = selectedFolder ? `Files in “${selectedFolder}”.` : "Organize your experiments and capture every moment of inspiration.";
  $("#contents-description").textContent = selectedFolder ? "Files and subfolders in this folder." : "All your experiment records, in one place.";
  $("#new-folder").title = selectedFolder ? `New subfolder in ${selectedFolder}` : "New folder";
  $("#new-folder").setAttribute("aria-label", $("#new-folder").title);
  renderFiles();
}

function renderFiles() {
  const gallery = $("#gallery");
  gallery.replaceChildren();
  const query = $("#search").value.trim().toLocaleLowerCase();
  const visible = files.filter((file) => (selectedFolder === null || file.folderId === selectedFolder) && file.name.toLocaleLowerCase().includes(query));
  const childFolders = selectedFolder === null ? [] : folders.filter((folder) => folder.parentId === selectedFolder && folder.name.toLocaleLowerCase().includes(query));
  $("#file-count").textContent = visible.length + childFolders.length;
  $("#empty").hidden = query ? visible.length + childFolders.length > 0 : visible.length > 0;
  $("#empty-title").textContent = query ? "No matching files or folders" : selectedFolder ? "No files in this folder yet" : "No files yet";
  $("#empty-description").textContent = query ? "Try a different file name." : selectedFolder ? "Add a file or create a subfolder to get started." : "Create a folder and upload your first simulation.";
  $("#empty-actions").hidden = Boolean(query);
  $("#empty-new-file").hidden = !selectedFolder || Boolean(query);
  $("#empty-new-subfolder").hidden = !selectedFolder || Boolean(query);
  $("#empty-new-folder").hidden = Boolean(selectedFolder) || Boolean(query);
  for (const folder of childFolders) {
    const card = element("article", "card folder-card");
    const open = element("button", "folder-card-open");
    open.type = "button";
    open.setAttribute("aria-label", `Open folder ${folder.name}`);
    const cover = element("span", "folder-card-cover");
    cover.append(element("span", "folder-card-icon", "▱"), element("span", "folder-card-label", "FOLDER"));
    open.append(cover);
    open.addEventListener("click", () => selectFolder(folder.id));
    const body = element("div", "card-body");
    const title = element("strong", "folder-card-title", folder.name);
    title.title = "Click to rename";
    title.tabIndex = 0;
    title.setAttribute("role", "button");
    title.setAttribute("aria-label", `Rename folder ${folder.name}`);
    title.addEventListener("click", () => editName(title, folder.name, (name) => renameFolder(folder, name)));
    title.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); title.click(); }
    });
    const fileCount = files.filter((file) => file.folderId === folder.id).length;
    const subfolderCount = folders.filter((item) => item.parentId === folder.id).length;
    body.append(title, element("div", "card-meta", `${fileCount} ${fileCount === 1 ? "file" : "files"} · ${subfolderCount} ${subfolderCount === 1 ? "subfolder" : "subfolders"}`));
    card.append(open, body);
    gallery.append(card);
  }
  for (const file of visible) {
    const card = element("article", "card");
    card.draggable = true;
    card.title = "Drag this file onto a folder to move it";
    card.addEventListener("dragstart", (event) => {
      if (busy || event.target.closest(".card-delete, .rename-input")) { event.preventDefault(); return; }
      draggedFile = file;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", file.name);
      card.classList.add("dragging");
    });
    card.addEventListener("dragend", () => {
      draggedFile = null;
      card.classList.remove("dragging");
      clearDropHighlights();
    });
    const button = element("button", "card-preview");
    button.type = "button";
    button.setAttribute("aria-label", `Preview ${file.name}`);
    const media = document.createElement(file.kind === "gif" ? "img" : "video");
    media.src = rawUrl(file.path);
    media.draggable = false;
    if (file.kind === "gif") media.alt = "";
    else { media.preload = "metadata"; media.muted = true; media.playsInline = true; }
    button.append(media, element("span", "play-badge", file.kind === "gif" ? "" : "▷"));
    button.addEventListener("click", () => openPreview(file));
    const body = element("div", "card-body");
    const title = element("div", "card-title");
    const name = element("strong", "", file.name);
    name.title = "Click to rename";
    name.tabIndex = 0;
    name.setAttribute("role", "button");
    name.setAttribute("aria-label", `Rename file ${file.name}`);
    const extension = file.name.slice(file.name.lastIndexOf("."));
    name.addEventListener("click", () => editName(name, file.name, (value) => renameFile(file, value), extension));
    name.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); name.click(); }
    });
    const remove = element("button", "card-delete", "×");
    remove.type = "button";
    remove.setAttribute("aria-label", `Delete file ${file.name}`);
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
    try { await refresh(); } catch (refreshError) { showError(new Error(`${error.message}; failed to refresh the file list: ${refreshError.message}`)); }
  } finally { busy = false; $("#upload-button").disabled = false; }
}

function putContent(path, content, message) {
  return api(`/contents/${encodedPath(path)}`, { method: "PUT", body: JSON.stringify({ message, content, branch }) });
}

async function createFolder(parentId = selectedFolder) {
  if (busy || !requireToken()) return;
  const input = prompt(parentId ? `Enter a subfolder name inside “${parentId}”:` : "Enter a folder name:");
  if (input === null) return;
  const name = input.trim();
  if (!validName(name) || name.startsWith(".")) { showError(new Error("Invalid folder name: it cannot start with a dot or contain slashes or control characters, and cannot exceed 180 bytes.")); return; }
  const folderId = parentId ? `${parentId}/${name}` : name;
  if (folders.some((folder) => folder.id === folderId)) { showError(new Error("A folder with this name already exists here.")); return; }
  await mutate(async () => {
    await putContent(`media/${folderId}/.folder`, btoa("SimArchive folder\n"), `Create folder ${folderId}`);
    selectedFolder = folderId;
    updateFolderUrl(folderId);
    $("#search").value = "";
  });
}

async function deleteFolder(folder) {
  if (busy || !requireToken()) return;
  const entries = tree.filter((entry) => entry.type === "blob" && entry.path.startsWith(`media/${folder.id}/`));
  if (!confirm(`Delete "${folder.id}" and all its subfolders and files? Deleted content will remain in Git history.`)) return;
  await mutate(async () => {
    const commit = await api(`/git/commits/${head}`);
    const nextTree = await api("/git/trees", { method: "POST", body: JSON.stringify({ base_tree: commit.tree.sha, tree: entries.map((entry) => ({ path: entry.path, mode: entry.mode, type: "blob", sha: null })) }) });
    const nextCommit = await api("/git/commits", { method: "POST", body: JSON.stringify({ message: `Delete folder ${folder.name}`, tree: nextTree.sha, parents: [head] }) });
    await api(`/git/refs/heads/${branch}`, { method: "PATCH", body: JSON.stringify({ sha: nextCommit.sha, force: false }) });
  });
}

async function deleteFile(file) {
  if (busy || !requireToken()) return;
  if (!confirm(`Delete "${file.name}"? Deleted content will remain in Git history.`)) return;
  await mutate(() => api(`/contents/${encodedPath(file.path)}`, { method: "DELETE", body: JSON.stringify({ message: `Delete ${file.name}`, sha: file.sha, branch }) }));
}

async function renameFile(file, proposedName) {
  const name = proposedName.trim();
  const extension = file.name.slice(file.name.lastIndexOf("."));
  if (!validName(name) || !name.endsWith(extension) || !name.slice(0, -extension.length).trim()) {
    showError(new Error(`Enter a valid file name and keep the original ${extension} extension.`));
    return;
  }
  if (name === file.name) return;
  await mutate(async () => {
    await refresh();
    const source = tree.find((entry) => entry.path === file.path && entry.type === "blob");
    if (!source || source.sha !== file.sha) throw new Error("The original file has changed or no longer exists. Please try again.");
    const destination = `media/${file.folderId}/${name}`;
    if (tree.some((entry) => entry.path === destination || entry.path.startsWith(`${destination}/`))) throw new Error("A file or folder with that name already exists.");
    const changes = [
      { path: file.path, mode: source.mode, type: "blob", sha: null },
      { path: destination, mode: source.mode, type: "blob", sha: source.sha }
    ];
    await commitRename(changes, `Rename ${file.path} to ${destination}`);
    showStatus(`Renamed "${file.name}" to "${name}".`);
  });
}

async function renameFolder(folder, proposedName) {
  const name = proposedName.trim();
  if (!validName(name) || name.startsWith(".")) {
    showError(new Error("Enter a valid folder name that does not start with a dot or contain slashes or control characters."));
    return;
  }
  if (name === folder.name) return;
  const oldPrefix = `media/${folder.id}/`;
  const expected = tree.filter((entry) => entry.path.startsWith(oldPrefix) && entry.type !== "tree")
    .map((entry) => `${entry.path}\0${entry.sha}\0${entry.mode}`).sort();
  await mutate(async () => {
    await refresh();
    const entries = tree.filter((entry) => entry.path.startsWith(oldPrefix) && entry.type !== "tree");
    const actual = entries.map((entry) => `${entry.path}\0${entry.sha}\0${entry.mode}`).sort();
    if (!actual.length || JSON.stringify(expected) !== JSON.stringify(actual)) throw new Error("The folder has changed or no longer exists. Please try again.");
    if (entries.some((entry) => entry.type !== "blob")) throw new Error("This folder contains unsupported Git entries and cannot be renamed here.");
    const newId = folder.parentId ? `${folder.parentId}/${name}` : name;
    const newPrefix = `media/${newId}/`;
    if (tree.some((entry) => entry.path === `media/${newId}` || entry.path.startsWith(newPrefix))) throw new Error("A file or folder with that name already exists.");
    const changes = entries.flatMap((entry) => [
      { path: entry.path, mode: entry.mode, type: "blob", sha: null },
      { path: newPrefix + entry.path.slice(oldPrefix.length), mode: entry.mode, type: "blob", sha: entry.sha }
    ]);
    await commitRename(changes, `Rename folder ${folder.id} to ${newId}`);
    if (selectedFolder === folder.id || selectedFolder?.startsWith(`${folder.id}/`)) {
      selectedFolder = newId + selectedFolder.slice(folder.id.length);
      updateFolderUrl(selectedFolder, true);
    }
    for (const id of [...collapsedFolders]) {
      if (typeof id === "string" && (id === folder.id || id.startsWith(`${folder.id}/`))) {
        collapsedFolders.delete(id);
        collapsedFolders.add(newId + id.slice(folder.id.length));
      }
    }
    showStatus(`Renamed folder "${folder.name}" to "${name}". Old folder links will no longer work.`);
  });
}

async function commitRename(changes, message) {
  const commit = await api(`/git/commits/${head}`);
  const nextTree = await api("/git/trees", { method: "POST", body: JSON.stringify({ base_tree: commit.tree.sha, tree: changes }) });
  const nextCommit = await api("/git/commits", { method: "POST", body: JSON.stringify({ message, tree: nextTree.sha, parents: [head] }) });
  await api(`/git/refs/heads/${branch}`, { method: "PATCH", body: JSON.stringify({ sha: nextCommit.sha, force: false }) });
}

async function moveFile(file, folderId) {
  if (file.folderId === folderId) {
    showStatus("The file is already in this folder.");
    return;
  }
  await mutate(async () => {
    await refresh();
    const source = tree.find((entry) => entry.path === file.path && entry.type === "blob");
    if (!source || source.sha !== file.sha) throw new Error("The original file has changed or no longer exists. Please try again.");
    if (!folders.some((folder) => folder.id === folderId)) throw new Error("The destination folder no longer exists.");
    const destination = `media/${folderId}/${file.name}`;
    if (tree.some((entry) => entry.path === destination)) throw new Error("A file or folder with the same name already exists in the destination.");
    const changes = [
      { path: file.path, mode: source.mode, type: "blob", sha: null },
      { path: destination, mode: source.mode, type: "blob", sha: source.sha }
    ];
    const marker = `media/${file.folderId}/.folder`;
    if (!tree.some((entry) => entry.path === marker)) {
      changes.push({ path: marker, mode: "100644", type: "blob", content: "SimArchive folder\n" });
    }
    const commit = await api(`/git/commits/${head}`);
    const nextTree = await api("/git/trees", { method: "POST", body: JSON.stringify({ base_tree: commit.tree.sha, tree: changes }) });
    const nextCommit = await api("/git/commits", { method: "POST", body: JSON.stringify({ message: `Move ${file.name} to ${folderId}`, tree: nextTree.sha, parents: [head] }) });
    await api(`/git/refs/heads/${branch}`, { method: "PATCH", body: JSON.stringify({ sha: nextCommit.sha, force: false }) });
    showStatus(`Moved "${file.name}" to "${folderId}".`);
  });
}

function chooseFiles() {
  if (busy || !requireToken()) return;
  if (selectedFolder === null) { showError(new Error("Select or create a folder before uploading files.")); return; }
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
  await uploadFiles(chosen, selectedFolder);
}
async function uploadFiles(chosen, folderId) {
  if (!chosen.length) return;
  if (busy) { showError(new Error("Please wait for the current operation to finish.")); return; }
  if (!requireToken()) return;
  if (!folders.some((folder) => folder.id === folderId)) { showError(new Error("Select an existing folder before uploading files.")); return; }
  const invalid = chosen.filter((file) => !validName(file.name) || !/\.(gif|mp4|webm|mov|m4v|ogv)$/i.test(file.name) || file.size > maxFileSize || !file.size);
  if (invalid.length) { showError(new Error(`Only non-empty GIF, MP4, WebM, MOV, M4V and OGV files up to 50 MiB are supported: ${invalid.map((file) => file.name).join(", ")}`)); return; }
  if (new Set(chosen.map((file) => file.name)).size !== chosen.length || chosen.some((file) => tree.some((entry) => entry.path === `media/${folderId}/${file.name}`))) {
    showError(new Error("A file with the same name already exists. Rename it before uploading.")); return;
  }
  await mutate(async () => {
    let completed = 0;
    try {
      await refresh();
      if (!folders.some((folder) => folder.id === folderId)) throw new Error("The destination folder no longer exists.");
      if (chosen.some((file) => tree.some((entry) => entry.path === `media/${folderId}/${file.name}`))) {
        throw new Error("A file with the same name already exists. Rename it before uploading.");
      }
      for (const file of chosen) {
        $("#upload-button").textContent = `Uploading ${completed + 1}/${chosen.length}…`;
        await putContent(`media/${folderId}/${file.name}`, await toBase64(file), `Add ${file.name}`);
        completed++;
      }
      showStatus(`Uploaded ${completed} file${completed === 1 ? "" : "s"} to "${folderId}".`);
    } catch (error) {
      throw new Error(`Uploaded ${completed}/${chosen.length} files. ${error.message}`);
    } finally { $("#upload-button").innerHTML = "<span>＋</span> Upload files"; }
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
  if (token) { token = ""; $("#connect").textContent = "Connect to GitHub"; $("#connection-status").textContent = "Disconnected. Browse public files without signing in."; }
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
    if (!info.permissions || !info.permissions.push) throw new Error("This token does not have write access to the repository.");
    $("#auth").close();
    $("#connect").textContent = "Disconnect from GitHub";
    $("#connection-status").textContent = "Connected. The token is cleared when you close or refresh this page.";
    clearError();
    await refresh();
  } catch (error) { token = ""; showError(error); $("#auth").close(); }
});
$("#new-folder").addEventListener("click", () => createFolder(selectedFolder));
$("#upload-button").addEventListener("click", chooseFiles);
$("#empty-new-file").addEventListener("click", chooseFiles);
$("#empty-new-subfolder").addEventListener("click", () => createFolder(selectedFolder));
$("#empty-new-folder").addEventListener("click", () => createFolder(null));
$("#file-input").addEventListener("change", upload);
$("#search").addEventListener("input", renderFiles);
window.addEventListener("popstate", () => {
  const folderId = new URLSearchParams(window.location.search).get("folder");
  if (folderId && !folders.some((folder) => folder.id === folderId)) {
    selectedFolder = null;
    updateFolderUrl(null, true);
    showError(new Error("This folder link is no longer valid because the folder does not exist."));
  } else {
    selectedFolder = folderId;
    clearError();
  }
  render();
});
const contentDropTarget = $(".content");
contentDropTarget.addEventListener("dragover", (event) => {
  if (!draggedFile && Array.from(event.dataTransfer.types).includes("Files") && selectedFolder !== null) {
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "copy";
    clearDropHighlights();
    contentDropTarget.classList.add("drop-target");
  }
});
contentDropTarget.addEventListener("dragleave", (event) => {
  if (!contentDropTarget.contains(event.relatedTarget)) contentDropTarget.classList.remove("drop-target");
});
contentDropTarget.addEventListener("drop", (event) => {
  if (draggedFile || !Array.from(event.dataTransfer.types).includes("Files") || selectedFolder === null) return;
  event.preventDefault();
  event.stopPropagation();
  clearDropHighlights();
  const items = Array.from(event.dataTransfer.items || []);
  if (items.some((item) => item.webkitGetAsEntry && item.webkitGetAsEntry()?.isDirectory)) {
    showError(new Error("Please drop individual files, not folders."));
    return;
  }
  uploadFiles(Array.from(event.dataTransfer.files), selectedFolder);
});
document.addEventListener("dragover", (event) => {
  if (Array.from(event.dataTransfer.types).includes("Files")) {
    event.preventDefault();
    event.dataTransfer.dropEffect = "none";
  }
});
document.addEventListener("drop", (event) => {
  clearDropHighlights();
  if (Array.from(event.dataTransfer.types).includes("Files")) {
    event.preventDefault();
    showError(new Error("Drop files onto a folder, or select a folder and drop them in the main area."));
  }
});
$("#close-preview").addEventListener("click", () => $("#preview").close());
$("#preview").addEventListener("close", () => { $("#preview-media").replaceChildren(); previewFile = null; });
$("#download").addEventListener("click", async () => {
  if (!previewFile) return;
  const file = previewFile;
  try {
    const response = await fetch(rawUrl(file.path));
    if (!response.ok) throw new Error(`Download failed (${response.status})`);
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
