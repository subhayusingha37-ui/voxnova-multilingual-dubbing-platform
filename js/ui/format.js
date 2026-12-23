// js/ui/format.js
// Turns raw numbers and dates into the text shown on screen.
import { CONFIG } from '../config.js';

const two = n => String(Math.floor(n)).padStart(2, '0');

// Film timecode: 01:12:05:14 means hours:minutes:seconds:frames
export function timecode(sec, fps = CONFIG.FPS) {
  const s = Math.max(0, Number(sec) || 0);
  const whole = Math.floor(s);
  const frames = Math.min(fps - 1, Math.floor((s - whole) * fps));
  return `${two(whole / 3600)}:${two((whole / 60) % 60)}:${two(whole % 60)}:${two(frames)}`;
}

// Line times: 01:12:05.4 (tenths of a second, easy to type)
export function clock(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const whole = Math.floor(s);
  const tenth = Math.floor((s - whole) * 10);
  return `${two(whole / 3600)}:${two((whole / 60) % 60)}:${two(whole % 60)}.${tenth}`;
}

// Reads "01:12:05.4", "12:05.4" or "65.4". Returns NaN when it cannot.
export function parseClock(text) {
  const clean = String(text ?? '').trim();
  if (!clean) return NaN;
  const parts = clean.split(':').map(Number);
  if (parts.length > 3 || parts.some(p => Number.isNaN(p) || p < 0)) return NaN;
  return parts.reduce((total, part) => total * 60 + part, 0);
}

// Whole seconds as hh:mm:ss, used for segment ranges
export function hms(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  return `${two(s / 3600)}:${two((s / 60) % 60)}:${two(s % 60)}`;
}

// Friendly length: "2h 59m" or "4m 12s"
export function duration(sec) {
  const s = Math.round(Number(sec) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${two(m)}m` : `${m}m ${two(s % 60)}s`;
}

// File size: "512 KB", "3.2 GB"
export function bytes(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Number(n);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 || v >= 10 ? 0 : 1)} ${units[i]}`;
}

export function percent(fraction) {
  return `${Math.round((Number(fraction) || 0) * 100)}%`;
}

// "12 min ago", from an ISO string or a timestamp in milliseconds
export function ago(value) {
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!ms) return '—';
  const minutes = Math.floor(Math.max(0, Date.now() - ms) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

// Seconds to "42 s", "18 min" or "2.5 h"
export function etaText(seconds) {
  if (seconds === null || seconds === undefined || Number.isNaN(seconds)) return '—';
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  return `${(seconds / 3600).toFixed(1)} h`;
}
