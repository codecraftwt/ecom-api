import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Customer } from '../../models/Customer.js';
import { RefreshToken } from '../../models/RefreshToken.js';
import { IRole, Role } from '../../models/Role.js';
import { User } from '../../models/User.js';
import { ApiError } from '../../utils/ApiError.js';
import {
  hashToken,
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} from '../../utils/jwt.js';

interface SessionMeta {
  userAgent?: string;
  ip?: string;
}

const REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000;

async function issueTokens(userId: string, roleId: string, meta: SessionMeta) {
  const jti = crypto.randomUUID();
  const accessToken = signAccessToken(userId, roleId);
  const refreshToken = signRefreshToken(userId, jti);

  await RefreshToken.create({
    user: userId,
    tokenHash: hashToken(refreshToken),
    userAgent: meta.userAgent,
    ip: meta.ip,
    expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
  });

  return { accessToken, refreshToken };
}

export async function registerCustomer(
  input: { name: string; email: string; password: string; phone?: string },
  meta: SessionMeta,
) {
  const email = input.email.toLowerCase().trim();
  const existingUser = await User.findOne({ email });
  if (existingUser) {
    throw ApiError.conflict('An account with this email already exists');
  }

  const customerRole = await Role.findOne({ slug: 'customer' });
  if (!customerRole) {
    throw new Error('Customer role is not seeded');
  }

  let customer = await Customer.findOne({ email });
  if (!customer) {
    customer = await Customer.create({
      name: input.name.trim(),
      email,
      phone: input.phone?.trim(),
      isActive: true,
    });
  }

  if (!customer.isActive) {
    throw ApiError.forbidden('Your account has been deactivated');
  }

  const passwordHash = await bcrypt.hash(input.password, 12);
  const user = await User.create({
    name: input.name.trim(),
    email,
    passwordHash,
    role: customerRole._id,
    customerProfile: customer._id,
    isActive: true,
    lastLoginAt: new Date(),
  });

  const tokens = await issueTokens(user._id.toString(), customerRole._id.toString(), meta);

  return {
    ...tokens,
    user: {
      id: user._id.toString(),
      name: user.name,
      email: user.email,
      customerProfileId: customer._id.toString(),
      role: {
        id: customerRole._id.toString(),
        name: customerRole.name,
        slug: customerRole.slug,
        permissions: customerRole.permissions,
      },
    },
  };
}

export async function login(email: string, password: string, meta: SessionMeta) {
  const user = await User.findOne({ email: email.toLowerCase() })
    .select('+passwordHash')
    .populate<{ role: IRole }>('role');

  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    throw ApiError.unauthorized('Invalid email or password');
  }

  if (!user.isActive) {
    throw ApiError.forbidden('Your account has been deactivated');
  }

  user.lastLoginAt = new Date();
  await user.save();

  const tokens = await issueTokens(user._id.toString(), user.role._id.toString(), meta);

  return {
    ...tokens,
    user: {
      id: user._id.toString(),
      name: user.name,
      email: user.email,
      role: {
        id: user.role._id.toString(),
        name: user.role.name,
        slug: user.role.slug,
        permissions: user.role.permissions,
      },
    },
  };
}

export async function refreshSession(rawToken: string, meta: SessionMeta) {
  let decoded;
  try {
    decoded = verifyRefreshToken(rawToken);
  } catch {
    throw ApiError.unauthorized('Invalid or expired refresh token');
  }

  const tokenHash = hashToken(rawToken);
  const stored = await RefreshToken.findOne({ tokenHash });

  if (!stored) {
    throw ApiError.unauthorized('Refresh token not recognized');
  }

  // Reuse detection: if already revoked, revoke all active sessions for this user
  if (stored.revokedAt) {
    await RefreshToken.updateMany(
      { user: stored.user, revokedAt: { $exists: false } },
      { $set: { revokedAt: new Date() } },
    );
    throw ApiError.unauthorized('Refresh token reuse detected. Please log in again.');
  }

  if (stored.expiresAt < new Date()) {
    throw ApiError.unauthorized('Refresh token has expired');
  }

  const user = await User.findById(decoded.sub).populate<{ role: IRole }>('role');
  if (!user || !user.isActive) {
    throw ApiError.unauthorized('Account is inactive or no longer exists');
  }

  stored.revokedAt = new Date();
  await stored.save();

  const tokens = await issueTokens(user._id.toString(), user.role._id.toString(), meta);

  return {
    ...tokens,
    user: {
      id: user._id.toString(),
      name: user.name,
      email: user.email,
      role: {
        id: user.role._id.toString(),
        name: user.role.name,
        slug: user.role.slug,
        permissions: user.role.permissions,
      },
    },
  };
}

export async function logout(rawToken?: string): Promise<void> {
  if (!rawToken) return;
  const tokenHash = hashToken(rawToken);
  await RefreshToken.updateOne(
    { tokenHash, revokedAt: { $exists: false } },
    { $set: { revokedAt: new Date() } },
  );
}

export async function changePassword(
  userId: string,
  currentPassword: string,
  newPassword: string,
): Promise<void> {
  const user = await User.findById(userId).select('+passwordHash');
  if (!user) {
    throw ApiError.notFound('User not found');
  }

  const matches = await bcrypt.compare(currentPassword, user.passwordHash);
  if (!matches) {
    throw ApiError.badRequest('Current password is incorrect');
  }

  user.passwordHash = await bcrypt.hash(newPassword, 12);
  await user.save();

  // Revoke existing refresh tokens after password change
  await RefreshToken.updateMany(
    { user: user._id, revokedAt: { $exists: false } },
    { $set: { revokedAt: new Date() } },
  );
}
