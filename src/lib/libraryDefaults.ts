/**
 * Defaults for a NEW library, by format. One place, used by the server (suggested libraries) and by
 * the Libraries page (the add form and the suggestion rows), so both propose the same thing. The
 * owner can change every one of them per library, before adding and after.
 */
export type LibraryFormatName = 'channels' | 'series' | 'movies';

/**
 * Do a new library's items show in the Recent feed?
 *
 * Channels and shows: yes, a new upload or episode is what Recent is for. Movies: NO (owner decision
 * 2026-12-24). A film collection is browsed from its own wall, and indexing one puts every film in
 * the feed at once, dated by its file, which buries everything else. Search, genres and the wall
 * itself are untouched by this setting.
 */
export const showsInRecentByDefault = (format: LibraryFormatName): boolean => format !== 'movies';
