const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { serverContext, installContext } = require("../../spec/helpers/server-resolver");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const server = require("../../lib/server");

describe("ide-gopls server discovery and installation", () => {
  let directory;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "ide-gopls-resolution-"));
    const sdk = path.join(directory, process.platform === "win32" ? "go.exe" : "go");
    fs.writeFileSync(sdk, "Go SDK fixture");
    fs.chmodSync(sdk, 0o755);
  });
  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("prefers an explicit path over managed and PATH copies", async () => {
    const managed = { binaryPath: process.execPath, version: "0.23.0" };
    assert.equal(
      (await server.resolveServer(serverContext({ managedServer: managed }), process.execPath))
        .command,
      process.execPath,
    );
    assert.deepEqual(
      await server.resolveServer(serverContext({ managedServer: managed, env: { PATH: "" } }), ""),
      {
        command: process.execPath,
        args: [],
        version: "0.23.0",
      },
    );
  });

  it("rejects an invalid explicit path instead of silently changing servers", async () => {
    await assert.rejects(
      server.resolveServer(
        serverContext({ managedServer: { binaryPath: process.execPath } }),
        path.join(directory, "missing"),
      ),
    );
    await assert.rejects(server.resolveServer(serverContext(), directory), {
      message: /must name a file/,
    });
  });

  it("resolves PATH executables and returns null when none is installed", async () => {
    const name = process.platform === "win32" ? "gopls.exe" : "gopls";
    const executable = path.join(directory, name);
    fs.copyFileSync(process.execPath, executable);
    fs.chmodSync(executable, 0o755);
    const launch = await server.resolveServer(
      serverContext({ managedServer: null, env: { PATH: directory, PATHEXT: ".EXE" } }),
      "",
    );
    assert.equal(launch.command.toLowerCase(), executable.toLowerCase());
    assert.equal(
      await server.resolveServer(serverContext({ managedServer: null, env: { PATH: "" } }), ""),
      null,
    );
  });

  it("selects the Go SDK for child commands without changing the process environment", () => {
    const before = process.env.PATH;
    assert.deepEqual(server.goEnvironment(path.join(directory, "go"), { PATH: "previous" }), {
      PATH: `${directory}${path.delimiter}previous`,
    });
    assert.deepEqual(server.goEnvironment(""), {});
    assert.equal(process.env.PATH, before);
  });

  it("rejects a renamed SDK command that gopls could not select through PATH", () => {
    assert.throws(() => server.goEnvironment(path.join(directory, "go1.27.1")), {
      message: /same SDK/,
    });
    assert.doesNotThrow(() => server.goEnvironment(path.join(directory, "go.exe")));
  });

  it("resolves stable tagged versions and rejects prereleases and executable text", () => {
    assert.equal(server.versionTag("v0.23.0"), "v0.23.0");
    assert.equal(server.versionTag("0.23.0"), "v0.23.0");
    for (const value of ["latest", "v0.24.0-pre.1", "0.23.0 && whoami", "../tools"])
      assert.throws(() => server.versionTag(value), { message: /stable version/ });
  });

  it("reads the newest stable tag from the canonical Go module proxy", async (t) => {
    const fetchResult = {
      ok: true,
      json: async () => ({ Version: "v0.23.0" }),
    };
    t.mock.method(globalThis, "fetch", async () => fetchResult);
    assert.equal(await server.latestServerVersion(), "0.23.0");
    assert.equal(
      fetch.mock.calls.at(-1).arguments[0],
      "https://proxy.golang.org/golang.org/x/tools/gopls/@latest",
    );
  });

  it("reports proxy failures and rejects malformed release records", async (t) => {
    const fetchResult = { ok: false, status: 503 };
    t.mock.method(globalThis, "fetch", async () => fetchResult);
    await assert.rejects(server.latestServerVersion(), { message: /503/ });
    const result = { ok: true, json: async () => ({ Version: "master" }) };
    fetch.mock.mockImplementation(async () => result);
    await assert.rejects(server.latestServerVersion(), { message: /stable version/ });
  });

  it("builds the selected tag inside hub staging and authenticates Go modules", async (t) => {
    let invocation;
    t.mock.method(childProcess, "execFile", (command, args, options, callback) => {
      invocation = { command, args, options };
      const binary = path.join(directory, process.platform === "win32" ? "gopls.exe" : "gopls");
      fs.copyFileSync(process.execPath, binary);
      fs.chmodSync(binary, 0o755);
      const child = new EventEmitter();
      queueMicrotask(() => {
        callback(null, "", "");
        child.emit("close", 0);
      });
      return child;
    });
    const api = { setServerInstallationStatus: mock.fn() };
    const result = await server.installServer(
      installContext({ storagePath: directory, version: "0.23.0", api }),
      path.join(directory, process.platform === "win32" ? "go.exe" : "go"),
    );
    assert.equal(result.version, "0.23.0");
    assert.equal(
      invocation.command,
      path.join(directory, process.platform === "win32" ? "go.exe" : "go"),
    );
    assert.deepEqual(invocation.args, ["install", "golang.org/x/tools/gopls@v0.23.0"]);
    assert.equal(invocation.options.cwd, directory);
    assert.equal(invocation.options.env.GOBIN, directory);
    assert.equal(invocation.options.env.GOSUMDB, "sum.golang.org");
    assert.equal(invocation.options.env.GONOSUMDB, "");
    assert.equal(invocation.options.shell, undefined);
    assert.ok(
      api.setServerInstallationStatus.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["installing"]),
      ),
    );
  });

  it("preserves Go build failure details for the hub's install notification", async (t) => {
    t.mock.method(childProcess, "execFile", (_command, _args, _options, callback) => {
      const child = new EventEmitter();
      queueMicrotask(() => {
        callback(new Error("failed"), "", "Go SDK too old");
        child.emit("close", 1);
      });
      return child;
    });
    await assert.rejects(
      server.installServer(
        installContext({
          storagePath: directory,
          version: "0.23.0",
          api: { setServerInstallationStatus() {} },
        }),
        path.join(directory, process.platform === "win32" ? "go.exe" : "go"),
      ),
      { message: /Go SDK too old/ },
    );
  });
});

