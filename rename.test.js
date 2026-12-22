"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { TextEncoder } = require("node:util");

const source = fs.readFileSync(path.join(__dirname, "../app.js"), "utf8");
const renameSource = source.slice(source.indexOf("async function renameFile("), source.indexOf("\nasync function moveFile("));
const validNameSource = source.slice(source.indexOf("function validName("), source.indexOf("\nfunction requireToken()"));

const helpers = 'const privateRoot = "@private";\n' + source.slice(source.indexOf("function isPrivateId("), source.indexOf("function updateFolderUrl("))
  + source.slice(source.indexOf("async function commitChanges("), source.indexOf("async function moveFile("));

function setup(entries, selection = null) {
  const requests = [];
  const errors = [];
  const urls = [];
  const context = vm.createContext({
    TextEncoder, tree: entries, head: "head", branch: "main", selectedFolder: selection,
    collapsedFolders: new Set(), errors, urls,
    showError: (error) => errors.push(error.message),
    showStatus: () => {},
    updateFolderUrl: (url) => urls.push(url),
    mutate: (action) => action(),
    refresh: async () => {},
    api: async (route, options = {}) => {
      requests.push({ route, body: options.body && JSON.parse(options.body) });
      if (route === "/git/commits/head") return { tree: { sha: "base" } };
      if (route === "/git/trees") return { sha: "new-tree" };
      if (route === "/git/commits") return { sha: "new-commit" };
      if (route === "/git/refs/heads/main") return {};
      throw new Error(`Unexpected API request: ${route}`);
    }
  });
  vm.runInContext(helpers + validNameSource + "\n" + renameSource, context);
  return { context, requests, errors, urls };
}

const blob = (path, sha = "blob") => ({ path, sha, mode: "100644", type: "blob" });
const file = { name: "test.gif", folderId: "A", path: "media/A/test.gif", sha: "blob" };

test("renames a file atomically without changing its blob", async () => {
  const { context, requests } = setup([blob(file.path)]);
  await context.renameFile(file, "new.gif");
  assert.deepEqual(requests.find((r) => r.route === "/git/trees").body.tree, [
    { path: file.path, mode: "100644", type: "blob", sha: null },
    { path: "media/A/new.gif", mode: "100644", type: "blob", sha: "blob" }
  ]);
  assert.equal(requests.find((r) => r.route === "/git/refs/heads/main").body.force, false);
});

test("rejects file extension changes and destination collisions", async () => {
  const { context, requests, errors } = setup([blob(file.path), blob("media/A/existing.gif")]);
  await context.renameFile(file, "new.mp4");
  assert.match(errors[0], /original .gif extension/);
  await assert.rejects(context.renameFile(file, "existing.gif"), /already exists/);
  assert.equal(requests.length, 0);
});

test("renames a nested folder and its descendants and updates the current URL", async () => {
  const entries = [blob("media/A/Old/.folder", "folder"), blob("media/A/Old/Child/file.gif", "child")];
  const { context, requests, urls } = setup(entries, "A/Old/Child");
  await context.renameFolder({ id: "A/Old", name: "Old", parentId: "A" }, "New");
  const changes = requests.find((r) => r.route === "/git/trees").body.tree;
  assert.deepEqual(changes.map((item) => [item.path, item.sha]), [
    ["media/A/Old/.folder", null], ["media/A/New/.folder", "folder"],
    ["media/A/Old/Child/file.gif", null], ["media/A/New/Child/file.gif", "child"]
  ]);
  assert.deepEqual(urls, ["A/New/Child"]);
});

test("rejects folder collisions and concurrent source changes", async () => {
  const folder = { id: "A/Old", name: "Old", parentId: "A" };
  const { context, requests } = setup([blob("media/A/Old/.folder"), blob("media/A/New/.folder")]);
  await assert.rejects(context.renameFolder(folder, "New"), /already exists/);
  context.refresh = async () => { context.tree = [blob("media/A/Old/.folder", "modified")]; };
  await assert.rejects(context.renameFolder(folder, "Other"), /changed or no longer exists/);
  assert.equal(requests.length, 0);
});
