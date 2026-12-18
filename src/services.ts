import { authorizeStudent, accessibleStudentIds, requireRole } from './auth.js';
import type { Caller, State, ToolName } from './types.js';
import { ToolError } from './types.js';
import type { Store } from './store.js';
import { isDeepStrictEqual } from 'node:util';

function logicalSessions(items: any[]) {
  const byId = new Map<string, any>();
  for (const item of items) {
    const old = byId.get(item.session_id);
    if (old && !isDeepStrictEqual(old, item)) {
      throw new ToolError('needs_clarification', 'Conflicting records share a session ID; the session cannot be used safely.');
    }
    if (!old) byId.set(item.session_id, item);
  }
  return [...byId.values()];
}
function parseProgressDate(value: string): string | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const d = new Date(`${value}T00:00:00Z`); return !Number.isNaN(+d) && d.toISOString().slice(0, 10) === value ? value : null;
  }
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value);
  if (!m) return null;
  const normalized = `${m[3]}-${m[2]}-${m[1]}`;
  const d = new Date(`${normalized}T00:00:00Z`);
  return !Number.isNaN(+d) && d.toISOString().slice(0, 10) === normalized ? normalized : null;
}
function safeSession(s: any) {
  return { session_id: s.session_id, student_id: s.student_id, type: s.type, mentor_name: s.mentor_name, start: s.start, duration_min: s.duration_min, status: s.status, summary: s.summary_for_family || null };
}
function makeId(prefix: string, actions: any[]) {
  let max = 0;
  for (const a of actions) {
    const field = prefix === 'T' ? 'task_id' : 'feedback_id';
    const m = new RegExp(`^${prefix}-(\\d+)$`).exec(a[field] ?? ''); if (m) max = Math.max(max, Number(m[1]));
  }
  return `${prefix}-${String(max + 1).padStart(4, '0')}`;
}
function metaMonth(store: Store) {
  const parts = new Intl.DateTimeFormat('en', { timeZone: store.data.meta.timezone, year: 'numeric', month: '2-digit' }).formatToParts(store.now);
  return `${parts.find(p => p.type === 'year')!.value}-${parts.find(p => p.type === 'month')!.value}`;
}
const faqStopWords = new Set(['a', 'an', 'and', 'are', 'as', 'at', 'be', 'can', 'do', 'does', 'for', 'from', 'how', 'i', 'in', 'is', 'it', 'me', 'of', 'on', 'or', 'the', 'to', 'what', 'when', 'where', 'who', 'why', 'with']);
function words(text: string) { return text.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []; }
function faqScore(query: string, faq: any) {
  const queryWords = words(query);
  const terms = [...new Set(queryWords.filter(word => !faqStopWords.has(word)))];
  if (!terms.length) return 0;
  const questionWords = words(faq.question);
  const answerWords = words(faq.answer);
  const categoryWords = words(faq.category ?? '');
  const qSet = new Set(questionWords), aSet = new Set(answerWords), cSet = new Set(categoryWords);
  const qHits = terms.filter(term => qSet.has(term)).length;
  const aHits = terms.filter(term => aSet.has(term)).length;
  const cHits = terms.filter(term => cSet.has(term)).length;
  let score = qHits * 5 + aHits * 2 + cHits;
  const clean = (value: string) => words(value).filter(word => !faqStopWords.has(word)).join(' ');
  const normalizedQuery = clean(query), normalizedQuestion = clean(faq.question);
  if (normalizedQuery && normalizedQuery === normalizedQuestion) score += 100;
  else if (normalizedQuery.length >= 5 && normalizedQuestion.includes(normalizedQuery)) score += 30;
  else if (normalizedQuery.length >= 5 && normalizedQuery.includes(normalizedQuestion)) score += 20;
  // Reward adjacent meaningful terms in a question while keeping all useful matches.
  for (let i = 0; i < terms.length - 1; i++) {
    const phrase = `${terms[i]} ${terms[i + 1]}`;
    if (` ${normalizedQuestion} `.includes(` ${phrase} `)) score += 4;
  }
  return score;
}

