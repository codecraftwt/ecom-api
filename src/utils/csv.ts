import { Response } from 'express';

export interface CsvColumn<T> {
  label: string;
  value: (row: T) => unknown;
}

function toCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return String(value);
  let text = value instanceof Date ? value.toISOString() : String(value);
  // Spreadsheets run cells that start like a formula, and names and notes come from customers.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function sendCsv<T>(
  res: Response,
  filename: string,
  columns: CsvColumn<T>[],
  rows: T[],
): void {
  const lines = [
    columns.map((c) => toCell(c.label)).join(','),
    ...rows.map((row) => columns.map((c) => toCell(c.value(row))).join(',')),
  ];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}.csv"`);
  // The byte order mark makes Excel read the file as UTF-8.
  res.send(`﻿${lines.join('\r\n')}`);
}
