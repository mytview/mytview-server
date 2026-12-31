<script lang="ts">
	import { onDestroy, onMount, tick } from 'svelte';
	import { fmtDuration, fmtViews, fmtDate, relDate } from '$lib/format';
	import { watchForStuck } from '$lib/stuckVideo';
	import { canPlayHls, OWN_PLAYER_MAX_PAUSE_MS, prefersOwnHls } from '$lib/hlsPlayer';
	import type Hls from 'hls.js'; // type-only; lazy-imported when a video actually needs HLS
	import { enhance } from '$app/forms';
	import type { ActionData, PageData } from './$types';

	// `form` is what the password form's action answered (a locked link only): a wrong password with
	// the tries left, or the minutes to wait after too many.
	let { data, form }: { data: PageData; form: ActionData } = $props();
	let unlocking = $state(false);
	const SITE = 'https://mytview.com';
	// The second line of a locked link's preview card: where the video is from, and what to do.
	const lockedLine = $derived(
		data.state === 'locked' ? [data.channel, 'Enter the password to watch.'].filter(Boolean).join(' · ') : ''
	);

	let videoEl = $state<HTMLVideoElement>();
	let onHls = $state(false); // playing the live-HLS fallback stream
	let hlsNative = $state(false); // Safari/iOS: native HLS via the src attribute (vs hls.js over MSE: $lib/hlsPlayer)
	let hlsInst: Hls | null = null;
	let hlsRecoveries = 0;
	const MAX_HLS_RECOVERIES = 3;
	let lastPos = 0; // where the viewer is: every stream that is started begins here
	let stayPaused = false; // …and stays paused, if it replaces one that was (Player.svelte says why)
	let failed = $state(false); // no fallback left → fail-soft card
	let descOpen = $state(false);

	// Live-HLS fallback for a share recipient (no account): the page load ships a short-TTL signed
	// `hlsUrl` (the same capability URL native players use), so a source this browser can't decode —
	// or would play with SILENT audio and no MediaError (.mkv / Dolby-family, see preferHls) — still
	// plays. A slimmed-down twin of Player.svelte's switchToHls.
	async function switchToHls() {
		const hlsUrl = data.state === 'ok' ? data.hlsUrl : null;
		if (!hlsUrl || !videoEl || onHls) return;
		onHls = true;
		videoEl.autoplay = !stayPaused; // the attribute starts whatever is loaded
		if (prefersOwnHls(videoEl)) return playHlsItself();
		try {
			const { default: HlsCtor } = await import('hls.js/light'); // light: Player.svelte says why
			await tick(); // drop the <video> src before hls.js attaches
			if (!videoEl) return; // the page was left meanwhile
			if (!HlsCtor.isSupported()) return withoutHlsJs();
			const inst = new HlsCtor({
				fragLoadingTimeOut: 60_000,
				manifestLoadingTimeOut: 20_000,
				startPosition: lastPos > 0 ? lastPos : -1
			});
			hlsInst = inst;
			inst.on(HlsCtor.Events.ERROR, (_e, d) => {
				if (inst !== hlsInst) return;
				const gone = d.response?.code === 410; // paused for longer than the server keeps a stream
				if (!d.fatal && !gone) return;
				if (hlsRecoveries >= MAX_HLS_RECOVERIES) {
					inst.destroy();
					hlsInst = null;
					failed = true;
					return;
				}
				hlsRecoveries++;
				if (gone) setTimeout(renewHls, 0); // a new playlist is a new stream
				// Segment 503 while the live transcode catches up → resume loading; else flush past it.
				else if (d.type === HlsCtor.ErrorTypes.NETWORK_ERROR) inst.startLoad();
				else inst.recoverMediaError();
			});
			inst.loadSource(`${hlsUrl}&gone=1`); // told when the stream is over (410, contract §HLS)
			inst.attachMedia(videoEl);
			if (!stayPaused) videoEl.play?.().catch(() => {});
		} catch {
			withoutHlsJs();
		}
	}
	async function playHlsItself() {
		hlsNative = true;
		await tick(); // let the src flip to the playlist
		videoEl?.load();
		if (!stayPaused) videoEl?.play?.().catch(() => {});
	}
	/** hls.js cannot run here, or did not load: the browser's own player where it has one. */
	function withoutHlsJs() {
		hlsInst?.destroy();
		hlsInst = null;
		if (videoEl && canPlayHls(videoEl)) void playHlsItself();
		else failed = true;
	}
	/** The server no longer has this stream: a new one, from the same place. */
	function renewHls() {
		stayPaused = !!videoEl?.paused;
		hlsInst?.destroy();
		hlsInst = null;
		onHls = false;
		void switchToHls();
	}
	let pausedSince = 0; // ms; 0 = not paused
	function onPause() {
		pausedSince = Date.now();
	}
	function onPlay() {
		const pausedFor = pausedSince ? Date.now() - pausedSince : 0;
		pausedSince = 0;
		stayPaused = false;
		if (!hlsNative || pausedFor < OWN_PLAYER_MAX_PAUSE_MS) return;
		lastPos = videoEl?.currentTime ?? 0; // 0 when the video had ended: play starts it over
		renewHls();
	}
	function onTime() {
		if (videoEl && videoEl.currentTime > 0) lastPos = videoEl.currentTime;
	}

	function onError() {
		if (data.state !== 'ok') return;
		if (onHls) {
			if (hlsInst) return; // hls.js owns recovery via its ERROR handler
			if (hlsRecoveries++ < MAX_HLS_RECOVERIES) renewHls();
			else failed = true;
			return;
		}
		const code = videoEl?.error?.code;
		if (code !== 3 && code !== 4) return; // 3=DECODE, 4=SRC_NOT_SUPPORTED
		if (data.hlsUrl) void switchToHls();
		else failed = true;
	}

	function onPlaying() {
		failed = false;
		hlsRecoveries = 0;
		played = true;
		endStuckWatch();
	}

	// A file this browser reads but cannot decode, with no MediaError to say so (`$lib/stuckVideo`):
	// the same fallback as a decode error. Player.svelte has the twin of this.
	let played = false;
	let stopStuckWatch: (() => void) | null = null;
	function endStuckWatch() {
		stopStuckWatch?.();
		stopStuckWatch = null;
	}
	function onLoadedMetadata() {
		if (onHls && videoEl && lastPos > 0) videoEl.currentTime = lastPos;
		endStuckWatch();
		if (!videoEl || onHls || played || data.state !== 'ok') return;
		stopStuckWatch = watchForStuck(videoEl, () => {
			stopStuckWatch = null;
			if (onHls || played || data.state !== 'ok') return;
			if (data.hlsUrl) void switchToHls();
			else failed = true;
		});
	}

	// Known silent-audio sources go straight to HLS — attempting the original would play video with
	// no sound and nothing to trigger the fallback. Fires once so an HLS failure can't loop it.
	let autoTried = false;
	$effect(() => {
		if (data.state === 'ok' && data.preferHls && !onHls && !autoTried) {
			autoTried = true;
			void switchToHls();
		}
	});

	// What the <video> did before this script ran (Player.svelte `catchUp` says why that matters).
	onMount(() => {
		if (videoEl?.error) return onError();
		if (videoEl && videoEl.readyState >= 1) onLoadedMetadata();
		if (videoEl && videoEl.readyState >= 3 && !videoEl.paused) onPlaying();
	});
	onDestroy(() => {
		endStuckWatch();
		hlsInst?.destroy();
		hlsInst = null;
	});

	const src = $derived(
		data.state === 'ok'
			? onHls
				? hlsNative
					? data.hlsUrl!
					: undefined
				: data.preferHls
					? undefined // the original is never tried, so its first bytes are not asked for either
					: `/media/${encodeURIComponent(data.video.id)}?s=${encodeURIComponent(data.token)}`
			: ''
	);

	const v = $derived(data.state === 'ok' ? data.video : null);
	const res = $derived(v?.width && v?.height ? `${v.width}×${v.height}` : '');
	// Cap height so tall portrait (Shorts) videos don't overflow the viewport; center them.
	const portrait = $derived(!!v?.width && !!v?.height && v.height > v.width);
	const published = $derived(
		v
			? fmtDate(v.timestamp, v.upload_date) +
					(relDate(v.timestamp, v.upload_date) ? ` (${relDate(v.timestamp, v.upload_date)})` : '')
			: ''
	);
