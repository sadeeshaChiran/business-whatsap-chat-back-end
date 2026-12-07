import { existsSync } from 'fs';
import { join } from 'path';
import PDFDocument from 'pdfkit';
import * as XLSX from 'xlsx';

/** A report's rows as Excel, PDF or CSV (made when downloaded / sent, from the rows kept with the run). */
export type ReportColumn = { key: string; label: string; type: 'text' | 'number' | 'money' | 'date' | 'percent' };
export type ReportData = { title: string; subtitle: string; columns: ReportColumn[]; rows: Array<Record<string, unknown>>; totals: string[]; truncated: boolean };
export type ReportFormat = 'excel' | 'pdf' | 'csv';

export const REPORT_MIME: Record<ReportFormat, string> = {
  excel: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pdf: 'application/pdf', csv: 'text/csv',
};
const EXT: Record<ReportFormat, string> = { excel: 'xlsx', pdf: 'pdf', csv: 'csv' };

export function reportFileName(title: string, format: ReportFormat, at = new Date()) {
  const day = new Date(at.getTime() + 330 * 60_000).toISOString().slice(0, 10);
  const base = title.replace(/[^\p{L}\p{N} _-]+/gu, '').replace(/\s+/g, '-').slice(0, 60) || 'report';
  return `${base}-${day}.${EXT[format]}`;
}

/** Columns the AI described, plus any column of the result it did not describe (never lose data). */
export function reportColumns(keys: string[], described: Array<Partial<ReportColumn>> = []): ReportColumn[] {
  const types = new Set(['text', 'number', 'money', 'date', 'percent']);
  return keys.map((key) => {
    const d = described.find((c) => c?.key === key);
    const label = String(d?.label ?? '').trim() || key.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
    return { key, label: label.slice(0, 60), type: (types.has(String(d?.type)) ? d!.type : 'text') as ReportColumn['type'] };
  });
}

export function totalsRow(data: ReportData): Record<string, number> | null {
  const keys = data.totals.filter((k) => data.columns.some((c) => c.key === k));
  if (!keys.length || !data.rows.length) return null;
  const out: Record<string, number> = {};
  for (const key of keys) out[key] = Math.round(data.rows.reduce((sum, r) => sum + (Number(r[key]) || 0), 0) * 100) / 100;
  return out;
}

