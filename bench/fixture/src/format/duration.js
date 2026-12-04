// 90 -> "1h 30m", 120 -> "2h", 45 -> "45m".
export function formatMinutes(total) {
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  return [hours ? `${hours}h` : '', minutes ? `${minutes}m` : ''].filter(Boolean).join(' ');
}

// 90 -> "1.50", for invoices.
export function formatHours(total) {
  return (total / 60).toFixed(2);
}
