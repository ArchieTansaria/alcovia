import { afterEach, beforeEach, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { createApp } from '../src/app.js';

let scratch: string;
let app: any;
let store: any;
beforeEach(async () => {
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'alcovia-reschedule-months-'));
  ({ app, store } = await createApp({ stateDir: scratch }));
});
afterEach(async () => { await fs.rm(scratch, { recursive: true, force: true }); });

it('counts only successful reschedules in each meta-clock month', async () => {
  const call = (new_datetime: string) => request(app).post('/tools/reschedule_session').send({
    caller_id: 'P014', role: 'parent', args: { session_id: 'S005', new_datetime }
  });

  expect((await call('2027-01-10T17:30:00+05:30')).status).toBe(200);
  const failed = await call('2026-12-20T17:30:00+05:30');
  expect(failed.status).toBe(400);
  expect(failed.body.error.code).toBe('invalid_request');
  expect((await fs.readFile(path.join(scratch, 'actions_log.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(1);

  expect((await call('2027-01-11T17:30:00+05:30')).status).toBe(200);
  expect((await call('2027-01-12T17:30:00+05:30')).status).toBe(200);
  expect((await call('2027-01-13T17:30:00+05:30')).body.error.code).toBe('needs_clarification');

  // Advance only the dataset reference clock; the original data file is untouched.
  store.data.meta.now = '2027-01-01T00:00:00+05:30';
  expect((await call('2027-01-13T17:30:00+05:30')).status).toBe(200);
  expect((await call('2027-01-14T17:30:00+05:30')).status).toBe(200);
  expect((await call('2027-01-15T17:30:00+05:30')).status).toBe(200);
  const fourthJanuaryAttempt = await call('2027-01-16T17:30:00+05:30');
  expect(fourthJanuaryAttempt.status).toBe(409);
  expect(fourthJanuaryAttempt.body.error.code).toBe('needs_clarification');

  const actions = (await fs.readFile(path.join(scratch, 'actions_log.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(actions.map((action: any) => action.month)).toEqual(['2026-12', '2026-12', '2026-12', '2027-01', '2027-01', '2027-01']);
});
