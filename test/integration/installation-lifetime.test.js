const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const { setImmediate: nextTurn } = require("node:timers/promises");
const { installContext } = require("../../spec/helpers/server-resolver");

describe("Go installation lifetime", () => {
  let directory;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "ide-go-lifetime-"));
    const sdk = path.join(directory, process.platform === "win32" ? "go.exe" : "go");
    fs.writeFileSync(sdk, "Go SDK fixture");
    fs.chmodSync(sdk, 0o755);
  });
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  it("keeps the build worker pending until the canceled child has closed", async (t) => {
    const server = require("../../lib/server");
    const controller = new AbortController();
    const reason = new DOMException("Installation canceled", "AbortError");
    const child = new EventEmitter();
    child.kill = mock.fn();
    let complete;
    let callbackCalled = false;
    const started = Promise.withResolvers();
    t.mock.method(childProcess, "execFile", (_command, _args, options, callback) => {
      complete = () => {
        callbackCalled = true;
        callback(reason, "", "");
      };
      options.signal?.addEventListener(
        "abort",
        () => {
          child.kill();
          complete();
        },
        { once: true },
      );
      started.resolve();
      return child;
    });
    const pending = server.installServer(
      installContext({
        storagePath: directory,
        version: "0.23.0",
        signal: controller.signal,
        api: { setServerInstallationStatus() {} },
      }),
      path.join(directory, process.platform === "win32" ? "go.exe" : "go"),
    );
    let settled = false;
    const outcome = pending.then(
      (value) => {
        settled = true;
        return value;
      },
      (error) => {
        settled = true;
        return error;
      },
    );
    await started.promise;
    controller.abort(reason);
    // Let the abort callback finish without emitting the child’s close event.
    await nextTurn();
    assert.equal(child.kill.mock.callCount(), 1);
    assert.equal(settled, false);
    if (!callbackCalled) complete();
    child.emit("close", 1, "SIGTERM");
    assert.equal(await outcome, reason);
  });

  it("never fetches or spawns after its installation signal has already expired", async (t) => {
    const server = require("../../lib/server");
    const controller = new AbortController();
    const reason = new DOMException("Installation canceled", "AbortError");
    controller.abort(reason);
    t.mock.method(globalThis, "fetch", () => {});
    t.mock.method(childProcess, "execFile", () => {});
    await assert.rejects(server.latestServerVersion({ signal: controller.signal }), (error) =>
      isDeepStrictEqual(error, reason),
    );
    await assert.rejects(
      server.installServer(
        installContext({
          storagePath: directory,
          version: "0.23.0",
          signal: controller.signal,
          api: { setServerInstallationStatus() {} },
        }),
        path.join(directory, process.platform === "win32" ? "go.exe" : "go"),
      ),
      (error) => isDeepStrictEqual(error, reason),
    );
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(childProcess.execFile.mock.callCount(), 0);
  });

  it(
    "waits for a real canceled build process to release staging",
    { timeout: 15000 },
    async (t) => {
      const server = require("../../lib/server");
      const node = await require("../../spec/helpers/server-resolver").findOnPath("node");
      assert.notEqual(node, null);
      const sdk = path.join(directory, process.platform === "win32" ? "go.exe" : "go");
      const marker = path.join(directory, "started.json");
      fs.writeFileSync(
        path.join(directory, "install"),
        "require('node:fs').writeFileSync('started.json', JSON.stringify({pid:process.pid})); setInterval(() => {}, 1000);",
      );
      // Keep Node beside its shared libraries. Renaming a copied executable to
      // go breaks dynamically linked Node builds on macOS. Only substitute the
      // executable; the install arguments, options and real child stay intact.
      const execFile = childProcess.execFile;
      const spawn = t.mock.method(childProcess, "execFile", (_command, args, options, callback) =>
        execFile(node, args, options, callback),
      );
      const controller = new AbortController();
      const reason = new DOMException("Installation canceled", "AbortError");
      const pending = server.installServer(
        installContext({
          storagePath: directory,
          version: "0.23.0",
          signal: controller.signal,
          api: { setServerInstallationStatus() {} },
        }),
        sdk,
      );
      const outcome = pending.catch((error) => error);
      try {
        await globalThis.conditionPromise(
          () => fs.existsSync(marker),
          "the build process to create its startup marker",
          10000,
          10,
        );
        const child = spawn.mock.calls.at(-1).result;
        assert.equal(spawn.mock.calls.at(-1).arguments[0], sdk);
        assert.equal(JSON.parse(fs.readFileSync(marker, "utf8")).pid, child.pid);
        assert.equal(child.exitCode, null);
        assert.equal(child.signalCode, null);
        controller.abort(reason);
        assert.equal(await outcome, reason);
        assert.equal(child.exitCode !== null || child.signalCode !== null, true);
        // Successful immediate removal also checks that Windows no longer has
        // the build's working directory open when the worker rejects.
        fs.rmSync(directory, { recursive: true, force: true });
      } finally {
        controller.abort(reason);
        const child = spawn.mock.calls.at(-1)?.result;
        if (child && child.exitCode === null && child.signalCode === null) {
          const closed = new Promise((resolve) => child.once("close", resolve));
          child.kill("SIGKILL");
          await closed;
        }
        await outcome;
      }
    },
  );
});
