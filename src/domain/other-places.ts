/**
 * What a folder of data holds that belongs to other places (wiki
 * features/project-files). A resource at the root of a world or a laptop
 * workspace (a project's top-level data) shares its folder with the
 * repository checkouts, the other resources and tavya's own folders, and
 * must never take them: not when saved, merged, fetched, dropped or pulled.
 * `names` are its top-level entries that are such a place, never one of its
 * own; `inside` are deeper places (data at `notes/raw` beside the data's own
 * `notes/`), relative to its folder. Pure, and free of server imports: the
 * `tavya` CLI uses it too, and `tavya-data` reads it from its manifest.
 */
export interface OtherPlaces { names: string[]; inside: string[] }

/** The places of `places` that lie inside `target`'s folder. Both are
 * relative to the same root (`.` is the root itself). */
export function otherPlaces(target: string, places: Iterable<string>): OtherPlaces {
  const own = relativePlace(target);
  const names = new Set<string>(); const inside = new Set<string>();
  for (const place of places) {
    const other = relativePlace(place);
    if (other === own || other === '..' || other.startsWith('../')) continue;
    if (own && !other.startsWith(`${own}/`)) continue;
    const relative = own ? other.slice(own.length + 1) : other;
    if (relative) (relative.includes('/') ? inside : names).add(relative);
  }
  // A place deeper inside another is that one's: only the outermost matters.
  for (const deeper of [...inside]) if (names.has(deeper.split('/')[0]!)) inside.delete(deeper);
  return { names: [...names].sort(), inside: [...inside].sort() };
}

/** Whether `relative` (inside the resource's folder) is, or lies in, another place. */
export function elsewhere(others: OtherPlaces | undefined, relative: string): boolean {
  if (!others || !relative) return false;
  return others.names.includes(relative.split('/')[0]!) || others.inside.some((place) => relative === place || relative.startsWith(`${place}/`));
}

/** Whether another place lies strictly inside `relative`. */
export function holdsOther(others: OtherPlaces | undefined, relative: string): boolean {
  return Boolean(others?.inside.some((place) => place.startsWith(`${relative}/`)));
}

function relativePlace(value: string): string {
  const parts: string[] = [];
  for (const segment of value.replace(/\\/g, '/').split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') { if (parts.length && parts[parts.length - 1] !== '..') parts.pop(); else parts.push('..'); continue; }
    parts.push(segment);
  }
  return parts.join('/');
}
