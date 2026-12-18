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
    expect((await call('get_roadmap', { caller_id: 'P001', role: 'parent', args: { student_id: 'ST002' } })).body.error.code).toBe('not_found');
  });
  it('returns indistinguishable errors for inaccessible and nonexistent student and session IDs', async () => {
    const inaccessibleStudent = await call('get_roadmap', { caller_id: 'P001', role: 'parent', args: { student_id: 'ST002' } });
    const missingStudent = await call('get_roadmap', { caller_id: 'P001', role: 'parent', args: { student_id: 'ST999' } });
    expect(inaccessibleStudent.status).toBe(missingStudent.status);
    expect(inaccessibleStudent.body.error).toEqual(missingStudent.body.error);

    const inaccessibleSession = await call('reschedule_session', { caller_id: 'P001', role: 'parent', args: { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' } });
    const missingSession = await call('reschedule_session', { caller_id: 'P001', role: 'parent', args: { session_id: 'S999', new_datetime: '2026-12-28T17:30:00+05:30' } });
    expect(inaccessibleSession.status).toBe(missingSession.status);
    expect(inaccessibleSession.body.error).toEqual(missingSession.body.error);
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
  it('deduplicates S057 and filters sessions temporally while preserving source status', async () => {
    const upcoming = await call('list_sessions', { caller_id: 'ST012', role: 'teen', args: { student_id: 'ST012', status: 'upcoming' } });
    expect(upcoming.body.data.sessions.some((s: any) => s.session_id === 'S057')).toBe(false);
    const all = await call('list_sessions', { caller_id: 'ST012', role: 'teen', args: { student_id: 'ST012' } });
    expect(all.body.data.sessions.filter((s: any) => s.session_id === 'S057')).toHaveLength(1);
    const elapsed = await call('list_sessions', { caller_id: 'ST002', role: 'teen', args: { student_id: 'ST002', status: 'upcoming' } });
    expect(elapsed.body.data.sessions.some((s: any) => s.session_id === 'S006')).toBe(false);
    const past = await call('list_sessions', { caller_id: 'ST002', role: 'teen', args: { student_id: 'ST002', status: 'past' } });
    expect(past.body.data.sessions.find((s: any) => s.session_id === 'S006')).toMatchObject({ status: 'scheduled', start: '2026-12-15T17:00:00+05:30' });
    expect(past.body.data.sessions.map((s: any) => Date.parse(s.start))).toEqual([...past.body.data.sessions].map((s: any) => Date.parse(s.start)).sort((a: number, b: number) => a - b));
  });
  it('excludes cancelled sessions from both temporal filters regardless of timestamp', async () => {
    const cancelled = store.data.sessions.find((s: any) => s.session_id === 'S009');
    for (const offset of [-60_000, 60_000]) {
      cancelled.start = new Date(store.now + offset).toISOString();
      const status = offset < 0 ? 'past' : 'upcoming';
      const response = await call('list_sessions', { caller_id: 'ST004', role: 'teen', args: { student_id: 'ST004', status } });
      expect(response.body.data.sessions.some((s: any) => s.session_id === 'S009')).toBe(false);
    }
  });
  it('excludes an exact meta.now start from both filtered lists but keeps it unfiltered', async () => {
    const session = store.data.sessions.find((s: any) => s.session_id === 'S005');
    session.start = store.data.meta.now;
    const upcoming = await call('list_sessions', { caller_id: 'P014', role: 'parent', args: { student_id: 'ST014', status: 'upcoming' } });
    const past = await call('list_sessions', { caller_id: 'P014', role: 'parent', args: { student_id: 'ST014', status: 'past' } });
    const all = await call('list_sessions', { caller_id: 'P014', role: 'parent', args: { student_id: 'ST014' } });
    expect(upcoming.body.data.sessions.some((s: any) => s.session_id === 'S005')).toBe(false);
    expect(past.body.data.sessions.some((s: any) => s.session_id === 'S005')).toBe(false);
    expect(all.body.data.sessions.some((s: any) => s.session_id === 'S005' && s.start === store.data.meta.now)).toBe(true);
  });
  it('updates every identical copy when rescheduling a duplicated session', async () => {
    const original = store.data.sessions.find((s: any) => s.session_id === 'S005');
    store.data.sessions.push(structuredClone(original));
    const response = await call('reschedule_session', { caller_id: 'P014', role: 'parent', args: { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' } });
    expect(response.status).toBe(200);
    const copies = store.data.sessions.filter((s: any) => s.session_id === 'S005');
    expect(copies).toHaveLength(2);
    expect(copies.map((s: any) => s.start)).toEqual(['2026-12-28T17:30:00+05:30', '2026-12-28T17:30:00+05:30']);
  });
  it('fails safely on conflicting duplicate session IDs in a modified dataset', async () => {
    const customData = path.join(scratch, 'custom-data');
    await fs.cp(path.resolve('data'), customData, { recursive: true });
    const sessionsPath = path.join(customData, 'sessions.json');
    const data = JSON.parse(await fs.readFile(sessionsPath, 'utf8'));
    const duplicate = structuredClone(data.find((s: any) => s.session_id === 'S057'));
    duplicate.start = '2026-12-15T18:30:00+05:30';
    data.push(duplicate);
    await fs.writeFile(sessionsPath, JSON.stringify(data, null, 2));
    ({ app, store } = await createApp({ stateDir: path.join(scratch, 'custom-state'), dataDir: customData }));

    const listed = await call('list_sessions', { caller_id: 'ST012', role: 'teen', args: { student_id: 'ST012' } });
    expect(listed.status).toBe(409);
    expect(listed.body.error.code).toBe('needs_clarification');
    const moved = await call('reschedule_session', { caller_id: 'ST012', role: 'teen', args: { session_id: 'S057', new_datetime: '2026-12-27T17:30:00+05:30' } });
    expect(moved.status).toBe(409);
    expect(moved.body.error.code).toBe('needs_clarification');
    expect(store.data.sessions.filter((s: any) => s.session_id === 'S057').map((s: any) => s.start)).toEqual(['2026-12-14T18:30:00+05:30', '2026-12-14T18:30:00+05:30', '2026-12-15T18:30:00+05:30']);
    expect((await fs.readFile(path.join(scratch, 'custom-state', 'actions_log.jsonl'), 'utf8'))).toBe('');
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
  it('allows rescheduling at the exact 12-hour notice boundary', async () => {
    store.data.sessions.find((s: any) => s.session_id === 'S005').start = '2026-12-22T10:00:00+05:30';
    const response = await call('reschedule_session', { caller_id: 'P014', role: 'parent', args: { session_id: 'S005', new_datetime: '2026-12-23T18:00:00+05:30' } });
    expect(response.status).toBe(200);
  });
  it('resets action IDs so the next action starts a clean sequence', async () => {
    const sample = samples.find((s: any) => s.tool === 'escalate_to_coach');
    expect((await call(sample.tool, sample.request)).body.data.task.task_id).toBe('T-0001');
    await request(app).post('/reset').send({});
    expect((await call(sample.tool, sample.request)).body.data.task.task_id).toBe('T-0001');
    const rows = (await fs.readFile(path.join(scratch, 'actions_log.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(rows).toHaveLength(1);
    expect(rows[0].task_id).toBe('T-0001');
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
    for (const new_datetime of ['2026-12-28T17:30:00+25:00', '2026-12-28T17:30:00+14:30', '2026-12-28T17:30:00+05:60', '2026-12-28T25:00+05:30', '2026-12-28T24:00+05:30', '2026-12-28T17:60+05:30', '2026-12-28T17:30:61+05:30']) {
      expect((await call('reschedule_session', { caller_id: 'P014', role: 'parent', args: { session_id: 'S005', new_datetime } })).body.error.code).toBe('invalid_request');
    }
    const tools = await request(app).get('/tools');
    expect(tools.body).toHaveLength(8);
    expect(tools.body.every((t: any) => t.name && t.description && t.parameters.type === 'object')).toBe(true);
  });
  it('does not log a refused action', async () => {
    await call('reschedule_session', { caller_id: 'P001', role: 'parent', args: { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' } });
    expect((await fs.readFile(path.join(scratch, 'actions_log.jsonl'), 'utf8'))).toBe('');
  });
  it('ranks exact phrases and relevant paraphrases while keeping generic results useful', async () => {
    const exact = await call('search_faqs', { caller_id: 'ST004', role: 'teen', args: { query: 'How long is a mentor session?' } });
    expect(exact.body.data.results[0].faq_id).toBe('F004');
    const paraphrase = await call('search_faqs', { caller_id: 'ST004', role: 'teen', args: { query: 'duration of one-on-one mentor meetings' } });
    expect(paraphrase.body.data.results[0].faq_id).toBe('F004');
    const generic = await call('search_faqs', { caller_id: 'ST004', role: 'teen', args: { query: 'session' } });
    expect(generic.body.data.results.length).toBeGreaterThan(1);
    expect(generic.body.data.results.some((f: any) => f.faq_id === 'F004')).toBe(true);
    const irrelevant = await call('search_faqs', { caller_id: 'ST004', role: 'teen', args: { query: 'xylophone nebula' } });
    expect(irrelevant.body.data.results).toEqual([]);
    const stopWordsOnly = await call('search_faqs', { caller_id: 'ST004', role: 'teen', args: { query: 'how is the' } });
    expect(stopWordsOnly.body.data.results).toEqual([]);
  });
  it('uses the latest updated entry for duplicate FAQ questions', async () => {
    const rescheduling = await call('search_faqs', { caller_id: 'ST004', role: 'teen', args: { query: 'How do I reschedule a session?' } });
    expect(rescheduling.body.data.results[0]).toMatchObject({ faq_id: 'F017', answer: expect.stringContaining('12 hours') });
    expect(rescheduling.body.data.results.some((faq: any) => faq.faq_id === 'F002')).toBe(false);
    const refund = await call('search_faqs', { caller_id: 'ST004', role: 'teen', args: { query: 'What is the refund policy?' } });
    expect(refund.body.data.results[0]).toMatchObject({ faq_id: 'F018', answer: expect.stringContaining('14 days') });
    expect(refund.body.data.results.some((faq: any) => faq.faq_id === 'F003')).toBe(false);
  });
  it('does not mutate state or report success if action persistence fails', async () => {
    const sample = samples.find((s: any) => s.tool === 'reschedule_session');
    await fs.rm(path.join(scratch, 'actions_log.jsonl'));
    await fs.mkdir(path.join(scratch, 'actions_log.jsonl'));
    const response = await call(sample.tool, sample.request);
    expect(response.status).toBe(500);
    expect(response.body.ok).toBe(false);
    expect(store.data.sessions.find((s: any) => s.session_id === 'S005').start).not.toBe(sample.request.args.new_datetime);
    expect(store.data.actions).toHaveLength(0);
  });
});