async function executeToolNow(store: Store, caller: Caller, tool: ToolName, args: any): Promise<any> {
  switch (tool) {
    case 'list_students': {
      const allowed = new Set(accessibleStudentIds(store, caller));
      return { students: store.data.students.filter((s: any) => allowed.has(s.student_id) && (!args.name || s.name.trim().toLocaleLowerCase().includes(args.name.toLocaleLowerCase()))).map(({ student_id, name, grade, coach_id, status }: any) => ({ student_id, name, grade, coach_id, status })) };
    }
    case 'get_roadmap': {
      authorizeStudent(store, caller, args.student_id);
      const matches = store.data.roadmaps.filter((x: any) => x.student_id === args.student_id);
      if (matches.length !== 1) throw new ToolError('needs_clarification', matches.length ? 'More than one roadmap matches this student.' : 'No roadmap is available for this student.');
      const { student_id, updated_at, goals } = matches[0]; return { student_id, updated_at, goals };
    }
    case 'list_sessions': {
      authorizeStudent(store, caller, args.student_id);
      const studentRows = store.data.sessions.filter((x: any) => x.student_id === args.student_id);
      const studentSessionIds = new Set(studentRows.map((x: any) => x.session_id));
      const sessions = logicalSessions(store.data.sessions.filter((x: any) => studentSessionIds.has(x.session_id))).filter((s: any) => s.student_id === args.student_id).filter((s: any) => {
        if (s.status === 'cancelled') return false;
        if (args.status === 'upcoming') return Date.parse(s.start) > store.now;
        if (args.status === 'past') return Date.parse(s.start) < store.now;
        return true;
      }).sort((a: any, b: any) => Date.parse(a.start) - Date.parse(b.start));
      return { sessions: sessions.map(safeSession) };
    }
    case 'get_progress': {
      authorizeStudent(store, caller, args.student_id);
      if (args.from && args.to && args.from > args.to) throw new ToolError('invalid_request', 'from must be on or before to.');
      const entries = store.data.progress_logs.map((x: any) => ({ ...x, canonical_student_id: String(x.student_id).toUpperCase(), normalized_date: parseProgressDate(x.date) }))
        .filter((x: any) => x.canonical_student_id === args.student_id && x.normalized_date && (!args.from || x.normalized_date >= args.from) && (!args.to || x.normalized_date <= args.to))
        .sort((a: any, b: any) => a.normalized_date.localeCompare(b.normalized_date) || a.log_id.localeCompare(b.log_id))
        .map(({ log_id, student_id: _student_id, canonical_student_id: _canonical, normalized_date, text }: any) => ({ log_id, student_id: args.student_id, date: normalized_date, text }));
      return { entries };
    }
    case 'search_faqs': {
      const canSeeInternal = caller.role === 'coach';
      const latestByQuestion = new Map<string, any>();
      for (const faq of store.data.faqs) {
        if (faq.audience !== 'all' && !(canSeeInternal && faq.audience === 'internal')) continue;
        const key = faq.question.trim().toLocaleLowerCase(); const old = latestByQuestion.get(key);
        if (!old || faq.updated_at > old.updated_at) latestByQuestion.set(key, faq);
      }
      const results = [...latestByQuestion.values()].map(f => {
        return { f, score: faqScore(args.query, f) };
      }).filter(x => x.score >= 2).sort((a, b) => b.score - a.score || b.f.updated_at.localeCompare(a.f.updated_at) || a.f.faq_id.localeCompare(b.f.faq_id))
        .map(({ f }) => ({ faq_id: f.faq_id, question: f.question, answer: f.answer, updated_at: f.updated_at }));
      return { results };
    }
    case 'reschedule_session': {
      requireRole(caller, ['teen', 'parent']);
      const allowedIds = new Set(accessibleStudentIds(store, caller));
      const visibleMatches = store.data.sessions.filter((x: any) => x.session_id === args.session_id && allowedIds.has(x.student_id));
      if (!visibleMatches.length) throw new ToolError('not_found', 'Session was not found.');
      // Once the caller has a matching authorized session, reject any conflicting
      // copies globally instead of selecting one or mutating only part of them.
      const session = logicalSessions(store.data.sessions.filter((x: any) => x.session_id === args.session_id))[0];
      authorizeStudent(store, caller, session.student_id);
      const start = Date.parse(session.start), nextStart = Date.parse(args.new_datetime);
      if (session.status !== 'scheduled' || start <= store.now) throw new ToolError('needs_clarification', 'Only a future scheduled session can be rescheduled.');
      if (nextStart <= store.now) throw new ToolError('invalid_request', 'The new session time must be in the future.');
      if (nextStart === start) throw new ToolError('invalid_request', 'The new time must differ from the current time.');
      if (start - store.now < 12 * 60 * 60 * 1000) throw new ToolError('needs_clarification', 'Rescheduling requires at least 12 hours of notice.');
      const month = metaMonth(store);
      const count = store.data.actions.filter(a => a.type === 'reschedule_session' && a.student_id === session.student_id && a.month === month).length;
      if (count >= 3) throw new ToolError('needs_clarification', 'The student has reached the monthly reschedule limit.');
      const collision = store.data.sessions.some((s: any) => s.student_id === session.student_id && s.session_id !== session.session_id && s.status === 'scheduled' && Date.parse(s.start) < nextStart + session.duration_min * 60000 && Date.parse(s.start) + s.duration_min * 60000 > nextStart);
      if (collision) throw new ToolError('needs_clarification', 'The new time conflicts with another scheduled session.');
      const next: State = structuredClone(store.data);
      const copies = next.sessions.filter((x: any) => x.session_id === session.session_id);
      for (const target of copies) target.start = args.new_datetime;
      const target = copies[0];
      const action = { id: `A-${String(next.actions.length + 1).padStart(4, '0')}`, type: 'reschedule_session', at: next.meta.now, month, caller_id: caller.caller_id, role: caller.role, student_id: session.student_id, session_id: session.session_id, old_datetime: session.start, new_datetime: args.new_datetime };
      await store.commit(next, action);
      return { session: safeSession(target) };
    }
    case 'escalate_to_coach': {
      const student = authorizeStudent(store, caller, args.student_id);
      const next = structuredClone(store.data); const taskId = makeId('T', next.actions);
      const action = { id: `A-${String(next.actions.length + 1).padStart(4, '0')}`, type: tool, at: next.meta.now, caller_id: caller.caller_id, role: caller.role, student_id: student.student_id, coach_id: student.coach_id, task_id: taskId, reason: args.reason, summary: args.summary };
      await store.commit(next, action);
      return { task: { task_id: taskId, student_id: student.student_id, coach_id: student.coach_id, reason: args.reason } };
    }
    case 'log_feedback': {
      const student = authorizeStudent(store, caller, args.student_id);
      const next = structuredClone(store.data); const feedbackId = makeId('FB', next.actions);
      const action = { id: `A-${String(next.actions.length + 1).padStart(4, '0')}`, type: tool, at: next.meta.now, caller_id: caller.caller_id, role: caller.role, student_id: student.student_id, feedback_id: feedbackId, text: args.text };
      await store.commit(next, action);
      return { feedback: { feedback_id: feedbackId, student_id: student.student_id } };
    }
  }
}

// Serialize tool operations per store so simultaneous actions cannot allocate
// the same ID or overwrite a newer session mutation from a stale snapshot.
const queues = new WeakMap<Store, Promise<void>>();
export function executeTool(store: Store, caller: Caller, tool: ToolName, args: any): Promise<any> {
  const prior = queues.get(store) ?? Promise.resolve();
  const result = prior.then(() => executeToolNow(store, caller, tool, args));
  queues.set(store, result.then(() => undefined, () => undefined));
  return result;
}