export function formatCell(value: unknown, type: ReportColumn['type']): string {
  if (value === null || value === undefined || value === '') return '';
  const n = Number(value);
  if (type === 'money' && Number.isFinite(n)) return `Rs ${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
  if (type === 'number' && Number.isFinite(n)) return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (type === 'percent' && Number.isFinite(n)) return `${Math.round(n * 10) / 10}%`;
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return String(value);
}

export function buildReportFile(data: ReportData, format: ReportFormat): Buffer {
  if (format === 'pdf') throw new Error('use buildReportPdf');
  const totals = totalsRow(data);
  if (format === 'csv') {
    const esc = (v: unknown) => { const s = v === null || v === undefined ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const lines = [data.columns.map((c) => esc(c.label)).join(',')];
    for (const row of data.rows) lines.push(data.columns.map((c) => esc(row[c.key])).join(','));
    if (totals) lines.push(data.columns.map((c, i) => esc(c.key in totals ? totals[c.key] : i === 0 ? 'Total' : '')).join(','));
    return Buffer.from(`﻿${lines.join('\n')}`, 'utf8');
  }
  const aoa: unknown[][] = [[data.title], [data.subtitle], [], data.columns.map((c) => c.label)];
  for (const row of data.rows) {
    aoa.push(data.columns.map((c) => {
      const v = row[c.key];
      if ((c.type === 'money' || c.type === 'number' || c.type === 'percent') && v !== null && v !== '' && Number.isFinite(Number(v))) return Number(v);
      return v === null || v === undefined ? '' : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : v;
    }));
  }
  if (totals) aoa.push(data.columns.map((c, i) => (c.key in totals ? totals[c.key] : i === 0 ? 'Total' : '')));
  if (data.truncated) aoa.push([], [`Only the first ${data.rows.length.toLocaleString('en-US')} rows are shown.`]);
  const sheet = XLSX.utils.aoa_to_sheet(aoa);
  sheet['!cols'] = data.columns.map((c) => ({ wch: Math.min(50, Math.max(c.label.length + 2, ...data.rows.slice(0, 200).map((r) => String(r[c.key] ?? '').length + 2), 8)) }));
  // money and numbers with thousands separators
  data.columns.forEach((c, ci) => {
    if (c.type !== 'money' && c.type !== 'number') return;
    for (let r = 4; r < aoa.length; r += 1) {
      const cell = sheet[XLSX.utils.encode_cell({ r, c: ci })];
      if (cell && cell.t === 'n') cell.z = c.type === 'money' ? '#,##0.00' : '#,##0.##';
    }
  });
  sheet['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 3, c: 0 }, e: { r: 3 + data.rows.length, c: Math.max(0, data.columns.length - 1) } }) };
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, data.title.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31) || 'Report');
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

const FONT_FILES = {
  latin: 'NotoSans_400Regular.ttf', latinBold: 'NotoSans_700Bold.ttf',
  sinhala: 'NotoSansSinhala_400Regular.ttf', sinhalaBold: 'NotoSansSinhala_700Bold.ttf',
  tamil: 'NotoSansTamil_400Regular.ttf', tamilBold: 'NotoSansTamil_700Bold.ttf',
} as const;
function fontDir(): string | null {
  const candidates = [join(process.cwd(), 'assets', 'fonts'), join(__dirname, '..', '..', 'assets', 'fonts'), join(__dirname, '..', '..', '..', 'assets', 'fonts')];
  return candidates.find((dir) => existsSync(join(dir, FONT_FILES.latin))) ?? null;
}

/** A clean table PDF (landscape when there are many columns), Sinhala / Tamil fonts, a header on every page. */
export function buildReportPdf(data: ReportData, maxRows = 3000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const landscape = data.columns.length > 5;
    const doc = new PDFDocument({ size: 'A4', layout: landscape ? 'landscape' : 'portrait', margin: 36, info: { Title: data.title } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const dir = fontDir();
    if (dir) for (const [name, file] of Object.entries(FONT_FILES)) doc.registerFont(name, join(dir, file));
    const font = (text: string, bold = false) => {
      if (!dir) return bold ? 'Helvetica-Bold' : 'Helvetica';
      if (/[඀-෿]/.test(text)) return bold ? 'sinhalaBold' : 'sinhala';
      if (/[஀-௿]/.test(text)) return bold ? 'tamilBold' : 'tamil';
      return bold ? 'latinBold' : 'latin';
    };
    const left = 36;
    const width = doc.page.width - 72;
    const bottom = doc.page.height - 40;
    const size = data.columns.length > 9 ? 7 : 8.5;

    // column widths: by content length, numbers right-aligned
    const sample = data.rows.slice(0, 300);
    const weight = data.columns.map((c) => Math.min(40, Math.max(c.label.length, ...sample.map((r) => formatCell(r[c.key], c.type).length), 4)));
    const sum = weight.reduce((a, b) => a + b, 0) || 1;
    const widths = weight.map((w) => (w / sum) * width);
    const right = (c: ReportColumn) => c.type === 'money' || c.type === 'number' || c.type === 'percent';
    const cellText = (text: string, w: number, bold = false) => {
      let t = text.replace(/\s+/g, ' ');
      doc.font(font(t, bold)).fontSize(size);
      if (doc.widthOfString(t) <= w - 6) return t;
      while (t.length > 1 && doc.widthOfString(`${t}…`) > w - 6) t = t.slice(0, -1);
      return `${t}…`;
    };
    const rowHeight = size + 8;

    let y = 36;
    doc.rect(0, 0, doc.page.width, 6).fill('#7c3aed');
    doc.font(font(data.title, true)).fontSize(16).fillColor('#0f172a').text(data.title, left, y, { width });
    y = doc.y + 2;
    doc.font(font(data.subtitle)).fontSize(9).fillColor('#64748b').text(data.subtitle, left, y, { width });
    y = doc.y + 10;

    const header = () => {
      doc.rect(left, y, width, rowHeight + 2).fill('#ede9fe');
      let x = left;
      data.columns.forEach((c, i) => {
        const t = cellText(c.label, widths[i], true);
        doc.font(font(t, true)).fontSize(size).fillColor('#4c1d95').text(t, x + 3, y + 4, { width: widths[i] - 6, align: right(c) ? 'right' : 'left', lineBreak: false });
        x += widths[i];
      });
      y += rowHeight + 2;
    };
    const line = (values: string[], opts: { bold?: boolean; fill?: string } = {}) => {
      if (y + rowHeight > bottom) { doc.addPage(); y = 36; header(); }
      if (opts.fill) doc.rect(left, y, width, rowHeight).fill(opts.fill);
      let x = left;
      data.columns.forEach((c, i) => {
        const t = cellText(values[i], widths[i], opts.bold);
        doc.font(font(t, opts.bold)).fontSize(size).fillColor('#0f172a').text(t, x + 3, y + 4, { width: widths[i] - 6, align: right(c) ? 'right' : 'left', lineBreak: false });
        x += widths[i];
      });
      y += rowHeight;
    };
    header();
    const rows = data.rows.slice(0, maxRows);
    rows.forEach((row, index) => line(data.columns.map((c) => formatCell(row[c.key], c.type)), { fill: index % 2 ? '#f8fafc' : undefined }));
    const totals = totalsRow(data);
    if (totals) line(data.columns.map((c, i) => (c.key in totals ? formatCell(totals[c.key], c.type) : i === 0 ? 'Total' : '')), { bold: true, fill: '#f1f5f9' });
    if (!rows.length) { doc.font(font('x')).fontSize(10).fillColor('#64748b').text('No rows for this report.', left, y + 8); }
    if (data.truncated || data.rows.length > rows.length) {
      doc.font(font('x')).fontSize(8).fillColor('#64748b').text(`Only the first ${rows.length.toLocaleString('en-US')} rows are shown – download Excel for all.`, left, Math.min(y + 8, bottom));
    }
    doc.end();
  });
}

/** A short text table for WhatsApp (small results only). */
export function reportText(data: ReportData, maxRows = 15): string {
  const lines = [`*${data.title}*`, `_${data.subtitle}_`, ''];
  for (const row of data.rows.slice(0, maxRows)) lines.push(`• ${data.columns.map((c) => formatCell(row[c.key], c.type)).filter(Boolean).join(' · ')}`);
  const totals = totalsRow(data);
  if (totals) lines.push('', `*Total*: ${data.columns.filter((c) => c.key in totals).map((c) => `${c.label} ${formatCell(totals[c.key], c.type)}`).join(' · ')}`);
  if (data.rows.length > maxRows) lines.push('', `…and ${(data.rows.length - maxRows).toLocaleString('en-US')} more rows (in the file).`);
  if (!data.rows.length) lines.push('No rows for this report.');
  return lines.join('\n');
}
