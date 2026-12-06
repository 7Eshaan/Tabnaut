/**
 * Files the user chooses in the panel for an upload step. Their contents go
 * to the page as data (the page sees them as if picked in its own file
 * dialog); the model never sees them, only their names and sizes.
 */
import type { UploadFile } from '@/perception/types';

/** The most Tabnaut uploads in one step. */
export const UPLOAD_LIMIT_BYTES = 10 * 1024 * 1024;

/** A chosen file, as it crosses into the page. */
export async function uploadOf(file: File): Promise<UploadFile> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return { name: file.name, type: file.type, data: btoa(binary) };
}
