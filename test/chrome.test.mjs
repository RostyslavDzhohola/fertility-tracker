import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { launchChrome, stopChrome } from "../scripts/og/chrome.mjs";

const WS_URL = "ws://127.0.0.1:1/devtools/browser/x";

// A fake Chrome: a shell script whose body sees $DIR (its temp dir) and $N (which launch this is, from 1).
async function fakeChrome(t, body) {
  const dir = await mkdtemp(path.join(tmpdir(), "ft-fake-chrome-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "chrome");
  await writeFile(bin, `#!/bin/sh\nDIR='${dir}'\nN=$(( $(cat "$DIR/count" 2>/dev/null || echo 0) + 1 ))\necho $N > "$DIR/count"\necho $$ >> "$DIR/pids"\n${body}\n`);
  await chmod(bin, 0o755);
  const profiles = [];
  const makeProfile = async () => {
    const p = await mkdtemp(path.join(dir, "profile-"));
    profiles.push(p);
    return p;
  };
  const pids = async () => (await readFile(path.join(dir, "pids"), "utf8")).trim().split("\n").map(Number);
  return { bin, makeProfile, profiles, pids };
}

// A killed helper takes a moment to leave the process table, so wait briefly before calling it alive.
const gone = async (pids) => {
  for (let i = 0; i < 40 && pids.some(alive); i++) await new Promise((r) => setTimeout(r, 50));
  return pids.every((pid) => !alive(pid));
};

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("launchChrome retries a Chrome that prints nothing and kills the hung one", async (t) => {
  const fake = await fakeChrome(t, `[ "$N" -ge 2 ] && echo "DevTools listening on ${WS_URL}" >&2\nexec sleep 30`);
  const { chrome, wsUrl, profile } = await launchChrome({ bin: fake.bin, timeoutMs: 2000, makeProfile: fake.makeProfile });
  t.after(() => stopChrome(chrome));
  assert.equal(wsUrl, WS_URL);
  const pids = await fake.pids();
  assert.equal(pids.length, 2);
  assert.ok(await gone([pids[0]]), "the first, silent Chrome is killed");
  assert.equal(alive(pids[1]), true);
  assert.equal(profile, fake.profiles[1]);
  assert.equal(existsSync(fake.profiles[0]), false, "the failed attempt's profile is removed");
});

test("launchChrome reports the exit code and stderr when Chrome keeps dying", async (t) => {
  const fake = await fakeChrome(t, `echo boom >&2\nexit 3`);
  await assert.rejects(launchChrome({ bin: fake.bin, timeoutMs: 10000, makeProfile: fake.makeProfile }), (err) => {
    assert.match(err.message, /after 3 attempts/);
    assert.match(err.message, /code 3/);
    assert.match(err.message, /boom/);
    return true;
  });
  assert.equal((await fake.pids()).length, 3);
  assert.ok(fake.profiles.every((p) => !existsSync(p)), "every failed profile is removed");
});

test("launchChrome gives up with a timeout when Chrome never prints the URL", async (t) => {
  const fake = await fakeChrome(t, `exec sleep 30`);
  await assert.rejects(launchChrome({ bin: fake.bin, timeoutMs: 300, makeProfile: fake.makeProfile }), /timed out after 300 ms/);
  const pids = await fake.pids();
  assert.equal(pids.length, 3);
  assert.ok(await gone(pids), "no fake Chrome is left running");
});

test("launchChrome also kills the helpers of a hung Chrome that ignores SIGTERM", async (t) => {
  const fake = await fakeChrome(t, `trap '' TERM\nsleep 30 &\necho $! >> "$DIR/helpers"\nwait`);
  await assert.rejects(launchChrome({ bin: fake.bin, timeoutMs: 300, attempts: 1, makeProfile: fake.makeProfile }), /timed out/);
  const helpers = (await readFile(path.join(path.dirname(fake.bin), "helpers"), "utf8")).trim().split("\n").map(Number);
  assert.equal(helpers.length, 1);
  assert.ok(await gone([...(await fake.pids()), ...helpers]), "Chrome and its helper are gone");
});

test("launchChrome reports an exit as an exit even when a helper holds stderr open past the timeout", async (t) => {
  const fake = await fakeChrome(t, `sleep 5 &\nsleep 0.6\nexit 3`);
  await assert.rejects(launchChrome({ bin: fake.bin, timeoutMs: 1000, attempts: 1, makeProfile: fake.makeProfile }), /exited before printing it \(code 3\)/);
});

test("launchChrome waits for the whole URL when it arrives in two pieces", async (t) => {
  const fake = await fakeChrome(t, `printf 'DevTools listening on ws://127.0.0.1:1/dev' >&2\nsleep 0.3\necho 'tools/browser/x' >&2\nexec sleep 30`);
  const { chrome, wsUrl } = await launchChrome({ bin: fake.bin, timeoutMs: 10000, makeProfile: fake.makeProfile });
  t.after(() => stopChrome(chrome));
  assert.equal(wsUrl, WS_URL);
});
