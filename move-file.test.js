"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../app.js"), "utf8");
const moveSource = source.slice(source.indexOf("async function moveFile("), source.indexOf("\nfunction chooseFiles()"));

const helpers = 'const privateRoot = "@private";\n' + source.slice(source.indexOf("function isPrivateId("), source.indexOf("function updateFolderUrl("))
  + source.slice(source.indexOf("async function commitChanges("), source.indexOf("async function moveFile("));

function setup(entries) {
  const requests = [];
  const statuses = [];
  const context = vm.createContext({
    tree: entries,
    folders: [{ id: "A" }, { id: "B" }],
    head: "current",
    branch: "main",
    mutate: (action) => action(),
    refresh: async () => {},
    showStatus: (message) => statuses.push(message),
    api: async (route, options = {}) => {
      requests.push({ route, method: options.method, body: options.body && JSON.parse(options.body) });
      if (route === "/git/commits/current") return { tree: { sha: "base" } };
      if (route === "/git/trees") return { sha: "new-tree" };
      if (route === "/git/commits") return { sha: "new-commit" };
      if (route === "/git/refs/heads/main") return {};
      throw new Error(`Unexpected API request: ${route}`);
    }
  });
  vm.runInContext(helpers + moveSource, context);
  return { moveFile: context.moveFile, requests, statuses };
}

const file = { name: "test.gif", folderId: "A", path: "media/A/test.gif", sha: "source-blob" };
const sourceEntry = { path: file.path, type: "blob", mode: "100644", sha: file.sha };

test("moves a blob atomically and preserves an otherwise empty source folder", async () => {
  const { moveFile, requests, statuses } = setup([sourceEntry]);
  await moveFile(file, "B");
  const tree = requests.find((request) => request.route === "/git/trees").body;
  assert.equal(tree.base_tree, "base");
  assert.deepEqual(tree.tree, [
    { path: "media/A/test.gif", mode: "100644", type: "blob", sha: null },
    { path: "media/B/test.gif", mode: "100644", type: "blob", sha: "source-blob" },
    { path: "media/A/.folder", mode: "100644", type: "blob", content: "SimArchive folder\n" }
  ]);
  const commit = requests.find((request) => request.route === "/git/commits").body;
  assert.deepEqual(commit.parents, ["current"]);
  const update = requests.find((request) => request.route === "/git/refs/heads/main").body;
  assert.equal(update.force, false);
  assert.match(statuses[0], /Moved/);
});

test("rejects a conflicting destination without writing", async () => {
  const { moveFile, requests } = setup([sourceEntry, { ...sourceEntry, path: "media/B/test.gif" }]);
  await assert.rejects(moveFile(file, "B"), /same name/);
  assert.equal(requests.length, 0);
});

test("rejects a changed source without writing", async () => {
  const { moveFile, requests } = setup([{ ...sourceEntry, sha: "changed" }]);
  await assert.rejects(moveFile(file, "B"), /changed or no longer exists/);
  assert.equal(requests.length, 0);
});
