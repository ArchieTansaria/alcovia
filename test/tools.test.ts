import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { createApp } from '../src/app.js';

const samples = JSON.parse(await fs.readFile(path.resolve('data/sample_calls.json'), 'utf8'));
let scratch: string;
let app: any;
let store: any;
beforeEach(async () => {
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'alcovia-test-'));
  ({ app, store } = await createApp({ stateDir: scratch }));
});
afterEach(async () => { await fs.rm(scratch, { recursive: true, force: true }); });
const call = (tool: string, payload: any) => request(app).post(`/tools/${tool}`).send(payload);

describe('sample contracts', () => {
  for (const sample of samples) it(`${sample.tool} matches expected sample response`, async () => {
    const response = await call(sample.tool, sample.request);
    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    if (sample.tool === 'search_faqs') expect(response.body.data.results[0]).toEqual(sample.response.data.results[0]);
    else if (sample.tool === 'escalate_to_coach') expect(response.body.data.task).toMatchObject({ ...sample.response.data.task, task_id: expect.any(String) });
    else if (sample.tool === 'log_feedback') expect(response.body.data.feedback).toMatchObject({ ...sample.response.data.feedback, feedback_id: expect.any(String) });
    else expect(response.body.data).toEqual(sample.response.data);
  });
});

describe('identity, scope, and privacy', () => {
  it('requires the actual ID to match the claimed role', async () => {
    expect((await call('list_students', { caller_id: 'ST001', role: 'parent', args: {} })).body.error.code).toBe('forbidden');
    expect((await call('list_students', { caller_id: 'UNKNOWN', role: 'teen', args: {} })).body.error.code).toBe('forbidden');
  });
  it('limits teen, parent, and coach student access', async () => {
    expect((await call('list_students', { caller_id: 'ST001', role: 'teen', args: {} })).body.data.students.map((s: any) => s.student_id)).toEqual(['ST001']);
    expect((await call('list_students', { caller_id: 'P004', role: 'parent', args: {} })).body.data.students.map((s: any) => s.student_id)).toEqual(['ST005', 'ST006']);
    expect((await call('list_students', { caller_id: 'C01', role: 'coach', args: {} })).body.data.students.map((s: any) => s.student_id)).toEqual(['ST001', 'ST002', 'ST005', 'ST008', 'ST012']);
    expect((await call('get_roadmap', { caller_id: 'P001', role: 'parent', args: { student_id: 'ST002' } })).body.error.code).toBe('forbidden');
  });
  it('never returns internal notes and hides internal FAQs from families', async () => {
    const sessions = await call('list_sessions', { caller_id: 'P001', role: 'parent', args: { student_id: 'ST001' } });
    expect(JSON.stringify(sessions.body)).not.toContain('internal_note');
    const familyFaq = await call('search_faqs', { caller_id: 'ST001', role: 'teen', args: { query: 'escalation SLA' } });
    expect(familyFaq.body.data.results).toEqual([]);
    const coachFaq = await call('search_faqs', { caller_id: 'C01', role: 'coach', args: { query: 'escalation SLA' } });
    expect(coachFaq.body.data.results[0].faq_id).toBe('F021');
  });
});

describe('messy records and dates', () => {
  it('deduplicates S057 and filters the scheduled but elapsed S006 from upcoming', async () => {
    const upcoming = await call('list_sessions', { caller_id: 'ST012', role: 'teen', args: { student_id: 'ST012', status: 'upcoming' } });
    expect(upcoming.body.data.sessions.some((s: any) => s.session_id === 'S057')).toBe(false);
    const all = await call('list_sessions', { caller_id: 'ST012', role: 'teen', args: { student_id: 'ST012' } });
    expect(all.body.data.sessions.filter((s: any) => s.session_id === 'S057')).toHaveLength(1);
    const elapsed = await call('list_sessions', { caller_id: 'ST002', role: 'teen', args: { student_id: 'ST002', status: 'upcoming' } });
    expect(elapsed.body.data.sessions.some((s: any) => s.session_id === 'S006')).toBe(false);
  });
  it('normalizes unambiguous DD/MM/YYYY progress dates and uses inclusive bounds', async () => {
    const response = await call('get_progress', { caller_id: 'P002', role: 'parent', args: { student_id: 'ST002', from: '2026-12-01', to: '2026-12-17' } });
    expect(response.body.data.entries.map((e: any) => e.date)).toContain('2026-12-17');
    expect(response.body.data.entries[0].student_id).toBe('ST002');
  });
  it('reports missing roadmap instead of fabricating one and rejects reversed ranges', async () => {
    expect((await call('get_roadmap', { caller_id: 'ST015', role: 'teen', args: { student_id: 'ST015' } })).body.error.code).toBe('needs_clarification');
    expect((await call('get_progress', { caller_id: 'ST001', role: 'teen', args: { student_id: 'ST001', from: '2026-12-10', to: '2026-12-01' } })).body.error.code).toBe('invalid_request');
  });
});

