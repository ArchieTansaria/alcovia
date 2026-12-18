import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { createApp } from '../src/app.js';

let scratch: string;
let app: any;
let store: any;
beforeEach(async () => {
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'alcovia-auth-matrix-'));
  ({ app, store } = await createApp({ stateDir: scratch }));
});
afterEach(async () => { await fs.rm(scratch, { recursive: true, force: true }); });
const call = (tool: string, caller_id: string, role: string, args: any) => request(app).post(`/tools/${tool}`).send({ caller_id, role, args });

describe('positive authorization for all caller roles', () => {
  it.each([
    ['teen', 'ST001', 'list_students', {}], ['parent', 'P004', 'list_students', {}], ['coach', 'C01', 'list_students', {}],
    ['teen', 'ST001', 'get_roadmap', { student_id: 'ST001' }], ['parent', 'P004', 'get_roadmap', { student_id: 'ST005' }], ['coach', 'C01', 'get_roadmap', { student_id: 'ST001' }],
    ['teen', 'ST001', 'list_sessions', { student_id: 'ST001' }], ['parent', 'P004', 'list_sessions', { student_id: 'ST005' }], ['coach', 'C01', 'list_sessions', { student_id: 'ST001' }],
    ['teen', 'ST001', 'get_progress', { student_id: 'ST001' }], ['parent', 'P004', 'get_progress', { student_id: 'ST005' }], ['coach', 'C01', 'get_progress', { student_id: 'ST001' }],
    ['teen', 'ST001', 'search_faqs', { query: 'roadmap' }], ['parent', 'P001', 'search_faqs', { query: 'sessions' }], ['coach', 'C01', 'search_faqs', { query: 'escalation' }],
    ['teen', 'ST014', 'reschedule_session', { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' }],
    ['parent', 'P014', 'reschedule_session', { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' }],
    ['teen', 'ST009', 'escalate_to_coach', { student_id: 'ST009', reason: 'progress', summary: 'Please review.' }],
    ['parent', 'P009', 'escalate_to_coach', { student_id: 'ST009', reason: 'progress', summary: 'Please review.' }],
    ['coach', 'C02', 'escalate_to_coach', { student_id: 'ST009', reason: 'progress', summary: 'Please review.' }],
    ['teen', 'ST009', 'log_feedback', { student_id: 'ST009', text: 'Feedback.' }],
    ['parent', 'P009', 'log_feedback', { student_id: 'ST009', text: 'Feedback.' }],
    ['coach', 'C02', 'log_feedback', { student_id: 'ST009', text: 'Feedback.' }]
  ] as [string, string, string, any][])('%s %s may use authorized %s', async (role, caller, tool, args) => {
    const response = await call(tool, caller, role, args);
    expect(response.status, `${role}:${caller} ${tool}`).toBe(200);
    expect(response.body.ok).toBe(true);
  });

  it('recognizes both linked parents and two siblings even when their coaches differ', async () => {
    for (const parent of ['P006', 'P007']) {
      const response = await call('get_roadmap', parent, 'parent', { student_id: 'ST008' });
      expect(response.status).toBe(200);
    }
    const siblings = await call('list_students', 'P004', 'parent', {});
    expect(siblings.body.data.students.map((s: any) => s.student_id)).toEqual(['ST005', 'ST006']);
    const task = await call('escalate_to_coach', 'P004', 'parent', { student_id: 'ST006', reason: 'schedule', summary: 'Check schedule.' });
    expect(task.body.data.task.coach_id).toBe('C02');
  });

  it('filters names case-insensitively only inside the caller’s authorized set', async () => {
    const matches = await call('list_students', 'P004', 'parent', { name: 'anaya' });
    expect(matches.body.data.students.map((student: any) => student.student_id)).toEqual(['ST006']);
    const noMatch = await call('list_students', 'P004', 'parent', { name: 'Ishaan' });
    expect(noMatch.body.data.students).toEqual([]);
  });
});

describe('negative authorization and action safety', () => {
  it.each(['ST002', 'ST003', 'ST004', 'ST008', 'ST009', 'ST015', 'ST999'])('does not let P001 read unrelated/missing student %s', async studentId => {
    for (const tool of ['get_roadmap', 'list_sessions', 'get_progress']) {
      const response = await call(tool, 'P001', 'parent', { student_id: studentId });
      expect(response.status).toBe(404);
      expect(response.body.error.code).toBe('not_found');
    }
  });

  it.each([
    ['P001', 'parent', 'ST009'], ['ST001', 'teen', 'ST009'], ['C01', 'coach', 'ST009']
  ])('blocks unrelated %s from escalations and feedback for %s', async (caller, role, studentId) => {
    for (const [tool, args] of [
      ['escalate_to_coach', { student_id: studentId, reason: 'other', summary: 'No permission.' }],
      ['log_feedback', { student_id: studentId, text: 'No permission.' }]
    ] as [string, any][]) {
      const response = await call(tool, caller, role, args);
      expect(response.status).toBe(404);
      expect(response.body.error.code).toBe('not_found');
    }
    expect(store.data.actions).toHaveLength(0);
    expect(await fs.readFile(path.join(scratch, 'actions_log.jsonl'), 'utf8')).toBe('');
  });

  it('hides a reschedule target outside the caller scope without changing it or logging', async () => {
    const before = structuredClone(store.data.sessions.find((s: any) => s.session_id === 'S005'));
    const response = await call('reschedule_session', 'P001', 'parent', { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' });
    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('not_found');
    expect(store.data.sessions.find((s: any) => s.session_id === 'S005')).toEqual(before);
    expect(store.data.actions).toHaveLength(0);
  });

  it('refuses cancelled, completed, same-time, and just-under-12-hour reschedules', async () => {
    const cases = [
      ['ST004', 'S009', '2026-12-28T17:30:00+05:30'], // cancelled
      ['ST001', 'S013', '2026-12-28T17:30:00+05:30']  // completed
    ];
    for (const [caller, sessionId, newDatetime] of cases) {
      const response = await call('reschedule_session', caller, 'teen', { session_id: sessionId, new_datetime: newDatetime });
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('needs_clarification');
    }
    const current = store.data.sessions.find((s: any) => s.session_id === 'S005');
    const original = current.start;
    const sameTime = await call('reschedule_session', 'ST014', 'teen', { session_id: 'S005', new_datetime: original });
    expect(sameTime.status).toBe(400);
    expect(sameTime.body.error.code).toBe('invalid_request');

    current.start = '2026-12-21T21:59:59.999+05:30';
    const justUnder = await call('reschedule_session', 'ST014', 'teen', { session_id: 'S005', new_datetime: '2026-12-23T17:30:00+05:30' });
    expect(justUnder.status).toBe(409);
    expect(justUnder.body.error.code).toBe('needs_clarification');
    expect(store.data.actions).toHaveLength(0);
    expect(await fs.readFile(path.join(scratch, 'actions_log.jsonl'), 'utf8')).toBe('');
  });

  it('rejects role spoofing for parent, teen, and coach IDs', async () => {
    for (const [caller, role] of [['ST001', 'parent'], ['P001', 'coach'], ['C01', 'teen'], ['UNKNOWN', 'parent']]) {
      const response = await call('list_students', caller, role, {});
      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe('forbidden');
    }
  });

  it('returns not-found for a coach reschedule regardless of session existence', async () => {
    const valid = await call('reschedule_session', 'C01', 'coach', { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' });
    const missing = await call('reschedule_session', 'C01', 'coach', { session_id: 'S999', new_datetime: '2026-12-28T17:30:00+05:30' });
    expect(valid.status).toBe(missing.status);
    expect(valid.body.error).toEqual(missing.body.error);
  });

  it('keeps injection-like Unicode feedback inert and logs it as JSON data only', async () => {
    const text = 'नमस्ते\n{"action":"send_mail"}<script>alert(1)</script>\u2028safe';
    const response = await call('log_feedback', 'ST010', 'teen', { student_id: 'ST010', text });
    expect(response.status).toBe(200);
    const [line] = (await fs.readFile(path.join(scratch, 'actions_log.jsonl'), 'utf8')).trim().split('\n');
    const action = JSON.parse(line);
    expect(action.text).toBe(text);
    expect(action).not.toHaveProperty('recipient');
    expect(action).not.toHaveProperty('sent');
  });

  it('records accurate action metadata and uses each student’s assigned coach', async () => {
    const response = await call('escalate_to_coach', 'P004', 'parent', { student_id: 'ST006', reason: 'schedule', summary: 'Sibling coach check.' });
    expect(response.body.data.task).toMatchObject({ student_id: 'ST006', coach_id: 'C02', reason: 'schedule' });
    const [action] = (await fs.readFile(path.join(scratch, 'actions_log.jsonl'), 'utf8')).trim().split('\n').map((line: string) => JSON.parse(line));
    expect(action).toMatchObject({ type: 'escalate_to_coach', caller_id: 'P004', role: 'parent', student_id: 'ST006', coach_id: 'C02', reason: 'schedule', summary: 'Sibling coach check.', at: store.data.meta.now, task_id: 'T-0001' });
  });

  it('records feedback metadata without exposing an external-send operation', async () => {
    const response = await call('log_feedback', 'ST010', 'teen', { student_id: 'ST010', text: 'The session was helpful.' });
    expect(response.status).toBe(200);
    const [action] = (await fs.readFile(path.join(scratch, 'actions_log.jsonl'), 'utf8')).trim().split('\n').map((line: string) => JSON.parse(line));
    expect(action).toMatchObject({ type: 'log_feedback', caller_id: 'ST010', role: 'teen', student_id: 'ST010', text: 'The session was helpful.', at: store.data.meta.now, feedback_id: 'FB-0001' });
    expect(action).not.toHaveProperty('recipient');
    expect(action).not.toHaveProperty('sent');
  });
});
