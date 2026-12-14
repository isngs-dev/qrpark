/**
 * PASS-2c: the pass sticker's text lines, sized to fit. Written new.
 *
 * Under the holder's name, ONE line: the vehicle type, then the plate
 * ("Bike · TEST 002"). The sticker stays 96 mm wide with 5 mm margins, so
 * the text has 86 mm. The line is drawn in the monospace font, whose letters
 * are all the same width (about 0.6 of the size, 0.65 with the letter
 * spacing), so its width can be worked out from its length:
 *
 *  - it starts at 7 mm (the plate's size before PASS-2c) and shrinks to fit,
 *    down to 3.2 mm (still readable at arm's length);
 *  - if it is still too long at 3.2 mm, the VEHICLE TYPE is shortened with
 *    "…"; the plate is never cut.
 *
 * The holder's name (proportional font) shrinks from 4.6 mm to 3.2 mm, then
 * wraps onto a second line rather than being cut.
 *
 * Nothing here touches the QR: its content is the token, unchanged.
 */

export const STICKER_TEXT_WIDTH_MM = 86;
export const VEHICLE_LINE_MAX_MM = 7;
export const NAME_MAX_MM = 4.6;
export const TEXT_MIN_MM = 3.2;
/** Width of one monospace character, letter spacing included, per mm of font size. */
export const MONO_CHAR_EM = 0.65;
/** A generous average for the proportional bold font of the name. */
export const NAME_CHAR_EM = 0.6;
export const SEPARATOR = ' · ';

export interface StickerLine {
  text: string;
  sizeMm: number;
}

const round = (n: number) => Math.floor(n * 10) / 10;
const chars = (s: string) => [...s].length;

/** The vehicle type and plate on one line that fits, the plate always whole. */
export function stickerVehicleLine(vehicleType: string, plate: string, widthMm = STICKER_TEXT_WIDTH_MM): StickerLine {
  const type = vehicleType.trim().replace(/\s+/g, ' ');
  const plateText = plate.trim();
  const fits = (text: string, size: number) => chars(text) * MONO_CHAR_EM * size <= widthMm;
  const full = type ? `${type}${SEPARATOR}${plateText}` : plateText;
  const size = round(Math.min(VEHICLE_LINE_MAX_MM, widthMm / (Math.max(1, chars(full)) * MONO_CHAR_EM)));
  if (size >= TEXT_MIN_MM) return { text: full, sizeMm: size };

  // At the smallest size: shorten the vehicle type, never the plate.
  const room = Math.floor(widthMm / (MONO_CHAR_EM * TEXT_MIN_MM)) - chars(plateText) - chars(SEPARATOR);
  if (room >= 2) {
    const kept = [...type].slice(0, room - 1).join('').trimEnd();
    const text = `${kept}…${SEPARATOR}${plateText}`;
    if (fits(text, TEXT_MIN_MM)) return { text, sizeMm: TEXT_MIN_MM };
  }
  // No room for any of the type: the plate alone, as large as fits (it is never cut).
  return { text: plateText, sizeMm: round(Math.min(VEHICLE_LINE_MAX_MM, widthMm / (Math.max(1, chars(plateText)) * MONO_CHAR_EM))) };
}

/** The holder's name: as large as fits on one line, down to 3.2 mm; longer names wrap (two lines), never cut. */
export function stickerNameLine(name: string, widthMm = STICKER_TEXT_WIDTH_MM): StickerLine & { wraps: boolean } {
  const text = name.trim().replace(/\s+/g, ' ');
  const size = round(Math.min(NAME_MAX_MM, widthMm / (Math.max(1, chars(text)) * NAME_CHAR_EM)));
  if (size >= TEXT_MIN_MM) return { text, sizeMm: size, wraps: false };
  return { text, sizeMm: TEXT_MIN_MM, wraps: true };
}
