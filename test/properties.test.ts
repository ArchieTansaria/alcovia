import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { createApp } from '../src/app.js';

let scratch: string;
let app: any;
let store: any;
const options = { seed: 20261219, numRuns: 30, endOnFailure: true };

beforeEach(async () => {
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'alcovia-properties-'));
  ({ app, store } = await createApp({ stateDir: scratch }));
});
afterEach(async () => { await fs.rm(scratch, { recursive: true, force: true }); });

describe('generated authorization and immutability invariants', () => {
  it('never discloses roadmaps for non-owned or nonexistent IDs to ST001', async () => {
    const ids = fc.oneof(
      fc.constantFrom(...Array.from({ length: 14 }, (_, i) => `ST${String(i + 2).padStart(3, '0')}`)),
      fc.string({ minLength: 1, maxLength: 32 }).filter(id => id.trim().length > 0 && id.trim() !== 'ST001')
    ).filter(id => id.trim() !== 'ST001');
    await fc.assert(fc.asyncProperty(ids, async studentId => {
      const response = await request(app).post('/tools/get_roadmap').send({ caller_id: 'ST001', role: 'teen', args: { student_id: studentId } });
      expect(response.status).toBe(404);
      expect(response.body.error).toEqual({ code: 'not_found', message: 'Student was not found.' });
    }), options);
  });

  it('leaves state and actions unchanged after generated inaccessible reschedule attempts', async () => {
    const sessionIds = fc.oneof(fc.constantFrom('S005', 'S067', 'S999'), fc.string({ minLength: 1, maxLength: 32 }).filter(id => id.trim().length > 0 && id.trim() !== 'S001'));
    const before = structuredClone(store.data);
    await fc.assert(fc.asyncProperty(sessionIds, fc.integer({ min: 1, max: 1000 }), async (sessionId, dayOffset) => {
      const newDate = new Date(store.now + dayOffset * 86_400_000).toISOString();
      const response = await request(app).post('/tools/reschedule_session').send({ caller_id: 'P001', role: 'parent', args: { session_id: sessionId, new_datetime: newDate } });
      expect(response.status).toBe(404);
      expect(response.body.error.code).toBe('not_found');
      expect(store.data).toEqual(before);
      expect(await fs.readFile(path.join(scratch, 'actions_log.jsonl'), 'utf8')).toBe('');
    }), { ...options, numRuns: 20 });
  });

  it('places generated session starts only in the matching temporal bucket', async () => {
    const boundary = store.now;
    await fc.assert(fc.asyncProperty(fc.integer({ min: -50000, max: 50000 }), async offsetMinutes => {
      const start = new Date(boundary + offsetMinutes * 60_000).toISOString();
      store.data.sessions.find((s: any) => s.session_id === 'S005').start = start;
      const upcoming = await request(app).post('/tools/list_sessions').send({ caller_id: 'P014', role: 'parent', args: { student_id: 'ST014', status: 'upcoming' } });
      const past = await request(app).post('/tools/list_sessions').send({ caller_id: 'P014', role: 'parent', args: { student_id: 'ST014', status: 'past' } });
      const isUpcoming = upcoming.body.data.sessions.some((s: any) => s.session_id === 'S005');
      const isPast = past.body.data.sessions.some((s: any) => s.session_id === 'S005');
      expect(isUpcoming).toBe(offsetMinutes > 0);
      expect(isPast).toBe(offsetMinutes < 0);
      expect(isUpcoming && isPast).toBe(false);
    }), options);
  });

  it('keeps every generated progress result within its inclusive range and ordered', async () => {
    const origin = Date.UTC(2026, 9, 1);
    await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 100 }), fc.integer({ min: 0, max: 100 }), async (a, b) => {
      const low = Math.min(a, b), high = Math.max(a, b);
      const from = new Date(origin + low * 86_400_000).toISOString().slice(0, 10);
      const to = new Date(origin + high * 86_400_000).toISOString().slice(0, 10);
      const response = await request(app).post('/tools/get_progress').send({ caller_id: 'ST002', role: 'teen', args: { student_id: 'ST002', from, to } });
      expect(response.status).toBe(200);
      const entries = response.body.data.entries;
      expect(entries.every((entry: any) => entry.date >= from && entry.date <= to)).toBe(true);
      expect(entries.map((entry: any) => entry.date)).toEqual([...entries].map((entry: any) => entry.date).sort());
    }), options);
  });

  it('restores original observable data after generated successful feedback sequences and reset', async () => {
    const originalState: Record<string, any> = {};
    for (const name of ['students', 'parents', 'coaches', 'roadmaps', 'sessions', 'progress_logs', 'faqs', 'meta']) {
      originalState[name] = JSON.parse(await fs.readFile(path.resolve(`data/${name}.json`), 'utf8'));
    }
    await fc.assert(fc.asyncProperty(fc.array(fc.string({ minLength: 1, maxLength: 80 }).filter(text => text.trim().length > 0), { minLength: 1, maxLength: 3 }), async texts => {
      for (const text of texts) {
        const response = await request(app).post('/tools/log_feedback').send({ caller_id: 'ST010', role: 'teen', args: { student_id: 'ST010', text } });
        expect(response.status).toBe(200);
      }
      await request(app).post('/reset').send({});
      for (const [name, records] of Object.entries(originalState)) expect(store.data[name]).toEqual(records);
      expect(store.data.actions).toHaveLength(0);
      expect(await fs.readFile(path.join(scratch, 'actions_log.jsonl'), 'utf8')).toBe('');
    }), { ...options, numRuns: 10 });
  });
});
