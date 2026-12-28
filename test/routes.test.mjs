// Route-level self-test for the dsh-backup-plugin v0.3 host entry, without a GUI.
// Drives apply() with a stubbed cordis ctx / webServer and real HTTP-like
// req/res objects, against a TEMPORARY USERPROFILE so ~/.dsh-backup.json
// never touches the real user home.
// Run: node test/routes.test.mjs
import os from "node:os";
import path from "node:path";
import { promises as fsp } from "node:fs";
import { EventEmitter } from "node:events";

const sandbox = path.join(os.tmpdir(), `dbk-routes-test-${process.pid}`);
const fakeUserProfile = path.join(sandbox, "home");
const fakeSource = path.join(sandbox, "fake-dsh-home");
process.env.USERPROFILE = fakeUserProfile;
await fsp.mkdir(fakeUserProfile, { recursive: true });
await fsp.mkdir(path.join(fakeSource, "sessions", "w1", "s1"), { recursive: true });
await fsp.writeFile(path.join(fakeSource, "sessions", "w1", "s1", "session.v4.jsonl"), '{"type":"user/message"}\n');

const mod = await import("../lib/index.mjs");

let failures = 0;
function check(name, cond, extra) {
  const ok = Boolean(cond);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && extra !== undefined ? "  -> " + extra : ""}`);
  if (!ok) failures += 1;
}

function makeRes() {
  let resolveFn;
  const settled = new Promise((resolve) => {
    resolveFn = resolve;
  });
  const res = {
    status: 200,
    body: "",
    writeHead(s) {
      this.status = s;
    },
    end(b) {
      this.body = String(b);
      resolveFn(this);
    },
  };
  res.settled = settled;
  return res;
}

function jsonReq({ method = "GET", body } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = {
    host: "127.0.0.1:3080",
    origin: "http://127.0.0.1:3080",
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
  };
  setImmediate(() => {
    if (body !== undefined) req.emit("data", Buffer.from(JSON.stringify(body)));
    req.emit("end");
  });
  return req;
}

const routes = new Map();
const ws = {
  register(spec) {
    routes.set(spec.path, spec.handler);
    return () => routes.delete(spec.path);
  },
};
const ctx = {
  get(svc) {
    return svc === "webServer" ? ws : undefined;
  },
  inject(svcs, fn) {
    return fn({ webServer: ws });
  },
  effect() {},
};

mod.apply(ctx, { sourceDir: fakeSource });

async function call(method, p, body) {
  const handler = routes.get(p);
  check(`route registered ${method} ${p}`, typeof handler === "function");
  const res = makeRes();
  await handler(jsonReq({ method, body }), res);
  await res.settled;
  return { status: res.status, body: JSON.parse(res.body) };
}

try {
  // GET settings (defaults)
  let r = await call("GET", "/dsh-backup/settings");
  check("GET settings 200", r.status === 200, String(r.status));
  check("default keep 3", r.body.effective.keep === 3, JSON.stringify(r.body.effective));
  check("default includeAttachments false", r.body.effective.includeAttachments === false);
  check("default includeNodeModules false", r.body.effective.includeNodeModules === false);
  check("default repackZstd true", r.body.effective.repackZstd === true);

  // POST keep + boolean toggles
  r = await call("POST", "/dsh-backup/settings", {
    keep: 7,
    includeAttachments: true,
    includeNodeModules: true,
    repackZstd: false,
  });
  check("POST settings 200", r.status === 200, JSON.stringify(r.body));
  check("effective toggles applied", r.body.effective.keep === 7 && r.body.effective.includeAttachments === true && r.body.effective.includeNodeModules === true && r.body.effective.repackZstd === false);

  // POST invalid boolean -> 400
  r = await call("POST", "/dsh-backup/settings", { includeAttachments: "yes" });
  check("invalid boolean rejected 400", r.status === 400, JSON.stringify(r.body));

  // POST invalid keep 0 -> 400
  r = await call("POST", "/dsh-backup/settings", { keep: 0 });
  check("POST keep=0 rejected 400", r.status === 400, `${r.status} ${JSON.stringify(r.body)}`);

  // POST nested backupsDir inside sourceDir -> 400
  r = await call("POST", "/dsh-backup/settings", { backupsDir: path.join(fakeSource, "inside") });
  check("nested backupsDir rejected 400", r.status === 400, `${r.status} ${JSON.stringify(r.body)}`);

  // POST valid backupsDir absolute
  const good = path.join(sandbox, "MyBackups");
  r = await call("POST", "/dsh-backup/settings", { backupsDir: good });
  check("POST backupsDir ok", r.status === 200 && r.body.effective.backupsDir === good);

  // Clear overrides back to defaults
  r = await call("POST", "/dsh-backup/settings", {
    keep: null,
    includeAttachments: null,
    includeNodeModules: null,
    repackZstd: null,
  });
  check(
    "clear overrides -> defaults restored",
    r.status === 200 &&
      r.body.effective.keep === 3 &&
      r.body.effective.includeAttachments === false &&
      r.body.effective.includeNodeModules === false &&
      r.body.effective.repackZstd === true,
    JSON.stringify(r.body.effective),
  );

  // POST /run -> creates snapshot, then GET /state exposes it
  r = await call("POST", "/dsh-backup/run", {});
  check("POST /run 200", r.status === 200 && r.body.ok === true && r.body.entries === 1, JSON.stringify(r.body));
  const snapId = r.body.id;

  r = await call("GET", "/dsh-backup/state");
  check("GET state 200 with snapshot", r.status === 200 && r.body.backups.length === 1 && r.body.backups[0].id === snapId, JSON.stringify(r.body.backups));

  // Fence blocks non-loopback
  const resF = makeRes();
  const reqF = jsonReq({ method: "GET" });
  reqF.headers.host = "10.0.0.5:3080";
  reqF.headers.origin = "http://10.0.0.5:3080";
  await routes.get("/dsh-backup/state")(reqF, resF);
  await resF.settled;
  check("fence blocks non-loopback", resF.status === 403, String(resF.status));
} finally {
  await fsp.rm(sandbox, { recursive: true, force: true }).catch(() => {});
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
