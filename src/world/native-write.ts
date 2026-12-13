/** A version saved in another storage location than new ones go to: its
 * content is not in the repository a native write adds to, so the change
 * restores it and saves it whole there instead (wiki features/project-files). */
export class NativeWriteUnavailable extends Error {
  constructor(name: string) { super(`${name} is saved in another storage location`); this.name = 'NativeWriteUnavailable'; }
}
