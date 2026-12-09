import { Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/**
 * PASS-1: receipt images on a PRIVATE directory (RECEIPTS_DIR; on the server a
 * Docker volume mounted only into the api, included in backup.sh). Each file
 * is named by its stored_file id: never by anything a client sent. A file is
 * written once (never overwritten) and read back only after its SHA-256 is
 * checked against the database row.
 *
 * Nothing here is served by a web server: the bytes leave only through the
 * admin-only, audited GET /admin/passes/:id/receipt.
 */
@Injectable()
export class ReceiptStore {
  private readonly logger = new Logger(ReceiptStore.name);

  /** Infrastructure, from the environment; the default is for development. */
  dir(): string {
    return resolve(process.env.RECEIPTS_DIR?.trim() || 'data/receipts');
  }

  private path(id: string): string {
    // id is a uuid generated here, never client text.
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new InternalServerErrorException('Bad receipt id');
    return join(this.dir(), id);
  }

  static sha256(bytes: Buffer): string {
    return createHash('sha256').update(bytes).digest('hex');
  }

  /** Writes a new file; fails rather than overwrite one. */
  async write(id: string, bytes: Buffer): Promise<void> {
    await mkdir(this.dir(), { recursive: true, mode: 0o700 });
    const part = `${this.path(id)}.part`;
    await writeFile(part, bytes, { flag: 'wx', mode: 0o600 });
    await rename(part, this.path(id));
  }

  /** Removes a file written in this request whose database row was then refused. Never any other file. */
  async discardUnsaved(id: string): Promise<void> {
    await unlink(this.path(id)).catch(() => undefined);
  }

  async read(id: string, sha256: string): Promise<Buffer> {
    let bytes: Buffer;
    try {
      bytes = await readFile(this.path(id));
    } catch {
      this.logger.error(`RECEIPT_MISSING: the file for stored_file ${id} is not on the receipts volume`);
      throw new InternalServerErrorException('The receipt file is missing. Restore it from the backup.');
    }
    if (ReceiptStore.sha256(bytes) !== sha256) {
      this.logger.error(`RECEIPT_DAMAGED: the file for stored_file ${id} does not match its SHA-256`);
      throw new InternalServerErrorException('The receipt file is damaged. Restore it from the backup.');
    }
    return bytes;
  }
}
