const { describe, before, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createProject, position } = require("../../spec/helpers/project");
const { findOnPath } = require("../../spec/helpers/server-resolver");

const until = async (check, label) => {
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`${label} timed out`);
};

describe("ide-gopls real editor routing", () => {
  let serverPath, rootPath, editor, previousPaths, service;
  before(
    async () => {
      serverPath = process.env.GOPLS_PATH || (await findOnPath("gopls"));
    },
    { timeout: 120000 },
  );

  beforeEach(
    async () => {
      if (!serverPath) return;

      previousPaths = lumine.project.getPaths();
      rootPath = fs.mkdtempSync(
        path.join(fs.realpathSync.native(os.tmpdir()), "ide-gopls-sessions-"),
      );
      lumine.config.set("ide-gopls.serverPath", serverPath);
      if (process.env.GO_PATH) lumine.config.set("ide-gopls.goPath", process.env.GO_PATH);
      for (const name of ["language-go", "ide", "ide-gopls"])
        await lumine.packages.activatePackage(name);
      service = lumine.packages.getActivePackage("ide").mainModule.provideIde();
    },
    { timeout: 120000 },
  );
  afterEach(
    async () => {
      if (!serverPath) return;
      editor?.destroy();
      await lumine.packages.deactivatePackage("ide-gopls");
      await lumine.packages.deactivatePackage("ide");
      await lumine.packages.deactivatePackage("language-go");
      for (const key of ["serverPath", "goPath", "features.format"])
        lumine.config.unset(`ide-gopls.${key}`);
      lumine.project.setPaths(previousPaths);
      await lumine.fileWatchClient.settlePendingTeardown();
      fs.rmSync(rootPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
    { timeout: 120000 },
  );

  it(
    "routes real completion and formatting, honours feature switches and stops on unload",
    { timeout: 120000 },
    async (t) => {
      if (!serverPath) return t.skip("gopls is unavailable");
      const fixture = createProject(rootPath);
      lumine.project.setPaths([rootPath]);
      editor = await lumine.workspace.open(fixture.filePath);
      editor.setGrammar(lumine.grammars.grammarForScopeName("source.go"));
      const session = await until(
        async () =>
          (await service.activeSessionsForEditor(editor)).find(
            ({ adapter }) => adapter.id === "ide-gopls",
          ),
        "Go session",
      );
      assert.equal(session.state, "running");
      assert.equal(session.supports("textDocument/hover", editor), true);
      const clientMain = lumine.packages.getActivePackage("ide").mainModule;
      const point = position(fixture.text, "Double(3)", 3);
      const suggestions = await clientMain.provideAutocomplete().getSuggestions({
        editor,
        bufferPosition: new (require("lumine").Point)(point.line, point.character),
        prefix: "Dou",
        activatedManually: true,
      });
      assert.equal(
        suggestions.some((item) =>
          (item.displayText || item.text || item.snippet || "").includes("Double"),
        ),
        true,
      );
      const provider = clientMain.provideCodeFormatFile();
      const edits = await provider.formatEntireFile(editor);
      assert.ok(edits.length > 0);
      assert.equal(
        edits.every((edit) => edit.oldRange && typeof edit.newText === "string"),
        true,
      );
      lumine.config.set("ide-gopls.features.format", false);
      assert.equal(await service.activeSessionForFeature(editor, "textDocument/formatting"), null);
      assert.equal(await provider.formatEntireFile(editor), null);
      lumine.config.set("ide-gopls.features.format", true);
      assert.equal(
        await service.activeSessionForFeature(editor, "textDocument/formatting"),
        session,
      );
      await lumine.packages.deactivatePackage("ide-gopls");
      await until(() => session.state === "stopped", "Go package teardown");
      assert.deepEqual(service.adaptersForEditor(editor), []);
    },
  );
});
