import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { createApp } from '../src/app.js';

const samples = JSON.parse(await fs.readFile(path.resolve('data/sample_calls.json'), 'utf8'));
const expectedTools = ['list_students', 'get_roadmap', 'list_sessions', 'get_progress', 'search_faqs', 'reschedule_session', 'escalate_to_coach', 'log_feedback'];
let scratch: string;
let app: any;
let store: any;

beforeEach(async () => {
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'alcovia-api-contract-'));
  ({ app, store } = await createApp({ stateDir: scratch }));
});
afterEach(async () => { await fs.rm(scratch, { recursive: true, force: true }); });

describe('HTTP envelope and discovery contract', () => {
  it('returns exactly the eight registered names with structurally valid argument schemas', async () => {
    const response = await request(app).get('/tools');
    expect(response.status).toBe(200);
    expect(response.body.map((tool: any) => tool.name)).toEqual(expectedTools);
    for (const tool of response.body) {
      expect(typeof tool.description).toBe('string');
      expect(tool.description.length).toBeGreaterThan(20);
      expect(tool.parameters).toMatchObject({ type: 'object', properties: expect.any(Object), additionalProperties: false });
      expect(Object.keys(tool.parameters.properties).length).toBeGreaterThan(0);
      if (tool.parameters.required) {
        expect(Array.isArray(tool.parameters.required)).toBe(true);
        expect(tool.parameters.required.every((key: string) => key in tool.parameters.properties)).toBe(true);
      }
    }
  });

  it('describes the actual timestamp-based session filters to the model', async () => {
    const response = await request(app).get('/tools');
    const sessions = response.body.find((tool: any) => tool.name === 'list_sessions');
    expect(sessions.description).toContain('non-cancelled');
    expect(sessions.description).toContain('meta.now');
    expect(sessions.description).toContain('preserves the source status');
  });

  it('uses the common error envelope for unknown tools and malformed JSON', async () => {
    const unknown = await request(app).post('/tools/delete_everything').send({ caller_id: 'ST001', role: 'teen', args: {} });
    expect(unknown.status).toBe(404);
    expect(unknown.body).toMatchObject({ ok: false, error: { code: 'not_found', message: expect.any(String) } });

    const malformed = await request(app).post('/tools/list_students').set('Content-Type', 'application/json').send('{"caller_id":');
    expect(malformed.status).toBe(400);
    expect(malformed.body).toMatchObject({ ok: false, error: { code: 'invalid_request', message: expect.any(String) } });
  });

  it('treats unsupported JSON charsets as invalid requests, not server failures', async () => {
    const response = await request(app).post('/tools/list_students').set('Content-Type', 'application/json; charset=latin1').send('{"caller_id":"P001","role":"parent","args":{}}');
    expect(response.status).toBe(415);
    expect(response.body).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
  });

  it('rejects unsupported content type, root null/arrays, and missing envelope fields', async () => {
    const textBody = await request(app).post('/tools/list_students').set('Content-Type', 'text/plain').send('{"caller_id":"P001","role":"parent","args":{}}');
    expect(textBody.status).toBe(400);
    expect(textBody.body.error.code).toBe('invalid_request');

    for (const body of [null, [], {}, { caller_id: 'P001' }, { caller_id: 'P001', role: 'parent' }]) {
      const response = await request(app).post('/tools/list_students').set('Content-Type', 'application/json').send(body as any);
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    }
  });

  it('rejects invalid roles and root-level extra properties', async () => {
    for (const body of [
      { caller_id: 'P001', role: 'admin', args: {} },
      { caller_id: 'P001', role: null, args: {} },
      { caller_id: 'P001', role: 'parent', args: {}, is_admin: true }
    ]) {
      const response = await request(app).post('/tools/list_students').send(body);
      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('invalid_request');
    }
    const spoofed = await request(app).post('/tools/list_students').send({ caller_id: 'ST001', role: 'parent', args: {} });
    expect(spoofed.status).toBe(403);
    expect(spoofed.body.error.code).toBe('forbidden');
  });

  it('rejects null, array, and string args separately for every tool', async () => {
    for (const sample of samples) {
      for (const args of [null, [], 'invalid']) {
        const response = await request(app).post(`/tools/${sample.tool}`).send({ ...sample.request, args });
        expect(response.status, `${sample.tool} args=${JSON.stringify(args)}`).toBe(400);
        expect(response.body.error.code).toBe('invalid_request');
      }
    }
  });

  it('rejects arrays and objects where every tool expects scalar values', async () => {
    const cases = [
      ['list_students', { caller_id: 'P001', role: 'parent', args: { name: [] } }],
      ['get_roadmap', { caller_id: 'ST001', role: 'teen', args: { student_id: {} } }],
      ['list_sessions', { caller_id: 'ST001', role: 'teen', args: { student_id: [], status: {} } }],
      ['get_progress', { caller_id: 'ST001', role: 'teen', args: { student_id: 'ST001', from: {}, to: [] } }],
      ['search_faqs', { caller_id: 'ST001', role: 'teen', args: { query: {} } }],
      ['reschedule_session', { caller_id: 'P014', role: 'parent', args: { session_id: [], new_datetime: {} } }],
      ['escalate_to_coach', { caller_id: 'P009', role: 'parent', args: { student_id: {}, reason: [], summary: {} } }],
      ['log_feedback', { caller_id: 'ST010', role: 'teen', args: { student_id: [], text: {} } }]
    ] as [string, any][];
    for (const [tool, body] of cases) {
      const response = await request(app).post(`/tools/${tool}`).send(body);
      expect(response.status, tool).toBe(400);
      expect(response.body.error.code).toBe('invalid_request');
    }
  });

  it('rejects whitespace-only required values and oversized escalation fields', async () => {
    const whitespace = await request(app).post('/tools/log_feedback').send({ caller_id: 'ST010', role: 'teen', args: { student_id: 'ST010', text: '   \n  ' } });
    expect(whitespace.status).toBe(400);
    const longReason = await request(app).post('/tools/escalate_to_coach').send({ caller_id: 'P009', role: 'parent', args: { student_id: 'ST009', reason: 'r'.repeat(101), summary: 'Valid summary.' } });
    expect(longReason.status).toBe(400);
    const longSummary = await request(app).post('/tools/escalate_to_coach').send({ caller_id: 'P009', role: 'parent', args: { student_id: 'ST009', reason: 'other', summary: 's'.repeat(2001) } });
    expect(longSummary.status).toBe(400);
    expect(store.data.actions).toHaveLength(0);
  });

  it('rejects missing required tool arguments while allowing the optional list_students args object', async () => {
    for (const sample of samples.filter((x: any) => x.tool !== 'list_students')) {
      const response = await request(app).post(`/tools/${sample.tool}`).send({ ...sample.request, args: {} });
      expect(response.status, sample.tool).toBe(400);
      expect(response.body.error.code).toBe('invalid_request');
    }
    const optional = await request(app).post('/tools/list_students').send({ caller_id: 'P001', role: 'parent', args: {} });
    expect(optional.status).toBe(200);
  });

  it('rejects oversized request bodies and tool strings with a bounded error response', async () => {
    const bodyLimit = await request(app).post('/tools/list_students').send({ caller_id: 'P001', role: 'parent', args: { name: 'x'.repeat(40000) } });
    expect(bodyLimit.status).toBe(413);
    expect(bodyLimit.body.error.code).toBe('invalid_request');

    const stringLimit = await request(app).post('/tools/log_feedback').send({ caller_id: 'ST010', role: 'teen', args: { student_id: 'ST010', text: 'x'.repeat(2001) } });
    expect(stringLimit.status).toBe(400);
    expect(stringLimit.body.error.code).toBe('invalid_request');
    expect(store.data.actions).toHaveLength(0);
  });

  it('returns stable success envelopes and exact data keys for all eight sample tools', async () => {
    const dataKeys: Record<string, string[]> = {
      list_students: ['students'], get_roadmap: ['goals', 'student_id', 'updated_at'], list_sessions: ['sessions'],
      get_progress: ['entries'], search_faqs: ['results'], reschedule_session: ['session'],
      escalate_to_coach: ['task'], log_feedback: ['feedback']
    };
    for (const sample of samples) {
      const response = await request(app).post(`/tools/${sample.tool}`).send(sample.request);
      expect(response.status).toBe(200);
      expect(response.body.ok).toBe(true);
      expect(Object.keys(response.body).sort()).toEqual(['data', 'ok']);
      expect(Object.keys(response.body.data).sort()).toEqual(dataKeys[sample.tool].sort());
    }
  });

  it('resets through the documented route with the success envelope', async () => {
    const original = structuredClone(store.data);
    await request(app).post('/tools/reschedule_session').send({ caller_id: 'P014', role: 'parent', args: { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' } });
    await request(app).post('/tools/log_feedback').send({ caller_id: 'ST010', role: 'teen', args: { student_id: 'ST010', text: 'Reset me.' } });
    await request(app).post('/tools/escalate_to_coach').send({ caller_id: 'P009', role: 'parent', args: { student_id: 'ST009', reason: 'progress', summary: 'Reset me too.' } });
    expect(store.data.actions).toHaveLength(3);
    const response = await request(app).post('/reset').send({});
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true, data: { reset: true } });
    expect(store.data.actions).toHaveLength(0);
    for (const name of ['students', 'parents', 'coaches', 'roadmaps', 'sessions', 'progress_logs', 'faqs', 'meta']) expect(store.data[name]).toEqual(original[name]);
    expect(await fs.readFile(path.join(scratch, 'actions_log.jsonl'), 'utf8')).toBe('');
  });

  it('rolls back an action log write when the state snapshot cannot be replaced', async () => {
    await fs.rm(path.join(scratch, 'state.json'));
    await fs.mkdir(path.join(scratch, 'state.json'));
    const response = await request(app).post('/tools/log_feedback').send({ caller_id: 'ST010', role: 'teen', args: { student_id: 'ST010', text: 'Must roll back.' } });
    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('needs_clarification');
    expect(store.data.actions).toHaveLength(0);
    expect(await fs.readFile(path.join(scratch, 'actions_log.jsonl'), 'utf8')).toBe('');
  });

  it('returns a safe reset error and restores the prior log if reset cannot replace state', async () => {
    await request(app).post('/tools/log_feedback').send({ caller_id: 'ST010', role: 'teen', args: { student_id: 'ST010', text: 'Before failed reset.' } });
    const previousLog = await fs.readFile(path.join(scratch, 'actions_log.jsonl'), 'utf8');
    await fs.rm(path.join(scratch, 'state.json'));
    await fs.mkdir(path.join(scratch, 'state.json'));
    const response = await request(app).post('/reset').send({});
    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('needs_clarification');
    expect(store.data.actions).toHaveLength(1);
    expect(await fs.readFile(path.join(scratch, 'actions_log.jsonl'), 'utf8')).toBe(previousLog);
  });
});
