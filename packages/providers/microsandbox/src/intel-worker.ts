import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type { LocalSandboxSpec } from "./client.js";
import { sdkName } from "./intel.js";

type Boot = { spec: LocalSandboxSpec; path: string; image: string; accel: "hvf" | "tcg" };

// This process owns one VM. Only the private socket survives the invoking CLI.
process.umask(0o077);
process.once("message", async ({ spec, path, image, accel }: Boot) => {
  let vm: { close(): Promise<void> } | undefined;
  let closing: Promise<void> | undefined;
  let ready = false;
  const token = spec.env.RUNTIME_API_TOKEN!;
  const server = createServer(socket => {
    socket.on("error", () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    socket.once("data", async data => {
      if (data.toString() === "get\n" && !closing) {
        socket.end(JSON.stringify({ session: { name: spec.name, labels: spec.labels, status: "running", token } }));
      } else if (data.toString() === "stop\n") {
        socket.setTimeout(0);
        try {
          await close();
          socket.end("{}", () => process.exit(0));
        } catch {
          socket.end(JSON.stringify({ error: "Gondolin failed to close the VM" }));
        }
      } else socket.destroy();
    });
  });

  function close() {
    return closing ??= (async () => {
      await vm?.close();
      server.close();
    })();
  }
  async function stop(reason: string) {
    if (closing) return;
    try { await close(); } finally {
      if (process.connected) process.send!({ error: reason }, () => process.exit(1));
      else process.exit(1);
    }
  }
  process.once("disconnect", () => { if (!ready) void stop("CLI disconnected"); });
  process.once("SIGTERM", () => void stop("Terminated"));
  process.once("SIGINT", () => void stop("Interrupted"));
  setTimeout(() => void stop("Workspace expired"), spec.maxLifetimeSeconds! * 1000);
  const startup = setTimeout(() => void stop("Gondolin startup exceeded ten minutes"), 600_000);
  try {
    const { VM, createHttpHooks } = await import(sdkName);
    const guest = await VM.create({
      sandbox: { vmm: "qemu", accel, ...(accel === "tcg" ? { cpu: "max" } : {}) },
      cpus: spec.cpus, memory: `${spec.memoryMiB}M`, startTimeoutMs: 180_000,
      sessionLabel: spec.name, rootfs: { size: "3G" },
      httpHooks: createHttpHooks({ blockInternalRanges: true }).httpHooks,
    });
    vm = guest;
    const provision = await guest.exec(["/bin/sh", "-ec", `
      apk add --no-cache nodejs npm git python3 bash tar unzip ca-certificates
      adduser -D -s /bin/bash devbox
      mkdir -p /workspace /opt/devbox/runtime
      chown devbox:devbox /workspace
    `]);
    if (provision.exitCode !== 0) throw new Error("Alpine setup failed: " + provision.stderr.slice(-1000));
    await guest.fs.writeFile("/tmp/runtime.zip", await readFile(image));
    const unpack = await guest.exec(["unzip", "-q", "/tmp/runtime.zip", "-d", "/opt/devbox/runtime"]);
    if (unpack.exitCode !== 0) throw new Error("Cannot unpack the local runtime: " + unpack.stderr.slice(-500));
    guest.setIngressRoutes([{ prefix: "/", port: spec.port.guest, stripPrefix: false }]);
    await guest.enableIngress({ listenHost: "127.0.0.1", listenPort: spec.port.host, allowWebSockets: false });
    const runtime = guest.exec(["/usr/bin/node", "/opt/devbox/runtime/main.js"], {
      env: { ...spec.env, DEVBOX_WORKSPACE: "/workspace" }, cwd: "/workspace",
    });
    void Promise.resolve(runtime).then(
      result => stop("Workspace runtime exited with status " + result.exitCode),
      () => stop("Workspace runtime disconnected"),
    );
    for (;;) {
      const response = await fetch(`http://127.0.0.1:${spec.port.host}/v1/status`, {
        headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000), redirect: "error",
      }).catch(() => undefined);
      await response?.body?.cancel();
      if (response?.ok) break;
      await sleep(300);
    }
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, resolve);
    });
    clearTimeout(startup);
    ready = true;
    process.send!({});
  } catch (error) {
    await stop(String(error).replaceAll(token, "[redacted]"));
  }
});