</script>

<svelte:head>
	<title>{data.state === 'ok' ? `${data.video.title} · MytView` : data.state === 'locked' ? `${data.title} · MytView` : 'MytView'}</title>
	<meta name="robots" content="noindex" />
	{#if data.state === 'ok'}
		<!-- Link-unfurl preview card (WhatsApp/iMessage/Slack/…): show the video thumbnail, not the
		     favicon. SSR'd so crawlers (which don't run JS) see it. -->
		<meta property="og:type" content="video.other" />
		<meta property="og:site_name" content="MytView" />
		<meta property="og:title" content={data.video.title} />
		{#if data.ogDescription}
			<meta property="og:description" content={data.ogDescription} />
			<meta name="twitter:description" content={data.ogDescription} />
		{/if}
		{#if data.ogImage}
			<meta property="og:image" content={data.ogImage} />
			<meta property="og:image:alt" content={data.video.title} />
			<!-- A poster (movies, shows) is tall: the small card shows it whole, the wide one crops it. -->
			<meta name="twitter:card" content={data.ogTall ? 'summary' : 'summary_large_image'} />
			<meta name="twitter:image" content={data.ogImage} />
		{/if}
		<meta name="twitter:title" content={data.video.title} />
	{:else if data.state === 'locked'}
		<!-- A link with a password: the card shows what the link is (its title, where it is from and
		     its picture) and says that a password is needed. Nothing else about the video is on this page. -->
		<meta property="og:type" content="website" />
		<meta property="og:site_name" content="MytView" />
		<meta property="og:title" content={data.title} />
		<meta property="og:description" content={lockedLine} />
		{#if data.ogImage}
			<meta property="og:image" content={data.ogImage} />
			<meta property="og:image:alt" content={data.title} />
			<meta name="twitter:image" content={data.ogImage} />
		{/if}
		<meta name="twitter:card" content={data.ogImage && !data.ogTall ? 'summary_large_image' : 'summary'} />
		<meta name="twitter:title" content={data.title} />
		<meta name="twitter:description" content={lockedLine} />
	{/if}
</svelte:head>

<div class="min-h-screen bg-base-100 px-4 pb-6 pt-[calc(1.5rem_+_env(safe-area-inset-top))] text-base-content">
	<div class="mx-auto max-w-5xl">
		<!-- The one page somebody without an account sees, so the name leads to the site (owner,
		     2026-12-27). `noreferrer`: the address of this page holds the link's token and the
		     server's own address, and neither is sent along to another site. -->
		<div class="mb-5">
			<a href={SITE} target="_blank" rel="noopener noreferrer" class="inline-block" title="What is MytView?">
				<img src="/logo.png" alt="MytView" class="h-7 w-auto" />
			</a>
		</div>

		{#if data.state === 'ok'}
			<div class="grid items-start gap-6 min-[900px]:grid-cols-[minmax(0,1fr)_340px]">
				<div>
					<div class="relative">
						<!-- svelte-ignore a11y_media_has_caption -->
						<video
							bind:this={videoEl}
							controls
							autoplay
							playsinline
							onerror={onError}
							onplay={onPlay}
							onplaying={onPlaying}
							onpause={onPause}
							ontimeupdate={onTime}
							onloadedmetadata={onLoadedMetadata}
							class={portrait
								? 'mx-auto block max-h-[calc(100vh_-_10rem)] max-w-full rounded-lg border border-line bg-black'
								: 'w-full max-h-[calc(100vh_-_10rem)] rounded-lg border border-line bg-black object-contain'}
							poster={data.video.thumb_path
								? `/thumb/${encodeURIComponent(data.video.id)}?s=${encodeURIComponent(data.token)}`
								: undefined}
							{src}
						>
							<!-- Declared, never `default`: captions are the viewer's choice, driven by the
							     browser's own CC control (⇔ Player.svelte). Each URL carries `?s=` so it
							     authorises without an account. -->
							{#each data.subtitles as t, i (t.url)}
								<track kind={t.kind} label={t.label} srclang={t.lang ?? undefined} src={t.url} />
							{/each}
						</video>

						{#if failed}
							<div
								class="absolute inset-0 flex flex-col items-center justify-center gap-2 rounded-lg bg-black/85 p-6 text-center backdrop-blur-sm"
							>
								<div class="text-sm font-semibold">Can't play on this device</div>
								<p class="max-w-xs font-mono text-[11px] text-faint">
									This video's format isn't supported by this browser, and the compatible stream
									didn't load. Try opening it in Chrome.
								</p>
							</div>
						{/if}
					</div>

					<h1 class="mt-4 text-xl leading-tight font-bold">{data.video.title}</h1>
					<div class="mt-2.5 flex flex-wrap items-center gap-2 font-mono text-[12.5px] text-muted">
						<span class="text-base-content">{data.video.channel_name}</span>
						<span class="text-faint">·</span><span
							>{fmtDate(data.video.timestamp, data.video.upload_date)}</span
						>
						<span class="text-faint">·</span><span>{fmtViews(data.video.view_count)} views</span>
						{#if data.video.like_count != null}
							<span class="text-faint">·</span><span
								>{fmtViews(data.video.like_count)} likes</span
							>
						{/if}
					</div>

					{#if data.video.tags?.length}
						<div class="mt-4 flex flex-wrap gap-1.5">
							{#each data.video.tags.slice(0, 24) as t (t)}
								<span
									class="rounded-full border border-line px-2 py-0.5 font-mono text-[11px] text-muted"
									>{t}</span
								>
							{/each}
						</div>
					{/if}

					{#if data.video.description}
						<div class="mt-5 max-w-[78ch]">
							<div
								class="leading-relaxed whitespace-pre-wrap text-[14px] text-base-content/90 {descOpen
									? ''
									: 'line-clamp-6'}"
							>
								{data.video.description}
							</div>
							{#if data.video.description.length > 280}
								<button
									onclick={() => (descOpen = !descOpen)}
									class="mt-1.5 font-mono text-xs text-primary hover:underline"
								>
									{descOpen ? 'Show less' : 'Show more'}
								</button>
							{/if}
						</div>
					{/if}
				</div>

				<aside class="overflow-hidden rounded-xl border border-line bg-base-200">
					<h2
						class="border-b border-line px-3.5 py-3 font-mono text-[11px] font-semibold tracking-widest text-faint uppercase"
					>
						Metadata
					</h2>
					{#snippet spec(k: string, val: string)}
						{#if val}
							<div
								class="grid grid-cols-[96px_1fr] gap-2.5 border-b border-line-soft px-3.5 py-2 font-mono text-xs last:border-b-0"
							>
								<span class="text-faint">{k}</span>
								<span class="break-words">{val}</span>
							</div>
						{/if}
					{/snippet}
					{@render spec('Channel', data.video.channel_name)}
					{@render spec('Published', published)}
					{@render spec('Duration', fmtDuration(data.video.duration))}
					{@render spec('Views', data.video.view_count != null ? data.video.view_count.toLocaleString() : '')}
					{@render spec('Likes', data.video.like_count != null ? data.video.like_count.toLocaleString() : '')}
					{@render spec('Resolution', res)}
					{@render spec('FPS', data.video.fps ? String(Math.round(data.video.fps)) : '')}
					{@render spec('Video', data.video.vcodec ?? '')}
					{@render spec('Audio', data.video.acodec ?? '')}
					{#if data.video.webpage_url}
						<div
							class="grid grid-cols-[96px_1fr] gap-2.5 border-b border-line-soft px-3.5 py-2 font-mono text-xs last:border-b-0"
						>
							<span class="text-faint">Source</span>
							<a href={data.video.webpage_url} target="_blank" rel="noopener" class="text-primary"
								>open ↗</a
							>
						</div>
					{/if}
				</aside>
			</div>

		{:else if data.state === 'locked'}
			<!-- What the link is, then the form: the picture, the title and where it is from are all
			     this page has of the video until the password was entered. -->
			<div class="mx-auto mt-8 max-w-sm">
				{#if data.picture}
					<img
						src={data.picture}
						alt=""
						class={data.ogTall
							? 'mx-auto block w-40 rounded-lg border border-line'
							: 'block w-full rounded-lg border border-line'}
					/>
				{/if}
				<h1 class="mt-4 text-center text-lg font-semibold">{data.title}</h1>
				{#if data.channel}
					<div class="mt-1 text-center text-sm text-muted">{data.channel}</div>
				{/if}
			</div>
			<form
				method="POST"
				action="?/unlock"
				use:enhance={({ formElement }) => {
					unlocking = true;
					return async ({ result, update }) => {
						await update();
						unlocking = false;
						// A wrong try: the field is emptied and keeps the cursor, as a sign-in form does
						// (left as typed, the next try would be added to the end of the wrong one).
						if (result.type === 'failure') {
							const field = formElement.querySelector<HTMLInputElement>('input[name="password"]');
							if (field) {
								field.value = '';
								field.focus();
							}
						}
					};
				}}
				class="mx-auto mt-5 max-w-sm rounded-xl border border-line bg-base-200 p-6"
			>
				<h2 class="text-base font-semibold">This video is protected</h2>
				<p class="mt-1.5 text-sm text-muted">
					Enter the password you were given with the link.
				</p>
				<label class="mt-4 block">
					<span class="font-mono text-[11px] tracking-widest text-faint uppercase">Password</span>
					<!-- svelte-ignore a11y_autofocus -->
					<input
						type="password"
						name="password"
						required
						autofocus
						autocomplete="off"
						disabled={!!form?.waitMinutes}
						class="mt-1.5 w-full rounded-lg border border-line bg-base-300 px-3 py-2 text-sm outline-none focus:border-primary/60 disabled:opacity-50"
					/>
				</label>
				{#if form?.waitMinutes}
					<p class="mt-2.5 text-sm text-error">
						Too many wrong passwords. Try again in {form.waitMinutes}
						{form.waitMinutes === 1 ? 'minute' : 'minutes'}.
					</p>
				{:else if form?.wrong}
					<p class="mt-2.5 text-sm text-error">
						That is not the password. {form.left}
						{form.left === 1 ? 'try' : 'tries'} left.
					</p>
				{:else if form?.gone}
					<p class="mt-2.5 text-sm text-error">This link has expired or is no longer available.</p>
				{/if}
				<button
					type="submit"
					disabled={unlocking || !!form?.waitMinutes}
					class="mt-4 w-full rounded-lg bg-primary px-3 py-2 text-sm font-semibold text-primary-content hover:opacity-90 disabled:opacity-50"
					>{unlocking ? 'Checking…' : 'Watch'}</button
				>
			</form>
		{:else}
			<div
				class="mt-16 rounded-xl border border-dashed border-line p-10 text-center font-mono text-sm text-muted"
			>
				{#if data.state === 'limit'}
					This link has reached its view limit.
				{:else}
					This link has expired or is no longer available.
				{/if}
			</div>
		{/if}

		<!-- Under every state of the page, a dead link's included: who sent this, and where to get it. -->
		<p class="mt-6 font-mono text-xs text-muted {data.state === 'ok' ? '' : 'text-center'}">
			Shared via MytView, a clean, fast player for the video library on your own server.
			<a href={SITE} target="_blank" rel="noopener noreferrer" class="whitespace-nowrap text-primary hover:underline"
				>mytview.com ↗</a
			>
		</p>
	</div>
</div>
