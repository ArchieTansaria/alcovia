import { afterEach, expect, it } from 'vitest';
import { once } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

let scratch: string | undefined;
let child: ChildProcess | undefined;
let port: number;

async function freePort() {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not reserve a local port.');
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return address.port;
}

async function startServer() {
  child = spawn(process.execPath, [path.resolve('node_modules/tsx/dist/cli.mjs'), 'src/server.ts'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(port), STATE_DIR: path.join(scratch!, 'state'), DATA_DIR: path.resolve('data') },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout?.on('data', chunk => { output += String(chunk); });
  child.stderr?.on('data', chunk => { output += String(chunk); });
  await Promise.race([
    new Promise<void>((resolve, reject) => {
      const check = () => output.includes('listening on port') && resolve();
      child!.stdout?.on('data', check);
      child!.stderr?.on('data', check);
      child!.once('error', reject);
      child!.once('exit', code => reject(new Error(`Server exited ${code}: ${output}`)));
    }),
    new Promise<void>((_, reject) => setTimeout(() => reject(new Error(`Server startup timed out: ${output}`)), 5000))
  ]);
}

async function stopServer() {
  if (!child || child.exitCode !== null) return;
  const exit = once(child, 'exit');
  child.kill('SIGTERM');
  await Promise.race([exit, new Promise(resolve => setTimeout(resolve, 3000))]);
  child = undefined;
}

afterEach(async () => {
  await stopServer();
  if (scratch) await fs.rm(scratch, { recursive: true, force: true });
});

it('persists a session mutation and its action record across an actual server restart', async () => {
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'alcovia-server-restart-'));
  port = await freePort();
  await startServer();

  const base = `http://127.0.0.1:${port}`;
  const moved = await fetch(`${base}/tools/reschedule_session`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ caller_id: 'P014', role: 'parent', args: { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' } })
  });
  expect(moved.status).toBe(200);
  await stopServer();
  await startServer();

  const listed = await fetch(`${base}/tools/list_sessions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ caller_id: 'P014', role: 'parent', args: { student_id: 'ST014' } })
  });
  const body = await listed.json() as any;
  expect(body.data.sessions.find((session: any) => session.session_id === 'S005').start).toBe('2026-12-28T17:30:00+05:30');
  const actions = (await fs.readFile(path.join(scratch!, 'state', 'actions_log.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(actions).toHaveLength(1);
  expect(actions[0]).toMatchObject({
    id: 'A-0001', type: 'reschedule_session', at: '2026-12-21T10:00:00+05:30', month: '2026-12',
    caller_id: 'P014', role: 'parent', student_id: 'ST014', session_id: 'S005',
    old_datetime: '2026-12-29T16:30:00+05:30', new_datetime: '2026-12-28T17:30:00+05:30'
  });
}, 15000);
