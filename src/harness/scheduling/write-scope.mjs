// Write-scope overlap, shared by the capacity scheduler and the approved split
// (R33). This module imports nothing so the goal contract can use it without an
// import cycle through the scheduler.
function scopeRoot(scope) {
  if (typeof scope !== 'string' || !scope || scope.includes('..')) return null;
  const prefix = scope.split(/[?*[{]/, 1)[0];
  const root = (prefix === scope ? prefix : prefix.slice(0, prefix.lastIndexOf('/') + 1)).replace(/\/$/, '');
  return root || null;
}
export function scopesOverlap(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || !b.length) return true;
  return a.some(left =>
    b.some(right => {
      const x = scopeRoot(left),
        y = scopeRoot(right);
      return !x || !y || x === y || x.startsWith(y + '/') || y.startsWith(x + '/');
    }),
  );
}
