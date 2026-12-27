import { error } from '@sveltejs/kit';
import { getShare, shareLive, sharePreviewArt } from '$lib/server/share';
import { resolveInMediaRoot, serveFile } from '$lib/server/files';
import { resizedImage } from '$lib/server/imagecache';
import type { RequestHandler } from './$types';

// The picture a shared link is shown with: the one a chat app draws in its preview card and the
// share sheet shows above its buttons. WHICH picture is the server's decision (share.ts
// `sharePreviewArt`): a movie's poster, an episode's show poster, a creator video's own still.
//
// Public like the page it belongs to (the auth hook lets /s/… through), and granted by a live link
// alone: a chat app's crawler holds no cookie, and a link with a password is shown by its picture
// too (the password is for watching; see the page's load). This is the ONE thing about the video a
// locked link serves: /thumb, /media and /subs stay closed until the password was entered.
// The address holds the token and nothing else, so it says nothing about what is in the library.
export const GET: RequestHandler = async ({ params, request }) => {
	const share = getShare(params.token);
	if (!share || !shareLive(share)) throw error(404);
	const art = sharePreviewArt(share.video_id);
	if (!art) throw error(404);
	const { absPath, stat } = await resolveInMediaRoot(art.rel);
	// One size per shape: a preview card is small, a poster on disk can be several megabytes, and
	// some apps give up on a large picture. A miss or a failure serves the original.
	const small = await resizedImage(absPath, stat, art.tall ? 640 : 1280);
	if (small) return serveFile(request, small.absPath, small.stat);
	return serveFile(request, absPath, stat);
};
