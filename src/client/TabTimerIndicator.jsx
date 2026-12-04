import { useEffect, useRef } from 'react';
import { useTimer, useTick } from './context';
import { fmtClock } from './format';

const BASE_TITLE = 'Time Tracker';
const ICON_SIZE = 64;

/** Shows the running timer in the browser tab: a blinking "recording" dot on the favicon, and the live elapsed time in the title. */
export default function TabTimerIndicator() {
  const { running, elapsedOf } = useTimer();
  const now = useTick(!!running);
  const baseIcon = useRef(null);
  const canvas = useRef(null);
  const link = useRef(null);
  const original = useRef(null);
  const lit = useRef(true);

  useEffect(() => {
    const img = new Image();
    img.src = '/favicon.svg';
    img.onload = () => { baseIcon.current = img; };
  }, []);

  useEffect(() => {
    let el = document.querySelector('link[rel="icon"]');
    if (!el) { el = document.createElement('link'); el.rel = 'icon'; document.head.appendChild(el); }
    link.current = el;
    original.current = { href: el.href, type: el.type };
  }, []);

  useEffect(() => {
    if (!running) {
      document.title = BASE_TITLE;
      const el = link.current;
      if (el && original.current) { el.type = original.current.type || 'image/svg+xml'; el.href = original.current.href; }
      return undefined;
    }
    const draw = () => {
      const img = baseIcon.current;
      const el = link.current;
      if (!img || !el) return;
      if (!canvas.current) canvas.current = document.createElement('canvas');
      const c = canvas.current;
      c.width = ICON_SIZE; c.height = ICON_SIZE;
      const ctx = c.getContext('2d');
      ctx.clearRect(0, 0, ICON_SIZE, ICON_SIZE);
      ctx.drawImage(img, 0, 0, ICON_SIZE, ICON_SIZE);
      lit.current = !lit.current;
      ctx.globalAlpha = lit.current ? 1 : 0.3;
      ctx.beginPath();
      ctx.arc(ICON_SIZE - 16, 16, 14, 0, Math.PI * 2);
      ctx.fillStyle = '#ef4444';
      ctx.fill();
      ctx.lineWidth = 4;
      ctx.strokeStyle = 'rgba(16,19,28,0.95)';
      ctx.stroke();
      ctx.globalAlpha = 1;
      el.type = 'image/png';
      el.href = c.toDataURL('image/png');
    };
    draw();
    const blink = setInterval(draw, 600);
    return () => clearInterval(blink);
  }, [running]);

  useEffect(() => {
    if (!running) return;
    document.title = `${fmtClock(elapsedOf(running, now))} · ${running.task?.title || 'Timer running'}`;
  }, [running, now, elapsedOf]);

  return null;
}
