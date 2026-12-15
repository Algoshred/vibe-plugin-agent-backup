import { BoundLogger } from "@vibecontrols/plugin-sdk";
import type { AgentHostServices, BackupConfig } from "./types.js";
import type { BackupService } from "./backup-service.js";

const DEFAULT_RETENTION_INTERVAL_MS = 3600000;

export class BackupScheduler {
  private intervalHandle: ReturnType<typeof setInterval> | null = null;
  private retentionHandle: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private retentionRunning = false;
  private log: BoundLogger;
  private backupService: BackupService;

  constructor(hostServices: AgentHostServices, backupService: BackupService) {
    this.log = new BoundLogger(hostServices.logger, "backup-scheduler");
    this.backupService = backupService;
  }

  get isRunning(): boolean {
    return this.running;
  }

  get isRetentionRunning(): boolean {
    return this.retentionRunning;
  }

  start(intervalMs: number, retentionIntervalMs?: number): void {
    this.stop();
    this.running = true;
    this.log.info(`Scheduler started: interval=${intervalMs}ms`);
    this.intervalHandle = setInterval(async () => {
      try {
        this.log.info("Scheduled backup triggered");
        await this.backupService.runBackup(false);
      } catch (err) {
        this.log.error(
          `Scheduled backup failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }, intervalMs);
    this.intervalHandle.unref?.();

    this.startRetentionSchedule(
      retentionIntervalMs ??
        Math.min(intervalMs, DEFAULT_RETENTION_INTERVAL_MS),
    );
  }

  /**
   * Schedule periodic retention enforcement independently of backup uploads,
   * so age- and count-based limits continue to fire even when backups are
   * unchanged, failing, or paused.
   */
  startRetentionSchedule(
    intervalMs: number = DEFAULT_RETENTION_INTERVAL_MS,
  ): void {
    this.stopRetention();
    this.retentionRunning = true;
    this.log.info(`Retention scheduler started: interval=${intervalMs}ms`);
    this.retentionHandle = setInterval(async () => {
      try {
        await this.backupService.applyRetention();
      } catch (err) {
        this.log.error(
          `Scheduled retention failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }, intervalMs);
    this.retentionHandle.unref?.();
  }

  syncConfig(config: BackupConfig): void {
    const retentionInterval = Math.min(
      config.scheduleIntervalMs || DEFAULT_RETENTION_INTERVAL_MS,
      DEFAULT_RETENTION_INTERVAL_MS,
    );
    if (config.enabled) {
      this.restart(config.scheduleIntervalMs, retentionInterval);
      return;
    }
    this.stopBackupOnly();
    if (config.retentionDays || config.maxBackups) {
      this.startRetentionSchedule(retentionInterval);
    } else {
      this.stopRetention();
    }
  }

  private stopBackupOnly(): void {
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
    if (this.running) this.log.info("Scheduler stopped");
    this.running = false;
  }

  private stopRetention(): void {
    if (this.retentionHandle) {
      clearInterval(this.retentionHandle);
      this.retentionHandle = null;
    }
    if (this.retentionRunning) this.log.info("Retention scheduler stopped");
    this.retentionRunning = false;
  }

  stop(): void {
    this.stopBackupOnly();
    this.stopRetention();
  }

  restart(intervalMs: number, retentionIntervalMs?: number): void {
    this.stop();
    this.start(intervalMs, retentionIntervalMs);
  }
}
