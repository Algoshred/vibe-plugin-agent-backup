import { Elysia, t } from "elysia";
import { BoundLogger } from "@vibecontrols/plugin-sdk";
import type {
  AgentHostServices,
  BackupRecord,
  PluginRouteDeps,
} from "./types.js";
import { BackupService } from "./backup-service.js";
import { BackupScheduler } from "./scheduler.js";

/**
 * Per-profile runtime state for the backup plugin.
 *
 * Scoped strictly to a single plugin/profile instance so multiple agent
 * profiles never share BackupService, BackupScheduler, or hostServices.
 */
export interface BackupRuntime {
  setHostServices(hs: AgentHostServices): void;
  getHostServices(): AgentHostServices | null;
  ensureInit(deps: PluginRouteDeps): {
    svc: BackupService;
    sched: BackupScheduler;
    hs: AgentHostServices;
  };
  getScheduler(): BackupScheduler | null;
  dispose(): void;
}

export function createBackupRuntime(): BackupRuntime {
  let backupService: BackupService | null = null;
  let scheduler: BackupScheduler | null = null;
  let hostServicesRef: AgentHostServices | null = null;
  let disposed = false;

  return {
    setHostServices(hs: AgentHostServices): void {
      hostServicesRef = hs;
    },
    getHostServices(): AgentHostServices | null {
      return hostServicesRef;
    },
    ensureInit(deps: PluginRouteDeps) {
      const hs = deps.hostServices ?? hostServicesRef;
      if (!backupService && hs) {
        hostServicesRef = hs;
        backupService = new BackupService(hs, deps);
        scheduler = new BackupScheduler(hs, backupService);
        const currentSched = scheduler;
        void backupService
          .getConfig()
          .then((config) => {
            if (disposed || scheduler !== currentSched) return;
            currentSched.syncConfig(config);
            if (config.enabled) {
              new BoundLogger(hs.logger, "backup").info(
                "Scheduler auto-started",
              );
            }
          })
          .catch(() => {
            /* best effort auto-start */
          });
      }
      if (!backupService || !scheduler || !hostServicesRef) {
        throw new Error("Backup plugin not initialized.");
      }
      return { svc: backupService, sched: scheduler, hs: hostServicesRef };
    },
    getScheduler(): BackupScheduler | null {
      return scheduler;
    },
    dispose(): void {
      disposed = true;
      if (scheduler) {
        scheduler.stop();
        scheduler = null;
      }
      backupService = null;
      hostServicesRef = null;
    },
  };
}

export function createBackupRoutes(
  deps: PluginRouteDeps,
  runtime: BackupRuntime = createBackupRuntime(),
) {
  if (deps.hostServices) {
    runtime.setHostServices(deps.hostServices);
  }

  return new Elysia()
    .get("/config", async () => {
      const { svc } = runtime.ensureInit(deps);
      return { ok: true, config: await svc.getConfig() };
    })
    .put(
      "/config",
      async ({ body }) => {
        const { svc, sched } = runtime.ensureInit(deps);
        const config = await svc.setConfig(body);
        sched.syncConfig(config);
        return { ok: true, config };
      },
      {
        body: t.Object({
          enabled: t.Optional(t.Boolean()),
          scheduleIntervalMs: t.Optional(t.Number()),
          changeOnlyBackup: t.Optional(t.Boolean()),
          storageTarget: t.Optional(
            t.Union([t.Literal("wspace"), t.Literal("custom-s3")]),
          ),
          customS3: t.Optional(
            t.Object({
              endpoint: t.String(),
              bucket: t.String(),
              region: t.String(),
              accessKeyId: t.String(),
              secretAccessKey: t.String(),
              pathPrefix: t.Optional(t.String()),
              forcePathStyle: t.Optional(t.Boolean()),
            }),
          ),
          retentionDays: t.Optional(t.Number()),
          maxBackups: t.Optional(t.Number()),
        }),
      },
    )
    .post(
      "/run",
      async ({ query }) => {
        const { svc } = runtime.ensureInit(deps);
        return {
          ok: true,
          backup: await svc.runBackup(query.force === "true"),
        };
      },
      { query: t.Object({ force: t.Optional(t.String()) }) },
    )
    .post(
      "/restore",
      async ({ body }) => {
        const { svc, hs } = runtime.ensureInit(deps);
        // This agent serves exactly one workspace; the svc already enforced
        // the caller is in it. So our own workspaceId IS the caller's — pass
        // it so restore rejects a backup stamped with a different workspace.
        let callerWorkspaceId: string | undefined;
        try {
          callerWorkspaceId = (await hs.getWorkspaceId()) ?? undefined;
        } catch {
          /* best-effort */
        }
        return svc.restore({
          backupId: body.backupId,
          dryRun: body.dryRun ?? false,
          callerWorkspaceId,
          // Restore-to-any-agent: the platform passes the SOURCE agent's record
          // when restoring a backup taken on a different (same-workspace) agent.
          inlineRecord: body.inlineRecord as BackupRecord | undefined,
        });
      },
      {
        body: t.Object({
          backupId: t.String(),
          dryRun: t.Optional(t.Boolean()),
          inlineRecord: t.Optional(t.Unknown()),
        }),
      },
    )
    .get(
      "/list",
      async ({ query }) => {
        const { svc } = runtime.ensureInit(deps);
        const limit = query.limit ? parseInt(query.limit, 10) : undefined;
        const backups = await svc.listBackups(limit);
        return { ok: true, backups, total: backups.length };
      },
      { query: t.Object({ limit: t.Optional(t.String()) }) },
    )
    .get("/list/:id", async ({ params }) => {
      const { svc } = runtime.ensureInit(deps);
      const record = await svc.getBackupRecord(params.id);
      return record
        ? { ok: true, backup: record }
        : { ok: false, error: "Backup not found" };
    })
    .delete("/backups/:id", async ({ params, set }) => {
      const { svc } = runtime.ensureInit(deps);
      try {
        const deleted = await svc.deleteBackup(params.id);
        if (!deleted) {
          set.status = 404;
          return { ok: false, message: "Not found" };
        }
        return { ok: true, message: "Deleted" };
      } catch (err) {
        set.status = 502;
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          message:
            "Remote backup deletion failed; local record retained for retry",
        };
      }
    })
    .get("/status", async () => {
      const { svc, sched } = runtime.ensureInit(deps);
      return { ok: true, status: await svc.getStatus(sched.isRunning) };
    })
    .post("/test-connection", async () => {
      const { svc } = runtime.ensureInit(deps);
      return svc.testConnection();
    });
}
