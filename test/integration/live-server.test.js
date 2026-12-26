const { describe, before, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { findOnPath, installContext, serverContext } = require("../../spec/helpers/server-resolver");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { LiveLspClient } = require("../../spec/helpers/live-lsp-client");
const { createProject } = require("../../spec/helpers/project");
const { exerciseServer } = require("../../spec/helpers/exercise-server");

describe("ide-gopls real gopls protocol", () => {
  let serverPath, rootPath, client, edge;
  before(
    async () => {
      serverPath = process.env.GOPLS_PATH || (await findOnPath("gopls"));
      if (process.env.REQUIRE_GOPLS && !serverPath)
        throw new Error("CI requires a real gopls executable.");
    },
    { timeout: 120000 },
  );

  beforeEach(
    async () => {
      if (!serverPath) return;

      rootPath = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "ide-gopls-live-"));
      const main = (await lumine.packages.activatePackage("ide-gopls")).mainModule;
      lumine.config.set("ide-gopls.serverPath", serverPath);
      if (process.env.GO_PATH) lumine.config.set("ide-gopls.goPath", process.env.GO_PATH);
      edge = main.consumeIde({
        registerAdapter(adapter) {
          client = new LiveLspClient(adapter, rootPath);
          return { dispose() {} };
        },
        reportMissingServer() {},
      });
    },
    { timeout: 120000 },
  );
  afterEach(
    async () => {
      if (!serverPath) return;
      await client.stop();
      edge.dispose();
      lumine.config.unset("ide-gopls.serverPath");
      lumine.config.unset("ide-gopls.goPath");
      await lumine.packages.deactivatePackage("ide-gopls");
      fs.rmSync(rootPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
    { timeout: 120000 },
  );

  it(
    "serves real diagnostics, intelligence, edits, hints, tokens and advertised hierarchies",
    { timeout: 120000 },
    async (t) => {
      if (!serverPath) return t.skip("gopls is unavailable");
      const fixture = createProject(rootPath);
      const { capabilities, serverInfo } = await client.start();
      assert.equal(serverInfo.name, "gopls");
      if (process.env.GOPLS_VERSION)
        assert.ok(serverInfo.version.includes(process.env.GOPLS_VERSION));
      const covered = await exerciseServer(client, fixture, capabilities);
      assert.ok(covered.includes("formatting"));
      assert.ok(covered.includes("incoming calls"));
      assert.ok(covered.includes("type subtypes"));
    },
  );

  it(
    "builds and launches a managed copy with the configured Go SDK",
    {
      timeout: 120000,
      skip:
        !process.env.CI &&
        !process.env.REQUIRE_GOPLS &&
        process.env.LUMINE_TEST_MANAGED_INSTALL !== "1" &&
        "Set LUMINE_TEST_MANAGED_INSTALL=1 to download and install gopls with the Go SDK.",
    },
    async (t) => {
      if (!serverPath) return t.skip("gopls is unavailable");
      const fixture = createProject(rootPath);
      const goPath = process.env.GO_PATH || (await findOnPath("go"));
      assert.ok(goPath);
      const currentServer = require("../../lib/server");
      const storagePath = path.join(rootPath, "managed");
      const installed = await currentServer.installServer(
        installContext({
          storagePath,
          version: process.env.GOPLS_VERSION || "0.24.0",
          api: { setServerInstallationStatus() {} },
        }),
        goPath,
      );
      const launch = await currentServer.resolveServer(
        serverContext({
          managedServer: {
            binaryPath: path.join(storagePath, installed.binary),
            version: installed.version,
          },
        }),
        "",
      );
      assert.equal(launch.command, path.join(storagePath, installed.binary));
      assert.equal(installed.version, process.env.GOPLS_VERSION || "0.24.0");
      lumine.config.set("ide-gopls.serverPath", "");
      const { serverInfo } = await client.start({
        binaryPath: launch.command,
        version: installed.version,
      });
      assert.equal(serverInfo.name, "gopls");
      assert.ok(serverInfo.version.includes(installed.version));
      client.open(fixture.uri, "go", fixture.text);
      const edits = await client.request("textDocument/formatting", {
        textDocument: { uri: fixture.uri },
        options: { tabSize: 4, insertSpaces: false },
      });
      assert.ok(edits.length > 0);
    },
  );
});