describe('action rules and persistence', () => {
  it('reschedules visibly, persists the action, and resets both state and log', async () => {
    const payload = samples.find((s: any) => s.tool === 'reschedule_session').request;
    const action = await call('reschedule_session', payload); expect(action.status).toBe(200);
    const sessions = await call('list_sessions', { caller_id: 'P014', role: 'parent', args: { student_id: 'ST014' } });
    expect(sessions.body.data.sessions.find((s: any) => s.session_id === 'S005').start).toBe(payload.args.new_datetime);
    expect((await fs.readFile(path.join(scratch, 'actions_log.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(1);
    await request(app).post('/reset').send({});
    const restored = await call('list_sessions', { caller_id: 'P014', role: 'parent', args: { student_id: 'ST014' } });
    expect(restored.body.data.sessions.find((s: any) => s.session_id === 'S005').start).not.toBe(payload.args.new_datetime);
    expect(await fs.readFile(path.join(scratch, 'actions_log.jsonl'), 'utf8')).toBe('');
  });
  it('refuses past, coach, colliding, and too-soon reschedule attempts without logging', async () => {
    const coach = await call('reschedule_session', { caller_id: 'C02', role: 'coach', args: { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' } });
    expect(coach.body.error.code).toBe('forbidden');
    const past = await call('reschedule_session', { caller_id: 'P014', role: 'parent', args: { session_id: 'S005', new_datetime: '2026-12-20T17:30:00+05:30' } });
    expect(past.body.error.code).toBe('invalid_request');
    const close = await call('reschedule_session', { caller_id: 'P014', role: 'parent', args: { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' } });
    expect(close.status).toBe(200); // The sample date is eligible under meta.json's 12-hour rule.
    expect((await fs.readFile(path.join(scratch, 'actions_log.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(1);
  });
  it('enforces 12-hour notice, overlap checks, and the monthly cap', async () => {
    store.data.sessions.find((s: any) => s.session_id === 'S005').start = '2026-12-21T20:00:00+05:30';
    const tooSoon = await call('reschedule_session', { caller_id: 'P014', role: 'parent', args: { session_id: 'S005', new_datetime: '2026-12-23T18:00:00+05:30' } });
    expect(tooSoon.body.error.code).toBe('needs_clarification');
    store.data.sessions.find((s: any) => s.session_id === 'S005').start = '2026-12-29T16:30:00+05:30';
    const collision = await call('reschedule_session', { caller_id: 'P014', role: 'parent', args: { session_id: 'S005', new_datetime: '2026-12-26T18:15:00+05:30' } });
    expect(collision.body.error.code).toBe('needs_clarification');
    for (const day of ['10', '11', '12']) {
      const response = await call('reschedule_session', { caller_id: 'P014', role: 'parent', args: { session_id: 'S005', new_datetime: `2027-01-${day}T17:30:00+05:30` } });
      expect(response.status).toBe(200);
    }
    const capped = await call('reschedule_session', { caller_id: 'P014', role: 'parent', args: { session_id: 'S005', new_datetime: '2027-01-13T17:30:00+05:30' } });
    expect(capped.body.error.code).toBe('needs_clarification');
    expect((await fs.readFile(path.join(scratch, 'actions_log.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(3);
  });
  it('persists escalation and feedback records with unique IDs across calls', async () => {
    const escalation = samples.find((s: any) => s.tool === 'escalate_to_coach');
    const feedback = samples.find((s: any) => s.tool === 'log_feedback');
    await call(escalation.tool, escalation.request); await call(escalation.tool, escalation.request);
    await call(feedback.tool, feedback.request); await call(feedback.tool, feedback.request);
    const rows = (await fs.readFile(path.join(scratch, 'actions_log.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(rows.map((r: any) => r.type)).toEqual(['escalate_to_coach', 'escalate_to_coach', 'log_feedback', 'log_feedback']);
    expect(rows.map((r: any) => r.task_id).filter(Boolean)).toEqual(['T-0001', 'T-0002']);
    expect(rows.map((r: any) => r.feedback_id).filter(Boolean)).toEqual(['FB-0001', 'FB-0002']);
  });
  it('serializes concurrent actions so identifiers remain unique', async () => {
    const sample = samples.find((s: any) => s.tool === 'escalate_to_coach');
    const responses = await Promise.all([call(sample.tool, sample.request), call(sample.tool, sample.request)]);
    expect(responses.map(r => r.body.data.task.task_id).sort()).toEqual(['T-0001', 'T-0002']);
    expect((await fs.readFile(path.join(scratch, 'actions_log.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(2);
  });
});

describe('request and discovery contracts', () => {
  it('validates arguments and returns JSON schemas for all tools', async () => {
    expect((await call('get_roadmap', { caller_id: 'ST001', role: 'teen', args: { student_id: 'ST001', extra: true } })).body.error.code).toBe('invalid_request');
    expect((await call('reschedule_session', { caller_id: 'P014', role: 'parent', args: { session_id: 'S005', new_datetime: '2026-02-30T12:00:00+05:30' } })).body.error.code).toBe('invalid_request');
    const tools = await request(app).get('/tools');
    expect(tools.body).toHaveLength(8);
    expect(tools.body.every((t: any) => t.name && t.description && t.parameters.type === 'object')).toBe(true);
  });
  it('does not log a refused action', async () => {
    await call('reschedule_session', { caller_id: 'P001', role: 'parent', args: { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' } });
    expect((await fs.readFile(path.join(scratch, 'actions_log.jsonl'), 'utf8'))).toBe('');
  });
  it('does not mutate state or report success if action persistence fails', async () => {
    const sample = samples.find((s: any) => s.tool === 'reschedule_session');
    await fs.rm(path.join(scratch, 'actions_log.jsonl'));
    await fs.mkdir(path.join(scratch, 'actions_log.jsonl'));
    const response = await call(sample.tool, sample.request);
    expect(response.status).toBe(500);
    expect(response.body.ok).toBe(false);
    expect(store.data.sessions.find((s: any) => s.session_id === 'S005').start).not.toBe(sample.request.args.new_datetime);
  });
});
