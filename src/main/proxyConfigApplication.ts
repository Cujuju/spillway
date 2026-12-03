import type { ChildProcess } from 'node:child_process';
import type { ProxyStatus } from '@shared/types';
import { appPaths } from './paths';
import { writeProxyConfig } from './proxyLaunch';
import type { LiveProxy } from './proxyProcess';

/** Brief pauses let Windows readers close their handles while keeping live saves responsive. */
const CONFIG_RETRY_DELAY_MS = 50;
const MAX_CONFIG_RETRIES = 10;

type ProxyInstance = LiveProxy | ChildProcess;
type ConfigApply = { instance: ProxyInstance | null; promise: Promise<void> };
type ConfigApplicationContext = {
  isLive(): boolean;
  getInstance(): ProxyInstance | null;
  getLastError(): string | null;
  setStatus(patch: Partial<Pick<ProxyStatus, 'lastError' | 'userConfigError'>>): void;
  log(message: string): void;
};

export class ProxyConfigApplication {
  private pending: ConfigApply | null = null;
  private heldApply: Promise<void> | null = null;
  private configError: string | null = null;

  constructor(private readonly context: ConfigApplicationContext) {}

  get error(): string | null {
    return this.configError;
  }

  reset(): void {
    this.pending = null;
    this.configError = null;
  }

  async hold<T>(run: () => Promise<T>): Promise<T> {
    if (this.heldApply) throw new Error('Proxy config is already held');

    // Let any existing retry finish before the callback touches the config.
    const running = (this.pending?.promise.catch(() => {}) ?? Promise.resolve()).then(run);
    const flush = () => {
      this.heldApply = null;
      return this.apply();
    };
    const applying = running.then(flush, flush);
    this.heldApply = applying;

    const [result, applied] = await Promise.allSettled([running, applying]);
    if (result.status === 'rejected') throw result.reason;
    if (applied.status === 'rejected') throw applied.reason;
    return result.value;
  }

  apply(): Promise<void> {
    if (this.heldApply) return this.heldApply;
    if (!this.context.isLive()) return Promise.resolve();
    const instance = this.context.getInstance();
    if (this.pending?.instance === instance) return this.pending.promise;
    const apply: ConfigApply = { instance, promise: Promise.resolve().then(() => this.applyWithRetry(apply)) };
    this.pending = apply;
    return apply.promise;
  }

  private async applyWithRetry(apply: ConfigApply): Promise<void> {
    try {
      for (let retries = 0; this.pending === apply && this.context.getInstance() === apply.instance; retries++) {
        try { this.applyOnce(); return; }
        catch (error) {
          const fsError = error as (NodeJS.ErrnoException & { dest?: string }) | null;
          if (retries === MAX_CONFIG_RETRIES || process.platform !== 'win32' ||
            fsError?.code !== 'EPERM' || fsError.syscall !== 'rename' || fsError.dest !== appPaths.proxyConfigFile) {
            this.configError = this.logError(error);
            this.context.setStatus({ lastError: this.configError });
            throw error;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, CONFIG_RETRY_DELAY_MS));
      }
      throw new Error('Proxy stopped before applying config');
    } finally {
      if (this.pending === apply) this.pending = null;
    }
  }

  applyOnce(): void {
    const userConfigError = writeProxyConfig();
    if (userConfigError) this.context.log(`config.user.yaml ignored: ${userConfigError}`);
    const currentError = this.context.getLastError();
    const lastError = currentError === this.configError ? null : currentError;
    this.configError = null;
    this.context.setStatus({ userConfigError, lastError });
  }

  logError(error: unknown): string {
    const message = `Could not write proxy config: ${error instanceof Error ? error.message : String(error)}`;
    this.context.log(message);
    return message;
  }
}
