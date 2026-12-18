import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { createApp } from '../src/app.js';

let scratch: string;
afterEach(async () => { if (scratch) await fs.rm(scratch, { recursive: true, force: true }); });

async function copiedDataset() {
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'alcovia-data-fixture-'));
  const dataDir = path.join(scratch, 'data');
  await fs.cp(path.resolve('data'), dataDir, { recursive: true });
  return { dataDir, stateDir: path.join(scratch, 'state') };
}

it('keeps dangling parent, coach, progress, and session references out of authorized scopes', async () => {
  const { dataDir, stateDir } = await copiedDataset();
  const edit = async (file: string, mutate: (rows: any[]) => void) => {
    const p = path.join(dataDir, file);
    const rows = JSON.parse(await fs.readFile(p, 'utf8'));
    mutate(rows);
    await fs.writeFile(p, JSON.stringify(rows, null, 2));
  };
  await edit('parents.json', rows => rows.find((x: any) => x.parent_id === 'P001').student_ids.push('ST999'));
  await edit('coaches.json', rows => rows.find((x: any) => x.coach_id === 'C01').student_ids.push('ST999'));
  await edit('progress_logs.json', rows => rows.push(
    { log_id: 'L-INVALID', student_id: 'ST999', date: '2026-12-01', text: 'orphan', logged_by: 'C99' },
    { log_id: 'L-BAD-DATE', student_id: 'ST001', date: '31/02/2026', text: 'unparseable', logged_by: 'C01' }
  ));
  await edit('sessions.json', rows => rows.push({ session_id: 'S-INVALID', student_id: 'ST999', mentor_id: 'M01', mentor_name: 'Test', type: 'mentor_1on1', start: '2026-12-22T10:00:00+05:30', duration_min: 45, status: 'scheduled', internal_note: '', summary_for_family: '' }));
  const { app } = await createApp({ dataDir, stateDir });

  const students = await request(app).post('/tools/list_students').send({ caller_id: 'P001', role: 'parent', args: {} });
  expect(students.body.data.students.map((x: any) => x.student_id)).toEqual(['ST001']);
  const roadmap = await request(app).post('/tools/get_roadmap').send({ caller_id: 'P001', role: 'parent', args: { student_id: 'ST999' } });
  expect(roadmap.status).toBe(404);
  const sessions = await request(app).post('/tools/list_sessions').send({ caller_id: 'ST001', role: 'teen', args: { student_id: 'ST001' } });
  expect(sessions.body.data.sessions.some((x: any) => x.session_id === 'S-INVALID')).toBe(false);
  const progress = await request(app).post('/tools/get_progress').send({ caller_id: 'ST001', role: 'teen', args: { student_id: 'ST001' } });
  expect(progress.body.data.entries.some((x: any) => x.log_id === 'L-INVALID')).toBe(false);
  expect(progress.body.data.entries.some((x: any) => x.log_id === 'L-BAD-DATE')).toBe(false);
});

it('returns safe empty results for empty collections and clarifies absent roadmaps', async () => {
  const { dataDir, stateDir } = await copiedDataset();
  for (const file of ['sessions.json', 'progress_logs.json', 'faqs.json', 'roadmaps.json']) await fs.writeFile(path.join(dataDir, file), '[]');
  const { app } = await createApp({ dataDir, stateDir });
  const sessions = await request(app).post('/tools/list_sessions').send({ caller_id: 'ST001', role: 'teen', args: { student_id: 'ST001' } });
  const progress = await request(app).post('/tools/get_progress').send({ caller_id: 'ST001', role: 'teen', args: { student_id: 'ST001' } });
  const faqs = await request(app).post('/tools/search_faqs').send({ caller_id: 'ST001', role: 'teen', args: { query: 'session' } });
  const roadmap = await request(app).post('/tools/get_roadmap').send({ caller_id: 'ST001', role: 'teen', args: { student_id: 'ST001' } });
  expect(sessions.body.data.sessions).toEqual([]);
  expect(progress.body.data.entries).toEqual([]);
  expect(faqs.body.data.results).toEqual([]);
  expect(roadmap.status).toBe(409);
  expect(roadmap.body.error.code).toBe('needs_clarification');
});

it('clarifies duplicate roadmap records instead of selecting one', async () => {
  const { dataDir, stateDir } = await copiedDataset();
  const p = path.join(dataDir, 'roadmaps.json');
  const rows = JSON.parse(await fs.readFile(p, 'utf8'));
  rows.push(structuredClone(rows.find((x: any) => x.student_id === 'ST001')));
  await fs.writeFile(p, JSON.stringify(rows, null, 2));
  const { app } = await createApp({ dataDir, stateDir });
  const response = await request(app).post('/tools/get_roadmap').send({ caller_id: 'ST001', role: 'teen', args: { student_id: 'ST001' } });
  expect(response.status).toBe(409);
  expect(response.body.error.code).toBe('needs_clarification');
});

