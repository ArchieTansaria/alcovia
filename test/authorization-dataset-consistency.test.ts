import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { createApp } from '../src/app.js';

it('does not grant access from a stale one-way parent or coach link', async () => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'alcovia-invalid-links-'));
  try {
    const dataDir = path.join(scratch, 'data');
    await fs.cp(path.resolve('data'), dataDir, { recursive: true });
    const parentsPath = path.join(dataDir, 'parents.json');
    const parents = JSON.parse(await fs.readFile(parentsPath, 'utf8'));
    parents.find((p: any) => p.parent_id === 'P001').student_ids.push('ST002');
    await fs.writeFile(parentsPath, JSON.stringify(parents, null, 2));

    const coachesPath = path.join(dataDir, 'coaches.json');
    const coaches = JSON.parse(await fs.readFile(coachesPath, 'utf8'));
    coaches.find((c: any) => c.coach_id === 'C01').student_ids.push('ST003');
    await fs.writeFile(coachesPath, JSON.stringify(coaches, null, 2));

    const { app } = await createApp({ stateDir: path.join(scratch, 'state'), dataDir });
    const parentResponse = await request(app).post('/tools/get_roadmap').send({ caller_id: 'P001', role: 'parent', args: { student_id: 'ST002' } });
    const coachResponse = await request(app).post('/tools/get_roadmap').send({ caller_id: 'C01', role: 'coach', args: { student_id: 'ST003' } });
    expect(parentResponse.status).toBe(404);
    expect(parentResponse.body.error.code).toBe('not_found');
    expect(coachResponse.status).toBe(404);
    expect(coachResponse.body.error.code).toBe('not_found');
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
});
