import type { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { config } from '../config';
import { verifyToken } from '../middleware/auth';

let io: Server | null = null;

export function initRealtime(server: HttpServer) {
  io = new Server(server, { cors: { origin: config.corsOrigin } });
  io.use((socket, next) => {
    const token = socket.handshake.auth?.token as string | undefined;
    if (!token) return next(new Error('auth'));
    try {
      const u = verifyToken(token);
      socket.data.user = u;
      next();
    } catch {
      next(new Error('auth'));
    }
  });
  io.on('connection', (socket) => {
    const u = socket.data.user;
    socket.join('staff');
    socket.join(`role:${u.role}`);
    if (u.wilayaCode) socket.join(`wilaya:${u.wilayaCode}`);
  });
  return io;
}

/** Diffusion vers le personnel authentifié. Sans serveur Socket.IO (tests, CLI), ne fait rien. */
export function emit(event: string, payload: unknown) {
  io?.to('staff').emit(event, payload);
}
