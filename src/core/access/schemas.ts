import { z } from 'zod';
import { sortFields } from '../http/sorting';
import { GAME_ID_REGEX } from '../constants';

/** Project ids share the game id charset (they appear next to each other in URLs and logs). */
export const PROJECT_ID_REGEX = GAME_ID_REGEX;

export const Email = z.string().trim().toLowerCase().email().max(254);
export const Password = z.string().min(10, 'password must have at least 10 characters').max(200);
export const Name = z.string().trim().min(1).max(120);
export const PermissionList = z.array(z.string().min(1).max(64)).max(64);

export const ProjectParams = z.object({ projectId: z.string().regex(PROJECT_ID_REGEX) });
export const ProjectGameParams = ProjectParams.extend({ gameId: z.string().regex(GAME_ID_REGEX) });
export const ProjectUserParams = ProjectParams.extend({ userId: z.string().uuid() });
export const ProjectRoleParams = ProjectParams.extend({ roleId: z.string().min(1).max(80) });
export const ProjectKeyParams = ProjectParams.extend({ keyId: z.string().regex(/^gk_[0-9a-f]{12}$/) });
export const UserParams = z.object({ userId: z.string().uuid() });
export const RoleParams = z.object({ roleId: z.string().min(1).max(80) });

export const LoginBody = z.object({ email: Email, password: z.string().min(1).max(200) }).strict();
export const ChangePasswordBody = z.object({ currentPassword: z.string().min(1).max(200), newPassword: Password }).strict();

export const CreateUserBody = z
  .object({ email: Email, name: Name, password: Password, globalRoleIds: z.array(z.string()).max(16).optional() })
  .strict();
export const UpdateUserBody = z
  .object({ name: Name.optional(), status: z.enum(['active', 'disabled']).optional(), password: Password.optional() })
  .strict();
export const SetGlobalRolesBody = z.object({ roleIds: z.array(z.string().min(1).max(80)).max(16) }).strict();
export const UserListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(1000).default(100),
  offset: z.coerce.number().int().min(0).default(0),
  q: z.string().trim().max(120).optional(),
});

export const CreateProjectBody = z
  .object({ projectId: z.string().regex(PROJECT_ID_REGEX), name: Name, ownerUserId: z.string().uuid().optional() })
  .strict();
export const UpdateProjectBody = z
  .object({ name: Name.optional(), status: z.enum(['active', 'disabled']).optional() })
  .strict();

export const CreateGameBody = z
  .object({
    gameId: z.string().regex(GAME_ID_REGEX),
    name: Name.optional(),
    maxKeys: z.number().int().min(1).max(10_000_000).optional(),
  })
  .strict();
export const UpdateGameBody = z
  .object({
    name: Name.optional(),
    status: z.enum(['active', 'disabled']).optional(),
    maxKeys: z.number().int().min(1).max(10_000_000).optional(),
  })
  .strict();

export const AddMemberBody = z
  .object({ email: Email.optional(), userId: z.string().uuid().optional(), roleId: z.string().min(1).max(80) })
  .strict()
  .refine((b) => !!b.email !== !!b.userId, { message: 'Give exactly one of email or userId.' });
export const UpdateMemberBody = z.object({ roleId: z.string().min(1).max(80) }).strict();

export const CreateRoleBody = z
  .object({ name: z.string().trim().min(1).max(60), description: z.string().max(300).optional(), permissions: PermissionList })
  .strict();
export const UpdateRoleBody = z
  .object({
    name: z.string().trim().min(1).max(60).optional(),
    description: z.string().max(300).optional(),
    permissions: PermissionList.optional(),
  })
  .strict();

export const CreateApiKeyBody = z.object({ name: Name, permissions: PermissionList.min(1) }).strict();

export const AUDIT_SORTS = ['when', 'action', 'who', 'project', 'target', 'details'] as const;
export const MEMBER_SORTS = ['person', 'role', 'status', 'joined'] as const;
export const MemberListQuery = z.object({
  ...sortFields(MEMBER_SORTS),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});
export const AuditQuery = z.object({
  ...sortFields(AUDIT_SORTS),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
  action: z.string().max(64).optional(),
});
