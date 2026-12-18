import { z } from 'zod';
import type { ToolName } from './types.js';

const id = z.string().trim().min(1).max(100);
const longText = z.string().trim().min(1).max(2000);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.').refine(v => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v, 'Use a real calendar date.');
const isoDateTimeOffset = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/, 'Use an ISO datetime with an explicit timezone offset.')
  .refine(v => {
    if (!isoDate.safeParse(v.slice(0, 10)).success || Number.isNaN(Date.parse(v))) return false;
    const time = /T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(v);
    if (!time || Number(time[1]) > 23 || Number(time[2]) > 59 || Number(time[3] ?? 0) > 59) return false;
    const offset = /([+-])(\d{2}):(\d{2})$/.exec(v);
    if (!offset) return true;
    const hours = Number(offset[2]), minutes = Number(offset[3]);
    return hours <= 14 && minutes <= 59 && (hours < 14 || minutes === 0);
  }, 'Use a real calendar datetime and a valid timezone offset.');

export const toolRegistry = {
  list_students: {
    description: 'List students the authenticated caller is linked to. Teens see themselves, parents see their linked children, and coaches see their assigned students. An optional name filters only within that authorized set.',
    schema: z.object({ name: z.string().trim().min(1).max(100).optional() }).strict(),
    jsonSchema: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 100, description: 'Optional student name filter.' } }, additionalProperties: false }
  },
  get_roadmap: {
    description: 'Get the roadmap for a student the caller is authorized to access. Returns goals and milestones; if no roadmap exists, the service asks for clarification rather than inventing one.',
    schema: z.object({ student_id: id }).strict(),
    jsonSchema: { type: 'object', properties: { student_id: { type: 'string', description: 'Student ID in the caller’s authorized scope.' } }, required: ['student_id'], additionalProperties: false }
  },
  list_sessions: {
    description: 'List family-safe session details for an authorized student. Use status=upcoming for non-cancelled sessions starting after meta.now, or status=past for non-cancelled sessions starting before meta.now. Sessions exactly at meta.now appear in neither filtered list. The service preserves the source status, even when it conflicts with the timestamp. Internal staff notes are never returned.',
    schema: z.object({ student_id: id, status: z.enum(['upcoming', 'past']).optional() }).strict(),
    jsonSchema: { type: 'object', properties: { student_id: { type: 'string' }, status: { type: 'string', enum: ['upcoming', 'past'], description: 'Optional session filter.' } }, required: ['student_id'], additionalProperties: false }
  },
  get_progress: {
    description: 'Get dated progress entries for an authorized student. Optional from and to dates are inclusive YYYY-MM-DD bounds; entries with unparseable dates are omitted.',
    schema: z.object({ student_id: id, from: isoDate.optional(), to: isoDate.optional() }).strict(),
    jsonSchema: { type: 'object', properties: { student_id: { type: 'string' }, from: { type: 'string', format: 'date' }, to: { type: 'string', format: 'date' } }, required: ['student_id'], additionalProperties: false }
  },
  search_faqs: {
    description: 'Search program FAQs. Teen and parent callers receive only all-audience entries; coaches may also see internal entries. For conflicting duplicate questions, the most recently updated entry is authoritative.',
    schema: z.object({ query: z.string().trim().min(1).max(300) }).strict(),
    jsonSchema: { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 300 } }, required: ['query'], additionalProperties: false }
  },
  reschedule_session: {
    description: 'Reschedule a future scheduled session belonging to the caller or their child. Requires at least 12 hours before the current session, a future explicit-offset datetime, no same-student time collision, and fewer than three successful reschedules for that student in the current month. Coaches cannot reschedule.',
    schema: z.object({ session_id: id, new_datetime: isoDateTimeOffset }).strict(),
    jsonSchema: { type: 'object', properties: { session_id: { type: 'string' }, new_datetime: { type: 'string', format: 'date-time', description: 'New time with explicit timezone, for example 2026-12-28T17:30:00+05:30.' } }, required: ['session_id', 'new_datetime'], additionalProperties: false }
  },
  escalate_to_coach: {
    description: 'Create a persistent task for the assigned coach of an authorized student. This records a task and sends nothing to anyone.',
    schema: z.object({ student_id: id, reason: z.string().trim().min(1).max(100), summary: longText }).strict(),
    jsonSchema: { type: 'object', properties: { student_id: { type: 'string' }, reason: { type: 'string', minLength: 1, maxLength: 100, description: 'Short explanation category, such as mentor_change or schedule.' }, summary: { type: 'string', minLength: 1, maxLength: 2000 } }, required: ['student_id', 'reason', 'summary'], additionalProperties: false }
  },
  log_feedback: {
    description: 'Record feedback or a complaint for an authorized student. This persists a feedback record and sends nothing to anyone.',
    schema: z.object({ student_id: id, text: longText }).strict(),
    jsonSchema: { type: 'object', properties: { student_id: { type: 'string' }, text: { type: 'string', minLength: 1, maxLength: 2000 } }, required: ['student_id', 'text'], additionalProperties: false }
  }
} satisfies Record<ToolName, { description: string; schema: z.ZodType; jsonSchema: Record<string, unknown> }>;

export const toolNames = Object.keys(toolRegistry) as ToolName[];
