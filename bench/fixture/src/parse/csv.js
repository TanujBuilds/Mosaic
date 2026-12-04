// Minimal RFC 4180 style CSV: comma separated, fields optionally wrapped in
// double quotes, rows separated by \n or \r\n.
export function parseCsv(text) {
  const source = String(text ?? '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let line = 1;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '""';
          i++;
        } else {
          quoted = false;
        }
        continue;
      }
      if (ch === '\n') line++;
      field += ch;
      continue;
    }
    if (ch === '"' && field === '') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' && source[i + 1] === '\n') continue;
    else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      line++;
    } else field += ch;
  }
  if (quoted) throw new Error(`unterminated quote on line ${line}`);
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export function toCsv(rows) {
  return rows.map(row => row.map(quote).join(',')).join('\n') + '\n';
}

function quote(value) {
  const text = String(value ?? '');
  return /[",]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
