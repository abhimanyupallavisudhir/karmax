/** A write the native writer does not make: the version is saved in another
 * storage location than new ones go to (its content is not in the repository
 * a native write adds to), or native writes are off on this server
 * (`KARMAX_RESTIC_NATIVE=0`, the escape hatch). A change then restores the
 * version and saves it whole with restic instead; what only the native writer
 * does (a resumable upload's parts, a graft) is refused (wiki
 * features/project-files; planned/files-drive § The escape hatch). */
export class NativeWriteUnavailable extends Error {
  constructor(name: string, readonly why: 'location' | 'off' = 'location') {
    super(why === 'off' ? `${name} can’t be written piece by piece on this server (native writes are off)` : `${name} is saved in another storage location`);
    this.name = 'NativeWriteUnavailable';
  }
}
