// Plain text table: a header row, a rule, then the rows. Columns are separated
// by two spaces; `align` marks columns to right-align.
export function renderTable(headers, rows, {align = []} = {}) {
  const cells = [headers, ...rows].map(row => row.map(cell => String(cell ?? '')));
  const widths = headers.map((_, column) => Math.max(...cells.map(row => row[column].length)));
  const line = row =>
    row
      .map((cell, column) =>
        align[column] === 'right' ? cell.padStart(widths[column]) : cell.padEnd(widths[column]),
      )
      .join('  ')
      .trimEnd();
  const rule = widths.map(width => '-'.repeat(width)).join('  ');
  return [line(cells[0]), rule, ...cells.slice(1).map(line)].join('\n');
}
