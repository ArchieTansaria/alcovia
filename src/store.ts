import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { State } from './types.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const dataDir = path.resolve(process.env.DATA_DIR ?? path.join(here, '..', 'data'));
export const stateDir = path.resolve(process.env.STATE_DIR ?? path.join(here, '..', '.runtime'));
const stateFile = path.join(stateDir, 'state.json');
const actionFile = path.join(stateDir, 'actions_log.jsonl');
const names = ['students', 'parents', 'coaches', 'roadmaps', 'sessions', 'progress_logs', 'faqs', 'meta'];

async function originals(sourceDirectory = dataDir): Promise<State> {
  const entries = await Promise.all(names.map(async n => [n, JSON.parse(await fs.readFile(path.join(sourceDirectory, `${n}.json`), 'utf8'))] as const));
  return { ...Object.fromEntries(entries), actions: [] } as State;
}
async function atomicWrite(file: string, contents: string) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  await fs.writeFile(tmp, contents, 'utf8');
  await fs.rename(tmp, file);
}

export class Store {
  private state!: State;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private directory = stateDir, private sourceDirectory = dataDir) {}
  private get statePath() { return path.join(this.directory, 'state.json'); }
  private get logPath() { return path.join(this.directory, 'actions_log.jsonl'); }
  async init() {
    await fs.mkdir(this.directory, { recursive: true });
    try { this.state = JSON.parse(await fs.readFile(this.statePath, 'utf8')); }
    catch { this.state = await originals(this.sourceDirectory); await atomicWrite(this.statePath, JSON.stringify(this.state, null, 2)); }
    try { await fs.access(this.logPath); }
    catch { await atomicWrite(this.logPath, ''); }
    return this;
  }
  get data() { return this.state; }
  get now() { return Date.parse(this.state.meta.now); }
  async reset() {
    return this.serial(async () => {
      const fresh = await originals(this.sourceDirectory);
      const priorLog = await fs.readFile(this.logPath, 'utf8').catch(() => '');
      await atomicWrite(this.logPath, '');
      try { await atomicWrite(this.statePath, JSON.stringify(fresh, null, 2)); }
      catch (error) { await atomicWrite(this.logPath, priorLog).catch(() => undefined); throw error; }
      this.state = fresh;
    });
  }
  async commit(next: State, action?: Record<string, any>) {
    return this.serial(async () => {
      const prev = this.state;
      const committed = structuredClone(next);
      if (action) committed.actions.push(action);
      const logContents = committed.actions.map(x => JSON.stringify(x)).join('\n') + (committed.actions.length ? '\n' : '');
      const priorLog = await fs.readFile(this.logPath, 'utf8').catch(() => '');
      try {
        await atomicWrite(this.logPath, logContents);
        await atomicWrite(this.statePath, JSON.stringify(committed, null, 2));
        this.state = committed;
      } catch (error) {
        await atomicWrite(this.logPath, priorLog).catch(() => undefined);
        this.state = prev;
        throw error;
      }
    });
  }
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