describe("ide-gopls adapter lifecycle and settings", () => {
  let main, adapter, registration, disposed;
  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("ide-gopls")).mainModule;
    disposed = mock.fn();
    registration = main.consumeIde({
      registerAdapter(value) {
        adapter = value;
        return { dispose: disposed };
      },
      reportMissingServer() {},
    });
  });
  afterEach(async () => {
    registration.dispose();
    for (const key of [
      "serverPath",
      "goPath",
      "staticcheck",
      "buildFlags",
      "env",
      "local",
      "gofumpt",
      "features.semanticTokens",
    ])
      lumine.config.unset(`ide-gopls.${key}`);
    await lumine.packages.deactivatePackage("ide-gopls");
  });

  it("registers only Go with the hub and returns its exact edge disposable", () => {
    assert.equal(adapter.id, "ide-gopls");
    assert.deepEqual(adapter.grammarScopes, ["source.go"]);
    assert.deepEqual(adapter.restartKeyPaths, ["ide-gopls.serverPath", "ide-gopls.goPath"]);
    registration.dispose();
    assert.notEqual(disposed.mock.callCount(), 0);
  });

  it("keeps independent service edges and reacquires the current package generation", async () => {
    const another = mock.fn();
    const edge = main.consumeIde({
      registerAdapter() {
        return { dispose: another };
      },
    });
    registration.dispose();
    assert.equal(another.mock.callCount(), 0);
    edge.dispose();
    assert.notEqual(another.mock.callCount(), 0);
    await lumine.packages.deactivatePackage("ide-gopls");
    const current = (await lumine.packages.activatePackage("ide-gopls")).mainModule;
    assert.equal(current.provideBackgroundTips().packageName, "ide-gopls");
    main = current;
  });

  it("answers gopls configuration unwrapped and uses the same initialization snapshot", () => {
    lumine.config.set("ide-gopls.buildFlags", ["-tags=integration"]);
    lumine.config.set("ide-gopls.env", { GOOS: "linux", CGO_ENABLED: "0" });
    lumine.config.set("ide-gopls.local", "example.org/project");
    lumine.config.set("ide-gopls.gofumpt", true);
    const settings = adapter.getSettings().gopls;
    assert.deepEqual(settings.buildFlags, ["-tags=integration"]);
    assert.deepEqual(settings.env, { GOOS: "linux", CGO_ENABLED: "0" });
    assert.equal(settings.local, "example.org/project");
    assert.equal(settings.gofumpt, true);
    assert.equal(settings.gopls, undefined);
    assert.deepEqual(adapter.getSettings(), { gopls: settings });
    assert.deepEqual(adapter.getInitializationOptions(), settings);
    assert.equal(adapter.getWorkspaceConfiguration, undefined);
  });

  it("preserves upstream analyzer defaults and explicitly enables or disables Staticcheck", () => {
    assert.equal(adapter.getSettings().gopls.staticcheck, undefined);
    assert.equal(adapter.getSettings().gopls.local, undefined);
    lumine.config.set("ide-gopls.staticcheck", "all");
    assert.equal(adapter.getSettings().gopls.staticcheck, true);
    lumine.config.set("ide-gopls.staticcheck", "off");
    assert.equal(adapter.getSettings().gopls.staticcheck, false);
  });

  it("keeps server semantic tokens available for scoped overrides", () => {
    lumine.config.set("ide-gopls.features.semanticTokens", false);
    assert.equal(adapter.getInitializationOptions().semanticTokens, true);
  });

  it("validates the selected SDK before starting gopls", async (t) => {
    const currentServer = require("../../lib/server");
    const resolveServerResult = { command: process.execPath, args: [] };
    t.mock.method(currentServer, "resolveServer", async () => resolveServerResult);
    lumine.config.set("ide-gopls.goPath", path.join(os.tmpdir(), "absent-sdk", "go"));
    await assert.rejects(adapter.resolveServer(serverContext({ rootPath: os.tmpdir() })));
  });

  it("reports an unavailable server through the hub and returns null", async (t) => {
    const currentServer = require("../../lib/server");
    t.mock.method(currentServer, "resolveServer", async () => null);
    const missing = mock.fn();
    let registered;
    const edge = main.consumeIde({
      registerAdapter(value) {
        registered = value;
        return { dispose() {} };
      },
      reportMissingServer: missing,
    });
    try {
      assert.equal(await registered.resolveServer(serverContext({ rootPath: os.tmpdir() })), null);
      const args = missing.mock.calls.at(-1).arguments;
      assert.equal(args[0], "ide-gopls");
      assert.equal(typeof args[1].description, "string");
    } finally {
      edge.dispose();
    }
  });
});
