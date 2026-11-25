<script lang="ts">
	const API = import.meta.env.VITE_API_URL ?? 'http://localhost:3000';

	const PIPELINE = [
		{ key: 'queued', label: 'რიგი' },
		{ key: 'downloading', label: 'ჩამოტვირთვა' },
		{ key: 'uploading', label: 'ატვირთვა' },
		{ key: 'extracting_audio', label: 'აუდიო' },
		{ key: 'transcribing', label: 'ტექსტი' },
		{ key: 'analyzing', label: 'AI' },
		{ key: 'rendering', label: 'კლიპები' },
		{ key: 'done', label: 'მზადაა' },
	] as const;

	const STATUS_HINT: Record<string, string> = {
		queued: 'რიგშია — worker ელოდება',
		downloading: 'YouTube-დან ჩამოტვირთვა (დიდ ვიდეოზე ხანგრძლივი)',
		uploading: 'ვიდეოს ატვირთვა Cloudflare R2-ზე (დიდ ფაილზე რამდენიმე წუთი)',
		extracting_audio: 'აუდიოს ამოღება',
		transcribing: 'ქართული ტრანსკრიფცია (Gemini)',
		analyzing: 'საუკეთესო მომენტების ძებნა',
		rendering: 'კლიპების შექმნა და შენახვა',
		done: 'დასრულდა — კლიპები ქვემოთ',
		failed: 'პროცესი ჩაიშალა',
		cancelled_ui: 'გაჩერებულია UI-ზე',
	};

	type Clip = {
		id: string;
		title: string | null;
		startMs: number;
		endMs: number;
		summary?: string | null;
		r2Key?: string | null;
	};

	type Video = {
		id: string;
		status: string;
		sourceUrl?: string;
		errorMessage?: string | null;
		clips?: Clip[];
	};

	let sourceUrl = $state('');
	let busy = $state(false);
	let error = $state('');
	let notice = $state('');
	let video = $state<Video | null>(null);

	let runAbort: AbortController | null = null;
	let downloadingClipId = $state<string | null>(null);

	function formatMs(ms: number) {
		const s = Math.floor(ms / 1000);
		const m = Math.floor(s / 60);
		const r = s % 60;
		return `${m}:${String(r).padStart(2, '0')}`;
	}

	function statusLabel(status: string) {
		return STATUS_HINT[status] ?? status;
	}

	function clipDuration(msStart: number, msEnd: number) {
		const sec = Math.max(0, Math.round((msEnd - msStart) / 1000));
		const m = Math.floor(sec / 60);
		const s = sec % 60;
		return m > 0 ? `${m} წთ ${s} წმ` : `${s} წმ`;
	}

	async function downloadClip(clip: Clip) {
		if (!clip.r2Key) {
			error = 'კლიპი ჯერ არ არის მზად ჩამოსატვირთად.';
			return;
		}
		downloadingClipId = clip.id;
		error = '';
		try {
			const res = await fetch(`${API}/videos/clips/${clip.id}/download`, {
				credentials: 'include',
			});
			if (!res.ok) throw new Error('ჩამოტვირთვის ბმული ვერ მიიღეს');
			const { downloadUrl, filename } = (await res.json()) as {
				downloadUrl: string;
				filename: string;
			};
			const a = document.createElement('a');
			a.href = downloadUrl;
			a.download = filename;
			a.rel = 'noopener';
			document.body.appendChild(a);
			a.click();
			a.remove();
		} catch (err) {
			error = err instanceof Error ? err.message : 'ჩამოტვირთვა ვერ მოხდა';
		} finally {
			downloadingClipId = null;
		}
	}

	function pipelineIndex(status: string): number {
		if (status === 'failed' || status === 'cancelled_ui') return -1;
		const i = PIPELINE.findIndex((s) => s.key === status);
		return i >= 0 ? i : 0;
	}

	function delay(ms: number, signal: AbortSignal) {
		return new Promise<void>((resolve, reject) => {
			if (signal.aborted) {
				reject(new DOMException('Aborted', 'AbortError'));
				return;
			}
			const t = setTimeout(() => resolve(), ms);
			signal.addEventListener(
				'abort',
				() => {
					clearTimeout(t);
					reject(new DOMException('Aborted', 'AbortError'));
				},
				{ once: true },
			);
		});
	}

	async function pollUntilDone(id: string, signal: AbortSignal) {
		for (;;) {
			const res = await fetch(`${API}/videos/${id}`, {
				credentials: 'include',
				cache: 'no-store',
				headers: { Accept: 'application/json' },
				signal,
			});
			if (!res.ok) throw new Error(`სტატუსის წაკითხვა ვერ მოხდა (${res.status})`);
			video = (await res.json()) as Video;
			if (video.status === 'done' || video.status === 'failed') return;
			await delay(2500, signal);
		}
	}

	function stopJob() {
		runAbort?.abort();
		runAbort = null;
		busy = false;
		notice =
			'მონიტორინგი შეწყდა. Worker ტერმინალში Ctrl+C — სრული გაჩერებისთვის.';
		if (video && video.status !== 'done' && video.status !== 'failed') {
			video = { ...video, status: 'cancelled_ui' };
		}
	}

	async function startJob(e: SubmitEvent) {
		e.preventDefault();
		runAbort?.abort();
		runAbort = new AbortController();
		const { signal } = runAbort;

		error = '';
		notice = '';
		video = null;
		busy = true;
		try {
			const res = await fetch(`${API}/videos/jobs`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				credentials: 'include',
				body: JSON.stringify({ sourceUrl: sourceUrl.trim() }),
				signal,
			});
			if (!res.ok) {
				const text = await res.text();
				throw new Error(text || `შეცდომა ${res.status}`);
			}
			const { id } = (await res.json()) as { id: string; status: string };
			video = { id, status: 'queued' };
			await pollUntilDone(id, signal);
		} catch (err) {
			if (err instanceof DOMException && err.name === 'AbortError') return;
			error = err instanceof Error ? err.message : 'უცნობი შეცდომა';
		} finally {
			if (!signal.aborted) {
				busy = false;
				runAbort = null;
			}
		}
	}

	const activeStep = $derived(video ? pipelineIndex(video.status) : -1);
