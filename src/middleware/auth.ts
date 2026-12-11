import { NextFunction, Request, Response } from 'express';
import { isStaffRole, Permission } from '../constants/permissions.js';
import { IRole } from '../models/Role.js';
import { User } from '../models/User.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { verifyAccessToken } from '../utils/jwt.js';

export interface AuthenticatedUser {
  id: string;
  name: string;
  email: string;
  customerProfileId?: string;
  role: {
    id: string;
    name: string;
    slug: string;
    permissions: string[];
  };
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

export const authenticate = asyncHandler(async (req: Request, _res: Response, next: NextFunction) => {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    throw ApiError.unauthorized('Missing or invalid Authorization header');
  }

  const token = authHeader.slice(7).trim();
  let decoded;
  try {
    decoded = verifyAccessToken(token);
  } catch {
    throw ApiError.unauthorized('Invalid or expired access token');
  }

  const user = await User.findById(decoded.sub).populate<{ role: IRole }>('role');
  if (!user || !user.isActive) {
    throw ApiError.unauthorized('Account is inactive or no longer exists');
  }

  req.user = {
    id: user._id.toString(),
    name: user.name,
    email: user.email,
    customerProfileId: user.customerProfile?.toString(),
    role: {
      id: user.role._id.toString(),
      name: user.role.name,
      slug: user.role.slug,
      permissions: user.role.permissions,
    },
  };

  next();
});

export function userCan(user: AuthenticatedUser, permission: Permission): boolean {
  return user.role.permissions.includes('*') || user.role.permissions.includes(permission);
}

/** Any staff account, whatever its role allows. */
export function requireStaff(req: Request, _res: Response, next: NextFunction): void {
  next(
    req.user && isStaffRole(req.user.role.permissions)
      ? undefined
      : ApiError.forbidden('This is only available to staff'),
  );
}

export function authorizeAny(...permissions: Permission[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    next(
      req.user && permissions.some((p) => userCan(req.user!, p))
        ? undefined
        : ApiError.forbidden('You do not have permission to perform this action'),
    );
  };
}

export function authorize(...requiredPermissions: Permission[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(ApiError.unauthorized());
      return;
    }

    const userPermissions = req.user.role.permissions;
    if (userPermissions.includes('*')) {
      next();
      return;
    }

    const hasAll = requiredPermissions.every((perm) => userPermissions.includes(perm));
    if (!hasAll) {
      next(ApiError.forbidden('You do not have permission to perform this action'));
      return;
    }

    next();
  };
}
