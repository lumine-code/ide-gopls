const { test } = require("node:test");
const assert = require("node:assert/strict");
const { latestServerVersion } = require("../../lib/server");

test("cancels a module-proxy request rather than leaving its fetch active", async (t) => {
  const controller = new AbortController();
  const reason = new DOMException("Installation canceled", "AbortError");
  let finish;
  t.mock.method(
    globalThis,
    "fetch",
    (_url, options = {}) =>
      new Promise((resolve, reject) => {
        finish = () => resolve({ ok: true, json: async () => ({ Version: "v0.23.0" }) });
        options.signal?.addEventListener("abort", () => reject(options.signal.reason), {
          once: true,
        });
      }),
  );
  const pending = latestServerVersion({ signal: controller.signal });
  const outcome = pending.catch((error) => error);
  controller.abort(reason);
  finish();
  assert.equal(await outcome, reason);
});

test("rejects expiry while reading the proxy response body", async (t) => {
  const controller = new AbortController();
  const reason = new DOMException("Installation canceled", "AbortError");
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  const fetchResult = {
    ok: true,
    json: () => {
      started.resolve();
      return response.promise;
    },
  };
  t.mock.method(globalThis, "fetch", async () => fetchResult);
  const pending = latestServerVersion({ signal: controller.signal });
  const outcome = pending.catch((error) => error);
  await started.promise;
  controller.abort(reason);
  response.resolve({ Version: "v0.23.0" });
  assert.equal(await outcome, reason);
});
