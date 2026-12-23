export const ROLES = ['viewer', 'sender', 'template_admin', 'admin'] as const;
export type Role = (typeof ROLES)[number];

/** Who is calling. The tenant comes only from the verified token, never from the request. */
export interface Principal {
  subject: string;
  tenantId: string;
  roles: Role[];
}

const GRANTS: Record<Role, readonly Role[]> = {
  viewer: ['viewer'],
  sender: ['sender', 'viewer'],
  template_admin: ['template_admin', 'viewer'],
  admin: ROLES,
};

export const hasRole = (principal: Principal, required: Role): boolean =>
  principal.roles.some((role) => GRANTS[role].includes(required));
