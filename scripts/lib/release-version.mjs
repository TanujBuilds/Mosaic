// @ts-check
// Mosaic release version rules, shared by the release script and its tests.
// Versions are X.Y.Z (a public release) or X.Y.Z-beta.N (a pre-release before
// it). The installer, the onboarding guide and the install receipts accept only
// these two shapes, so -rc.N and similar suffixes are refused here.
export const VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-beta\.(0|[1-9]\d{0,8}))?$/;
export const isPrerelease = version => version.includes('-beta.');
// Same order as install.sh: a pre-release sorts before its public release.
export function compareVersions(a, b) {
  const tuple = v => {
    const m = VERSION.exec(v);
    if (!m) throw Error(`Unfamiliar version ${v}`);
    const [, x, y, z, beta] = m;
    return [+x, +y, +z, beta === undefined ? 1 : 0, +(beta ?? 0)];
  };
  const [ta, tb] = [tuple(a), tuple(b)];
  for (let i = 0; i < ta.length; i++) if (ta[i] !== tb[i]) return Math.sign(ta[i] - tb[i]);
  return 0;
}
// How people see a version. The 0.1.0 betas were called "Beta .297".
export const versionLabel = version =>
  /^0\.1\.0-beta\.\d+$/.test(version)
    ? `Beta .${version.split('.').at(-1)}`
    : version.replace(/-beta\.(\d+)$/, ' beta $1');
