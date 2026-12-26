/**
 * What a backup file holds, as a page shows it BEFORE it is restored. Made by the server
 * (`lib/server/backup.ts`), read by the restore pages: the one type both sides share.
 */
export interface BackupSummary {
	/** When it was made. Null for a file that carries no date (a copy of state.db made by hand). */
	createdAt: number | null;
	/** The MytView version that wrote it; null when the file does not say. */
	serverVersion: string | null;
	/** `desktop`: made by MytView Desktop. */
	origin: 'desktop' | 'server' | null;
	/**
	 * The owner account in it was made by MytView Desktop and never given a name and a password by
	 * a person: nobody was shown its password, so a restore on a new server asks for both.
	 */
	appMadeOwner: boolean;
	/** The owner's sign-in name in the backup. */
	owner: string;
	accounts: number;
	/** The libraries' names, in their id order. */
	libraries: string[];
	/** How many different videos somebody has started or finished. */
	watchedVideos: number;
	bytes: number;
}

/** "1.4 MB": a file size for a person. */
export function fileSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** One line of what is inside: "3 accounts, 4 libraries, watch state for 1,204 videos". */
export function backupContents(s: Pick<BackupSummary, 'accounts' | 'libraries' | 'watchedVideos'>): string {
	const n = (count: number, one: string, many: string) => `${count.toLocaleString('en')} ${count === 1 ? one : many}`;
	return [
		n(s.accounts, 'account', 'accounts'),
		n(s.libraries.length, 'library', 'libraries'),
		`watch state for ${n(s.watchedVideos, 'video', 'videos')}`
	].join(', ');
}
