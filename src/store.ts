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
const collectionNames = names.filter(name => name !== 'meta');

async function originals(sourceDirectory = dataDir): Promise<State> {
  const entries = await Promise.all(names.map(async n => [n, JSON.parse(await fs.readFile(path.join(sourceDirectory, `${n}.json`), 'utf8'))] as const));
  return { ...Object.fromEntries(entries), actions: [] } as State;
}
function isRuntimeState(value: any): value is State {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (!collectionNames.every(name => Array.isArray(value[name]))) return false;
  if (!Array.isArray(value.actions) || !value.actions.every((action: any) => action && typeof action === 'object' && !Array.isArray(action))) return false;
  if (!value.meta || typeof value.meta !== 'object' || typeof value.meta.now !== 'string' || !Number.isFinite(Date.parse(value.meta.now)) || typeof value.meta.timezone !== 'string') return false;
  try { new Intl.DateTimeFormat('en', { timeZone: value.meta.timezone }).format(new Date(value.meta.now)); }
  catch { return false; }
  return true;
}
function actionLogContents(actions: Record<string, any>[]) {
  return actions.map(action => JSON.stringify(action)).join('\n') + (actions.length ? '\n' : '');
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
    try {
      const loaded = JSON.parse(await fs.readFile(this.statePath, 'utf8'));
      if (!isRuntimeState(loaded)) throw new Error('Invalid runtime state shape.');
      this.state = loaded;
    } catch {
      this.state = await originals(this.sourceDirectory);
      await atomicWrite(this.statePath, JSON.stringify(this.state, null, 2));
    }
    // State is canonical: repair an absent or stale log from the persisted actions.
    await atomicWrite(this.logPath, actionLogContents(this.state.actions));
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
      const logContents = actionLogContents(committed.actions);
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
