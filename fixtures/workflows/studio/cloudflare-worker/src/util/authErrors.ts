export const SESSION_ENDED = 'This session has ended';
export const AUTH_ERROR_STATUSES: Record<string, 401 | 403> = {
  Unauthorized: 401,
  [SESSION_ENDED]: 401,
  'Admin required': 403,
};
