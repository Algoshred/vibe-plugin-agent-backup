/**
 * Unit tests for vibe-plugin-agent-backup:
 * - BOFF-19462: version read from package.json
 * - BOFF-17615: remote deletion errors propagate & retain local record for retry
 * - BOFF-17619: retention runs independently of successful upload & on a periodic schedule
 * - BOFF-17620: per-profile BackupService, BackupScheduler, and hostServices isolation
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createPlugin } from "../index.js";
import { BackupService } from "../backup-service.js";
import { BackupScheduler } from "../scheduler.js";
import type {
  AgentHostServices,
  BackupRecord,
  PluginRouteDeps,
} from "../types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface MockProfileHarness {
  profileName: string;
  workspaceId: string;
  kv: Map<string, string>;
  remoteFiles: Map<string, { id: string; name: string; bytes: Buffer }>;
  failDeleteError: string | null;
  failDeleteFalse: boolean;
  failUpload: boolean;
  snapshotContent: string;
  hostServices: AgentHostServices;
  deps: PluginRouteDeps;
}

function createProfileHarness(
  profileName: string,
  workspaceId: string,
): MockProfileHarness {
  const dbDir = makeTempDir(`backup-db-${profileName}-`);
  const kv = new Map<string, string>();
  const remoteFiles = new Map<
    string,
    { id: string; name: string; bytes: Buffer }
  >();
  let fileSeq = 1;
  let lastInitiatedFile: { id: string; name: string } | null = null;

  const harness: MockProfileHarness = {
    profileName,
    workspaceId,
    kv,
    remoteFiles,
    failDeleteError: null,
    failDeleteFalse: false,
    failUpload: false,
    snapshotContent: `snapshot-${profileName}-v1`,
    hostServices: null as unknown as AgentHostServices,
    deps: null as unknown as PluginRouteDeps,
  };

  const hostServices: AgentHostServices = {
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    },
    storage: {
      async get(ns, key) {
        return kv.get(`${ns}:${key}`) ?? null;
      },
      async set(ns, key, value) {
        kv.set(`${ns}:${key}`, value);
      },
      async delete(ns, key) {
        return kv.delete(`${ns}:${key}`);
      },
      async list(ns) {
        const prefix = `${ns}:`;
        const out: Array<{ key: string; value: string }> = [];
        for (const [k, v] of kv.entries()) {
          if (k.startsWith(prefix)) {
            out.push({ key: k.slice(prefix.length), value: v });
          }
        }
        return out;
      },
    },
    isGatewayConfigured: () => true,
    getAgentRecordId: async () => `agent-${profileName}`,
    getWorkspaceId: async () => workspaceId,
    async workspaceQuery<T = Record<string, unknown>>(
      query: string,
      variables?: Record<string, unknown>,
    ): Promise<{ data?: T; errors?: Array<{ message: string }> }> {
      if (query.includes("getFoldersInFolder")) {
        return { data: { getFoldersInFolder: { folders: [] } } as T };
      }
      if (query.includes("createFolder")) {
        const input = variables?.["input"] as { name: string };
        return {
          data: {
            createFolder: {
              id: `folder-${input.name}`,
              name: input.name,
              path: `/${input.name}`,
            },
          } as T,
        };
      }
      if (query.includes("initiateUpload")) {
        if (harness.failUpload) {
          return {
            errors: [{ message: "Simulated upload initiation failure" }],
          };
        }
        const input = variables?.["input"] as { fileName: string };
        const id = `${profileName}-file-${fileSeq++}`;
        lastInitiatedFile = { id, name: input.fileName };
        return {
          data: {
            initiateUpload: {
              session: { id: `sess-${id}` },
              uploadUrl: `http://mock-upload.local/${id}`,
            },
          } as T,
        };
      }
      if (query.includes("completeUpload")) {
        const id = lastInitiatedFile?.id ?? `${profileName}-file-${fileSeq++}`;
        return {
          data: {
            completeUpload: {
              fileId: id,
              file: {
                id,
                name: lastInitiatedFile?.name ?? "agent.vcbackup",
                size: "10",
              },
            },
          } as T,
        };
      }
      if (query.includes("getFilesInFolder")) {
        return {
          data: {
            getFilesInFolder: {
              files: Array.from(remoteFiles.values()).map((f) => ({
                id: f.id,
                name: f.name,
              })),
            },
          } as T,
        };
      }
      if (query.includes("getFileDownloadUrl")) {
        const id = String(variables?.["id"] ?? "");
        return {
          data: {
            getFileDownloadUrl: `http://mock-download.local/${profileName}/${id}`,
          } as T,
        };
      }
      if (query.includes("deleteFile")) {
        if (harness.failDeleteError) {
          return { errors: [{ message: harness.failDeleteError }] };
        }
        if (harness.failDeleteFalse) {
          return { data: { deleteFile: false } as T };
        }
        const id = String(variables?.["id"] ?? "");
        remoteFiles.delete(id);
        return { data: { deleteFile: true } as T };
      }
      return { data: {} as T };
    },
  };

  const deps: PluginRouteDeps = {
    db: {
      async backup(targetPath: string) {
        writeFileSync(targetPath, harness.snapshotContent);
      },
      getDbPath: () => dbDir,
      getConfig: (key: string) =>
        key === "agent-name" ? `agent-${profileName}` : undefined,
      setConfig: () => {},
    },
    broadcast: () => {},
    hostServices,
  };

  harness.hostServices = hostServices;
  harness.deps = deps;
  return harness;
}

function seedBackupRecord(
  harness: MockProfileHarness,
  overrides: Partial<BackupRecord> & { id: string; timestamp: string },
): BackupRecord {
  const fileId = overrides.fileId ?? `${harness.profileName}-f-${overrides.id}`;
  const fileName = `agent-${overrides.id}.vcbackup`;
  const payload = Buffer.from(
    overrides.sha256Hash ? "data" : `bytes-${overrides.id}`,
  );
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(payload);
  const sha256Hash = overrides.sha256Hash ?? hasher.digest("hex");

  const record: BackupRecord = {
    agentName: `agent-${harness.profileName}`,
    dbSizeBytes: payload.length,
    sha256Hash,
    storageTarget: "wspace",
    storagePath: `backups/vibecontrols/agents/agent-${harness.profileName}/${fileName}`,
    fileId,
    durationMs: 5,
    status: "completed",
    workspaceId: harness.workspaceId,
    ...overrides,
  };

  harness.kv.set(`backup:backup:${record.id}`, JSON.stringify(record));
  harness.remoteFiles.set(fileId, {
    id: fileId,
    name: fileName,
    bytes: payload,
  });
  return record;
}

describe("BOFF-19462: plugin version comes from package.json", () => {
  it("reports the exact package.json version rather than hard-coded 1.0.0", () => {
    const pkg = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf-8"),
    ) as { version: string };
    const plugin = createPlugin({
      name: "default",
      dataDir: makeTempDir("p-"),
    });
    expect(plugin.version).toBe(pkg.version);
    expect(plugin.version).not.toBe("1.0.0");
  });
});

describe("BOFF-17615: backup deletion propagates remote failures and retains local record", () => {
  it("rejects deletion, retains local record, and allows safe retry when remote recovers", async () => {
    const harness = createProfileHarness("del-test", "ws-1");
    const plugin = createPlugin({
      name: "del-test",
      dataDir: makeTempDir("d-"),
    });
    const app = (
      plugin.createRoutes as (deps: PluginRouteDeps) => {
        handle: (req: Request) => Promise<Response>;
      }
    )(harness.deps);

    const rec = seedBackupRecord(harness, {
      id: "bk-1",
      timestamp: new Date().toISOString(),
    });

    // GraphQL error must fail deletion and keep local record
    harness.failDeleteError = "S3 backend unavailable";
    const res1 = await app.handle(
      new Request(`http://localhost/backups/${rec.id}`, { method: "DELETE" }),
    );
    expect(res1.status).toBe(502);
    const body1 = (await res1.json()) as { ok: boolean; error?: string };
    expect(body1.ok).toBe(false);
    expect(body1.error).toContain("S3 backend unavailable");
    expect(harness.kv.has(`backup:backup:${rec.id}`)).toBe(true);
    expect(harness.remoteFiles.has(rec.fileId!)).toBe(true);

    // GraphQL deleteFile: false must also fail deletion and keep local record
    harness.failDeleteError = null;
    harness.failDeleteFalse = true;
    const res2 = await app.handle(
      new Request(`http://localhost/backups/${rec.id}`, { method: "DELETE" }),
    );
    expect(res2.status).toBe(502);
    expect(harness.kv.has(`backup:backup:${rec.id}`)).toBe(true);

    // Retry succeeds once remote recovers
    harness.failDeleteFalse = false;
    const res3 = await app.handle(
      new Request(`http://localhost/backups/${rec.id}`, { method: "DELETE" }),
    );
    expect(res3.status).toBe(200);
    const body3 = (await res3.json()) as { ok: boolean };
    expect(body3.ok).toBe(true);
    expect(harness.kv.has(`backup:backup:${rec.id}`)).toBe(false);
    expect(harness.remoteFiles.has(rec.fileId!)).toBe(false);
  });
});

describe("BOFF-17619: retention runs independently of successful uploads and on a schedule", () => {
  it("enforces age retention even when snapshot is unchanged or upload fails", async () => {
    const harness = createProfileHarness("ret-test", "ws-1");
    const svc = new BackupService(harness.hostServices, harness.deps);

    await svc.setConfig({
      enabled: true,
      changeOnlyBackup: true,
      retentionDays: 7,
      storageTarget: "wspace",
    });

    const oldDate = new Date(Date.now() - 10 * 86400000).toISOString();
    const freshDate = new Date(Date.now() - 1 * 86400000).toISOString();

    seedBackupRecord(harness, { id: "expired-1", timestamp: oldDate });
    seedBackupRecord(harness, { id: "fresh-1", timestamp: freshDate });

    // Pre-populate last-backup-hash to match current snapshotContent so runBackup takes unchanged branch
    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update(Buffer.from(harness.snapshotContent));
    harness.kv.set(
      "backup:last-backup-hash",
      JSON.stringify(hasher.digest("hex")),
    );

    const skipped = await svc.runBackup(false);
    expect(skipped.error).toBe("Skipped: no changes");

    // Expired record must have been purged even though backup was unchanged!
    const remainingAfterSkip = await svc.listBackups();
    expect(remainingAfterSkip.map((b) => b.id)).toEqual(["fresh-1"]);

    // Now seed another expired backup and force a failed upload
    seedBackupRecord(harness, { id: "expired-2", timestamp: oldDate });
    harness.failUpload = true;
    await expect(svc.runBackup(true)).rejects.toThrow(
      /Simulated upload initiation failure/,
    );

    // Expired record must STILL have been purged even though upload failed!
    const remainingAfterFail = await svc.listBackups();
    expect(remainingAfterFail.map((b) => b.id)).toEqual(["fresh-1"]);
  });

  it("runs periodic retention independently via BackupScheduler even when backups are disabled", async () => {
    const harness = createProfileHarness("sched-ret", "ws-1");
    const svc = new BackupService(harness.hostServices, harness.deps);
    const scheduler = new BackupScheduler(harness.hostServices, svc);

    const oldDate = new Date(Date.now() - 15 * 86400000).toISOString();
    seedBackupRecord(harness, { id: "expired-sched", timestamp: oldDate });

    await svc.setConfig({
      enabled: false,
      scheduleIntervalMs: 30,
      retentionDays: 7,
    });

    try {
      scheduler.syncConfig(await svc.getConfig());
      expect(scheduler.isRunning).toBe(false);
      expect(scheduler.isRetentionRunning).toBe(true);

      await Bun.sleep(90);
      expect((await svc.listBackups()).length).toBe(0);
    } finally {
      scheduler.stop();
      expect(scheduler.isRetentionRunning).toBe(false);
    }
  });
});

describe("BOFF-17620: per-profile isolation across concurrent agent profiles", () => {
  it("isolates list, config, delete, dry-run restore, and shutdown between two profiles", async () => {
    const harnessA = createProfileHarness("profile-a", "ws-a");
    const harnessB = createProfileHarness("profile-b", "ws-b");

    const pluginA = createPlugin({
      name: "profile-a",
      dataDir: makeTempDir("pa-"),
    });
    const pluginB = createPlugin({
      name: "profile-b",
      dataDir: makeTempDir("pb-"),
    });

    await pluginA.onServerStart?.({} as never, harnessA.hostServices as never);
    await pluginB.onServerStart?.({} as never, harnessB.hostServices as never);

    const appA = (
      pluginA.createRoutes as (deps: PluginRouteDeps) => {
        handle: (req: Request) => Promise<Response>;
      }
    )(harnessA.deps);
    const appB = (
      pluginB.createRoutes as (deps: PluginRouteDeps) => {
        handle: (req: Request) => Promise<Response>;
      }
    )(harnessB.deps);

    const recA = seedBackupRecord(harnessA, {
      id: "bk-a1",
      timestamp: new Date().toISOString(),
    });
    const recB = seedBackupRecord(harnessB, {
      id: "bk-b1",
      timestamp: new Date().toISOString(),
    });

    // Listing each profile only returns that profile's backups
    const listA = (await (
      await appA.handle(new Request("http://localhost/list"))
    ).json()) as { backups: BackupRecord[] };
    const listB = (await (
      await appB.handle(new Request("http://localhost/list"))
    ).json()) as { backups: BackupRecord[] };
    expect(listA.backups.map((b) => b.id)).toEqual(["bk-a1"]);
    expect(listB.backups.map((b) => b.id)).toEqual(["bk-b1"]);

    // Cross-workspace restore using Profile B's record on Profile A must be rejected
    // using Profile A's own workspaceId ("ws-a"), not Profile B's ("ws-b")
    const restoreRes = (await (
      await appA.handle(
        new Request("http://localhost/restore", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            backupId: recB.id,
            dryRun: true,
            inlineRecord: recB,
          }),
        }),
      )
    ).json()) as { success: boolean; message: string };
    expect(restoreRes.success).toBe(false);
    expect(restoreRes.message).toContain("different workspace");

    // Deleting Profile A's backup does not affect Profile B
    const delA = await appA.handle(
      new Request(`http://localhost/backups/${recA.id}`, { method: "DELETE" }),
    );
    expect(delA.status).toBe(200);
    expect(harnessA.kv.has(`backup:backup:${recA.id}`)).toBe(false);
    expect(harnessB.kv.has(`backup:backup:${recB.id}`)).toBe(true);

    // Enable scheduler on Profile B, then stop Profile A — Profile B stays running
    await appB.handle(
      new Request("http://localhost/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: true, scheduleIntervalMs: 60000 }),
      }),
    );

    await pluginA.onServerStop?.({} as never);

    const statusB = (await (
      await appB.handle(new Request("http://localhost/status"))
    ).json()) as {
      ok: boolean;
      status: { schedulerRunning: boolean; totalBackups: number };
    };
    expect(statusB.ok).toBe(true);
    expect(statusB.status.schedulerRunning).toBe(true);
    expect(statusB.status.totalBackups).toBe(1);

    await pluginB.onServerStop?.({} as never);
  });
});
