// Start headless Chrome and wait for its DevTools URL, retrying a slow or hung start with a fresh profile.
// A start that neither prints `DevTools listening on ws://…` within timeoutMs nor exits is killed and retried;
// after the last attempt the error carries the tail of that Chrome's stderr.

import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const STDERR_TAIL = 2000;

// args: Chrome flags; launchChrome appends `--user-data-dir=<profile>` and `about:blank`.
// Returns { chrome, wsUrl, profile }; the caller ends it with stopChrome(chrome) and removes profile. Failed attempts clean up after themselves.
export async function launchChrome({ bin, args = [], timeoutMs = 20000, attempts = 3, makeProfile = () => mkdtemp(path.join(tmpdir(), "ft-chrome-")), onRetry = () => {} }) {
  let failure;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const profile = await makeProfile();
    const chrome = spawn(bin, [...args, `--user-data-dir=${profile}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"], detached: true });
    const outcome = await waitForUrl(chrome, timeoutMs);
    if (outcome.wsUrl) return { chrome, wsUrl: outcome.wsUrl, profile };
    failure = outcome;
    await stopChrome(chrome);
    await rm(profile, { recursive: true, force: true }).catch(() => {});
    if (attempt < attempts) onRetry(attempt, outcome.reason);
  }
  const tail = failure.stderr.slice(-STDERR_TAIL).trim();
  throw new Error(`Chrome did not print a DevTools URL after ${attempts} attempt${attempts === 1 ? "" : "s"}; the last ${failure.reason}\n--- Chrome stderr (last ${STDERR_TAIL} chars) ---\n${tail || "(empty)"}`);
}

function waitForUrl(chrome, timeoutMs) {
  return new Promise((resolve) => {
    let stderr = "";
    let settled = false;
    let drain;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drain);
      chrome.off("error", onError);
      chrome.off("exit", onExit);
      resolve({ stderr, ...result });
    };
    const timer = setTimeout(() => done({ reason: `timed out after ${timeoutMs} ms` }), timeoutMs);
    const onError = (err) => done({ reason: `could not be started (${err.message})` });
    const onExit = (code, signal) => {
      const result = { reason: `exited before printing it (${signal ? `signal ${signal}` : `code ${code}`})` };
      // The exit is the answer now: the start timer must not overwrite it while the last of stderr arrives.
      clearTimeout(timer);
      if (chrome.stderr.readableEnded) return done(result);
      drain = setTimeout(() => done(result), 500);
      chrome.stderr.once("end", () => done(result));
    };
    chrome.once("error", onError);
    chrome.once("exit", onExit);
    // Keeps draining stderr after the URL is found, so Chrome never blocks on a full pipe.
    chrome.stderr.on("data", (d) => {
      if (settled) return;
      stderr += d;
      // The URL counts only once its line is complete and while Chrome is still running.
      const m = /DevTools listening on (ws:\/\/\S+)\s/.exec(stderr);
      if (m && chrome.exitCode === null && chrome.signalCode === null) done({ wsUrl: m[1] });
    });
  });
}

// Chrome runs in its own process group (detached), so its helper processes are signalled with it.
function signalGroup(chrome, signal) {
  try {
    process.kill(-chrome.pid, signal);
  } catch {
    chrome.kill(signal);
  }
}

// SIGTERM to Chrome and its helpers, then SIGKILL for whatever is left once Chrome exits or a second passes.
// Resolves when Chrome itself is gone. A Chrome that has already exited only has helpers left, killed at once.
export function stopChrome(chrome) {
  if (!chrome?.pid) return Promise.resolve();
  if (chrome.exitCode !== null || chrome.signalCode !== null) {
    signalGroup(chrome, "SIGKILL");
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const force = setTimeout(() => signalGroup(chrome, "SIGKILL"), 1000);
    chrome.once("exit", () => {
      clearTimeout(force);
      signalGroup(chrome, "SIGKILL");
      resolve();
    });
    signalGroup(chrome, "SIGTERM");
  });
}
