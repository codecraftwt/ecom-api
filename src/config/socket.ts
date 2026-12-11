import { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { isStaffRole } from '../constants/permissions.js';
import { IRole } from '../models/Role.js';
import { User } from '../models/User.js';
import { verifyAccessToken } from '../utils/jwt.js';
import { env } from './env.js';

let io: Server | null = null;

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
      const user = await User.findById(decoded.sub).populate<{ role: IRole }>('role');
      if (!user?.isActive || !user.role) throw new Error('Inactive account');
      socket.data.userId = decoded.sub;
      socket.data.isStaff = isStaffRole(user.role.permissions);
    })().then(
      () => next(),
      () => next(new Error('Invalid token')),
    );
  });

  io.on('connection', (socket) => {
    if (socket.data.isStaff) void socket.join('admins');
  });

  return io;
}

export function emitAdminEvent(event: string, payload: unknown): void {
  if (!io) return;
  io.to('admins').emit(event, payload);
}
