import express from 'express';
import { z } from 'zod';
import { Store } from './store.js';
import { toolRegistry, toolNames } from './registry.js';
import { executeTool } from './services.js';
import { validateCaller } from './auth.js';
import { ToolError } from './types.js';

const requestSchema = z.object({ caller_id: z.string().trim().min(1).max(100), role: z.enum(['teen', 'parent', 'coach']), args: z.unknown() }).strict();
export async function createApp(options: { stateDir?: string; dataDir?: string } = {}) {
  const store = await new Store(options.stateDir, options.dataDir).init();
  const app = express(); app.use(express.json({ limit: '32kb', strict: true }));
  app.get('/tools', (_req, res) => res.json(toolNames.map(name => ({ name, description: toolRegistry[name].description, parameters: toolRegistry[name].jsonSchema }))));
  app.post('/reset', async (_req, res) => {
    try { await store.reset(); res.json({ ok: true, data: { reset: true } }); }
    catch { res.status(500).json({ ok: false, error: { code: 'needs_clarification', message: 'State could not be reset.' } }); }
  });
  app.post('/tools/:toolName', async (req, res) => {
    try {
      const toolName = req.params.toolName as keyof typeof toolRegistry;
      if (!toolNames.includes(toolName)) throw new ToolError('not_found', 'Tool was not found.');
      const body = requestSchema.safeParse(req.body);
      if (!body.success) throw new ToolError('invalid_request', body.error.issues.map(i => `${i.path.join('.') || 'request'}: ${i.message}`).join('; '));
      const args = toolRegistry[toolName].schema.safeParse(body.data.args);
      if (!args.success) throw new ToolError('invalid_request', args.error.issues.map(i => `${i.path.join('.') || 'args'}: ${i.message}`).join('; '));
      validateCaller(store, { caller_id: body.data.caller_id, role: body.data.role });
      const data = await executeTool(store, { caller_id: body.data.caller_id, role: body.data.role }, toolName, args.data);
      res.json({ ok: true, data });
    } catch (error) {
      if (error instanceof ToolError) {
        const status = error.code === 'forbidden' ? 403 : error.code === 'not_found' ? 404 : error.code === 'invalid_request' ? 400 : 409;
        res.status(status).json({ ok: false, error: { code: error.code, message: error.message } }); return;
      }
      res.status(500).json({ ok: false, error: { code: 'needs_clarification', message: 'The request could not be completed safely.' } });
    }
  });
  app.use((error: any, _req: any, res: any, _next: any) => {
    const requestBodyErrors = new Set(['entity.parse.failed', 'entity.too.large', 'charset.unsupported', 'encoding.unsupported', 'request.size.invalid', 'entity.verify.failed']);
    const code = requestBodyErrors.has(error?.type) ? 'invalid_request' : 'needs_clarification';
    const clientStatus = Number(error?.status);
    const status = code === 'invalid_request' ? (clientStatus >= 400 && clientStatus < 500 ? clientStatus : 400) : 500;
    res.status(status).json({ ok: false, error: { code, message: code === 'invalid_request' ? 'Request body must be valid JSON within the size limit and supported encoding.' : 'The request could not be completed safely.' } });
  });
  return { app, store };
}
