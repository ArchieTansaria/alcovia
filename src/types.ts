export type Role = 'teen' | 'parent' | 'coach';
export type ToolName = 'list_students' | 'get_roadmap' | 'list_sessions' | 'get_progress' | 'search_faqs' | 'reschedule_session' | 'escalate_to_coach' | 'log_feedback';

export interface Caller { caller_id: string; role: Role }
export interface State { [key: string]: any; actions: Record<string, any>[] }
export class ToolError extends Error {
  constructor(public code: 'forbidden' | 'not_found' | 'invalid_request' | 'needs_clarification', message: string) { super(message); }
}
