import qrcode from 'qrcode-generator';

/**
 * PASS-1: a QR code drawn IN THE PAGE from the bundled qrcode-generator
 * library (MIT, no dependencies, no network code). Never an outside QR
 * service: the token never leaves the browser and the portal server.
 *
 * Returns one SVG path of dark modules on a grid of `size` units, with a
 * four-module quiet zone (the QR standard's). Byte mode; error correction Q
 * (about 25% of the code may be damaged), because a sticker lives on a car
 * windscreen. The ticket's QR (Android) uses M; both scan the same way.
 */
export interface QrDrawing {
  /** Modules per side, quiet zone included: the SVG viewBox is 0 0 size size. */
  size: number;
  /** The dark modules, one "M x y h1 v1 h-1 z" square each. */
  path: string;
  /** Modules per side without the quiet zone. */
  modules: number;
}

export const QUIET_ZONE = 4;

export function qrDrawing(text: string): QrDrawing {
  const qr = qrcode(0, 'Q');
  qr.addData(text, 'Byte');
  qr.make();
  const modules = qr.getModuleCount();
  let path = '';
  for (let row = 0; row < modules; row++) {
    for (let col = 0; col < modules; col++) {
      if (qr.isDark(row, col)) path += `M${col + QUIET_ZONE} ${row + QUIET_ZONE}h1v1h-1z`;
    }
  }
  return { size: modules + 2 * QUIET_ZONE, path, modules };
}
