import { useEffect, useRef } from 'react';
import { io, type Socket } from 'socket.io-client';
import { getToken } from './api';

let socket: Socket | null = null;

export function connectSocket() {
  if (socket || !getToken()) return socket;
  socket = io({ auth: { token: getToken() }, transports: ['websocket', 'polling'] });
  return socket;
}

export function disconnectSocket() {
  socket?.disconnect();
  socket = null;
}

/** Abonnement à un ou plusieurs événements temps réel. */
export function useRealtime(events: string | string[], handler: (payload: any, event: string) => void) {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    const s = connectSocket();
    if (!s) return;
    const list = Array.isArray(events) ? events : [events];
    const fns = list.map((ev) => {
      const fn = (p: any) => ref.current(p, ev);
      s.on(ev, fn);
      return [ev, fn] as const;
    });
    return () => { for (const [ev, fn] of fns) s.off(ev, fn); };
  }, [Array.isArray(events) ? events.join(',') : events]);
}

/** Signal sonore pour les alertes prioritaires (Web Audio, sans fichier externe). */
export function beep(times = 3) {
  try {
    const ctx = new AudioContext();
    for (let i = 0; i < times; i++) {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = 880;
      o.connect(g); g.connect(ctx.destination);
      const t = ctx.currentTime + i * 0.35;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.25);
      o.start(t); o.stop(t + 0.27);
    }
  } catch { /* audio non disponible */ }
}
