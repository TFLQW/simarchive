"use strict";

const $ = (selector) => document.querySelector(selector);
const owner = "TFLQW";
const repo = "simarchive";
const branch = "main";
const apiRoot = `https://api.github.com/repos/${owner}/${repo}`;
// Hidden folders live in this PRIVATE repository. GitHub itself refuses to list
// or serve them without a valid token; nothing secret is stored in this page.
const privateRepo = "sim-archive-private";
const privateApiRoot = `https://api.github.com/repos/${owner}/${privateRepo}`;
const privateRoot = "@private";
const maxFileSize = 50 * 1024 * 1024;
let token = "";
let folders = [];
let files = [];
let tree = [];
let head = "";
let privateHead = "";
let privateUnlocked = false;
let authSession = 0;
let thumbnailObserver = null;
const privateMedia = new Map();
let selectedFolder = null;
let previewFile = null;
let busy = false;
let draggedFile = null;
let draggedFolder = null;
const rootTreeKey = Symbol("root");
const collapsedFolders = new Set();

function encodedPath(path) { return path.split("/").map(encodeURIComponent).join("/"); }
function rawUrl(path) { return `https://raw.githubusercontent.com/${owner}/${repo}/${head}/${encodedPath(path)}`; }
function isPrivateId(id) { return id === privateRoot || Boolean(id?.startsWith(`${privateRoot}/`)); }
function isPrivatePath(path) { return path.startsWith(`media/${privateRoot}/`); }
// In the page private files appear below media/@private/; in their own repository they are below media/.
function repoPath(path) { return isPrivatePath(path) ? `media/${path.slice(`media/${privateRoot}/`.length)}` : path; }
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

