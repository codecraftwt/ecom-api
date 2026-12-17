import { Request, Response } from 'express';
import { env } from '../../config/env.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import * as authService from './auth.service.js';

const REFRESH_COOKIE_NAME = 'em_refresh_token';

function getRefreshCookieOptions() {
  const isCrossSiteHttps = env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
  return {
    httpOnly: true,
    secure: isCrossSiteHttps,
    sameSite: (isCrossSiteHttps ? 'none' : 'lax') as 'none' | 'lax',
    path: '/api/v1/auth',
  };
}

function setRefreshCookie(res: Response, token: string): void {
  res.cookie(REFRESH_COOKIE_NAME, token, {
    ...getRefreshCookieOptions(),
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });
}

function getSessionMeta(req: Request) {
  return {
    userAgent: req.get('user-agent'),
    ip: req.ip,
  };
}

export const registerHandler = asyncHandler(async (req: Request, res: Response) => {
  const result = await authService.registerCustomer(req.body, getSessionMeta(req));
  setRefreshCookie(res, result.refreshToken);

  res.status(201).json({
    success: true,
    data: result,
  });
});

export const loginHandler = asyncHandler(async (req: Request, res: Response) => {
  const { email, password } = req.body;
  const result = await authService.login(email, password, getSessionMeta(req));

  setRefreshCookie(res, result.refreshToken);

  res.json({
    success: true,
    data: result,
  });
});

export const refreshHandler = asyncHandler(async (req: Request, res: Response) => {
  const token = req.cookies?.[REFRESH_COOKIE_NAME] || req.body?.refreshToken;
  if (!token) {
    throw ApiError.unauthorized('Refresh token is required');
  }

  const result = await authService.refreshSession(token, getSessionMeta(req));
  setRefreshCookie(res, result.refreshToken);

  res.json({
    success: true,
    data: result,
  });
});

export const logoutHandler = asyncHandler(async (req: Request, res: Response) => {
  const token = req.cookies?.[REFRESH_COOKIE_NAME] || req.body?.refreshToken;
  await authService.logout(token);
  res.clearCookie(REFRESH_COOKIE_NAME, getRefreshCookieOptions());

  res.json({
    success: true,
    message: 'Logged out successfully',
  });
});

export const meHandler = asyncHandler(async (req: Request, res: Response) => {
  res.json({
    success: true,
    data: { user: req.user },
  });
});

export const changePasswordHandler = asyncHandler(async (req: Request, res: Response) => {
  const { currentPassword, newPassword } = req.body;
  await authService.changePassword(req.user!.id, currentPassword, newPassword);
  res.clearCookie(REFRESH_COOKIE_NAME, getRefreshCookieOptions());

  res.json({
    success: true,
    message: 'Password updated. Please log in again.',
  });
});
