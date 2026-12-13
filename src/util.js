import { config } from './config.js';

export const log = (scope, ...a) => console.log(new Date().toISOString(), `[${scope}]`, ...a);
export const warn = (scope, ...a) => console.warn(new Date().toISOString(), `[${scope}]`, ...a);

/** Normalize to E.164 (+15551234567). Returns '' for internal / empty numbers. */
export function normalizePhone(raw) {
  if (raw == null) return '';
  let s = String(raw).trim();
  if (!s) return '';
  const plus = s.startsWith('+');
  let d = s.replace(/\D/g, '');
  if (!d) return '';
  if (plus) return '+' + d;
  if (d.startsWith('00')) return '+' + d.slice(2);
  const cc = config.defaultCountryCode;
  if (cc === '1') {
    if (d.length === 10) return '+1' + d;
    if (d.length === 11 && d.startsWith('1')) return '+' + d;
  }
  if (d.length <= 6) return ''; // extension / short code, not an external number
  return d.startsWith(cc) ? '+' + d : '+' + cc + d.replace(/^0+/, '');
}

/** (603) 491-2450 style for US numbers, otherwise E.164. */
export function prettyPhone(e164) {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164 || '');
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : (e164 || '');
}

/** Seconds from "hh:mm:ss", "mm:ss", ISO-8601 "PT1H2M3.5S", .NET "1.02:03:04" or a number. */
export function toSeconds(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return Math.max(0, Math.round(v));
  const s = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(parseFloat(s));
  const iso = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?$/i.exec(s);
  if (iso) return Math.round((+iso[1] || 0) * 86400 + (+iso[2] || 0) * 3600 + (+iso[3] || 0) * 60 + (parseFloat(iso[4]) || 0));
  const net = /^(?:(\d+)\.)?(\d+):(\d{1,2}):(\d{1,2})(?:\.\d+)?$/.exec(s);
  if (net) return (+net[1] || 0) * 86400 + +net[2] * 3600 + +net[3] * 60 + +net[4];
  const ms = /^(\d+):(\d{1,2})$/.exec(s);
  if (ms) return +ms[1] * 60 + +ms[2];
  return 0;
}

/** Parse many timestamp shapes into epoch ms. */
export function toMillis(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  const s = String(v).trim();
  if (/^\d{12,14}$/.test(s)) return +s;
  if (/^\d{9,11}$/.test(s)) return +s * 1000;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
}

const partsFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: config.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short',
});
/** Local calendar fields in the business time zone. */
export function localParts(ms) {
  const p = Object.fromEntries(partsFmt.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: parseInt(p.hour, 10), weekday: p.weekday };
}

export function todayLocal() { return localParts(Date.now()).date; }
export function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10);
}

export const sleep = ms => new Promise(r => setTimeout(r, ms));

export function fmtDur(sec) {
  sec = Math.round(sec || 0);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m ${String(s).padStart(2, '0')}s`;
}
