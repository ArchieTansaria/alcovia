import { afterEach, beforeEach, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { executeTool } from '../src/services.js';

let scratch: string;
let store: any;
beforeEach(async () => {
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'alcovia-service-boundary-'));
  ({ store } = await createApp({ stateDir: scratch }));
});
afterEach(async () => { await fs.rm(scratch, { recursive: true, force: true }); });

it('enforces identity, student scope, and role checks inside the service layer', async () => {
  await expect(executeTool(store, { caller_id: 'UNKNOWN', role: 'parent' }, 'get_roadmap', { student_id: 'ST001' }))
    .rejects.toMatchObject({ code: 'forbidden' });
  await expect(executeTool(store, { caller_id: 'P001', role: 'parent' }, 'get_progress', { student_id: 'ST002' }))
    .rejects.toMatchObject({ code: 'not_found' });
  await expect(executeTool(store, { caller_id: 'C02', role: 'coach' }, 'reschedule_session', { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' }))
    .rejects.toMatchObject({ code: 'forbidden' });
  expect(store.data.actions).toHaveLength(0);
  expect(await fs.readFile(path.join(scratch, 'actions_log.jsonl'), 'utf8')).toBe('');
});

it('commits a successful service-level escalation to the student’s actual coach', async () => {
  const result = await executeTool(store, { caller_id: 'P004', role: 'parent' }, 'escalate_to_coach', { student_id: 'ST006', reason: 'schedule', summary: 'Check appointment.' });
  expect(result.task).toMatchObject({ task_id: 'T-0001', student_id: 'ST006', coach_id: 'C02' });
  expect(store.data.actions).toHaveLength(1);
});
