import { open } from "node:fs/promises";
import { DevboxProviderError } from "@pylot-devboxes/core";
import type { Exec } from "./provider.js";

export async function checkVirtualization(): Promise<void> {
  const { platform, arch } = process;
  if (platform === "darwin" && arch === "arm64") return;
  if (platform !== "linux" || (arch !== "x64" && arch !== "arm64")) {
    throw new DevboxProviderError("Microsandbox needs Apple silicon with native arm64 Node.js or x64/arm64 Linux with KVM.", "permanent");
  }
  try {
    const device = await open("/dev/kvm", "r+");
    await device.close();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const fix = code === "ENOENT"
      ? "Enable hardware virtualization and load the KVM kernel module (expose /dev/kvm if inside a container)."
      : "Give your user read/write access. If /dev/kvm belongs to group kvm, join that group and run newgrp kvm in this terminal.";
    throw new DevboxProviderError(`Microsandbox cannot open /dev/kvm (${code ?? "unknown error"}). ${fix}`, "permanent");
  }
}

export async function findBuilder(exec: Exec, preferred?: string): Promise<string> {
  const failures: string[] = [];
  for (const cmd of preferred ? [preferred] : ["docker", "podman"]) {
    try {
      const result = await exec(cmd, ["info"], { timeoutMs: 10_000 });
      if (result.code === 0) return cmd;
      failures.push(`${cmd}: ${(result.stderr || result.stdout).trim().slice(-600) || `exit ${result.code}`}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") failures.push(`${cmd}: ${(error as Error).message}`);
    }
  }
  if (!failures.length) {
    throw new DevboxProviderError(`Install ${preferred ?? "Docker or Podman"} and put its command on PATH before building a Microsandbox image.`, "permanent");
  }
  throw new DevboxProviderError(`Start Docker or Podman and ensure your user can run its info command. ${failures.join(" ")}`, "permanent");
}
