import { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { isStaffRole } from '../constants/permissions.js';
import { IRole } from '../models/Role.js';
import { User } from '../models/User.js';
import { verifyAccessToken } from '../utils/jwt.js';
import { env } from './env.js';

let io: Server | null = null;

const ADMINS = 'admins';
const userRoom = (userId: string) => `user:${userId}`;
const permissionRoom = (permission: string) => `can:${permission}`;

/** Staff join a room per permission, so an event only reaches people allowed to see it. */
function roomsFor(userId: string, permissions: string[]): string[] {
  const rooms = [userRoom(userId)];
  if (!isStaffRole(permissions)) return rooms;
  return [ADMINS, ...rooms, ...permissions.map(permissionRoom)];
}

async function loadAccess(userId: string): Promise<string[] | null> {
  const user = await User.findById(userId).populate<{ role: IRole }>('role');
  return user?.isActive && user.role ? user.role.permissions : null;
}

export function initSocket(httpServer: HttpServer): Server {
  io = new Server(httpServer, {
    cors: {
      origin: env.CORS_ORIGIN === '*' ? true : env.CORS_ORIGIN.split(',').map((o) => o.trim()),
      credentials: true,
    },
  });

  io.use((socket, next) => {
    const token = socket.handshake.auth?.token as string | undefined;
    if (!token) {
      next(new Error('Authentication required'));
      return;
    }
    void (async () => {
      const decoded = verifyAccessToken(token);
      const permissions = await loadAccess(decoded.sub);
      if (!permissions) throw new Error('Inactive account');
      socket.data.userId = decoded.sub;
      socket.data.rooms = roomsFor(decoded.sub, permissions);
    })().then(
      () => next(),
      () => next(new Error('Invalid token')),
    );
  });

  io.on('connection', (socket) => {
    void socket.join(socket.data.rooms as string[]);
  });

  return io;
}

/**
 * Tells staff something changed. With a permission, only people holding it (or full access) are
 * told; without one, every staff member is.
 */
export function emitAdminEvent(event: string, payload: unknown, permission?: string): void {
  if (!io) return;
  const target = permission ? [permissionRoom(permission), permissionRoom('*')] : ADMINS;
  io.to(target).emit(event, payload);
}

/**
 * Brings open connections in line with what these people may now do, and tells their browsers to
 * reload their access. Someone deactivated or deleted is disconnected.
 */
export async function syncAccess(userIds: string[]): Promise<void> {
  if (!io) return;
  for (const userId of new Set(userIds)) {
    const sockets = await io.in(userRoom(userId)).fetchSockets();
    if (sockets.length === 0) continue;
    const permissions = await loadAccess(userId);
    for (const socket of sockets) {
      socket.emit('access:changed');
      if (!permissions) {
        socket.disconnect(true);
        continue;
      }
      for (const room of socket.rooms) {
        if (room !== socket.id) socket.leave(room);
      }
      socket.join(roomsFor(userId, permissions));
    }
  }
}

/** For "sign out everywhere": the browser drops its session instead of waiting for it to expire. */
export async function endSessions(userId: string): Promise<void> {
  if (!io) return;
  const sockets = await io.in(userRoom(userId)).fetchSockets();
  for (const socket of sockets) {
    socket.emit('session:ended');
    socket.disconnect(true);
  }
}

/** Order changes are only of interest to people who can see orders. */
export function emitOrderEvent(event: 'order:created' | 'order:updated', payload: unknown): void {
  emitAdminEvent(event, payload, 'orders:read');
}