it('treats missing optional session notes as family-safe null summaries', async () => {
  const { dataDir, stateDir } = await copiedDataset();
  const p = path.join(dataDir, 'sessions.json');
  const rows = JSON.parse(await fs.readFile(p, 'utf8'));
  const session = rows.find((x: any) => x.session_id === 'S001');
  delete session.internal_note;
  delete session.summary_for_family;
  await fs.writeFile(p, JSON.stringify(rows, null, 2));
  const { app } = await createApp({ dataDir, stateDir });
  const response = await request(app).post('/tools/list_sessions').send({ caller_id: 'ST001', role: 'teen', args: { student_id: 'ST001' } });
  expect(response.status).toBe(200);
  expect(response.body.data.sessions.find((x: any) => x.session_id === 'S001').summary).toBeNull();
  expect(JSON.stringify(response.body)).not.toContain('internal_note');
});

it('normalizes L010 casing and mixed DD/MM/YYYY dates on the real dataset', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'alcovia-real-data-'));
  try {
    const { app } = await createApp({ stateDir });
    const response = await request(app).post('/tools/get_progress').send({ caller_id: 'ST003', role: 'teen', args: { student_id: 'ST003', from: '2026-11-02', to: '2026-11-02' } });
    expect(response.status).toBe(200);
    expect(response.body.data.entries).toEqual([{ log_id: 'L010', student_id: 'ST003', date: '2026-11-02', text: 'Updated the project board and closed two tasks.' }]);
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

it('reinitializes invalid or missing runtime state without retaining orphaned action records', async () => {
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'alcovia-runtime-recovery-'));
  const stateDir = path.join(scratch, 'runtime');
  await fs.mkdir(stateDir);
  await fs.writeFile(path.join(stateDir, 'state.json'), '{broken json');
  await fs.writeFile(path.join(stateDir, 'actions_log.jsonl'), '{"id":"A-OLD","task_id":"T-0099"}\n');
  const { app, store } = await createApp({ stateDir });
  const response = await request(app).post('/tools/list_students').send({ caller_id: 'P001', role: 'parent', args: {} });
  expect(response.status).toBe(200);
  expect(response.body.data.students[0].student_id).toBe('ST001');
  expect(store.data.actions).toHaveLength(0);
  expect(await fs.readFile(path.join(stateDir, 'actions_log.jsonl'), 'utf8')).toBe('');

  const missingDir = path.join(scratch, 'missing-runtime');
  const fresh = await createApp({ stateDir: missingDir });
  expect(fresh.store.data.students).toHaveLength(15);
  expect(await fs.readFile(path.join(missingDir, 'actions_log.jsonl'), 'utf8')).toBe('');
});

it('recovers from a parseable but structurally corrupted runtime snapshot', async () => {
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'alcovia-runtime-shape-'));
  const stateDir = path.join(scratch, 'runtime');
  await fs.mkdir(stateDir);
  await fs.writeFile(path.join(stateDir, 'state.json'), JSON.stringify({ students: 'not-an-array', sessions: [] }));
  const { app } = await createApp({ stateDir });
  const response = await request(app).post('/tools/list_students').send({ caller_id: 'P001', role: 'parent', args: {} });
  expect(response.status).toBe(200);
  expect(response.body.data.students[0].student_id).toBe('ST001');
});

it('rejects an invalid runtime timezone and restores the dataset clock', async () => {
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'alcovia-runtime-timezone-'));
  const stateDir = path.join(scratch, 'runtime');
  await fs.mkdir(stateDir);
  const snapshot: any = {};
  for (const name of ['students', 'parents', 'coaches', 'roadmaps', 'sessions', 'progress_logs', 'faqs', 'meta']) {
    snapshot[name] = JSON.parse(await fs.readFile(path.resolve(`data/${name}.json`), 'utf8'));
  }
  snapshot.meta.timezone = 'Mars/Olympus';
  snapshot.actions = [];
  await fs.writeFile(path.join(stateDir, 'state.json'), JSON.stringify(snapshot));
  const { store } = await createApp({ stateDir });
  expect(store.data.meta.timezone).toBe('Asia/Kolkata');
  expect(store.data.meta.now).toBe('2026-12-21T10:00:00+05:30');
});

it('rebuilds a missing action log from the persisted state during startup', async () => {
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'alcovia-runtime-log-recovery-'));
  const stateDir = path.join(scratch, 'runtime');
  const first = await createApp({ stateDir });
  const action = await request(first.app).post('/tools/log_feedback').send({ caller_id: 'ST010', role: 'teen', args: { student_id: 'ST010', text: 'Persisted before log removal.' } });
  expect(action.status).toBe(200);
  const originalActions = structuredClone(first.store.data.actions);
  await fs.rm(path.join(stateDir, 'actions_log.jsonl'));

  const restarted = await createApp({ stateDir });
  expect(restarted.store.data.actions).toEqual(originalActions);
  const lines = (await fs.readFile(path.join(stateDir, 'actions_log.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(lines).toEqual(originalActions);
});
