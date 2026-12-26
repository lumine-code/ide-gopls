const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const path = require("node:path");
const fs = require("node:fs");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");

describe("gopls installer status lifetime", () => {
  it("does not spawn when an installation-status listener cancels its operation", async (t) => {
    await lumine.packages.activatePackage("ide-gopls");
    const server = require("../../lib/server");
    const controller = new AbortController();
    const reason = new Error("cancelled from status listener");
    t.mock.method(fs.promises, "mkdir", async () => {});
    const spawn = t.mock.method(childProcess, "execFile", (_command, _args, _options, callback) => {
      const child = new EventEmitter();
      queueMicrotask(() => {
        callback(null, "", "");
        child.emit("close", 0);
      });
      return child;
    });
    const api = {
      signal: controller.signal,
      resolver: {
        select: async () => ({
          path: path.join(
            specDirectory,
            "controlled-sdk",
            process.platform === "win32" ? "go.exe" : "go",
          ),
        }),
      },
      setServerInstallationStatus() {
        controller.abort(reason);
      },
    };
    await assert.rejects(
      server.installServer({
        storagePath: path.join(specDirectory, "unused-stage"),
        version: "0.23.0",
        api,
      }),
      (error) => isDeepStrictEqual(error, reason),
    );
    assert.equal(spawn.mock.callCount(), 0);
    await lumine.packages.deactivatePackage("ide-gopls");
  });
});
