import { readFileSync } from "node:fs";
import type {
  VibePlugin,
  VibePluginFactory,
  HostServices,
  ProfileContext,
} from "@vibecontrols/plugin-sdk";
import {
  createLifecycleHooks,
  TelemetryEmitter,
  BoundLogger,
} from "@vibecontrols/plugin-sdk";
import type { Command } from "commander";
import type { AgentHostServices, PluginRouteDeps } from "./types.js";
import { createBackupRoutes, createBackupRuntime } from "./routes.js";
import { registerBackupCommands } from "./commands.js";

export type {
  BackupConfig,
  BackupRecord,
  BackupStatus,
  RestoreOptions,
  CustomS3Config,
  StorageTarget,
} from "./types.js";

const PLUGIN_NAME = "backup";

function readPackageVersion(): string {
  try {
    const pkgPath = new URL("../package.json", import.meta.url);
    const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
      version?: unknown;
    };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    /* fallback below if package.json is unavailable */
  }
  return "0.0.0";
}

const PLUGIN_VERSION = readPackageVersion();

/**
 * Plugin shape: extends SDK's `VibePlugin` with the agent-specific
 * `createRoutes(deps)` signature. The SDK's `VibePlugin.createRoutes`
 * is intentionally `() => unknown` (loosest contract); the agent host
 * passes a `PluginRouteDeps` argument at runtime.
 */
type BackupVibePlugin = Omit<VibePlugin, "createRoutes"> & {
  createRoutes: (deps: PluginRouteDeps) => unknown;
};

/**
 * Plugin contract V2 factory. The agent calls this with a per-profile
 * context exactly once at load time and uses the returned VibePlugin for
 * all lifecycle dispatch. Each profile instance owns its own isolated
 * BackupRuntime (BackupService, BackupScheduler, and hostServices reference).
 */
export const createPlugin: VibePluginFactory = (
  _ctx: ProfileContext,
): VibePlugin => {
  const runtime = createBackupRuntime();

  const lifecycle = createLifecycleHooks({
    name: PLUGIN_NAME,
    telemetryEventName: `${PLUGIN_NAME}.ready`,
    onInit: (hostServices: HostServices) => {
      // Agent injects the richer AgentHostServices at runtime (storage/list/
      // workspaceQuery/etc); SDK's HostServices is the structural minimum.
      runtime.setHostServices(hostServices as unknown as AgentHostServices);
      const log = new BoundLogger(hostServices.logger, PLUGIN_NAME);
      log.info("Backup plugin ready");
      new TelemetryEmitter(
        PLUGIN_NAME,
        PLUGIN_VERSION,
        hostServices,
      ).emitReady();
    },
    onShutdown: () => {
      runtime.dispose();
    },
  });

  const plugin: BackupVibePlugin = {
    capabilities: {
      storage: "rw",
      subprocess: true,
      audit: true,
      telemetry: true,
      // Required: WspaceStorageTarget calls `hostServices.workspaceQuery`
      // (and `getAgentRecordId` / `getWorkspaceId`) against the workspace
      // gateway to manage backup folders + upload backup files into the
      // user's wspace-files-svc folder. Without this flag the capability
      // proxy refuses the call and the backup never uploads.
      gateway: true,
    },
    name: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    description:
      "Agent storage backup/restore — back up Skalex-backed agent state to S3 or custom storage",
    tags: ["backend", "cli"],
    cliCommand: "backup",
    apiPrefix: "/api/backup",

    createRoutes: (deps: PluginRouteDeps) => {
      if (deps.hostServices) runtime.setHostServices(deps.hostServices);
      return createBackupRoutes(deps, runtime);
    },

    onServerStart: lifecycle.onServerStart,
    onServerStop: lifecycle.onServerStop,

    onCliSetup: (program: unknown) => {
      registerBackupCommands(program as Command);
    },
  };

  // Cast collapses the local `BackupVibePlugin` (whose `createRoutes` takes
  // PluginRouteDeps) back to the SDK's loosest `VibePlugin.createRoutes:
  // () => unknown`. The agent host invokes createRoutes with PluginRouteDeps
  // at runtime — type-safe at the boundary, structurally identical here.
  return plugin as unknown as VibePlugin;
};
