import type { Caller, Role } from './types.js';
import { ToolError } from './types.js';
import type { Store } from './store.js';

export function validateCaller(store: Store, caller: Caller) {
  const { students, parents, coaches } = store.data;
  const identity = caller.role === 'teen' ? students.find((x: any) => x.student_id === caller.caller_id)
    : caller.role === 'parent' ? parents.find((x: any) => x.parent_id === caller.caller_id)
      : coaches.find((x: any) => x.coach_id === caller.caller_id);
  if (!identity) throw new ToolError('forbidden', 'Caller identity and role do not match a known account.');
  return identity;
}

export function accessibleStudentIds(store: Store, caller: Caller): string[] {
  const account = validateCaller(store, caller);
  if (caller.role === 'teen') return [account.student_id];
  if (caller.role === 'parent') {
    return account.student_ids.filter((studentId: string) => store.data.students.some((student: any) =>
      student.student_id === studentId && Array.isArray(student.parent_ids) && student.parent_ids.includes(caller.caller_id)));
  }
  return account.student_ids.filter((studentId: string) => store.data.students.some((student: any) =>
    student.student_id === studentId && student.coach_id === caller.caller_id));
}

export function authorizeStudent(store: Store, caller: Caller, studentId: string) {
  const allowedIds = accessibleStudentIds(store, caller);
  // Return the same result for inaccessible and absent IDs to prevent enumeration.
  if (!allowedIds.includes(studentId)) throw new ToolError('not_found', 'Student was not found.');
  const student = store.data.students.find((x: any) => x.student_id === studentId);
  if (!student) throw new ToolError('not_found', 'Student was not found.');
  return student;
}

export function requireRole(caller: Caller, roles: Role[]) {
  if (!roles.includes(caller.role)) throw new ToolError('forbidden', 'This action is not available to the caller’s role.');
}
