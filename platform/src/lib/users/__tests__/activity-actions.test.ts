import { describe, expect, it } from 'vitest';
import { ACTION_LABELS, USER_ACTIVITY_ACTIONS } from '@/lib/users/activity';

describe('user activity actions', () => {
  it('every action has a non-empty label (incl. the self-service password change)', () => {
    for (const a of USER_ACTIVITY_ACTIONS) expect(ACTION_LABELS[a]).toBeTruthy();
    expect(USER_ACTIVITY_ACTIONS).toContain('PASSWORD_CHANGED_BY_USER');
    expect(ACTION_LABELS.PASSWORD_CHANGED_BY_USER).toBe('Changed own password');
  });
});
