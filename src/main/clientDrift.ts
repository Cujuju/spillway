import { existsSync, readFileSync } from 'node:fs';
import type { ClientSetupState } from '@shared/types';
import { watchConfigFile } from './configFileWatch';
import { writeFileAtomic } from './settingsStore';

const CHECK_DELAY_MS = 150;
export interface DriftTarget {
  id: string;
  file: string;
  state(): ClientSetupState;
  status?: () => { state: ClientSetupState; error: string | null } | null;
  apply?: () => void;
}
interface DriftOptions {
  intentFile: string;
  initialIntent?: string[];
  targets: DriftTarget[];
  mode(): 'warn' | 'reapply';
  targetKey(): string;
  changed(): void;
  warn(id: string): void;
}

/** Intent survives deletion of the config file and its backup. */
export class ClientDrift {
  private intent = new Set<string>();
  private states = '';
  private transitions = new Map<string, string>();
  private stops: (() => void)[] = [];
  private timer: NodeJS.Timeout | undefined;

  constructor(private options: DriftOptions) {
    if (existsSync(options.intentFile)) {
      const saved: unknown = JSON.parse(readFileSync(options.intentFile, 'utf8'));
      if (Array.isArray(saved)) this.intent = new Set(saved.filter((id): id is string => typeof id === 'string'));
    } else {
      this.intent = new Set(options.initialIntent);
      writeFileAtomic(options.intentFile, JSON.stringify([...this.intent]));
    }
  }

  setIntent(id: string, applied: boolean): void {
    if (applied) this.intent.add(id);
    else this.intent.delete(id);
    this.transitions.delete(id);
    writeFileAtomic(this.options.intentFile, JSON.stringify([...this.intent]));
    this.check();
  }

  monitored(id: string): boolean {
    return this.intent.has(id);
  }

  start(): void {
    if (!this.stops.length) this.stops = this.options.targets.map(({ file }) => watchConfigFile(file, () => this.schedule()));
    this.check();
  }

  schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.check();
    }, CHECK_DELAY_MS);
  }

  check(): void {
    let repaired = false;
    for (const target of this.options.targets) {
      const read = () => target.status?.() ?? { state: target.state(), error: null };
      const status = read();
      if (!this.intent.has(target.id) || status.state === 'applied') {
        this.transitions.delete(target.id);
        continue;
      }
      const key = ({ state, error }: ReturnType<typeof read>) => JSON.stringify([state, error, this.options.targetKey(), this.options.mode()]);
      const transition = key(status);
      if (this.transitions.get(target.id) === transition) continue;
      this.transitions.set(target.id, transition);
      if (this.options.mode() === 'reapply' && target.apply) {
        try {
          target.apply();
          if (target.state() === 'applied') {
            repaired = true;
            this.transitions.delete(target.id);
            continue;
          }
        } catch {
          // A failed repair warns once until the drift changes or recovers.
        }
        this.transitions.set(target.id, key(read()));
      }
      this.options.warn(target.id);
    }
    const states = JSON.stringify(this.options.targets.map((target) => [target.id, this.monitored(target.id), target.status ? target.status() : target.state()]));
    if (states !== this.states || repaired) {
      this.states = states;
      this.options.changed();
    }
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const stop of this.stops.splice(0)) stop();
  }
}