</script>

<div class="yt-page min-h-screen bg-[#0f0f0f] text-[#f1f1f1]">
	<header
		class="sticky top-0 z-50 flex h-14 items-center gap-3 border-b border-[#272727] bg-[#0f0f0f]/95 px-4 backdrop-blur-md sm:px-6"
	>
		<div class="flex items-center gap-2">
			<div
				class="flex h-9 w-9 items-center justify-center rounded-xl bg-[#ff0000] shadow-lg shadow-red-900/30"
				aria-hidden="true"
			>
				<svg class="h-5 w-5 fill-white" viewBox="0 0 24 24">
					<path d="M8 5v14l11-7z" />
				</svg>
			</div>
			<span class="text-xl font-bold tracking-tight">
				Clip<span class="font-normal text-[#aaa]">ing</span>
			</span>
		</div>
		<div class="ml-auto hidden text-xs text-[#717171] sm:block">
			Shorts · AI · ქართული
		</div>
	</header>

	<div class="mx-auto max-w-3xl px-4 py-10 sm:py-14">
		<section class="mb-10 text-center sm:text-left">
			<h1 class="text-3xl font-bold tracking-tight sm:text-4xl">
				YouTube ვიდეოდან
				<span class="text-[#ff0000]">კლიპები</span> წამებში
			</h1>
			<p class="mt-3 max-w-xl text-[#aaa] text-base leading-relaxed">
				ჩასვი ლინკი — AI იპოვის საუკეთესო მომენტებს და შექმნის მოკლე კლიპებს. Worker
				უნდა გაშვებული იყოს.
			</p>
		</section>

		<form
			class="rounded-2xl border border-[#3f3f3f] bg-[#212121] p-5 shadow-xl shadow-black/40 sm:p-6"
			onsubmit={startJob}
		>
			<label class="mb-2 block text-sm font-medium text-[#f1f1f1]" for="url">
				YouTube ბმული
			</label>
			<div
				class="flex flex-col gap-3 sm:flex-row sm:items-center sm:rounded-full sm:border sm:border-[#3f3f3f] sm:bg-[#121212] sm:pl-4 sm:pr-1 sm:py-1"
			>
				<div class="flex flex-1 items-center gap-2 sm:min-w-0">
					<svg
						class="hidden h-5 w-5 shrink-0 text-[#717171] sm:block"
						fill="currentColor"
						viewBox="0 0 24 24"
						aria-hidden="true"
					>
						<path
							d="M23.5 6.2c-.3-.2-2.2-.9-5.5-.9-3.3 0-5.2.7-5.5.9-.3.2-.5.7-.5 1.3v9.9c0 .6.2 1.1.5 1.3.3.2 2.2.9 5.5.9 3.3 0 5.2-.7 5.5-.9.3-.2.5-.7.5-1.3V7.5c0-.6-.2-1.1-.5-1.3zM9.7 15.5V8.5l6.5 3.5-6.5 3.5z"
						/>
					</svg>
					<input
						id="url"
						type="url"
						required
						placeholder="https://www.youtube.com/watch?v=..."
						bind:value={sourceUrl}
						disabled={busy}
						class="w-full rounded-xl border border-[#3f3f3f] bg-[#121212] px-4 py-3 text-sm text-white placeholder:text-[#717171] outline-none transition focus:border-[#ff0000] focus:ring-2 focus:ring-[#ff0000]/30 sm:border-0 sm:bg-transparent sm:px-0 sm:py-2.5 sm:focus:ring-0"
					/>
				</div>
				<div class="flex gap-2 sm:shrink-0">
					<button
						type="submit"
						disabled={busy || !sourceUrl.trim()}
						class="flex-1 rounded-full bg-[#ff0000] px-6 py-2.5 text-sm font-semibold text-white transition hover:bg-[#cc0000] disabled:cursor-not-allowed disabled:opacity-45 sm:flex-none"
					>
						{busy ? 'მუშაობს…' : 'დაწყება'}
					</button>
					{#if busy}
						<button
							type="button"
							onclick={stopJob}
							class="rounded-full border border-[#3f3f3f] bg-[#272727] px-5 py-2.5 text-sm font-medium text-[#f1f1f1] transition hover:bg-[#3f3f3f]"
						>
							გაჩერება
						</button>
					{/if}
				</div>
			</div>
		</form>

		{#if notice}
			<p class="mt-4 rounded-xl border border-[#3f3f3f] bg-[#212121] px-4 py-3 text-sm text-[#aaa]" role="status">
				{notice}
			</p>
		{/if}

		{#if error}
			<p
				class="mt-4 rounded-xl border border-[#5c1f1f] bg-[#2a1212] px-4 py-3 text-sm text-[#ff8a80]"
				role="alert"
			>
				{error}
			</p>
		{/if}

		{#if video}
			<section class="mt-8 space-y-6">
				<div class="rounded-2xl border border-[#3f3f3f] bg-[#212121] p-5 sm:p-6">
					<div class="flex flex-wrap items-start justify-between gap-3">
						<div>
							<p class="text-xs font-medium uppercase tracking-wider text-[#717171]">
								პროცესი
							</p>
							<p class="mt-1 text-lg font-semibold">{statusLabel(video.status)}</p>
							{#if video.status === 'failed' || video.errorMessage}
								<p class="mt-2 text-sm text-[#ff8a80]">{video.errorMessage}</p>
							{/if}
						</div>
						{#if busy && video.status !== 'done' && video.status !== 'failed'}
							<span
								class="inline-flex items-center gap-2 rounded-full bg-[#272727] px-3 py-1 text-xs text-[#aaa]"
							>
								<span class="h-2 w-2 animate-pulse rounded-full bg-[#ff0000]"></span>
								ლაივი
							</span>
						{/if}
					</div>

					{#if activeStep >= 0}
						<ol class="mt-6 flex flex-wrap gap-2" aria-label="პროგრესი">
							{#each PIPELINE as step, i (step.key)}
								<li
									class="rounded-lg px-2.5 py-1 text-xs font-medium transition
										{i < activeStep
										? 'bg-[#ff0000]/20 text-[#ff6b6b]'
										: i === activeStep
											? 'bg-[#ff0000] text-white shadow-md shadow-red-900/40'
											: 'bg-[#272727] text-[#717171]'}"
								>
									{step.label}
								</li>
							{/each}
						</ol>
					{/if}
				</div>

				{#if video.clips && video.clips.length > 0}
					<div>
						<h2 class="mb-1 text-lg font-semibold">
							ამოჭრილი კლიპები
							<span class="text-[#717171] font-normal">({video.clips.length})</span>
						</h2>
						<p class="mb-4 text-sm text-[#717171]">
							AI-მ დაარქვა სახელი და აღწერა თითოეულს. ჩამოტვირთე მხოლოდ ის, რაც გინდა.
						</p>
						<ul class="grid gap-4 sm:grid-cols-2">
							{#each video.clips as clip, i (clip.id)}
								<li
									class="group flex flex-col overflow-hidden rounded-2xl border border-[#3f3f3f] bg-[#212121] transition hover:border-[#555]"
								>
									<div
										class="relative flex aspect-video items-center justify-center bg-gradient-to-br from-[#3f3f3f] to-[#1a1a1a]"
									>
										<div
											class="flex h-14 w-14 items-center justify-center rounded-full bg-[#ff0000]/90 opacity-90 shadow-lg transition group-hover:scale-105"
										>
											<svg class="h-7 w-7 fill-white pl-0.5" viewBox="0 0 24 24">
												<path d="M8 5v14l11-7z" />
											</svg>
										</div>
										<span
											class="absolute left-2 top-2 rounded-md bg-black/75 px-2 py-0.5 text-xs font-medium"
										>
											#{i + 1}
										</span>
										<span
											class="absolute bottom-2 right-2 rounded px-1.5 py-0.5 text-xs font-medium bg-black/80"
										>
											{formatMs(clip.startMs)} – {formatMs(clip.endMs)}
										</span>
									</div>
									<div class="flex flex-1 flex-col gap-2 p-4">
										<p class="text-[10px] font-semibold uppercase tracking-wider text-[#717171]">
											სახელი
										</p>
										<h3 class="line-clamp-2 text-base font-semibold leading-snug text-white">
											{clip.title ?? 'კლიპი'}
										</h3>
										<p class="text-[10px] font-semibold uppercase tracking-wider text-[#717171]">
											აღწერა
										</p>
										<p class="line-clamp-4 flex-1 text-sm leading-relaxed text-[#aaa]">
											{clip.summary ?? 'აღწერა არ მოიძებნა.'}
										</p>
										<p class="text-xs text-[#555]">
											ხანგძლივობა: {clipDuration(clip.startMs, clip.endMs)}
										</p>
										<button
											type="button"
											disabled={!clip.r2Key || downloadingClipId === clip.id}
											onclick={() => downloadClip(clip)}
											class="mt-2 flex w-full items-center justify-center gap-2 rounded-full border border-[#3f3f3f] bg-[#272727] py-2.5 text-sm font-semibold text-white transition hover:border-[#ff0000]/50 hover:bg-[#333] disabled:cursor-not-allowed disabled:opacity-40"
										>
											<svg class="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
												<path
													stroke-linecap="round"
													stroke-linejoin="round"
													stroke-width="2"
													d="M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2M7 10l5 5m0 0l5-5m-5 5V4"
												/>
											</svg>
											{downloadingClipId === clip.id ? 'იტვირთება…' : 'ჩამოტვირთვა MP4'}
										</button>
									</div>
								</li>
							{/each}
						</ul>
					</div>
				{:else if video.status === 'done'}
					<p class="text-center text-[#aaa]">კლიპები ვერ მოიძებნა.</p>
				{:else if busy && video.status !== 'cancelled_ui'}
					<p class="text-center text-sm text-[#717171] animate-pulse">
						ელოდები worker-ს…
					</p>
				{/if}
			</section>
		{/if}
	</div>

	<footer class="mt-16 border-t border-[#272727] py-6 text-center text-xs text-[#555]">
		Cliping · API {API}
	</footer>
</div>

<style>
	.yt-page {
		background-image: radial-gradient(ellipse 80% 50% at 50% -20%, rgba(255, 0, 0, 0.12), transparent);
	}
</style>