async function api(path, options = {}, inPrivate = false, raw = false) {
  const headers = { Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (options.body) headers["Content-Type"] = "application/json";
  const response = await fetch(`${inPrivate ? privateApiRoot : apiRoot}${path}`, { ...options, headers, cache: "no-store" });
  if (!response.ok) {
    let detail = `GitHub request failed (${response.status})`;
    try { const data = await response.json(); if (data.message) detail += `: ${data.message}`; } catch (_) { /* Keep the HTTP status. */ }
    const error = new Error(detail);
    error.status = response.status;
    throw error;
  }
  if (raw) return response.blob();
  return response.status === 204 ? null : response.json();
}

const mediaTypes = { gif: "image/gif", mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", ogv: "video/ogg" };
// Private files need the Authorization header, so they are fetched and shown through an object URL.
function mediaUrl(file) {
  if (!isPrivatePath(file.path)) return Promise.resolve(rawUrl(file.path));
  if (!privateMedia.has(file.sha)) {
    const session = authSession;
    const loading = api(`/git/blobs/${file.sha}`, {}, true, true).then((blob) => {
      if (session !== authSession) throw new Error("The private library has been locked.");
      const extension = file.name.slice(file.name.lastIndexOf(".") + 1).toLowerCase();
      return URL.createObjectURL(new Blob([blob], { type: mediaTypes[extension] || "application/octet-stream" }));
    });
    privateMedia.set(file.sha, loading);
    loading.catch(() => { if (privateMedia.get(file.sha) === loading) privateMedia.delete(file.sha); });
  }
  return privateMedia.get(file.sha);
}
function lockPrivate() {
  authSession++;
  token = "";
  privateUnlocked = false;
  privateHead = "";
  for (const loading of privateMedia.values()) loading.then((url) => URL.revokeObjectURL(url), () => {});
  privateMedia.clear();
  if (previewFile && isPrivatePath(previewFile.path)) $("#preview").close();
  if (isPrivateId(selectedFolder)) { selectedFolder = null; updateFolderUrl(null, true); }
  tree = tree.filter((entry) => !isPrivatePath(entry.path));
  buildLibrary();
}
function showLockedLink() {
  showStatus("This link points to a private folder. Click Connect to GitHub and enter an access token to open it.");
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
  if (busy || !token) return;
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

async function loadTree(inPrivate) {
  let ref;
  try { ref = await api(`/git/ref/heads/${branch}`, {}, inPrivate); }
  catch (error) {
    if (inPrivate && error.status === 409) return { sha: "", entries: [] }; // Repository exists but has no commits yet.
    throw error;
  }
  const snapshot = await api(`/git/trees/${ref.object.sha}?recursive=1`, {}, inPrivate);
  if (snapshot.truncated) throw new Error("GitHub returned an incomplete file list. Please reduce the number of files in the repository.");
  return { sha: ref.object.sha, entries: snapshot.tree };
}

async function refresh() {
  const session = authSession;
  const [publicTree, privateTree] = await Promise.all([loadTree(false), privateUnlocked ? loadTree(true) : null]);
  if (session !== authSession) return; // Connected or locked while loading; ignore the stale result.
  head = publicTree.sha;
  tree = publicTree.entries.filter((entry) => !isPrivatePath(entry.path));
  if (privateTree) {
    privateHead = privateTree.sha;
    for (const entry of privateTree.entries) {
      if (entry.path.startsWith("media/")) tree.push({ ...entry, path: `media/${privateRoot}/${entry.path.slice("media/".length)}` });
    }
  }
  buildLibrary();
}

function buildLibrary() {
  const folderNames = new Set();
  if (privateUnlocked) folderNames.add(privateRoot);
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
    return [id, { id, name: id === privateRoot ? "Private" : segments[segments.length - 1], parentId: segments.slice(0, -1).join("/") || null, depth: segments.length - 1 }];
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
    siblings.sort((a, b) => (a.id === privateRoot) - (b.id === privateRoot) || a.name.localeCompare(b.name, "en"));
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
    else if (isPrivateId(sharedFolder) && !privateUnlocked) { selectedFolder = null; showLockedLink(); }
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
  document.body.classList.toggle("readonly", !token); // Visitors only get browsing controls.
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
    row.dataset.folderId = folder.id || "";
    if (token && folder.id !== null && folder.id !== privateRoot) enableFolderDrag(row, folder);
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
    select.append(element("span", "folder-icon", folder.id === null ? "▦" : folder.id === privateRoot ? "🔒" : "▱"), folderName);
    select.append(element("span", "folder-count", String(folder.id === null ? files.length : files.filter((file) => file.folderId === folder.id).length)));
    select.addEventListener("click", (event) => {
      if (folder.id !== null && folder.id !== privateRoot && folder.id === selectedFolder && event.target === folderName) {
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
      if (folder.id !== privateRoot) {
        if (privateUnlocked) row.append(visibilityButton(folder.id, () => setFolderVisibility(folder)));
        const remove = element("button", "icon-button folder-menu", "×");
        remove.type = "button";
        remove.setAttribute("aria-label", `Delete folder ${folder.id}`);
        remove.addEventListener("click", () => deleteFolder(folder));
        row.append(remove);
      }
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
  thumbnailObserver?.disconnect();
  thumbnailObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      thumbnailObserver.unobserve(entry.target);
      entry.target.loadThumbnail();
    }
  }, { rootMargin: "200px" });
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
    card.draggable = Boolean(token);
    if (token) card.title = "Drag this file onto a folder to move it";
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
    if (!isPrivatePath(file.path)) media.src = rawUrl(file.path);
    else if (file.kind === "gif" || privateMedia.has(file.sha)) {
      // Private videos are only downloaded when opened, because the whole file is needed.
      card.loadThumbnail = () => mediaUrl(file).then((url) => { media.src = url; }, () => {});
      thumbnailObserver.observe(card);
    }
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
    title.append(name);
    if (privateUnlocked) title.append(visibilityButton(file.folderId, () => setFileVisibility(file), file.name));
    title.append(remove);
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
  return api(`/contents/${encodedPath(repoPath(path))}`, { method: "PUT", body: JSON.stringify({ message, content, branch }) }, isPrivatePath(path));
}

async function createFolder(parentId = selectedFolder) {
  if (busy || !requireToken()) return;
  const input = prompt(parentId ? `Enter a subfolder name inside “${parentId}”:` : "Enter a folder name:");
  if (input === null) return;
  const name = input.trim();
  if (!validName(name) || name.startsWith(".")) { showError(new Error("Invalid folder name: it cannot start with a dot or contain slashes or control characters, and cannot exceed 180 bytes.")); return; }
  if (!parentId && name === privateRoot) { showError(new Error("This folder name is reserved.")); return; }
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
    await commitChanges(entries.map((entry) => ({ path: entry.path, mode: entry.mode, type: "blob", sha: null })), `Delete folder ${folder.name}`);
  });
}

async function deleteFile(file) {
  if (busy || !requireToken()) return;
  if (!confirm(`Delete "${file.name}"? Deleted content will remain in Git history.`)) return;
  await mutate(() => api(`/contents/${encodedPath(repoPath(file.path))}`, { method: "DELETE", body: JSON.stringify({ message: `Delete ${file.name}`, sha: file.sha, branch }) }, isPrivatePath(file.path)));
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
    await commitChanges(changes, `Rename ${file.path} to ${destination}`);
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
  if (!folder.parentId && name === privateRoot) { showError(new Error("This folder name is reserved.")); return; }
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
    await commitChanges(changes, `Rename folder ${folder.id} to ${newId}`);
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

// All paths in one commit must belong to the same repository.
async function commitChanges(changes, message) {
  const inPrivate = isPrivatePath(changes[0].path);
  if (changes.some((change) => isPrivatePath(change.path) !== inPrivate)) throw new Error("Cannot change public and private folders in one commit.");
  const parent = inPrivate ? privateHead : head;
  const commit = await api(`/git/commits/${parent}`, {}, inPrivate);
  const nextTree = await api("/git/trees", { method: "POST", body: JSON.stringify({ base_tree: commit.tree.sha, tree: changes.map((change) => ({ ...change, path: repoPath(change.path) })) }) }, inPrivate);
  const nextCommit = await api("/git/commits", { method: "POST", body: JSON.stringify({ message, tree: nextTree.sha, parents: [parent] }) }, inPrivate);
  await api(`/git/refs/heads/${branch}`, { method: "PATCH", body: JSON.stringify({ sha: nextCommit.sha, force: false }) }, inPrivate);
}

async function moveFile(file, folderId) {
  if (file.folderId === folderId) {
    showStatus("The file is already in this folder.");
    return;
  }
  const fromPrivate = isPrivateId(file.folderId);
  const crossing = fromPrivate !== isPrivateId(folderId);
  if (crossing) {
    if (!requireToken()) return;
    if (!confirm(fromPrivate
      ? `Make "${file.name}" PUBLIC? Anyone will be able to see and download it.`
      : `Move "${file.name}" to the private library? Older copies stay in the public repository's Git history until that history is rewritten.`)) return;
  }
  await mutate(async () => {
    await refresh();
    const source = tree.find((entry) => entry.path === file.path && entry.type === "blob");
    if (!source || source.sha !== file.sha) throw new Error("The original file has changed or no longer exists. Please try again.");
    if (!folders.some((folder) => folder.id === folderId)) throw new Error("The destination folder no longer exists.");
    const destination = `media/${folderId}/${file.name}`;
    if (tree.some((entry) => entry.path === destination)) throw new Error("A file or folder with the same name already exists in the destination.");
    const changes = [{ path: file.path, mode: source.mode, type: "blob", sha: null }];
    if (!crossing) changes.push({ path: destination, mode: source.mode, type: "blob", sha: source.sha });
    const marker = `media/${file.folderId}/.folder`;
    if (!tree.some((entry) => entry.path === marker)) {
      changes.push({ path: marker, mode: "100644", type: "blob", content: "SimArchive folder\n" });
    }
    if (crossing) {
      // Different repositories cannot share a commit: copy first, then remove the original.
      const blob = await api(`/git/blobs/${source.sha}`, {}, fromPrivate);
      await putContent(destination, blob.content.replace(/\s/g, ""), `Add ${file.name}`);
      try { await commitChanges(changes, `Remove ${file.name}`); }
      catch (error) { throw new Error(`The file was copied, but the original could not be removed, so both copies exist. ${error.message}`); }
    } else await commitChanges(changes, `Move ${file.name} to ${folderId}`);
    showStatus(`Moved "${file.name}" to "${folderId}".`);
  });
}

function enableFolderDrag(row, folder) {
  row.draggable = true;
  row.title = "Drag onto another folder, Private or All files to move this folder there";
  row.addEventListener("dragstart", (event) => {
    if (busy || row.querySelector(".rename-input")) { event.preventDefault(); return; }
    draggedFolder = folder;
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", folder.name);
    row.classList.add("dragging");
  });
  row.addEventListener("dragend", () => {
    draggedFolder = null;
    row.classList.remove("dragging");
    clearDropHighlights();
  });
}
function movedFolderId(folder, parentId) { return parentId ? `${parentId}/${folder.name}` : folder.name; }
// The row under the pointer is the new parent, unless that would change nothing or put a folder inside itself.
function folderDropRow(event) {
  const row = draggedFolder && event.target.closest(".folder-row");
  if (!row) return null;
  const parentId = row.dataset.folderId || null;
  if (parentId === draggedFolder.id || parentId?.startsWith(`${draggedFolder.id}/`)) return null;
  return movedFolderId(draggedFolder, parentId) === draggedFolder.id ? null : row;
}
function visibilityButton(folderId, onClick, fileName) {
  const hidden = isPrivateId(folderId);
  const button = element("button", `visibility-button ${hidden ? "is-private" : "is-public"}`, fileName ? (hidden ? "Private" : "Public") : (hidden ? "🔒" : "🌐"));
  button.type = "button";
  button.title = hidden ? "Private: only visible with a token. Click to make public (read-only for visitors)." : "Public: visitors can view it. Click to make private.";
  button.setAttribute("aria-label", `Make ${fileName || folderId} ${hidden ? "public" : "private"}`);
  button.addEventListener("click", onClick);
  return button;
}
// A private folder "@private/A/B" and the public folder "A/B" are counterparts.
function counterpartId(folderId) { return isPrivateId(folderId) ? folderId.slice(privateRoot.length + 1) : `${privateRoot}/${folderId}`; }
function confirmVisibility(label, toPublic) {
  return confirm(toPublic
    ? `Make ${label} PUBLIC? Anyone will be able to view and download it. Making it private again later will not remove it from the public Git history.`
    : `Make ${label} private? Visitors will no longer see it here, but older copies stay in the public repository's Git history until that history is rewritten.`);
}
function setFileVisibility(file) {
  const toPublic = isPrivateId(file.folderId);
  if (toPublic && file.folderId === privateRoot) { showError(new Error("Move this file into a folder inside Private before making it public.")); return; }
  if (busy || !requireToken() || !confirmVisibility(`"${file.name}"`, toPublic)) return;
  const destination = `media/${counterpartId(file.folderId)}/${file.name}`;
  return transfer((entry) => entry.path === file.path, [file], toPublic, file.name, () => destination, `media/${file.folderId}/.folder`);
}
// Only the chosen folder moves; its parent folders are not recreated on the other side.
function setFolderVisibility(folder) { return moveFolder(folder, isPrivateId(folder.id) ? null : privateRoot); }
async function moveFolder(folder, parentId) {
  if (busy) { showError(new Error("Please wait for the current operation to finish.")); return; }
  if (!requireToken()) return;
  const newId = movedFolderId(folder, parentId);
  const oldPrefix = `media/${folder.id}/`;
  const newPrefix = `media/${newId}/`;
  const toPublic = isPrivateId(folder.id);
  const crossing = toPublic !== isPrivateId(newId);
  const inside = files.filter((file) => file.path.startsWith(oldPrefix));
  const label = `folder "${folder.name}" with its subfolders and ${inside.length} file(s)`;
  if (crossing ? !confirmVisibility(label, toPublic) : !confirm(`Move ${label} to "${newId}"?`)) return;
  const matches = (entry) => entry.path.startsWith(oldPrefix);
  const target = (path) => newPrefix + path.slice(oldPrefix.length);
  const checkDestination = () => {
    if (tree.some((entry) => entry.type === "blob" && entry.path.startsWith(newPrefix) && entry.path !== `${newPrefix}.folder`)) throw new Error(`A folder "${newId}" already exists. Rename one of them first.`);
  };
  const followFolder = () => {
    if (selectedFolder === folder.id || selectedFolder?.startsWith(`${folder.id}/`)) {
      selectedFolder = newId + selectedFolder.slice(folder.id.length);
      updateFolderUrl(selectedFolder, true);
    }
  };
  if (crossing) return transfer(matches, inside, toPublic, folder.name, target, null, checkDestination, followFolder);
  await mutate(async () => {
    await refresh();
    checkDestination();
    const entries = tree.filter((entry) => entry.type === "blob" && matches(entry));
    if (!entries.length) throw new Error("The folder no longer exists. Please try again.");
    await commitChanges(entries.flatMap((entry) => [
      { path: entry.path, mode: entry.mode, type: "blob", sha: null },
      { path: target(entry.path), mode: entry.mode, type: "blob", sha: entry.sha }
    ]), `Move folder ${folder.name}`);
    followFolder();
    showStatus(`Moved folder "${folder.name}" to "${newId}".`);
  });
}
// Copies everything into the other repository in one commit, then removes the originals in one commit.
function transfer(matches, expected, toPublic, label, target, keepMarker, checkDestination, onMoved) {
  return mutate(async () => {
    await refresh();
    if (!toPublic && !privateHead) {
      await putContent(`media/${privateRoot}/.folder`, btoa("SimArchive folder\n"), "Create private library");
      await refresh();
    }
    const entries = tree.filter((entry) => entry.type === "blob" && matches(entry));
    const shown = entries.filter((entry) => files.some((file) => file.path === entry.path));
    if (!entries.length || shown.length !== expected.length || expected.some((file) => !entries.some((entry) => entry.path === file.path && entry.sha === file.sha))) {
      throw new Error("The content has changed or no longer exists. Please try again.");
    }
    checkDestination?.();
    const existing = new Set(tree.map((entry) => entry.path));
    const copies = entries.filter((entry) => !(entry.path.endsWith("/.folder") && existing.has(target(entry.path))));
    const conflict = copies.find((entry) => existing.has(target(entry.path)));
    if (conflict) throw new Error(`"${target(conflict.path).slice("media/".length)}" already exists. Rename one of them first.`);
    const additions = [];
    for (const [index, entry] of copies.entries()) {
      showStatus(`Copying ${index + 1}/${copies.length}…`);
      const blob = await api(`/git/blobs/${entry.sha}`, {}, toPublic);
      const created = await api("/git/blobs", { method: "POST", body: JSON.stringify({ content: blob.content.replace(/\s/g, ""), encoding: "base64" }) }, !toPublic);
      additions.push({ path: target(entry.path), mode: entry.mode, type: "blob", sha: created.sha });
    }
    if (additions.length) await commitChanges(additions, `Add ${label}`);
    const removals = entries.map((entry) => ({ path: entry.path, mode: entry.mode, type: "blob", sha: null }));
    if (keepMarker && !existing.has(keepMarker)) removals.push({ path: keepMarker, mode: "100644", type: "blob", content: "SimArchive folder\n" });
    try { await commitChanges(removals, `Remove ${label}`); }
    catch (error) { throw new Error(`The content was copied, but the original could not be removed, so both copies exist. ${error.message}`); }
    onMoved?.();
    showStatus(`"${label}" is now ${toPublic ? "public (read-only for visitors)" : "private"}.`);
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

async function openPreview(file) {
  previewFile = file;
  $("#preview-title").textContent = file.name;
  $("#preview-details").textContent = formatSize(file.size);
  const media = document.createElement(file.kind === "gif" ? "img" : "video");
  if (file.kind === "gif") media.alt = file.name;
  else { media.controls = true; media.playsInline = true; }
  $("#preview-media").replaceChildren(isPrivatePath(file.path) ? element("span", "preview-loading", "Loading private file…") : media);
  $("#preview").showModal();
  try {
    const url = await mediaUrl(file);
    if (previewFile !== file) return;
    media.src = url;
    $("#preview-media").replaceChildren(media);
  } catch (error) {
    if (previewFile === file) { $("#preview").close(); showError(error); }
  }
}

$("#connect").addEventListener("click", () => {
  if (token) { lockPrivate(); clearError(); $("#connect").textContent = "Connect to GitHub"; $("#connection-status").textContent = "Disconnected. Browse public files without signing in."; refresh().catch(showError); }
  else $("#auth").showModal();
});
$("#close-auth").addEventListener("click", () => $("#auth").close());
$("#auth").addEventListener("close", () => { $("#token").value = ""; });
$("#auth-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const entered = $("#token").value.trim();
  if (!entered) return;
  const session = ++authSession;
  token = entered;
  try {
    const [info, privateInfo] = await Promise.all([
      api(""),
      // GitHub answers 403/404 when the token cannot see the private repository.
      api("", {}, true).catch((error) => { if (error.status === 403 || error.status === 404) return null; throw error; })
    ]);
    if (session !== authSession) return;
    const canWrite = Boolean(info.permissions?.push);
    if (!privateInfo && !canWrite) throw new Error("This token cannot open the private folders or write to the repository.");
    if (privateInfo && !privateInfo.private) throw new Error(`${owner}/${privateRepo} is a public repository. Make it private before using it for hidden folders.`);
    privateUnlocked = Boolean(privateInfo);
    $("#auth").close();
    $("#connect").textContent = "Disconnect from GitHub";
    $("#connection-status").textContent = `${privateUnlocked ? "Connected. Private folders are unlocked." : "Connected. This token has no access to private folders."} The token is cleared when you close or refresh this page.`;
    clearError();
    await refresh();
  } catch (error) {
    if (session !== authSession) return;
    lockPrivate();
    $("#connect").textContent = "Connect to GitHub";
    $("#connection-status").textContent = "Browse public files without signing in.";
    $("#auth").close();
    showError(error);
  }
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
    if (isPrivateId(folderId) && !privateUnlocked) showLockedLink();
    else {
      updateFolderUrl(null, true);
      showError(new Error("This folder link is no longer valid because the folder does not exist."));
    }
  } else {
    selectedFolder = folderId;
    clearError();
  }
  render();
});
$("#folders").addEventListener("dragover", (event) => {
  if (!draggedFolder) return;
  clearDropHighlights();
  const zone = folderDropRow(event);
  if (!zone) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "move";
  zone.classList.add("drop-target");
});
$("#folders").addEventListener("dragleave", (event) => {
  if (draggedFolder && !$("#folders").contains(event.relatedTarget)) clearDropHighlights();
});
$("#folders").addEventListener("drop", (event) => {
  const row = folderDropRow(event);
  if (!row) return;
  event.preventDefault();
  const parentId = row.dataset.folderId || null;
  const folder = draggedFolder;
  draggedFolder = null;
  clearDropHighlights();
  setTimeout(() => moveFolder(folder, parentId), 0); // Let the drag finish before the confirmation opens.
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
    const response = await fetch(await mediaUrl(file));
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
